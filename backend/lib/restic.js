// Thin wrapper around the restic CLI: one repository per backup target.
//
// Targets keep their existing config shape:
//   s3:  { endpoint, bucket, path_prefix, region, access_key_id,
//          secret_access_key, force_path_style }
//   ssh: { host, port, user, path, private_key }
//   rest (paired CompHost): { url, username, password, ca_pem }   — see the peer repository
//   local: { path }                          — that repository, on the receiving side
// plus `restic_password`, generated per target.
//
// Streams (volume tars, database dumps) go in with --stdin-from-command, so
// nothing is staged on local disk and a failing command fails the snapshot.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import errs from "./error.js";

const RESTIC = process.env.RESTIC_BINARY || "restic";

/**
 * SSH host keys of backup servers, learnt on the first connection and then
 * required: a server that suddenly presents another key is refused (as ssh
 * does with "accept-new"), so nobody in between can collect the backups.
 */
export const KNOWN_HOSTS = "/data/.ssh/known_hosts";

const SSH_HOST = /^(?:[A-Za-z0-9][A-Za-z0-9.-]{0,252}|[0-9A-Fa-f:]{2,39})$/;
const SSH_USER = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/;

/**
 * The SSH fields of a target are pasted into an ssh command line: only a host
 * name or address, a plain user name, a port and a path without control
 * characters get through.
 * @param   {Object} c  the target's config
 * @returns {{host: string, user: string, port: number, path: string}}
 */
export const checkSshConfig = (c = {}) => {
	const host = String(c.host || "").trim();
	const user = String(c.user || "").trim();
	const port = Number(c.port || 22);
	const remotePath = String(c.path || "comphost-backups").replace(/\/+$/, "");
	if (!SSH_HOST.test(host)) throw new errs.ValidationError("The SSH host must be a host name or IP address");
	if (!SSH_USER.test(user)) throw new errs.ValidationError("The SSH user may only use letters, digits, . _ and -");
	if (!Number.isInteger(port) || port < 1 || port > 65535)
		throw new errs.ValidationError("The SSH port must be 1-65535");
	if (
		!remotePath ||
		remotePath.startsWith("-") ||
		Array.from(remotePath).some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)
	) {
		throw new errs.ValidationError("The SSH path can't start with - or contain control characters");
	}
	return { host, user, port, path: remotePath };
};

/** Forget a backup server's host key (it was replaced on purpose); the next connection learns the new one. */
export const forgetHostKey = (c = {}) =>
	new Promise((resolve) => {
		const { host, port } = checkSshConfig(c);
		const entry = port === 22 ? host : `[${host}]:${port}`;
		const child = spawn("ssh-keygen", ["-R", entry, "-f", KNOWN_HOSTS]);
		child.on("error", () => resolve(false));
		child.on("close", (code) => resolve(code === 0));
	});

/** Tags are comma-separated on the command line; keep them free of commas. */
export const tagSafe = (value) => String(value).replace(/,/g, "%2C");

/**
 * Repository URL, environment and extra options for a target. The returned
 * cleanup removes any key or certificate written for the call.
 * @param   {Object} target  backup_target row (or a peer's repository config)
 * @returns {{repo: string, env: Object, opts: string[], cleanup: Function}}
 */
