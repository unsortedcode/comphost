// Stack snapshots on restic.
//
// One backup "run" of a stack is several restic snapshots that share the same
// time and the tag `stack:<name>`, one per part:
//   part:stack           the stack directory (compose file, .env, config files)
//   part:volume:<name>   a named volume, as a tar stream
//   part:bind:<path>     a bind mount, as a tar stream
//   part:db:<service>    a database dump
//   part:manifest        what's in the run and how to put it back
// Retention groups by tags, so every part keeps the same runs.
//
// Data is made consistent per service — see `planFor`:
//   dump  databases: their own dump tool, streamed from the running container;
//         the service's volumes are then left out
//   live  copied while running (default for everything else); SQLite files
//         inside are copied with SQLite's online backup
//   stop  stopped for the copy and started again
//   skip  left out
import fs from "node:fs";
import path from "node:path";
import { clearBusy, isBusy, markBusy } from "../lib/compose/busy.js";
import orchestrator from "../lib/compose/orchestrator.js";
import errs from "../lib/error.js";
import { report } from "../lib/events.js";
import restic from "../lib/restic.js";
import { global as logger } from "../logger.js";
import backupRunModel from "../models/backup_run.js";
import backupTargetModel from "../models/backup_target.js";
import now from "../models/now_helper.js";
import proxyHostModel from "../models/proxy_host.js";
import stackModel from "../models/stack.js";
import policyModel from "../models/stack_backup_policy.js";
import streamModel from "../models/stream.js";
import userModel from "../models/user.js";
import pjson from "../package.json" with { type: "json" };
import internalAuditLog from "./audit-log.js";
import internalInstance from "./instance.js";
import internalStack from "./stack.js";
import internalStackAccess from "./stack-access.js";

export const MODES = ["dump", "live", "stop", "skip"];
export const DEFAULT_KEEP = { keep_last: 3, keep_daily: 7, keep_weekly: 4, keep_monthly: 6 };

// --- detection ------------------------------------------------------------------

/** Which database an image is, judged by its repository name. */
export const engineOf = (image) => {
	const repo = String(image || "")
		.toLowerCase()
		.split("@")[0]
		.replace(/:[^/]*$/, "");
	const name = repo.split("/").pop();
	if (/^(postgres|postgis|pgvector|timescaledb(-ha)?|postgresql)$/.test(name) || repo.endsWith("/postgres"))
		return "postgres";
	if (/^(mysql|mariadb|percona(-server)?)$/.test(name)) return "mysql";
	if (/^mongo(db)?$/.test(name)) return "mongo";
	if (/^(redis|valkey|keydb|redis-stack-server)$/.test(name)) return "redis";
	return null;
};

/**
 * Dump commands, run with `sh -c` inside the database container. The ${…} in
 * them are shell variables (the image's own settings), not JavaScript ones.
 */
export const DUMPS = {
	postgres: {
		file: "dump.sql",
		// biome-ignore lint/suspicious/noTemplateCurlyInString: a shell variable, expanded inside the container
		cmd: 'exec pg_dumpall -U "${POSTGRES_USER:-postgres}"',
	},
	mysql: {
		file: "dump.sql",
		cmd: [
			"D=$(command -v mariadb-dump || command -v mysqldump)",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: a shell variable, expanded inside the container
			'P="${MARIADB_ROOT_PASSWORD:-${MYSQL_ROOT_PASSWORD:-}}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: a shell variable, expanded inside the container
			'exec "$D" -uroot ${P:+-p"$P"} --all-databases --single-transaction --routines --events',
		].join("; "),
	},
	mongo: {
		file: "dump.archive",
		// biome-ignore lint/suspicious/noTemplateCurlyInString: a shell variable, expanded inside the container
		cmd: 'exec mongodump --archive --quiet ${MONGO_INITDB_ROOT_USERNAME:+--username "$MONGO_INITDB_ROOT_USERNAME" --password "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin}',
	},
};

// Never back these up: sockets and the host's runtime directories.
const isSystemPath = (p) => /^\/(var\/)?run(\/|$)|docker\.sock$|^\/(proc|sys|dev)(\/|$)/.test(p);

/**
 * What a run of this stack would do: every service with its data mode, and
 * every volume and bind mount with whether it's included and why.
 * @param   {Object} stack   stack row
 * @param   {Object} [policy]
 * @returns {Promise<Object>}
 */
