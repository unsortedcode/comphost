// Restoring stack snapshots (see internal/snapshot.js for what a run holds).
//
//   in place   the stack is put back to the run: a safety backup first, then
//              its folder, volumes, bind mounts and databases are replaced
//   as new     the run becomes a new stack under another name — to test a
//              restore, fetch old data, or bring a stack from another machine
//   one part   a single volume, folder or database, in place
//
// Databases are restored into a freshly initialised container: its data volume
// is recreated empty, the service started on its own, and the dump loaded once
// it accepts TCP connections (the images' first-start setup runs a temporary,
// socket-only server, which this waits out).
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { clearBusy, isBusy, markBusy } from "../lib/compose/busy.js";
import { composeStackNameRegex } from "../lib/compose/constants.js";
import orchestrator from "../lib/compose/orchestrator.js";
import errs from "../lib/error.js";
import { isAdminAccess } from "../lib/nginx-input.js";
import restic, { checkSnapshotPath } from "../lib/restic.js";
import { global as logger } from "../logger.js";
import backupRunModel from "../models/backup_run.js";
import now from "../models/now_helper.js";
import proxyHostModel from "../models/proxy_host.js";
import stackModel from "../models/stack.js";
import streamModel from "../models/stream.js";
import internalAuditLog from "./audit-log.js";
import internalComposePolicy from "./compose-policy.js";
import internalInstance from "./instance.js";
import internalSnapshot from "./snapshot.js";
import internalStack from "./stack.js";
import internalStackAccess from "./stack-access.js";

const READY_TIMEOUT_MS = 180 * 1000;

// Unpack a volume tar (from snapshot.js) into /v, then put SQLite copies back
// where the live files were. A single-file bind (tar member "v") is written over
// the mounted file in place.
const UNTAR_SCRIPT = `
set -eu
if [ -f /v ]; then tar -xO -f - > /v; exit 0; fi
cd /v
find . -mindepth 1 -delete
tar -x --numeric-owner -f -
if [ -d .comphost-sqlite ]; then
	(cd .comphost-sqlite && find . -type f) | while IFS= read -r f; do
		mkdir -p "/v/$(dirname "$f")"
		rm -f "/v/$f-wal" "/v/$f-shm" "/v/$f-journal"
		mv -f "/v/.comphost-sqlite/$f" "/v/$f"
	done
	rm -rf /v/.comphost-sqlite
fi
`;

/** Loading a dump: sh -c inside the database container, dump on stdin. */
const LOADERS = {
	// biome-ignore lint/suspicious/noTemplateCurlyInString: shell variables, expanded inside the container
	postgres: 'psql -q -v ON_ERROR_STOP=0 -U "${POSTGRES_USER:-postgres}" -d postgres >/dev/null',
	// biome-ignore lint/suspicious/noTemplateCurlyInString: shell variables, expanded inside the container
	mysql: 'C=$(command -v mariadb || command -v mysql); P="${MARIADB_ROOT_PASSWORD:-${MYSQL_ROOT_PASSWORD:-}}"; exec "$C" -uroot ${P:+-p"$P"}',
	// biome-ignore lint/suspicious/noTemplateCurlyInString: shell variables, expanded inside the container
	mongo: 'exec mongorestore --archive --drop --quiet ${MONGO_INITDB_ROOT_USERNAME:+--username "$MONGO_INITDB_ROOT_USERNAME" --password "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin}',
};

/** Ready = answering over TCP, which the images' setup-time server doesn't. */
const READY = {
	// biome-ignore lint/suspicious/noTemplateCurlyInString: shell variables, expanded inside the container
	postgres: 'pg_isready -q -h 127.0.0.1 -U "${POSTGRES_USER:-postgres}"',
	// biome-ignore lint/suspicious/noTemplateCurlyInString: shell variables, expanded inside the container
	mysql: 'A=$(command -v mariadb-admin || command -v mysqladmin); P="${MARIADB_ROOT_PASSWORD:-${MYSQL_ROOT_PASSWORD:-}}"; "$A" ping -h 127.0.0.1 -uroot ${P:+-p"$P"} --silent',
	mongo: '(command -v mongosh >/dev/null && mongosh --quiet --host 127.0.0.1 --eval "db.runCommand({ping:1}).ok" | grep -q 1) || mongo --quiet --host 127.0.0.1 --eval "db.runCommand({ping:1}).ok" | grep -q 1',
};

