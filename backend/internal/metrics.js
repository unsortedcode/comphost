// What CompHost measures for an observability stack: this server, and each
// stack's containers and storage. internal/observability.js sends it.
//
// Names follow OpenTelemetry's conventions where it has any
// (https://opentelemetry.io/docs/specs/semconv/system/); comphost-docs/
// OBSERVABILITY.md lists them all. Counters are passed on as the kernel and
// Docker count them, so usage over any span can be worked out later.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import orchestrator from "../lib/compose/orchestrator.js";
import { dockerGet } from "../lib/docker-api.js";
import internalStack from "./stack.js";
import internalVolumes from "./volumes.js";

const INFO_MS = 60 * 60 * 1000;
/** Containers asked for their figures at once. */
const AT_ONCE = 10;
/** /proc/stat counts in hundredths of a second, on every architecture. */
const TICKS_PER_SECOND = 100;

const SECOND = 1_000_000_000n;
const nanos = (date) => BigInt(date.getTime()) * 1_000_000n;

// --- this server --------------------------------------------------------------------

let info = { at: 0, name: "", root: "/var/lib/docker" };

/** The Docker host's own name and data folder. */
const dockerInfo = async () => {
	if (Date.now() - info.at < INFO_MS) return info;
	try {
		const d = await dockerGet("/info");
		info = { at: Date.now(), name: d.Name || "", root: d.DockerRootDir || info.root };
	} catch {
		// Asked again next time; until then what's known.
	}
	return info;
};

/** The host's processor time since it started, by what it was spent on. */
const cpuTime = () => {
	const lines = fs.readFileSync("/proc/stat", "utf8").split("\n");
	const [user, nice, system, idle, iowait, irq, softirq, steal] = lines[0].trim().split(/\s+/).slice(1).map(Number);
	const booted = Number(lines.find((l) => l.startsWith("btime "))?.split(" ")[1] || 0);
	return {
		start: BigInt(booted) * SECOND,
		modes: { user, nice, system, idle, iowait, interrupt: irq + softirq, steal },
	};
};

const memory = () => {
	const kb = {};
	for (const line of fs.readFileSync("/proc/meminfo", "utf8").split("\n")) {
		const m = /^(\w+):\s+(\d+)/.exec(line);
		if (m) kb[m[1]] = Number(m[2]) * 1024;
	}
	const cached = (kb.Cached || 0) + (kb.SReclaimable || 0);
	return {
		total: kb.MemTotal,
		available: kb.MemAvailable ?? kb.MemFree,
		states: {
			used: Math.max(0, kb.MemTotal - kb.MemFree - (kb.Buffers || 0) - cached),
			free: kb.MemFree,
			buffers: kb.Buffers || 0,
			cached,
		},
	};
};

/**
 * The disks CompHost can see from its container: Docker's (its own root file
 * system lies on it), the stacks' and its data. Each disk once, under the
 * first of those that's on it.
 */
const disks = (dockerRoot) => {
	const found = [];
	const stacks = orchestrator.getStacksDir();
	for (const [mountpoint, at] of [
		[dockerRoot, "/"],
		[stacks, stacks],
		["/data", "/data"],
	]) {
		let disk;
		try {
			const s = fs.statfsSync(at);
			disk = {
				mountpoint,
				dev: fs.statSync(at).dev,
				files: s.files,
				total: s.blocks * s.bsize,
				used: (s.blocks - s.bfree) * s.bsize,
				free: s.bavail * s.bsize,
				reserved: (s.bfree - s.bavail) * s.bsize,
			};
		} catch {
			continue;
		}
		if (!disk.total) continue;
		// Docker's overlay has a device number of its own but answers for the
		// disk it's on: the same size, and (measured a moment apart) as full.
		const same = found.some(
			(d) =>
				d.dev === disk.dev ||
				(d.total === disk.total && d.files === disk.files && Math.abs(d.used - disk.used) < disk.total / 100),
		);
		if (!same) found.push(disk);
	}
	return found;
};

