// What /api/v1 answers: stacks with their status for any key, and lifecycle
// actions for keys that may operate. Keys are checked in routes/v1.js; this
// works with full internal access and cuts everything down to the key's stacks.
import os from "node:os";
import Access from "../lib/access.js";
import { statusName } from "../lib/compose/constants.js";
import orchestrator from "../lib/compose/orchestrator.js";
import errs from "../lib/error.js";
import pjson from "../package.json" with { type: "json" };
import internalApiKey from "./api-key.js";
import internalAuditLog from "./audit-log.js";
import internalDrift from "./drift.js";
import internalFleet from "./fleet.js";
import internalPeer from "./peer.js";
import internalSnapshot from "./snapshot.js";
import internalStack from "./stack.js";
import internalVolumes from "./volumes.js";
import internalWebhook from "./webhook.js";

const STATS_MS = 15 * 1000;

/** action → what it runs; "check-updates" asks the registries without pulling. */
const ACTIONS = {
	deploy: (access, id, onData) => internalStack.deploy(access, { id }, onData),
	restart: (access, id, onData) => internalStack.restart(access, { id }, onData),
	stop: (access, id, onData) => internalStack.stop(access, { id }, onData),
	down: (access, id, onData) => internalStack.down(access, { id }, onData),
	pause: (access, id, onData) => internalStack.pause(access, { id }, onData),
	resume: (access, id, onData) => internalStack.unpause(access, { id }, onData),
	update: (access, id, onData) => internalStack.updateStack(access, { id }, onData),
	"check-updates": (access, id) => internalStack.checkUpdates(access, id),
};

const internalAccess = async () => {
	const access = new Access(null);
	await access.load(true);
	return access;
};

/** "12.5MiB" → bytes (docker stats' units). */
const bytesOf = (text) => {
	const m = /^([\d.]+)\s*([kKMGT]?i?B)$/.exec(String(text || "").trim());
	if (!m) return null;
	const unit = m[2].toUpperCase();
	const base = unit.includes("I") ? 1024 : 1000;
	const power = { B: 0, KB: 1, KIB: 1, MB: 2, MIB: 2, GB: 3, GIB: 3, TB: 4, TIB: 4 }[unit] ?? 0;
	return Math.round(Number(m[1]) * base ** power);
};

let stats = { at: 0, byName: new Map(), pending: null };

/** CPU and memory of every running container, at most STATS_MS old. */
const containerStats = async () => {
	if (Date.now() - stats.at < STATS_MS) return stats.byName;
	if (!stats.pending) {
		stats.pending = orchestrator
			.run(["stats", "--no-stream", "--format", "{{json .}}"])
			.then((r) => {
				const byName = new Map();
				if (r.exitCode === 0) {
					for (const line of r.stdout.split(/\r?\n/)) {
						try {
							const s = JSON.parse(line);
							byName.set(s.Name, {
								cpu_percent: Number.parseFloat(s.CPUPerc) || 0,
								memory_bytes: bytesOf(String(s.MemUsage || "").split("/")[0]),
							});
						} catch {
							// not a stats line
						}
					}
				}
				stats = { at: Date.now(), byName, pending: null };
				return byName;
			})
			.catch(() => {
				stats.pending = null;
				return new Map();
			});
	}
	return stats.pending;
};

/** One stack as the API shows it. */
const report = (s, { backups, containers, cpu, storage }) => {
	const services = containers
		.filter((c) => c.stack_id === s.id)
		.map((c) => ({
			service: c.service,
			container: c.name,
			state: c.state,
			cpu_percent: cpu.get(c.name)?.cpu_percent ?? null,
			memory_bytes: cpu.get(c.name)?.memory_bytes ?? null,
		}));
	const exposures = s.exposures || [];
	const volumes = storage ? storage.rows.filter((r) => r.stack_id === s.id) : null;
	return {
		id: s.id,
		name: s.name,
		status: statusName(s.status),
		status_text: s.status_text || null,
		updates: {
			available: (s.update_count ?? 0) > 0,
			count: s.update_count ?? null,
			checked_on: s.update_checked_on || null,
		},
		drift: internalDrift.openCount(s.id),
		backup: backups[s.id] || null,
		domains: exposures.filter((e) => e.type === "proxy").flatMap((e) => e.domains),
		ports: exposures
			.filter((e) => e.type === "stream")
			.map((e) => ({ port: e.incomingPort, protocols: e.protocols })),
		storage: volumes
			? {
					bytes: volumes.reduce((n, r) => n + (r.size || 0), 0),
					measured_on: storage.at,
					items: volumes.map((r) => ({ kind: r.kind, name: r.name, bytes: r.size ?? null })),
				}
			: null,
		services,
		moved_to: s.meta?.moved_to || null,
	};
};