const composeIn = (dir, ...args) =>
	orchestrator.run(orchestrator.getComposeOptions(dir, orchestrator.getStacksDir(), ...args), { cwd: dir });

const mustCompose = async (dir, what, ...args) => {
	const res = await composeIn(dir, ...args);
	if (res.exitCode !== 0) {
		throw new errs.ValidationError(`${what}: ${(res.stderr || res.stdout).trim().split(/\r?\n/).pop()}`);
	}
	return res;
};

/**
 * Pipe a file out of a snapshot into a command's stdin.
 * @param {Object}   target
 * @param {string}   snapshotId
 * @param {string}   file      path inside the snapshot, e.g. "/db-pg.sql"
 * @param {string[]} command   argv receiving the stream
 */
const pipeInto = (target, snapshotId, file, command) =>
	new Promise((resolve, reject) => {
		const child = spawn(command[0], command.slice(1), { env: { ...process.env, UV_USE_IO_URING: "0" } });
		let stderr = "";
		child.stderr.on("data", (d) => {
			stderr += d.toString();
			if (stderr.length > 32 * 1024) stderr = stderr.slice(-16 * 1024);
		});
		// The receiving end may exit early (and report why); don't crash on EPIPE.
		child.stdin.on("error", () => null);
		let dumpError = null;
		const closed = new Promise((res) => child.on("close", res));
		restic
			.dumpTo(target, snapshotId, file, child.stdin)
			.catch((err) => {
				dumpError = err;
				child.stdin.destroy();
			})
			.finally(async () => {
				const code = await closed;
				if (dumpError) reject(dumpError);
				else if (code !== 0) {
					const why = stderr.trim().split(/\r?\n/).slice(-3).join(" ");
					reject(new Error(`exit ${code}${why ? `: ${why}` : ""}`));
				} else resolve();
			});
		child.on("error", reject);
	});

const untarCommand = (source) => [
	"docker",
	"run",
	"--rm",
	"-i",
	"--network",
	"none",
	"-v",
	`${source}:/v`,
	"--entrypoint",
	"sh",
	internalSnapshot.helperImage(),
	"-c",
	UNTAR_SCRIPT,
];

/**
 * Whether a host folder exists with something in it. Checked through a helper
 * container: the paths are the Docker host's, not this container's. A bind
 * --mount fails for a missing path instead of creating it.
 */
const hostDirHasData = async (source) => {
	const r = await orchestrator.run([
		"run",
		"--rm",
		"--network",
		"none",
		"--mount",
		`type=bind,source=${source},target=/v,readonly`,
		"--entrypoint",
		"sh",
		internalSnapshot.helperImage(),
		"-c",
		"[ -d /v ] && ls -A /v | head -1",
	]);
	return r.exitCode === 0 && r.stdout.trim() !== "";
};

/** Empty a host folder (a database's bind-mounted data, before loading a dump). */
const emptyHostDir = (source) =>
	orchestrator.run([
		"run",
		"--rm",
		"--network",
		"none",
		"-v",
		`${source}:/v`,
		"--entrypoint",
		"sh",
		internalSnapshot.helperImage(),
		"-c",
		"find /v -mindepth 1 -delete",
	]);

const insideDir = (dir, p) => p === dir || p.startsWith(`${dir}/`);

const containerOf = async (dir, service) => orchestrator.getServiceContainerId(dir, service);

const waitReady = async (containerId, engine, note) => {
	const deadline = Date.now() + READY_TIMEOUT_MS;
	let stable = 0;
	while (Date.now() < deadline) {
		const r = await orchestrator.run(["exec", containerId, "sh", "-c", READY[engine]]);
		stable = r.exitCode === 0 ? stable + 1 : 0;
		// Two answers in a row: past the image's setup-time restart.
		if (stable >= 2) return;
		await new Promise((res) => setTimeout(res, 3000));
	}
	note("The database didn't report ready in time; loading anyway");
};

