// Storage overview: every Docker volume and every folder a managed stack
// mounts, with its size and who uses it.
//
// Volume sizes come from `docker system df -v` (Docker computes them; it can
// take a few seconds on a busy host). Folder sizes are measured with `du` in a
// helper container — the paths are the Docker host's — in the background, one
// at a time, since a big folder can take a while. Both are cached.
import fs from "node:fs";
import orchestrator from "../lib/compose/orchestrator.js";
import errs from "../lib/error.js";
import { global as logger } from "../logger.js";
import stackModel from "../models/stack.js";
import backupPolicyModel from "../models/stack_backup_policy.js";
import internalAuditLog from "./audit-log.js";
import internalSnapshot from "./snapshot.js";
import internalStack from "./stack.js";
import internalStackAccess from "./stack-access.js";

const CACHE_MS = 10 * 60 * 1000;
const BIND_CACHE_MS = 60 * 60 * 1000;

let cache = null; // { at, data, containerFiles }
let building = null;
/** host path → { bytes, at } */
const bindSizes = new Map();
const bindQueue = new Set();
let measuring = false;

const isSystemPath = (p) => /^\/(var\/)?run(\/|$)|docker\.sock$|^\/(proc|sys|dev|etc)(\/|$)/.test(p);

/** "1.25GB" → bytes (Docker prints decimal units). */
const parseSize = (s) => {
	const m = /^([\d.]+)\s*([kKMGTP]?)B$/.exec(String(s || "").trim());
	if (!m) return null;
	const mult = { "": 1, k: 1e3, K: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15 }[m[2]];
	return Math.round(Number(m[1]) * mult);
};

const runJson = async (args) => {
	const r = await orchestrator.run(args);
	if (r.exitCode !== 0) throw new Error((r.stderr || r.stdout).trim().split("\n").pop());
	return r.stdout;
};

/** Measure queued folders one by one, in the background. */
const measureBinds = async () => {
	if (measuring) return;
	measuring = true;
	try {
		while (bindQueue.size) {
			const [p] = bindQueue;
			bindQueue.delete(p);
			const r = await orchestrator.run([
				"run",
				"--rm",
				"--network",
				"none",
				"--mount",
				`type=bind,source=${p},target=/v,readonly`,
				"--entrypoint",
				"sh",
				internalSnapshot.helperImage(),
				"-c",
				"du -sb /v 2>/dev/null | cut -f1",
			]);
			const bytes = Number.parseInt(r.stdout.trim(), 10);
			bindSizes.set(p, { bytes: Number.isFinite(bytes) ? bytes : null, at: Date.now() });
		}
	} catch (err) {
		logger.warn(`Measuring folders failed: ${err.message}`);
	} finally {
		measuring = false;
	}
};

const build = async () => {
	const [dfOut, volOut, idsOut, stacks, policies] = await Promise.all([
		runJson(["system", "df", "-v", "--format", "json"]),
		runJson(["volume", "ls", "--format", "json"]),
		runJson(["ps", "-a", "-q", "--no-trunc"]),
		stackModel.query().where("is_deleted", 0),
		backupPolicyModel.live().where("enabled", 1).andWhereNot("schedule_cron", ""),
	]);
	const df = JSON.parse(dfOut || "{}");
	const volumeMeta = new Map(
		volOut
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l))
			.map((v) => [v.Name, v]),
	);
	const ids = idsOut.split("\n").filter(Boolean);
	const containers = ids.length ? JSON.parse(await runJson(["inspect", "--format", "json", ...ids])) : [];

	const byName = new Map(stacks.map((s) => [s.name, s]));
	const stackOf = internalStack.finder(stacks);
	const stackOfLabels = (labels = {}) =>
		stackOf({
			workingDir: labels["com.docker.compose.project.working_dir"],
			project: labels["com.docker.compose.project"],
		});
	/** What each container wrote outside its volumes and folders. */
	const containerFiles = [];
	const writtenBy = new Map((df.Containers || []).map((c) => [c.ID, parseSize(c.Size)]));
	const backedUp = new Set(policies.map((p) => p.stack_id));

	const volumes = new Map();
	const binds = new Map();
	for (const c of containers) {
		const labels = c.Config?.Labels || {};
		const stack = stackOfLabels(labels);
		const user = {
			name: String(c.Name || "").replace(/^\//, ""),
			state: c.State?.Status || "",
			service: labels["com.docker.compose.service"] || null,
			stack_id: stack?.id ?? null,
			stack_name: stack?.name ?? null,
		};
		if (stack && writtenBy.has(c.Id)) {
			containerFiles.push({ name: user.name, stack_id: stack.id, size: writtenBy.get(c.Id) });
		}
		for (const m of c.Mounts || []) {
			if (m.Type === "volume" && m.Name) {
				const v = volumes.get(m.Name) || { containers: [] };
				v.containers.push({ ...user, target: m.Destination, rw: !!m.RW });
				volumes.set(m.Name, v);
			} else if (m.Type === "bind" && stack && !isSystemPath(m.Source)) {
				const b = binds.get(m.Source) || { containers: [], stack };
				b.containers.push({ ...user, target: m.Destination, rw: !!m.RW });
				binds.set(m.Source, b);
			}
		}
	}

	const rows = [];
	for (const v of df.Volumes || []) {
		const meta = volumeMeta.get(v.Name) || {};
		const labelText = meta.Labels || v.Labels || "";
		const labels = Object.fromEntries(
			String(labelText)
				.split(",")
				.filter((x) => x.includes("="))
				.map((x) => [x.slice(0, x.indexOf("=")), x.slice(x.indexOf("=") + 1)]),
		);
		const use = volumes.get(v.Name) || { containers: [] };
		const stack =
			use.containers.find((c) => c.stack_id)?.stack_id ??
			byName.get(labels["com.docker.compose.project"])?.id ??
			null;
		const stackRow = stacks.find((s) => s.id === stack);
		rows.push({
			kind: "volume",
			name: v.Name,
			size: parseSize(v.Size),
			driver: v.Driver || meta.Driver || "local",
			stack_id: stackRow?.id ?? null,
			stack_name: stackRow?.name ?? labels["com.docker.compose.project"] ?? null,
			managed: !!stackRow,
			compose_volume: labels["com.docker.compose.volume"] || null,
			containers: use.containers,
			orphan: use.containers.length === 0,
			anonymous: /^[0-9a-f]{64}$/.test(v.Name),
			backed_up: !!stackRow && backedUp.has(stackRow.id),
		});
	}
	for (const [source, b] of binds) {
		const known = bindSizes.get(source);
		if (!known || Date.now() - known.at > BIND_CACHE_MS) bindQueue.add(source);
		rows.push({
			kind: "bind",
			name: source,
			size: known?.bytes ?? null,
			measuring: !known,
			driver: null,
			stack_id: b.stack.id,
			stack_name: b.stack.name,
			managed: true,
			compose_volume: null,
			containers: b.containers,
			orphan: false,
			anonymous: false,
			backed_up: backedUp.has(b.stack.id),
		});
	}
	measureBinds();

	let disk = null;
	try {
		const info = JSON.parse(await runJson(["info", "--format", "json"]));
		// The Docker root is the host's; /data is ours — the closest we can stat.
		const st = fs.statfsSync("/data");
		disk = {
			docker_root: info.DockerRootDir || null,
			total: st.blocks * st.bsize,
			free: st.bavail * st.bsize,
		};
	} catch {
		disk = null;
	}
	const sum = (arr, key = "Size") => arr.reduce((n, x) => n + (parseSize(x[key]) || 0), 0);
	return {
		containerFiles,
		rows,
		totals: {
			volumes: rows.filter((r) => r.kind === "volume").reduce((n, r) => n + (r.size || 0), 0),
			orphaned: rows.filter((r) => r.orphan).reduce((n, r) => n + (r.size || 0), 0),
			orphaned_count: rows.filter((r) => r.orphan).length,
			binds: rows.filter((r) => r.kind === "bind").reduce((n, r) => n + (r.size || 0), 0),
			images: sum(df.Images || []),
			build_cache: sum(df.BuildCache || []),
			disk,
		},
	};
};