const reports = async (key, only) => {
	const access = await internalAccess();
	const [rows, backups, containers, cpu] = await Promise.all([
		internalStack.getAll(access, null, null),
		internalSnapshot.statusByStack(),
		internalStack.liveContainers(),
		containerStats(),
	]);
	const ctx = { backups, containers, cpu, storage: internalVolumes.cachedRows() };
	return rows
		.filter((s) => internalApiKey.covers(key, s.id) && (only === undefined || s.id === only))
		.map((s) => report(s, ctx));
};

/** Webhooks for keys with that right, which see only those they made. */
const forWebhooks =
	(fn) =>
	async (key, ...args) => {
		if (!key.webhooks) throw new errs.PermissionError();
		return fn(await internalAccess(), key, ...args);
	};

const internalApiV1 = {
	ACTIONS: Object.keys(ACTIONS),

	/** The server and the key itself. */
	about: async (key) => ({
		name: (await internalPeer.selfName()) || os.hostname(),
		version: pjson.version,
		key: { name: key.name, prefix: key.prefix, level: key.level, webhooks: key.webhooks, stacks: key.stacks },
		host: await internalFleet.host(),
	}),

	stacks: async (key) => ({ stacks: await reports(key) }),

	stack: async (key, id) => {
		const [one] = internalApiKey.covers(key, id) ? await reports(key, id) : [];
		if (!one) throw new errs.ItemNotFoundError(id);
		return one;
	},

	logs: async (key, id, tail) => {
		if (key.level !== "operate") throw new errs.PermissionError();
		if (!internalApiKey.covers(key, id)) throw new errs.ItemNotFoundError(id);
		const { logs } = await internalFleet.stackLogs(id, tail);
		return { logs };
	},

	action: async (key, id, action) => {
		if (key.level !== "operate") throw new errs.PermissionError();
		const run = ACTIONS[action];
		if (!run) throw new errs.ValidationError(`Unknown action ${action}: use ${Object.keys(ACTIONS).join(", ")}`);
		if (!internalApiKey.covers(key, id)) throw new errs.ItemNotFoundError(id);
		const access = await internalAccess();
		const stack = await internalStack.get(access, { id }).catch(() => null);
		if (!stack?.id) throw new errs.ItemNotFoundError(id);
		const lines = [];
		const onData = (d) => {
			lines.push(...String(d).split("\n"));
			if (lines.length > 400) lines.splice(0, lines.length - 400);
		};
		const result = await run(access, id, onData);
		await internalAuditLog.add(access, {
			user_id: key.created_by || 1,
			action: `api-${action}`,
			object_type: "stack",
			object_id: id,
			meta: { name: stack.name, via: `API key ${key.name} (${key.prefix}…)` },
		});
		return {
			ok: result?.exitCode === undefined || result.exitCode === 0,
			exit_code: result?.exitCode ?? null,
			// An update whose pull failed still starts the images it has.
			...(action === "update" ? { pulled: !!result?.pulled } : {}),
			output: lines.join("\n").trim().split("\n").slice(-200).join("\n"),
			stack: await internalApiV1.stack(key, id),
		};
	},

	webhooks: {
		events: forWebhooks(async () => ({ events: internalWebhook.events() })),
		list: forWebhooks(async (access, key) => ({ webhooks: await internalWebhook.list(access, key) })),
		get: forWebhooks((access, key, id) => internalWebhook.get(access, id, key)),
		create: forWebhooks((access, key, data) => internalWebhook.create(access, data, key)),
		update: forWebhooks((access, key, id, data) => internalWebhook.update(access, id, data, key)),
		remove: forWebhooks(async (access, key, id) => ({ deleted: await internalWebhook.remove(access, id, key) })),
		renewSecret: forWebhooks((access, key, id) => internalWebhook.renewSecret(access, id, key)),
		test: forWebhooks((access, key, id) => internalWebhook.test(access, id, key)),
		deliveries: forWebhooks(async (access, key, id) => ({
			deliveries: await internalWebhook.deliveries(access, id, key),
		})),
		resend: forWebhooks((access, key, id, delivery) => internalWebhook.resend(access, id, delivery, key)),
	},
};

export default internalApiV1;