/** The parts of one run, and its manifest. */
const loadRun = async (target, stackName, runTime, { ownOnly = false } = {}) => {
	const snaps = await restic.snapshots(target, [`stack:${stackName}`]);
	const run = internalSnapshot.groupRuns(snaps).find((r) => r.time === runTime);
	if (!run) throw new errs.ItemNotFoundError(`${stackName} @ ${runTime}`);
	// A run another server wrote into a shared repository brings that server's
	// compose file: it can become a new stack here, never replace one in place.
	if (ownOnly && !(await internalInstance.isOwnHost(run.host))) {
		throw new errs.ValidationError(
			`That backup was made by another server (${run.host}); restore it as a new stack instead`,
		);
	}
	const manifestPart = run.parts.find((p) => p.part === "manifest");
	if (!manifestPart) throw new errs.ValidationError("That backup has no manifest; it's incomplete");
	const chunks = [];
	await restic.dump(target, manifestPart.id, "/manifest.json", (c) => chunks.push(c));
	let manifest;
	try {
		manifest = JSON.parse(Buffer.concat(chunks).toString());
	} catch {
		throw new errs.ValidationError("That backup's manifest can't be read");
	}
	if (!manifest || typeof manifest !== "object" || typeof manifest.stack !== "object" || !manifest.stack) {
		throw new errs.ValidationError("That backup's manifest isn't one CompHost wrote");
	}
	manifest.mounts = Array.isArray(manifest.mounts) ? manifest.mounts.filter((m) => m && typeof m === "object") : [];
	manifest.services = Array.isArray(manifest.services)
		? manifest.services.filter((x) => x && typeof x === "object" && typeof x.name === "string")
		: [];
	const byPart = new Map(run.parts.map((p) => [p.part, p]));
	return { run, manifest, byPart };
};

/** compose volume key for a manifest mount (older runs didn't store it). */
const volumeKeyOf = (manifest, mount) => {
	if (typeof mount.volume === "string" && mount.volume) return mount.volume;
	const prefix = `${manifest.stack?.project || ""}_`;
	return mount.source.startsWith(prefix) ? mount.source.slice(prefix.length) : mount.source;
};

/** The folder the stack part holds: its snapshot path, checked. */
const stackPartOf = (byPart) => {
	const part = byPart.get("stack");
	if (!part) throw new errs.ValidationError("That backup has no copy of the stack's folder");
	return { part, oldDir: checkSnapshotPath(part.paths?.[0]) };
};

/**
 * Restore the stack folder from its part into `dir`. restic restores the
 * absolute path it backed up, so it goes through a scratch folder first. The
 * folder is found by the snapshot's own path (not the manifest's say-so), and
 * links pointing out of it aren't copied.
 * @returns {Promise<string>} the folder's path on the server that made the run
 */
const restoreStackDir = async (target, manifest, byPart, dir, { replace } = {}) => {
	const { part, oldDir } = stackPartOf(byPart);
	const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "comphost-restore-"));
	try {
		await restic.restore(target, part.id, scratch);
		const restored = path.join(scratch, oldDir);
		if (!insideDir(scratch, restored) || !fs.existsSync(restored)) {
			throw new errs.ValidationError("The stack folder is missing from the backup");
		}
		fs.mkdirSync(dir, { recursive: true });
		if (replace) {
			// Files added since the run go too — except folders mounted into the
			// stack, which travel as their own parts (or were left out on purpose).
			const keep = manifest.mounts
				.filter((m) => m.kind === "bind" && typeof m.source === "string" && insideDir(oldDir, m.source))
				.map((m) => path.relative(oldDir, m.source).split(path.sep)[0])
				.filter(Boolean);
			for (const entry of fs.readdirSync(dir)) {
				if (!keep.includes(entry)) fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
			}
		}
		fs.cpSync(restored, dir, {
			recursive: true,
			force: true,
			filter: (src) => {
				const st = fs.lstatSync(src);
				if (!st.isSymbolicLink()) return true;
				return insideDir(restored, path.resolve(path.dirname(src), fs.readlinkSync(src)));
			},
		});
		// The folder and its .env stay closed to other accounts on the host, as
		// new stacks' are, whatever modes the backup recorded.
		for (const p of [dir, path.join(dir, ".env")]) {
			if (fs.existsSync(p)) fs.chmodSync(p, fs.statSync(p).mode & 0o7770);
		}
		return oldDir;
	} finally {
		fs.rmSync(scratch, { recursive: true, force: true });
	}
};