const load = async (refresh) => {
	if (!refresh && cache && Date.now() - cache.at < CACHE_MS) return cache;
	if (!building) {
		building = build()
			.then(({ containerFiles, ...data }) => {
				cache = { at: Date.now(), data, containerFiles };
				return cache;
			})
			.finally(() => {
				building = null;
			});
	}
	return building;
};

const internalVolumes = {
	/** The overview, cut down to the stacks the caller can see. */
	list: async (access, { refresh } = {}) => {
		await access.can("stacks:list");
		const { at, data } = await load(refresh);
		const visible = await internalStackAccess.visibleIds(access);
		// Fill in folder sizes measured since the overview was built.
		const rows = data.rows.map((r) => {
			if (r.kind !== "bind") return r;
			const known = bindSizes.get(r.name);
			return known ? { ...r, size: known.bytes, measuring: false } : r;
		});
		if (visible === null)
			return { at: new Date(at).toISOString(), ...data, rows, measuring: measuring || bindQueue.size > 0 };
		const allowed = new Set(visible);
		return {
			at: new Date(at).toISOString(),
			rows: rows.filter((r) => r.stack_id && allowed.has(r.stack_id)),
			totals: null,
			measuring: measuring || bindQueue.size > 0,
		};
	},

	/**
	 * Totals as last measured, for the fleet view — never waits: with nothing
	 * cached yet it starts a measurement and answers null (a busy host can take
	 * minutes for `docker system df`).
	 */
	cachedTotals: () => {
		if (!cache || Date.now() - cache.at >= CACHE_MS) load(false).catch(() => null);
		return cache ? { ...cache.data.totals, at: new Date(cache.at).toISOString() } : null;
	},

	/**
	 * Every row as last measured, folder sizes included, and what stacks'
	 * containers wrote outside them — never waits, like cachedTotals: null until
	 * the first measurement is done.
	 */
	cachedRows: () => {
		if (!cache || Date.now() - cache.at >= CACHE_MS) load(false).catch(() => null);
		if (!cache) return null;
		return {
			at: new Date(cache.at).toISOString(),
			rows: cache.data.rows.map((r) => {
				const known = r.kind === "bind" ? bindSizes.get(r.name) : null;
				return known ? { ...r, size: known.bytes } : r;
			}),
			containers: cache.containerFiles,
		};
	},

	/** Delete a volume nothing uses (admin). */
	removeOrphan: async (access, name) => {
		await access.can("settings:update");
		const { data } = await load(true);
		const row = data.rows.find((r) => r.kind === "volume" && r.name === name);
		if (!row) throw new errs.ItemNotFoundError(name);
		if (!row.orphan)
			throw new errs.ValidationError(`${name} is used by ${row.containers.map((c) => c.name).join(", ")}`);
		const r = await orchestrator.run(["volume", "rm", name]);
		if (r.exitCode !== 0) throw new errs.ValidationError((r.stderr || r.stdout).trim().split("\n").pop());
		await internalAuditLog.add(access, {
			action: "deleted",
			object_type: "volume",
			object_id: 0,
			meta: { name, size: row.size, stack: row.stack_name },
		});
		cache = null;
		return { ok: true };
	},
};

export default internalVolumes;