/** This server's processor, memory and disks. */
export const hostMetrics = async () => {
	const cpu = cpuTime();
	const mem = memory();
	const [one, five, fifteen] = os.loadavg();
	const all = disks((await dockerInfo()).root);
	const load = (minutes, value) => ({
		name: `system.cpu.load_average.${minutes}m`,
		unit: "{thread}",
		kind: "gauge",
		decimal: true,
		points: [{ value }],
	});
	return [
		{ name: "system.uptime", unit: "s", kind: "gauge", decimal: true, points: [{ value: os.uptime() }] },
		{
			name: "system.cpu.time",
			unit: "s",
			kind: "counter",
			decimal: true,
			points: Object.entries(cpu.modes).map(([mode, ticks]) => ({
				value: (ticks || 0) / TICKS_PER_SECOND,
				start: cpu.start,
				attributes: { "cpu.mode": mode },
			})),
		},
		{ name: "system.cpu.logical.count", unit: "{cpu}", kind: "sum", points: [{ value: os.cpus().length }] },
		load(1, one),
		load(5, five),
		load(15, fifteen),
		{ name: "system.memory.limit", unit: "By", kind: "sum", points: [{ value: mem.total }] },
		{ name: "system.memory.linux.available", unit: "By", kind: "sum", points: [{ value: mem.available }] },
		{
			name: "system.memory.usage",
			unit: "By",
			kind: "sum",
			points: Object.entries(mem.states).map(([state, value]) => ({
				value,
				attributes: { "system.memory.state": state },
			})),
		},
		{
			name: "system.filesystem.limit",
			unit: "By",
			kind: "sum",
			points: all.map((d) => ({
				value: d.total,
				attributes: { "system.filesystem.mountpoint": d.mountpoint },
			})),
		},
		{
			name: "system.filesystem.usage",
			unit: "By",
			kind: "sum",
			points: all.flatMap((d) =>
				["used", "free", "reserved"].map((state) => ({
					value: d[state],
					attributes: { "system.filesystem.mountpoint": d.mountpoint, "system.filesystem.state": state },
				})),
			),
		},
	];
};

// --- stacks --------------------------------------------------------------------------

/** Container id → when it started and its processor time, to notice a restart. */
const seen = new Map();

/** When a container's counters started, in nanoseconds since 1970. */
const startOf = async (id, cpu) => {
	const known = seen.get(id);
	if (known && cpu >= known.cpu) {
		known.cpu = cpu;
		return known.start;
	}
	const state = (await dockerGet(`/containers/${id}/json`)).State;
	const start = nanos(new Date(state?.StartedAt || Date.now()));
	seen.set(id, { cpu, start });
	return start;
};

/** What a container uses, from Docker's counters (cgroup v1 and v2). Null once it's gone. */
const usageOf = async (id) => {
	const s = await dockerGet(`/containers/${id}/stats?stream=false&one-shot=true`);
	const cpu = s.cpu_stats?.cpu_usage?.total_usage;
	const used = s.memory_stats?.usage;
	if (!Number.isFinite(cpu) || !Number.isFinite(used)) return null;
	const files = s.memory_stats.stats?.inactive_file ?? s.memory_stats.stats?.total_inactive_file ?? 0;
	const workingSet = Math.max(0, used - files);
	const limit = s.memory_stats.limit;
	const total = (list, pick) => (list.length ? list.reduce((n, x) => n + (pick(x) || 0), 0) : null);
	const networks = Object.values(s.networks || {});
	const io = s.blkio_stats?.io_service_bytes_recursive || [];
	const ioOf = (op) =>
		total(
			io.filter((x) => String(x.op).toLowerCase() === op),
			(x) => x.value,
		);
	return {
		start: await startOf(id, cpu),
		cpu: cpu / 1e9,
		memory: used,
		workingSet,
		// Without a limit of its own Docker gives the host's memory.
		available: limit && limit < os.totalmem() * 0.99 ? Math.max(0, limit - workingSet) : null,
		received: total(networks, (n) => n.rx_bytes),
		sent: total(networks, (n) => n.tx_bytes),
		read: ioOf("read"),
		written: ioOf("write"),
	};
};