const connectionFor = (target) => {
	const c = target.config || {};
	if (!c.restic_password) {
		throw new errs.ValidationError(`Backup target "${target.name}" has no repository password yet`);
	}
	const files = [];
	const tmp = (name, content) => {
		const file = path.join(
			os.tmpdir(),
			`comphost-${name}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
		);
		fs.writeFileSync(file, content.endsWith("\n") ? content : `${content}\n`, { mode: 0o600 });
		files.push(file);
		return file;
	};
	const env = { RESTIC_PASSWORD: c.restic_password, RESTIC_CACHE_DIR: "/data/.cache/restic" };
	const opts = [];
	let repo;

	if (target.type === "s3") {
		const endpoint = (c.endpoint || "s3.amazonaws.com").replace(/\/+$/, "");
		const base = /^https?:\/\//.test(endpoint) ? endpoint : `https://${endpoint}`;
		const prefix = (c.path_prefix || "").replace(/^\/+|\/+$/g, "");
		repo = `s3:${base}/${c.bucket}${prefix ? `/${prefix}` : ""}`;
		env.AWS_ACCESS_KEY_ID = c.access_key_id || "";
		env.AWS_SECRET_ACCESS_KEY = c.secret_access_key || "";
		if (c.region) env.AWS_DEFAULT_REGION = c.region;
		if (c.force_path_style !== false) opts.push("-o", "s3.bucket-lookup=path");
	} else if (target.type === "ssh") {
		if (!c.private_key) throw new errs.ValidationError(`SSH backup target "${target.name}" has no private key`);
		const ssh = checkSshConfig(c);
		const key = tmp("key", c.private_key);
		fs.mkdirSync(path.dirname(KNOWN_HOSTS), { recursive: true, mode: 0o700 });
		repo = `sftp:${ssh.user}@${ssh.host.includes(":") ? `[${ssh.host}]` : ssh.host}:${ssh.path}`;
		opts.push(
			"-o",
			`sftp.command=ssh -i ${key} -p ${ssh.port} -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=${KNOWN_HOSTS} -o BatchMode=yes -l ${ssh.user} ${ssh.host} -s sftp`,
		);
	} else if (target.type === "local") {
		// A repository on this machine's disk: what a paired instance sent here.
		repo = c.path;
	} else if (target.type === "rest") {
		repo = `rest:${c.url}`;
		// Credentials go in the environment, not the URL (which shows in ps).
		if (c.username) {
			env.RESTIC_REST_USERNAME = c.username;
			env.RESTIC_REST_PASSWORD = c.password || "";
		}
		if (c.ca_pem) opts.push("--cacert", tmp("ca", c.ca_pem));
	} else {
		throw new errs.ValidationError(`Unknown backup target type: ${target.type}`);
	}

	const cleanup = () => {
		for (const f of files) fs.rmSync(f, { force: true });
	};
	return { repo, env, opts, cleanup };
};

/**
 * Run restic against a target's repository.
 * @param   {Object}   target
 * @param   {string[]} args
 * @param   {Object}   [o]
 * @param   {Function} [o.onStdout]  receive stdout chunks instead of buffering
 * @param   {Object}   [o.stdin]     readable stream piped to restic's stdin
 * @param   {number}   [o.timeoutMs] stop restic after this long (exit code -2)
 * @returns {Promise<{exitCode: number, stdout: string, stderr: string}>}
 */
const run = (target, args, o = {}) => {
	const { repo, env, opts, cleanup } = connectionFor(target);
	return new Promise((resolve, reject) => {
		// Wait for a lock held by another live operation instead of failing at once.
		const lockWait = o.noLockWait ? [] : ["--retry-lock", "2m"];
		const child = spawn(RESTIC, ["-r", repo, ...lockWait, ...opts, ...args], {
			env: { ...process.env, ...env },
		});
		let stdout = "";
		let stderr = "";
		if (o.stdoutTo) child.stdout.pipe(o.stdoutTo);
		child.stdout.on("data", (d) => {
			if (o.stdoutTo) return;
			if (o.onStdout) o.onStdout(d);
			else stdout += d.toString();
		});
		child.stderr.on("data", (d) => {
			stderr += d.toString();
			if (stderr.length > 64 * 1024) stderr = stderr.slice(-32 * 1024);
		});
		if (o.stdin) {
			// restic may exit early and say why; a broken pipe is no reason to crash.
			child.stdin.on("error", () => null);
			o.stdin.on("error", () => child.stdin.destroy());
			o.stdin.pipe(child.stdin);
		}
		let timedOut = false;
		const timer = o.timeoutMs
			? setTimeout(() => {
					timedOut = true;
					child.kill("SIGTERM");
				}, o.timeoutMs)
			: null;
		child.on("error", (err) => {
			clearTimeout(timer);
			cleanup();
			reject(err);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			cleanup();
			resolve({ exitCode: timedOut ? -2 : (code ?? -1), stdout, stderr });
		});
	});
};

/** restic's own message, without its usage boilerplate. */
const errorOf = (res, what) => {
	const line = (res.stderr || res.stdout || "")
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l && !l.startsWith("{"))
		.find((l) => /^(Fatal|error|unable|.*failed)/i.test(l));
	return new errs.ValidationError(`${what}: ${line || `restic exited with ${res.exitCode}`}`);
};

const jsonLines = (stdout) =>
	stdout
		.split(/\r?\n/)
		.filter((l) => l.startsWith("{"))
		.map((l) => {
			try {
				return JSON.parse(l);
			} catch {
				return null;
			}
		})
		.filter(Boolean);

const commonBackupArgs = ({ tags = [], time, host }) => [
	"--json",
	"--host",
	host || os.hostname(),
	...(time ? ["--time", time] : []),
	...tags.flatMap((t) => ["--tag", tagSafe(t)]),
];

const SNAPSHOT_ID = /^[0-9a-f]{8,64}$/;