/**
 * Put volumes, folders and databases back into a stack whose folder is in place
 * and whose containers are created (not running).
 * @param {Object}   o
 * @param {Object}   o.target, o.manifest, o.byPart
 * @param {string}   o.dir        the stack folder on this machine
 * @param {Object}   o.cfg        `compose config` of that folder
 * @param {Set}      [o.only]     restore just these parts
 * @param {Function} o.note
 */
const restoreData = async ({ target, manifest, byPart, dir, cfg, only, note, mode = "inPlace", oldDir }) => {
	const want = (part) => !only || only.has(part);
	// Destinations come from the compose file in place now — never from the
	// backup's manifest, which whoever writes to the repository controls.
	const binds = new Set();
	for (const svc of Object.values(cfg.services || {})) {
		for (const v of svc.volumes || []) {
			if (v.type === "bind" && v.source) binds.add(path.normalize(v.source));
		}
	}
	const reserved = new Set(
		[
			"/",
			"/bin",
			"/boot",
			"/data",
			"/dev",
			"/etc",
			"/home",
			"/lib",
			"/lib64",
			"/opt",
			"/proc",
			"/root",
			"/run",
			"/sbin",
			"/srv",
			"/sys",
			"/tmp",
			"/usr",
			"/var",
			orchestrator.getStacksDir(),
		].map((p) => path.normalize(p)),
	);

	for (const m of manifest.mounts) {
		const part = byPart.get(m.key);
		if (!part || !want(m.key)) continue;
		if (!["volume", "bind"].includes(m.kind) || typeof m.source !== "string" || m.key !== `${m.kind}:${m.source}`) {
			note(`Skipped ${String(m.key).slice(0, 80)}: not an entry CompHost wrote`);
			continue;
		}
		let destination;
		if (m.kind === "volume") {
			const vol = cfg.volumes?.[volumeKeyOf(manifest, m)];
			if (!vol?.name || vol.external) {
				note(`Volume ${m.source} isn't in the compose file any more; skipped`);
				continue;
			}
			if (mode === "asNew" && !vol.name.startsWith(`${cfg.name}_`)) {
				note(`Volume ${vol.name} has a fixed name the original stack shares; skipped`);
				continue;
			}
			destination = vol.name;
		} else {
			let source;
			try {
				source = checkSnapshotPath(m.source);
			} catch {
				note("Skipped a folder with an invalid path");
				continue;
			}
			destination = oldDir && insideDir(oldDir, source) ? path.join(dir, path.relative(oldDir, source)) : source;
			if (!binds.has(path.normalize(destination))) {
				note(`Folder ${destination} isn't mounted by the compose file; skipped`);
				continue;
			}
			if (reserved.has(path.normalize(destination))) {
				note(`Folder ${destination} is a system folder; skipped`);
				continue;
			}
			if (insideDir(dir, destination)) {
				fs.mkdirSync(destination, { recursive: true });
			} else if (mode === "asNew" && (await hostDirHasData(destination))) {
				note(`Folder ${destination} is shared with the original stack and has data; left as it is`);
				continue;
			}
		}
		note(`Restoring ${m.kind === "volume" ? "volume" : "folder"} ${destination}`);
		await pipeInto(target, part.id, checkSnapshotPath(part.paths?.[0]), untarCommand(destination));
	}

	for (const s of manifest.services || []) {
		const part = byPart.get(`db:${s.name}`);
		if (!part || !want(`db:${s.name}`) || !LOADERS[s.engine]) continue;
		if (!cfg.services?.[s.name]) {
			note(`Service ${s.name} isn't in the compose file any more; its database was skipped`);
			continue;
		}
		note(`Starting ${s.name} with an empty database`);
		// A dumped service's data volumes weren't backed up: start from fresh ones.
		await composeIn(dir, "rm", "-sf", s.name);
		for (const v of cfg.services[s.name].volumes || []) {
			if (v.type === "volume" && cfg.volumes?.[v.source]?.name && !cfg.volumes[v.source].external) {
				await orchestrator.run(["volume", "rm", "-f", cfg.volumes[v.source].name]);
			} else if (v.type === "bind" && !v.read_only) {
				await emptyHostDir(v.source);
			}
		}
		await mustCompose(dir, `Starting ${s.name}`, "up", "-d", "--no-deps", s.name);
		const cid = await containerOf(dir, s.name);
		if (!cid) throw new errs.ValidationError(`${s.name} didn't start`);
		await waitReady(cid, s.engine, note);
		note(`Loading ${s.name}'s database`);
		await pipeInto(target, part.id, checkSnapshotPath(part.paths?.[0]), [
			"docker",
			"exec",
			"-i",
			cid,
			"sh",
			"-c",
			LOADERS[s.engine],
		]);
	}
};