const planFor = async (stack, policy) => {
	const dir = internalStack.pathOf(stack);
	const cfg = await orchestrator.composeConfig(dir).catch(() => null);
	if (!cfg?.services) {
		throw new errs.ValidationError(`Couldn't read the compose file of ${stack.name}`);
	}
	const containers = (await internalStack.liveContainers()).filter((c) => c.stack_id === stack.id);
	const modes = policy?.modes || {};
	const excluded = policy?.mounts || {};

	const services = Object.entries(cfg.services).map(([name, svc]) => {
		const engine = engineOf(svc.image);
		const label = svc.labels?.["comphost.backup.mode"];
		const detected = DUMPS[engine] ? "dump" : "live";
		const mode = MODES.includes(modes[name]) ? modes[name] : MODES.includes(label) ? label : detected;
		const running = containers.find((c) => c.service === name && c.state === "running");
		return {
			name,
			image: svc.image || "",
			engine,
			detected,
			label: label || null,
			mode,
			running: !!running,
			container_id: running?.id || null,
			pre: svc.labels?.["comphost.backup.pre"] || null,
			post: svc.labels?.["comphost.backup.post"] || null,
			volumes: (svc.volumes || []).filter((v) => v.type === "volume" || v.type === "bind"),
		};
	});

	const mounts = new Map();
	for (const svc of services) {
		for (const v of svc.volumes) {
			const kind = v.type;
			const source = kind === "volume" ? cfg.volumes?.[v.source]?.name || `${cfg.name}_${v.source}` : v.source;
			if (!source || (kind === "bind" && isSystemPath(source))) continue;
			if (kind === "volume" && cfg.volumes?.[v.source]?.external) continue; // not ours to back up
			const key = `${kind}:${source}`;
			const m = mounts.get(key) || {
				key,
				kind,
				source,
				volume: kind === "volume" ? v.source : null,
				services: [],
			};
			m.services.push(svc);
			mounts.set(key, m);
		}
	}
	const mountList = [...mounts.values()].map((m) => {
		let included = true;
		let reason = "";
		if (excluded[m.key] === false) {
			included = false;
			reason = "excluded in the policy";
		} else if (m.services.every((s) => s.mode === "skip")) {
			included = false;
			reason = "its service is skipped";
		} else if (m.services.every((s) => s.mode === "dump" && s.running)) {
			// The dump holds the data; copying a live database's files adds nothing usable.
			included = false;
			reason = "covered by the database dump";
		}
		return {
			key: m.key,
			kind: m.kind,
			source: m.source,
			volume: m.volume,
			services: m.services.map((s) => s.name),
			inside_stack: m.kind === "bind" && (m.source === dir || m.source.startsWith(`${dir}/`)),
			included,
			reason,
		};
	});

	return {
		stack: { id: stack.id, name: stack.name },
		dir,
		project: cfg.name,
		services: services.map(({ volumes, ...s }) => s),
		mounts: mountList,
	};
};

// --- helpers ------------------------------------------------------------------

/** CompHost's own image: has tar, sqlite3 and sh, so helpers need no other pulls. */
const helperImage = () => orchestrator.selfImage();

// Tar a mounted directory (or single file) to stdout. SQLite databases found
// inside are copied with SQLite's online backup — a consistent copy while the
// app keeps writing — into .comphost-sqlite/, and the live files are left out.
// tar's "file changed as we read it" (exit 1) is expected for live data.
const TAR_SCRIPT = `
set -u
if [ -f /v ]; then tar -c -f - -C / v; rc=$?; [ "$rc" -le 1 ] && exit 0 || exit "$rc"; fi
cd /v || exit 1
mkdir -p /tmp/out/.comphost-sqlite
: > /tmp/ex
find . -type f -size +99c 2>/dev/null | while IFS= read -r f; do
	# A quote would end sqlite3's file argument early: such files go in as they are.
	case "$f" in *"'"*) continue ;; esac
	if [ "$(head -c 15 "$f" 2>/dev/null)" = "SQLite format 3" ]; then
		mkdir -p "/tmp/out/.comphost-sqlite/$(dirname "$f")"
		if sqlite3 "$f" ".timeout 20000" ".backup '/tmp/out/.comphost-sqlite/$f'" >&2; then
			printf '%s\\n%s\\n%s\\n%s\\n' "$f" "$f-wal" "$f-shm" "$f-journal" >> /tmp/ex
		fi
	fi
done
# The list holds file names, not patterns: a database called "data*.db" mustn't
# leave out every other data-something.db.
tar -c --numeric-owner --warning=no-file-changed --no-wildcards --anchored --exclude-from=/tmp/ex -f - . -C /tmp/out .comphost-sqlite
rc=$?
[ "$rc" -le 1 ] && exit 0 || exit "$rc"
`;