/** Snapshot ids come from restic listings; anything else is refused. */
const checkSnapshotId = (id) => {
	if (!SNAPSHOT_ID.test(String(id || ""))) throw new errs.ValidationError("Invalid snapshot id");
	return String(id);
};

/**
 * A path read from a snapshot's metadata (which whoever writes to the repository
 * controls): absolute, normalised, no "..", no control characters.
 */
export const checkSnapshotPath = (value) => {
	const p = String(value || "");
	if (
		!p.startsWith("/") ||
		p.length > 1024 ||
		[...p].some((c) => c.charCodeAt(0) < 32) ||
		path.posix.normalize(p) !== p ||
		p.split("/").includes("..")
	) {
		throw new errs.ValidationError(`The backup names an invalid path: ${JSON.stringify(p).slice(0, 80)}`);
	}
	return p;
};

/** The summary message of a `backup --json` run. */
const summaryOf = (stdout) => jsonLines(stdout).find((m) => m.message_type === "summary") || null;

const restic = {
	checkSshConfig,
	forgetHostKey,
	/**
	 * Does the repository exist? Only a missing repository answers false; any
	 * other trouble (wrong password, unreachable, locked) is thrown, so it isn't
	 * mistaken for "no backups". restic retries a missing bucket for many
	 * minutes, so a lookup that times out counts as missing.
	 */
	exists: async (target) => {
		const res = await run(target, ["cat", "config"], { timeoutMs: 60_000 });
		if (res.exitCode === 0) return true;
		if (
			res.exitCode === -2 ||
			/does not exist|unable to open config file|Is there a repository/i.test(res.stderr)
		) {
			return false;
		}
		throw errorOf(res, "Couldn't open the backup repository");
	},

	/**
	 * Remove locks left by restic processes that are gone (a restart in the
	 * middle of a backup). Locks of running operations are left alone.
	 */
	unlock: async (target) => {
		await run(target, ["unlock"], { timeoutMs: 120_000, noLockWait: true });
	},

	/**
	 * Create the repository unless it's there already. `init` also creates a
	 * missing bucket, and fails fast when the repository exists — unlike a
	 * lookup, which keeps retrying a bucket that isn't there.
	 * @returns {Promise<boolean>} true when it was created now
	 */
	init: async (target) => {
		const res = await run(target, ["init"], { timeoutMs: 120_000 });
		if (res.exitCode === 0) return true;
		if (/already (exists|initialized)|config file already exists/i.test(res.stderr)) return false;
		throw errorOf(res, "Couldn't open or create the backup repository");
	},

	/**
	 * Snapshot a directory CompHost can see.
	 * @returns {Promise<Object>} restic's summary (snapshot_id, data_added, …)
	 */
	backupPath: async (target, dir, opts = {}) => {
		const res = await run(target, [
			"backup",
			...commonBackupArgs(opts),
			...(opts.excludes || []).flatMap((e) => ["--exclude", e]),
			dir,
		]);
		if (res.exitCode !== 0) throw errorOf(res, `Backing up ${dir} failed`);
		return summaryOf(res.stdout);
	},

	/**
	 * Snapshot the output of a command (a volume tar, a database dump), stored
	 * as one file named `filename`. A non-zero exit fails the snapshot.
	 * @param   {Object}   target
	 * @param   {string[]} command  argv
	 * @param   {string}   filename
	 * @returns {Promise<Object>} summary
	 */
	backupCommand: async (target, command, filename, opts = {}) => {
		const res = await run(target, [
			"backup",
			...commonBackupArgs(opts),
			"--stdin-filename",
			filename,
			"--stdin-from-command",
			"--",
			...command,
		]);
		if (res.exitCode !== 0) throw errorOf(res, `Backing up ${filename} failed`);
		return summaryOf(res.stdout);
	},

	/** Snapshot a string (the manifest). */
	backupText: async (target, text, filename, opts = {}) => {
		const { Readable } = await import("node:stream");
		const res = await run(target, ["backup", ...commonBackupArgs(opts), "--stdin", "--stdin-filename", filename], {
			stdin: Readable.from([text]),
		});
		if (res.exitCode !== 0) throw errorOf(res, `Saving ${filename} failed`);
		return summaryOf(res.stdout);
	},

	/** Snapshots, optionally filtered by tags (all must match). */
	snapshots: async (target, tags = []) => {
		const res = await run(target, [
			"snapshots",
			"--json",
			...(tags.length ? ["--tag", tags.map(tagSafe).join(",")] : []),
		]);
		if (res.exitCode !== 0) throw errorOf(res, "Couldn't list snapshots");
		try {
			return JSON.parse(res.stdout || "[]") || [];
		} catch {
			return [];
		}
	},

	/**
	 * Apply retention to every part of one stack. Parts of the same run share a
	 * timestamp, so grouping by tags keeps the same runs for each part.
	 */
	forget: async (target, tags, keep, hosts = []) => {
		const k = [];
		for (const [flag, n] of [
			["--keep-last", keep.keep_last],
			["--keep-daily", keep.keep_daily],
			["--keep-weekly", keep.keep_weekly],
			["--keep-monthly", keep.keep_monthly],
		]) {
			if (Number(n) > 0) k.push(flag, String(n));
		}
		if (!k.length) return null;
		const res = await run(target, [
			"forget",
			"--json",
			// Per host: another server's runs in a shared repository have their own
			// retention, and only this server's hosts are touched at all.
			"--group-by",
			"host,tags",
			...hosts.flatMap((h) => ["--host", h]),
			"--tag",
			tags.map(tagSafe).join(","),
			...k,
		]);
		if (res.exitCode !== 0) throw errorOf(res, "Applying retention failed");
		// One JSON array: a group per tag set, with what was kept and removed.
		try {
			return JSON.parse(
				res.stdout
					.trim()
					.split(/\r?\n/)
					.find((l) => l.startsWith("[")) || "[]",
			);
		} catch {
			return [];
		}
	},

	prune: async (target) => {
		const res = await run(target, ["prune"]);
		if (res.exitCode !== 0) throw errorOf(res, "Pruning the repository failed");
	},

	/** Integrity check, reading a sample of the data. */
	check: async (target, subset = "5%") => {
		const res = await run(target, ["check", `--read-data-subset=${subset}`]);
		return { ok: res.exitCode === 0, output: (res.stdout || res.stderr).split(/\r?\n/).slice(-15).join("\n") };
	},

	/**
	 * Stream one file out of a snapshot into a consumer.
	 * @param   {Object}   target
	 * @param   {string}   snapshotId
	 * @param   {string}   filePath   e.g. "/db-postgres.sql"
	 * @param   {Function} onStdout   receives chunks
	 */
	dump: async (target, snapshotId, filePath, onStdout) => {
		const res = await run(target, ["dump", "--", checkSnapshotId(snapshotId), checkSnapshotPath(filePath)], {
			onStdout,
		});
		if (res.exitCode !== 0) throw errorOf(res, `Reading ${filePath} from the backup failed`);
	},

	/** Stream a file out of a snapshot into a writable (ended when done). */
	dumpTo: async (target, snapshotId, filePath, writable) => {
		const res = await run(target, ["dump", "--", checkSnapshotId(snapshotId), checkSnapshotPath(filePath)], {
			stdoutTo: writable,
		});
		if (res.exitCode !== 0) throw errorOf(res, `Reading ${filePath} from the backup failed`);
	},

	/** Restore a snapshot's files below `targetDir`. */
	restore: async (target, snapshotId, targetDir, include) => {
		const res = await run(target, [
			"restore",
			"--target",
			targetDir,
			...(include ? ["--include", include] : []),
			"--",
			checkSnapshotId(snapshotId),
		]);
		if (res.exitCode !== 0) throw errorOf(res, "Restoring from the backup failed");
	},

	/** Text for the recovery kit: what someone needs to read this repository by hand. */
	recoveryKit: (target) => {
		const c = target.config || {};
		const { repo, cleanup } = connectionFor(target);
		cleanup();
		const lines = [
			"CompHost backup recovery kit",
			"",
			`Target:      ${target.name}`,
			`Repository:  ${repo}`,
			`Password:    ${c.restic_password}`,
		];
		if (target.type === "s3") {
			lines.push(`Access key:  ${c.access_key_id || ""}`, `Secret key:  ${c.secret_access_key || ""}`);
			if (c.region) lines.push(`Region:      ${c.region}`);
		}
		if (target.type === "ssh") {
			lines.push(
				`SSH:         ${c.user}@${c.host} port ${c.port || 22}`,
				"",
				"SSH private key:",
				c.private_key || "",
			);
		}
		lines.push(
			"",
			"These backups are encrypted. Without the password above they can't be read",
			"by anyone, including you. Keep this file somewhere other than this server.",
			"",
			"To read them by hand: install restic (https://restic.net) and run",
			`  restic -r '${repo}' snapshots`,
			"with the password (and, for S3, AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY) set.",
		);
		return `${lines.join("\n")}\n`;
	},
};

export default restic;