/** Clashes that stop a run from becoming a second stack on this machine. */
const clashesFor = async (cfg, dir, originalProject) => {
	const problems = [];
	if (cfg.name === originalProject) {
		const same = await orchestrator.run(["ps", "-aq", "--filter", `label=com.docker.compose.project=${cfg.name}`]);
		if (same.stdout.trim()) problems.push(`the compose file fixes the project name "${cfg.name}", which is in use`);
	}
	// Folders outside the stack would be shared with whatever uses them now.
	const outside = new Set();
	for (const svc of Object.values(cfg.services || {})) {
		for (const v of svc.volumes || []) {
			if (v.type === "bind" && !v.read_only && !insideDir(dir, v.source)) outside.add(v.source);
		}
	}
	for (const source of outside) {
		if (await hostDirHasData(source)) problems.push(`${source} already has data here`);
	}
	for (const [name, svc] of Object.entries(cfg.services || {})) {
		if (svc.container_name) problems.push(`service ${name} has a fixed container_name (${svc.container_name})`);
	}
	for (const [key, v] of Object.entries(cfg.volumes || {})) {
		if (v.external) problems.push(`volume ${key} is external (${v.name})`);
		// A fixed `name:` is the same volume for both stacks: restoring would
		// overwrite the original's data.
		else if (v.name && !v.name.startsWith(`${cfg.name}_`)) {
			problems.push(`volume ${key} has a fixed name (${v.name}) the original stack also uses`);
		}
	}
	const published = Object.entries(cfg.services || {}).flatMap(([name, svc]) =>
		(svc.ports || [])
			.filter((p) => p.published)
			.map((p) => ({ name, port: String(p.published), proto: p.protocol || "tcp" })),
	);
	if (published.length) {
		const ps = await orchestrator.run(["ps", "--format", "{{.Ports}}"]);
		const inUse = ps.stdout;
		for (const p of published) {
			if (!/^[0-9]+$/.test(p.port) || !["tcp", "udp"].includes(p.proto)) continue;
			if (new RegExp(`:${p.port}->[0-9]+/${p.proto}`).test(inUse)) {
				problems.push(`service ${p.name} publishes port ${p.port}, which is in use`);
			}
		}
	}
	return problems;
};

const recordRun = (stackId, targetId, runTime, kind) =>
	backupRunModel
		.query()
		.insertAndFetch({ stack_id: stackId, target_id: targetId, kind, status: "running", run_time: runTime });

const finishRun = (run, status, log, error) =>
	backupRunModel
		.query()
		.patchAndFetchById(run.id, { status, finished_on: now(), log: log.join("\n"), error: error || null });