const tarCommand = (source) => [
	"docker",
	"run",
	"--rm",
	"--network",
	"none",
	"-v",
	`${source}:/v`,
	"--entrypoint",
	"sh",
	helperImage(),
	"-c",
	TAR_SCRIPT,
];

const composeIn = (dir, ...args) =>
	orchestrator.run(orchestrator.getComposeOptions(dir, orchestrator.getStacksDir(), ...args), { cwd: dir });

const execIn = (containerId, script) => orchestrator.run(["exec", containerId, "sh", "-c", script]);

/** restic takes --time without a zone, in the container's local time. */
const resticTime = (d = new Date()) => {
	const pad = (n) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

/** Database timestamps are local-time strings ("YYYY-MM-DD HH:MM:SS"). */
const localDate = (v) => (v instanceof Date ? v : new Date(typeof v === "string" ? v.replace(" ", "T") : v));

const safeName = (s) => s.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");

/** Full host settings, so a restore can recreate what the stack was published as. */
const exposuresOf = async (stackId) => {
	const hosts = await proxyHostModel
		.query()
		.where("is_deleted", 0)
		.andWhere("stack_id", stackId)
		.withGraphFetched("access_list");
	const streams = await streamModel.query().where("is_deleted", 0).andWhere("stack_id", stackId);
	const pick = (h, keys) => Object.fromEntries(keys.map((k) => [k, h[k]]));
	return {
		proxy_hosts: hosts.map((h) => ({
			...pick(h, [
				"domain_names",
				"forward_scheme",
				"forward_host",
				"forward_port",
				"ssl_forced",
				"caching_enabled",
				"block_exploits",
				"allow_websocket_upgrade",
				"http2_support",
				"hsts_enabled",
				"hsts_subdomains",
				"advanced_config",
				"locations",
				"enabled",
				"meta",
			]),
			had_certificate: !!h.certificate_id,
			access_list: h.access_list?.name || null,
		})),
		streams: streams.map((s) =>
			pick(s, [
				"incoming_port",
				"forwarding_host",
				"forwarding_port",
				"tcp_forwarding",
				"udp_forwarding",
				"enabled",
				"meta",
			]),
		),
	};
};

// --- runs -----------------------------------------------------------------------

const notifyFailure = async (stack, target, error) => {
	try {
		const owner = await userModel.query().where("id", stack.owner_user_id).andWhere("is_deleted", 0).first();
		if (!owner?.email) return;
		const { default: internalSmtpRelay } = await import("./smtp-relay.js");
		await internalSmtpRelay.sendSystemMail(
			owner.email,
			`Backup of ${stack.name} failed`,
			`The backup of stack "${stack.name}" to "${target.name}" failed:\n\n${error}\n\nSee the stack's Backups section in CompHost.`,
		);
	} catch (err) {
		logger.warn(`Couldn't send the backup failure notice for ${stack.name}: ${err.message}`);
	}
};

/** For webhooks. Copies to a paired server (standby, move) have no target of their own: not a backup. */
const reportBackup = (stack, target, error) => {
	if (!target.id) return;
	report(error ? "stack.backup-failed" : "stack.backup-succeeded", {
		stack,
		message: `Backup of ${stack.name} to ${target.name} ${error ? `failed: ${error}` : "succeeded"}`,
		data: { target: target.name, ...(error ? { error } : {}) },
	});
};

/**
 * Back up one stack to one target.
 * @param   {Object}   stack
 * @param   {Object}   target    backup_target row (with config)
 * @param   {Object}   [o]
 * @param   {Object}   [o.policy]
 * @param   {Function} [o.onProgress]
 * @param   {boolean}  [o.stopAll]  stop every service for the copy (a move's final run)
 * @param   {boolean}  [o.keepStopped] don't start the stopped services again afterwards
 * @returns {Promise<Object>} the backup_run row
 */
const runBackup = async (stack, target, o = {}) => {
	const progress = (msg) => o.onProgress?.(msg);
	if (isBusy(stack.id)) {
		throw new errs.ValidationError(`${stack.name} is busy with another operation; try again shortly`);
	}
	markBusy(stack.id);
	const time = resticTime();
	// Tagged with this server's stable identity, not the container's hostname.
	const host = (await internalInstance.get()).host;
	const run = await backupRunModel.query().insertAndFetch({
		policy_id: o.policy?.id || 0,
		stack_id: stack.id,
		target_id: target.id,
		kind: "backup",
		status: "running",
		run_time: time,
	});
	const log = [];
	const note = (msg) => {
		log.push(msg);
		progress(msg);
	};
	const tags = [`stack:${stack.name}`];
	const stopped = [];
	const parts = [];
	let bytes = 0;
	let plan;
	try {
		note(`Preparing ${target.name} …`);
		await restic.init(target);
		await restic.unlock(target);
		plan = await planFor(stack, o.policy);
		if (o.stopAll) {
			for (const s of plan.services) if (s.mode !== "skip") s.mode = s.mode === "dump" ? "dump" : "stop";
		}

		for (const s of plan.services.filter((x) => x.pre && x.running)) {
			note(`Running ${s.name}'s pre-backup hook`);
			const r = await execIn(s.container_id, s.pre);
			if (r.exitCode !== 0)
				throw new Error(`${s.name}'s pre-backup hook failed: ${(r.stderr || r.stdout).trim()}`);
		}

		// Databases first, while they run.
		for (const s of plan.services.filter((x) => x.mode === "dump")) {
			const dump = DUMPS[s.engine];
			if (!s.running || !dump) {
				note(`${s.name} isn't running; copying its files instead of a dump`);
				for (const m of plan.mounts.filter((mm) => mm.services.includes(s.name))) {
					if (!m.reason.startsWith("excluded")) {
						m.included = true;
						m.reason = "database not running: files copied";
					}
				}
				continue;
			}
			note(`Dumping ${s.name} (${s.engine})`);
			const filename = `db-${safeName(s.name)}.${dump.file.split(".").pop()}`;
			const sum = await restic.backupCommand(
				target,
				["docker", "exec", s.container_id, "sh", "-c", dump.cmd],
				filename,
				{
					tags: [...tags, `part:db:${s.name}`],
					time,
					host,
				},
			);
			bytes += sum?.data_added || 0;
			parts.push({
				part: `db:${s.name}`,
				kind: "db",
				service: s.name,
				engine: s.engine,
				filename,
				snapshot: sum?.snapshot_id,
			});
		}

		for (const s of plan.services.filter((x) => x.engine === "redis" && x.running && x.mode !== "skip")) {
			await execIn(s.container_id, "redis-cli SAVE >/dev/null 2>&1 || true");
		}

		// Services that need a stopped copy.
		for (const s of plan.services.filter((x) => x.mode === "stop" && x.running)) {
			note(`Stopping ${s.name} for a consistent copy`);
			await composeIn(plan.dir, "stop", s.name);
			stopped.push(s.name);
		}

		const insideBinds = [];
		for (const m of plan.mounts.filter((x) => x.included)) {
			note(`Copying ${m.kind === "volume" ? "volume" : "folder"} ${m.source}`);
			const filename = `${m.kind}-${safeName(m.source)}.tar`;
			const sum = await restic.backupCommand(target, tarCommand(m.source), filename, {
				tags: [...tags, `part:${m.kind}:${m.source}`],
				time,
				host,
			});
			bytes += sum?.data_added || 0;
			parts.push({
				part: `${m.kind}:${m.source}`,
				kind: m.kind,
				source: m.source,
				filename,
				snapshot: sum?.snapshot_id,
			});
			if (m.inside_stack) insideBinds.push(m.source);
		}

		// The stack directory; bind folders inside it travel as their own parts.
		note("Copying the stack's files");
		const excludes = plan.mounts.filter((m) => m.inside_stack).map((m) => m.source);
		const stackSum = await restic.backupPath(target, plan.dir, {
			tags: [...tags, "part:stack"],
			time,
			host,
			excludes,
		});
		bytes += stackSum?.data_added || 0;
		parts.push({ part: "stack", kind: "stack", path: plan.dir, snapshot: stackSum?.snapshot_id });

		const manifest = {
			format: 1,
			comphost: pjson.version,
			created: new Date().toISOString(),
			host,
			run_time: time,
			stack: {
				name: stack.name,
				compose_file_name: stack.compose_file_name,
				compose_dir: stack.compose_dir || "",
				dir: plan.dir,
				project: plan.project,
				ignore_services: stack.meta?.ignore_services || [],
				telemetry: stack.telemetry,
			},
			services: plan.services.map(({ container_id, ...s }) => s),
			mounts: plan.mounts,
			parts,
			exposures: await exposuresOf(stack.id),
		};
		await restic.backupText(target, JSON.stringify(manifest, null, 2), "manifest.json", {
			tags: [...tags, "part:manifest"],
			time,
			host,
		});
		note("Saved");
	} catch (err) {
		note(`Failed: ${err.message}`);
		await backupRunModel.query().patchAndFetchById(run.id, {
			status: "failed",
			error: err.message,
			finished_on: now(),
			log: log.join("\n"),
			bytes_added: bytes,
		});
		if (o.policy) {
			await policyModel.query().patchAndFetchById(o.policy.id, { last_run: now(), last_status: "failed" });
			if (o.policy.notify) await notifyFailure(stack, target, err.message);
		}
		reportBackup(stack, target, err.message);
		throw err;
	} finally {
		// A move's final run leaves them down: nothing may change after the copy.
		for (const name of o.keepStopped ? [] : stopped) {
			note(`Starting ${name} again`);
			await composeIn(plan.dir, "start", name).catch((e) => note(`Couldn't start ${name}: ${e.message}`));
		}
		for (const s of (plan?.services || []).filter((x) => x.post && x.running)) {
			await execIn(s.container_id, s.post).catch(() => null);
		}
		clearBusy(stack.id);
	}

	// Retention is best-effort: a failed forget doesn't fail a good backup.
	try {
		const me = await internalInstance.get();
		await restic.forget(target, tags, o.policy || DEFAULT_KEEP, [me.host, ...me.legacyHosts]);
	} catch (err) {
		note(`Retention: ${err.message}`);
	}
	const done = await backupRunModel
		.query()
		.patchAndFetchById(run.id, { status: "ok", finished_on: now(), bytes_added: bytes, log: log.join("\n") });
	if (o.policy) {
		await policyModel.query().patchAndFetchById(o.policy.id, { last_run: now(), last_status: "ok" });
	}
	reportBackup(stack, target);
	return done;
};

/** Group a stack's snapshots into runs (same time), newest first. */
const groupRuns = (snapshots) => {
	const runs = new Map();
	for (const s of snapshots) {
		const part =
			(s.tags || [])
				.find((t) => t.startsWith("part:"))
				?.slice(5)
				.replace(/%2C/g, ",") || "?";
		// restic reports the time with the server's offset; keep the wall-clock
		// part, which is how every other CompHost timestamp is shown.
		const key = s.time.slice(0, 19).replace("T", " ");
		const r = runs.get(key) || { time: key, host: s.hostname || null, parts: [] };
		r.parts.push({
			part,
			id: s.id,
			short_id: s.short_id,
			paths: s.paths,
			bytes: s.summary?.total_bytes_processed ?? null,
		});
		runs.set(key, r);
	}
	return [...runs.values()].sort((a, b) => b.time.localeCompare(a.time));
};

const targetRaw = async (id) => {
	const t = await backupTargetModel.query().where("is_deleted", 0).andWhere("id", id).first();
	if (!t) throw new errs.ItemNotFoundError(id);
	return t;
};

/**
 * A policy with its modes and mounts as lists of [name, value] too. Services
 * and volumes are named by the user, and a client that rewrites object keys
 * (the admin UI makes them camelCase) would change those names.
 */
const withLists = (policy) => ({
	...policy,
	mode_list: Object.entries(policy.modes || {}),
	mount_list: Object.entries(policy.mounts || {}),
});

const internalSnapshot = {
	planFor,
	runBackup,
	groupRuns,
	targetRaw,
	resticTime,
	notifyFailure,
	reportBackup,
	helperImage,

	/** What a backup of this stack would contain (viewer). */
	plan: async (access, stackId, targetId) => {
		const stack = await internalStackAccess.require(access, stackId, "viewer");
		const policy = targetId
			? await policyModel.query().where("stack_id", stack.id).andWhere("target_id", targetId).first()
			: null;
		return planFor(stack, policy);
	},

	policies: async (access, stackId) => {
		const stack = await internalStackAccess.require(access, stackId, "viewer");
		return (await policyModel.live().where("stack_id", stack.id)).map(withLists);
	},

	/** Create or update the policy for this stack and target (editor). */
	savePolicy: async (access, stackId, data) => {
		const stack = await internalStackAccess.require(access, stackId, "editor");
		await targetRaw(data.target_id);
		if (data.schedule_cron) {
			const { Cron } = await import("croner");
			try {
				new Cron(data.schedule_cron);
			} catch (err) {
				throw new errs.ValidationError(`Schedule isn't a valid cron expression: ${err.message}`);
			}
		}
		const modes = data.mode_list ? Object.fromEntries(data.mode_list) : data.modes || {};
		const mounts = data.mount_list ? Object.fromEntries(data.mount_list) : data.mounts || {};
		for (const [svc, mode] of Object.entries(modes)) {
			if (!MODES.includes(mode)) throw new errs.ValidationError(`Unknown backup mode "${mode}" for ${svc}`);
		}
		const row = {
			stack_id: stack.id,
			target_id: data.target_id,
			enabled: data.enabled !== false,
			schedule_cron: data.schedule_cron || "",
			keep_last: data.keep_last ?? DEFAULT_KEEP.keep_last,
			keep_daily: data.keep_daily ?? DEFAULT_KEEP.keep_daily,
			keep_weekly: data.keep_weekly ?? DEFAULT_KEEP.keep_weekly,
			keep_monthly: data.keep_monthly ?? DEFAULT_KEEP.keep_monthly,
			modes,
			mounts,
			notify: data.notify !== false,
			test_restore: !!data.test_restore,
		};
		const existing = await policyModel
			.query()
			.where("stack_id", stack.id)
			.andWhere("target_id", data.target_id)
			.first();
		const saved = existing
			? await policyModel.query().patchAndFetchById(existing.id, row)
			: await policyModel.query().insertAndFetch(row);
		await internalAuditLog.add(access, {
			action: "updated",
			object_type: "stack",
			object_id: stack.id,
			meta: { name: stack.name, backup_policy: true, target_id: data.target_id },
		});
		return withLists(saved);
	},

	deletePolicy: async (access, stackId, policyId) => {
		const stack = await internalStackAccess.require(access, stackId, "editor");
		await policyModel.query().delete().where("id", policyId).andWhere("stack_id", stack.id);
		return true;
	},

	runs: async (access, stackId) => {
		const stack = await internalStackAccess.require(access, stackId, "viewer");
		return backupRunModel.query().where("stack_id", stack.id).orderBy("id", "desc").limit(30);
	},

	/** The stack's runs in one target's repository (viewer). */
	snapshots: async (access, stackId, targetId) => {
		const stack = await internalStackAccess.require(access, stackId, "viewer");
		const target = await targetRaw(targetId);
		if (!(await restic.exists(target))) return [];
		await restic.unlock(target);
		return groupRuns(await restic.snapshots(target, [`stack:${stack.name}`]));
	},

	/** Back up now (operator). */
	backupNow: async (access, stackId, targetId, onProgress) => {
		const stack = await internalStackAccess.require(access, stackId, "operator");
		const target = await targetRaw(targetId);
		const policy = await policyModel.query().where("stack_id", stack.id).andWhere("target_id", target.id).first();
		const run = await runBackup(stack, target, { policy, onProgress });
		await internalAuditLog.add(access, {
			action: "backed-up",
			object_type: "stack",
			object_id: stack.id,
			meta: { name: stack.name, target: target.name, bytes_added: run.bytes_added },
		});
		return run;
	},

	/** Latest outcome per stack, for badges: { stackId: "ok" | "failed" }. */
	statusByStack: async () => {
		const rows = await policyModel.query().where("enabled", 1);
		const out = {};
		for (const r of rows) {
			if (r.last_status === "failed") out[r.stack_id] = "failed";
			else if (!out[r.stack_id] && r.last_status) out[r.stack_id] = r.last_status;
		}
		return out;
	},

	/**
	 * Policies whose schedule is due: the next scheduled time after their last
	 * run (or, never run, after they were created) has passed.
	 */
	duePolicies: async () => {
		const { Cron } = await import("croner");
		const rows = await policyModel.live().where("enabled", 1).andWhereNot("schedule_cron", "");
		const nowMs = Date.now();
		return rows.filter((p) => {
			try {
				const next = new Cron(p.schedule_cron).nextRun(localDate(p.last_run || p.created_on));
				return !!next && next.getTime() <= nowMs;
			} catch {
				return false;
			}
		});
	},

	/** Weekly repository upkeep: prune unreferenced data and sample-check integrity. */
	maintain: async (target) => {
		await restic.prune(target);
		return restic.check(target, "5%");
	},

	/** Stack rows that still exist, by id. */
	stackRow: (id) => stackModel.query().where("is_deleted", 0).andWhere("id", id).first(),

	/** True if this stack is a directory we can read (used before backing up). */
	readable: (stack) => fs.existsSync(path.join(internalStack.pathOf(stack), stack.compose_file_name)),
};

export default internalSnapshot;