/** Every running container of these stacks, with what it uses. */
const containerUsage = async (stacks) => {
	const stackOf = internalStack.finder(stacks);
	const running = (await dockerGet("/containers/json"))
		.map((c) => {
			const label = (name) => c.Labels?.[`com.docker.compose.${name}`] || "";
			return {
				id: c.Id,
				name: String(c.Names?.[0] || "").replace(/^\//, ""),
				service: label("service"),
				// `compose run` and the like: over in a moment, under a name of its own.
				oneOff: label("oneoff").toLowerCase() === "true",
				stack: stackOf({ workingDir: label("project.working_dir"), project: label("project") }),
			};
		})
		.filter((c) => c.stack && !c.oneOff);
	for (const id of seen.keys()) if (!running.some((c) => c.id === id)) seen.delete(id);
	const waiting = [...running];
	const out = [];
	const work = async () => {
		for (let c = waiting.shift(); c; c = waiting.shift()) {
			// One that stops right now has no figures, which is no reason to lose the others'.
			const usage = await usageOf(c.id).catch(() => null);
			if (usage) out.push({ ...c, usage });
		}
	};
	await Promise.all(Array.from({ length: AT_ONCE }, work));
	return out;
};

const insideDir = (dir, child) => child !== dir && child.startsWith(dir.endsWith("/") ? dir : `${dir}/`);

/** What these stacks keep on disk, as last measured: volumes, mounted folders, and containers' own files. */
const storagePoints = (stacks) => {
	const known = internalVolumes.cachedRows();
	if (!known) return [];
	const names = new Map(stacks.map((s) => [s.id, s.name]));
	const mine = known.rows.filter((r) => names.has(r.stack_id));
	const folders = mine.filter((r) => r.kind === "bind");
	const point = (stackId, type, name, value) => ({
		value,
		attributes: {
			"comphost.stack": names.get(stackId),
			"comphost.storage.type": type,
			"comphost.storage.name": name,
		},
	});
	return [
		...mine
			// A folder inside another one of the stack is counted with that one.
			.filter(
				(r) =>
					r.kind !== "bind" ||
					!folders.some(
						(f) => f.stack_id === r.stack_id && insideDir(path.normalize(f.name), path.normalize(r.name)),
					),
			)
			.filter((r) => Number.isFinite(r.size))
			.map((r) => point(r.stack_id, r.kind === "bind" ? "folder" : "volume", r.name, r.size)),
		...known.containers
			.filter((c) => names.has(c.stack_id) && Number.isFinite(c.size))
			.map((c) => point(c.stack_id, "container", c.name, c.size)),
	];
};

/** What these stacks (database rows) use, per container, and what they keep on disk. */
export const stackMetrics = async (stacks) => {
	const storage = storagePoints(stacks);
	const containers = stacks.length ? await containerUsage(stacks) : [];
	/** One point per container that has the figure; `split`: attribute and its values' figures. */
	const metric = (name, unit, kind, figures, attribute) => ({
		name,
		unit,
		kind,
		decimal: unit === "s",
		points: containers.flatMap((c) =>
			Object.entries(figures)
				.filter(([figure]) => c.usage[figure] !== null)
				.map(([figure, value]) => ({
					value: c.usage[figure],
					start: kind === "counter" ? c.usage.start : undefined,
					attributes: {
						"comphost.stack": c.stack.name,
						"comphost.service": c.service,
						"container.name": c.name,
						...(attribute ? { [attribute]: value } : {}),
					},
				})),
		),
	});
	return [
		metric("container.cpu.time", "s", "counter", { cpu: "" }),
		metric("container.memory.usage", "By", "sum", { memory: "" }),
		metric("container.memory.working_set", "By", "sum", { workingSet: "" }),
		metric("container.memory.available", "By", "sum", { available: "" }),
		metric(
			"container.network.io",
			"By",
			"counter",
			{ received: "receive", sent: "transmit" },
			"network.io.direction",
		),
		metric("container.disk.io", "By", "counter", { read: "read", written: "write" }, "disk.io.direction"),
		{ name: "comphost.stack.storage.usage", unit: "By", kind: "sum", points: storage },
	];
};

/** The Docker host's own name, where it says. */
export const hostName = async () => (await dockerInfo()).name || os.hostname();