/** Recreate a run's domains and ports for a stack that now exists here. */
const recreateExposures = async (access, stack, manifest, note, options = {}) => {
	const warnings = [];
	for (const h of manifest.exposures?.proxy_hosts || []) {
		const service = h.meta?.comphost_service;
		if (!service) continue;
		const taken = [];
		for (const d of h.domain_names) {
			const used = await proxyHostModel
				.query()
				.where("is_deleted", 0)
				.whereRaw("domain_names LIKE ?", [`%"${d}"%`])
				.first();
			if (used) taken.push(d);
		}
		if (taken.length) {
			warnings.push(`${taken.join(", ")} already served here; not recreated`);
			continue;
		}
		note(`Publishing ${service} on ${h.domain_names.join(", ")}`);
		try {
			await internalStack.expose(access, {
				id: stack.id,
				service,
				port: h.forward_port,
				domain_names: h.domain_names,
				forward_scheme: h.forward_scheme,
				ssl_forced: h.ssl_forced,
				cloudflare: !!options.cloudflare,
				certificate: h.had_certificate ? "new" : undefined,
			});
		} catch (err) {
			warnings.push(`${h.domain_names.join(", ")}: ${err.message}`);
		}
	}
	for (const st of manifest.exposures?.streams || []) {
		const service = st.meta?.comphost_service;
		if (!service) continue;
		const used = await streamModel
			.query()
			.where("is_deleted", 0)
			.andWhere("incoming_port", st.incoming_port)
			.first();
		if (used) {
			warnings.push(`port ${st.incoming_port} already used here; not recreated`);
			continue;
		}
		note(`Publishing ${service} on port ${st.incoming_port}`);
		try {
			await internalStack.exposeStream(access, {
				id: stack.id,
				service,
				port: st.forwarding_port,
				incoming_port: st.incoming_port,
				tcp: !!st.tcp_forwarding,
				udp: !!st.udp_forwarding,
			});
		} catch (err) {
			warnings.push(`port ${st.incoming_port}: ${err.message}`);
		}
	}
	for (const w of warnings) note(`Note: ${w}`);
	return warnings;
};

/**
 * May the caller turn runs of `name` into a new stack? Admins: any run. Others:
 * only runs this server made of a stack here they can edit — not another user's
 * stack, and not one from another server sharing the repository.
 */
const mayRestoreAsNew = async (access, name, host) => {
	if (await isAdminAccess(access)) return true;
	if (!(await internalInstance.isOwnHost(host))) return false;
	const local = await stackModel.query().where("is_deleted", 0).andWhere("name", name).first();
	if (!local) return false;
	return internalStackAccess.require(access, local.id, "editor").then(
		() => true,
		() => false,
	);
};

const internalRestore = {
	/** A run's manifest, for the restore preview (viewer). */
	preview: async (access, stackId, targetId, runTime) => {
		const stack = await internalStackAccess.require(access, stackId, "viewer");
		const target = await internalSnapshot.targetRaw(targetId);
		const { manifest, run } = await loadRun(target, stack.name, runTime);
		return { manifest, parts: run.parts.map((p) => p.part) };
	},

	/**
	 * Put a stack back to a run, in place (editor). `parts` limits it to some
	 * volumes, folders or databases; otherwise everything is restored.
	 */
	inPlace: async (access, stackId, targetId, runTime, parts, onProgress) => {
		const stack = await internalStackAccess.require(access, stackId, "editor");
		const target = await internalSnapshot.targetRaw(targetId);
		if (isBusy(stack.id)) throw new errs.ValidationError(`${stack.name} is busy; try again shortly`);
		const log = [];
		const note = (m) => {
			log.push(m);
			onProgress?.(m);
		};
		const only = parts?.length ? new Set(parts) : null;
		const { manifest, byPart } = await loadRun(target, stack.name, runTime, { ownOnly: true });

		note("Taking a safety backup of the stack as it is now");
		await internalSnapshot.runBackup(stack, target, { onProgress: (m) => note(`  ${m}`) });

		const record = await recordRun(stack.id, target.id, runTime, "restore");
		const dir = internalStack.pathOf(stack);
		markBusy(stack.id);
		try {
			note("Stopping the stack");
			await mustCompose(dir, "Stopping the stack", "down");
			let oldDir = null;
			if (!only || only.has("stack")) {
				note("Restoring the stack's files");
				oldDir = await restoreStackDir(target, manifest, byPart, dir, { replace: true });
			} else if (byPart.has("stack")) {
				oldDir = stackPartOf(byPart).oldDir;
			}
			const cfg = await orchestrator.composeConfig(dir);
			if (!cfg) throw new errs.ValidationError("The compose file can't be read");
			// The files from the backup are what gets started: the policy applies.
			await internalComposePolicy.assertDeploy(access, stack, dir);
			await mustCompose(dir, "Creating the stack's containers", "create");
			await restoreData({ target, manifest, byPart, dir, cfg, only, note, mode: "inPlace", oldDir });
			note("Starting the stack");
			await mustCompose(dir, "Starting the stack", "up", "-d");
			await internalStack.reattachExposures(stack).catch(() => null);
			note("Restored");
			await finishRun(record, "ok", log);
		} catch (err) {
			note(`Failed: ${err.message}`);
			await finishRun(record, "failed", log, err.message);
			throw err;
		} finally {
			clearBusy(stack.id);
		}
		await internalAuditLog.add(access, {
			action: "restored",
			object_type: "stack",
			object_id: stack.id,
			meta: { name: stack.name, target: target.name, run: runTime, parts: parts || "all" },
		});
		return { ok: true };
	},

	/**
	 * Turn a run into a new stack called `name` (Stacks "manage" + quota). The
	 * run can belong to a stack on this machine or anywhere else that backed up
	 * to the same target.
	 */
	asNew: async (
		access,
		{ targetId, target: givenTarget, sourceStack, runTime, name, exposures, cloudflare, ownerUserId, meta },
		onProgress,
	) => {
		await access.can("stacks:create", {});
		await internalStackAccess.assertCanCreate(access);
		if (!composeStackNameRegex.test(name || "")) {
			throw new errs.ValidationError(
				"Stack name may only contain lowercase letters, numbers, hyphens and underscores",
			);
		}
		if (await stackModel.query().where("is_deleted", 0).andWhere("name", name).first()) {
			throw new errs.ValidationError(`A stack named "${name}" already exists`);
		}
		const dir = orchestrator.getStackPath(name);
		if (fs.existsSync(dir)) throw new errs.ValidationError(`${dir} already exists`);
		// A paired instance's transfer comes with its own (local) repository.
		const target = givenTarget || (await internalSnapshot.targetRaw(targetId));
		const log = [];
		const note = (m) => {
			log.push(m);
			onProgress?.(m);
		};
		const { run, manifest, byPart } = await loadRun(target, sourceStack, runTime);
		if (!(await mayRestoreAsNew(access, sourceStack, run.host))) {
			throw new errs.ValidationError(
				`Only an admin can restore ${sourceStack} from this backup: it isn't a stack you can edit on this server`,
			);
		}

		note(`Restoring the stack's files into ${dir}`);
		let stack;
		try {
			const oldDir = await restoreStackDir(target, manifest, byPart, dir);
			const cfg = await orchestrator.composeConfig(dir);
			if (!cfg) throw new errs.ValidationError("The restored compose file can't be read");
			const clashes = await clashesFor(cfg, dir, manifest.stack.project);
			if (clashes.length) throw new errs.ValidationError(`Can't run next to the original: ${clashes.join("; ")}`);
			// The compose file actually restored — not the name the manifest gives.
			const composeFile = orchestrator.findComposeFile(dir);
			if (!composeFile) throw new errs.ValidationError("The backup has no compose file");
			const composeName = path.basename(composeFile);
			const ignored = Array.isArray(manifest.stack.ignore_services)
				? manifest.stack.ignore_services.filter((x) => typeof x === "string")
				: [];

			stack = await stackModel.query().insertAndFetch({
				name,
				compose_file_name: composeName,
				compose_hash: internalStack.composeFileHash({
					name,
					compose_dir: "",
					compose_file_name: composeName,
				}),
				status: 0,
				owner_user_id: ownerUserId || access.token.getUserId(1),
				// What it sends to the observability stack is as it was there.
				telemetry: ["all", "metrics", "off"].includes(manifest.stack.telemetry)
					? manifest.stack.telemetry
					: "on",
				meta: {
					...(meta || {}),
					restored_from: { stack: sourceStack, run: runTime, target: target.name },
					ignore_services: ignored,
				},
			});
			const record = await recordRun(stack.id, target.id, runTime, "restore");
			try {
				await internalComposePolicy.assertDeploy(access, stack, dir);
				await mustCompose(dir, "Creating the stack's containers", "create");
				await restoreData({ target, manifest, byPart, dir, cfg, note, mode: "asNew", oldDir });
				note("Starting the stack");
				await mustCompose(dir, "Starting the stack", "up", "-d");
				await finishRun(record, "ok", log);
			} catch (err) {
				await finishRun(record, "failed", log, err.message);
				throw err;
			}
		} catch (err) {
			note(`Failed: ${err.message}`);
			// Before the stack exists the folder is ours to clean up; after, it's a
			// stack the user can fix or delete.
			if (!stack) fs.rmSync(dir, { recursive: true, force: true });
			throw err;
		}
		let warnings = [];
		if (exposures) {
			warnings = await recreateExposures(access, stack, manifest, note, { cloudflare });
		}
		await internalAuditLog.add(access, {
			action: "restored",
			object_type: "stack",
			object_id: stack.id,
			meta: { name, from: sourceStack, target: target.name, run: runTime },
		});
		note("Restored");
		return { id: stack.id, warnings };
	},

	/** Stacks with runs in a target — what "Restore from Backup" offers. */
	sources: async (access, targetId) => {
		await access.can("stacks:create", {});
		const target = await internalSnapshot.targetRaw(targetId);
		if (!(await restic.exists(target))) return [];
		await restic.unlock(target);
		const manifests = await restic.snapshots(target, ["part:manifest"]);
		const admin = await isAdminAccess(access);
		const allowed = new Map();
		const byStack = new Map();
		for (const s of manifests) {
			const name = (s.tags || []).find((t) => t.startsWith("stack:"))?.slice(6);
			if (!name) continue;
			// Non-admins see only what they could restore.
			if (!admin) {
				const key = `${name}\u0000${s.hostname}`;
				if (!allowed.has(key)) allowed.set(key, await mayRestoreAsNew(access, name, s.hostname));
				if (!allowed.get(key)) continue;
			}
			const time = s.time.slice(0, 19).replace("T", " ");
			byStack.set(name, [...(byStack.get(name) || []), { time, host: s.hostname }]);
		}
		return [...byStack.entries()]
			.map(([stack, runs]) => ({ stack, runs: runs.sort((a, b) => b.time.localeCompare(a.time)) }))
			.sort((a, b) => a.stack.localeCompare(b.stack));
	},

	/**
	 * Check a run can be restored without touching anything: the folder and every
	 * volume unpack, the compose file reads, and the dumps look like dumps.
	 */
	test: async (stack, target, runTime) => {
		const log = [];
		const note = (m) => log.push(m);
		const record = await recordRun(stack.id, target.id, runTime, "test-restore");
		const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "comphost-test-restore-"));
		try {
			const { manifest, byPart } = await loadRun(target, stack.name, runTime, { ownOnly: true });
			const dir = path.join(scratch, "stack");
			await restoreStackDir(target, manifest, byPart, dir);
			const cfg = await orchestrator.composeConfig(dir);
			if (!cfg) throw new Error("the restored compose file can't be read");
			note("Stack folder and compose file: ok");
			for (const [key, part] of byPart) {
				if (key.startsWith("volume:") || key.startsWith("bind:")) {
					await pipeInto(target, part.id, part.paths?.[0] || "", ["tar", "-t", "-f", "-"]);
					note(`${key}: unpacks`);
				} else if (key.startsWith("db:")) {
					const chunks = [];
					let size = 0;
					await restic.dump(target, part.id, part.paths?.[0] || "", (c) => {
						if (size < 4096) chunks.push(c);
						size += c.length;
					});
					const head = Buffer.concat(chunks);
					// SQL dumps say what they are near the top; a mongodump archive
					// starts with its magic number.
					const looksRight =
						/PostgreSQL database (cluster )?dump|MariaDB dump|MySQL dump/.test(head.toString("latin1")) ||
						(head.length >= 4 && head.readUInt32LE(0) === 0x8199e26d);
					if (!size || !looksRight) throw new Error(`${key}: the dump is empty or unreadable`);
					note(`${key}: ${size} bytes, looks like a dump`);
				}
			}
			await finishRun(record, "ok", log);
			return { ok: true, log };
		} catch (err) {
			await finishRun(record, "failed", log, err.message);
			logger.warn(`Test restore of ${stack.name} failed: ${err.message}`);
			return { ok: false, log, error: err.message };
		} finally {
			fs.rmSync(scratch, { recursive: true, force: true });
		}
	},
};

export default internalRestore;
