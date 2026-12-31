// Stacks' logs for an observability stack, pushed over OTLP.
//
// - What the stacks' containers write is read from Docker as they write it,
//   whichever log driver they use, and sent to every destination that takes
//   logs within about five seconds.
// - Each destination has its place in every container's log: up to where it
//   accepted the lines. The places are in the database, so sending goes on from
//   there after an outage or a restart, up to a day back. Until then lines wait
//   where Docker keeps them, not in memory.
// - Taking part: every stack, unless an admin says otherwise. A stack that
//   receives the logs itself doesn't send its own, or each line sent would
//   write the next one; an admin can still choose it to.
import { dockerGet, dockerStream } from "../lib/docker-api.js";
import { encodeLogs } from "../lib/otlp.js";
import { pack, send } from "../lib/otlp-send.js";
import { debug, global as logger } from "../logger.js";
import destinationModel from "../models/otlp_destination.js";
import proxyHostModel from "../models/proxy_host.js";
import stackModel from "../models/stack.js";
import { hostName } from "./metrics.js";
import internalPeer from "./peer.js";
import { makeAlias } from "./stack.js";
import { eachOf, stackContainers } from "./stack-containers.js";

/** How often new containers and changed settings are looked for. */
const LOOK_EVERY_MS = 10 * 1000;
/** A line waits this long for others to go with it. */
const BATCH_WAIT_MS = 5000;
/** One request's lines, before compression, and the least it's made smaller to when that's too large. */
const BATCH_BYTES = 1024 * 1024;
const MIN_BATCH_BYTES = 64 * 1024;
/** Read ahead for a destination; beyond that Docker has to wait. */
const QUEUE_BYTES = 4 * BATCH_BYTES;
/** What a line takes besides its text, about. */
const LINE_OVERHEAD = 100;
/** Loki refuses lines over 256 KB, so longer ones are cut. */
const MAX_LINE_BYTES = 250 * 1024;
/** Docker cuts longer lines into pieces of this size. */
const PIECE_BYTES = 16 * 1024;
/** Seconds until a destination that couldn't take lines is asked again: the last one from then on. */
const RETRY_AFTER = [5, 15, 30, 60, 120, 300];
/** Answers that are about these lines: others may still be taken. */
const REFUSES_LINES = new Set([400, 413, 422]);
/** How long an answer is waited for when CompHost stops. */
const END_WITHIN_MS = 3000;
/** Logs opened at once. */
const AT_ONCE = 10;
/** A log Docker can't give (the "none" driver) is asked for again after this. */
const UNREADABLE_MS = 5 * 60 * 1000;

const DAY = 24n * 3600n * 1_000_000_000n;
const nanosNow = () => BigInt(Date.now()) * 1_000_000n;
const isoOf = (nanos) => new Date(Number(nanos / 1_000_000n)).toISOString();

// --- reading a container's log -----------------------------------------------------

/** "2026-12-31T10:00:00.123456789Z" in nanoseconds since 1970, or null. */
const nanosOf = (stamp) => {
	const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)$/.exec(stamp);
	const seconds = m ? Date.parse(m[1] + m[3]) : Number.NaN;
	if (Number.isNaN(seconds)) return null;
	return BigInt(seconds) * 1_000_000n + BigInt((m[2] || "").padEnd(9, "0"));
};

/**
 * Puts Docker's pieces together to lines. Docker cuts long ones every 16 KB,
 * with the line's time before each piece and its end only after the last. A
 * container that stopped in the middle of a line leaves it without an end.
 */
const lineReader = (onLine) => {
	const begun = new Map();
	const finish = (stream) => {
		const line = begun.get(stream);
		if (!line) return;
		begun.delete(stream);
		const text = Buffer.concat(line.parts)
			.toString("utf8")
			.replace(/\r?\n$/, "");
		if (text) onLine({ time: line.time, stream, text: line.cut ? `${text}… (cut off)` : text });
	};
	return {
		/** A piece: its time, a space, and text. */
		piece: (stream, bytes) => {
			const space = bytes.indexOf(0x20);
			const time = space > 0 ? nanosOf(bytes.toString("latin1", 0, space)) : null;
			if (time === null) return;
			if (begun.has(stream) && begun.get(stream).time !== time) finish(stream);
			if (!begun.has(stream)) begun.set(stream, { time, parts: [], size: 0, cut: false });
			const line = begun.get(stream);
			const text = bytes.subarray(space + 1);
			const room = MAX_LINE_BYTES - line.size;
			if (text.length > room) line.cut = true;
			if (room > 0) line.parts.push(text.subarray(0, room));
			line.size += text.length;
			if (text[text.length - 1] === 0x0a) finish(stream);
		},
		end: () => {
			for (const stream of [...begun.keys()]) finish(stream);
		},
	};
};

const STREAMS = { 1: "stdout", 2: "stderr" };

/** The pieces of a terminal's long line follow each other, each with the line's time before it. */
const withoutInnerTimes = (bytes) => {
	if (bytes.length <= PIECE_BYTES) return bytes;
	const text = bytes.toString("latin1");
	const time = text.slice(0, text.indexOf(" ") + 1);
	return time ? Buffer.from(time + text.slice(time.length).replaceAll(time, ""), "latin1") : bytes;
};

/** Takes a log apart as Docker sends it: pieces behind an 8-byte header, or plain lines of a terminal. */
const splitter = (terminal, lines) => {
	let rest = Buffer.alloc(0);
	// The remainder of a terminal's line that was too long to wait for its end.
	let skipping = false;
	return (chunk) => {
		rest = rest.length ? Buffer.concat([rest, chunk]) : chunk;
		let at = 0;
		if (terminal) {
			for (let end = rest.indexOf(0x0a, at); end >= 0; end = rest.indexOf(0x0a, at)) {
				if (!skipping) lines.piece("stdout", withoutInnerTimes(rest.subarray(at, end + 1)));
				skipping = false;
				at = end + 1;
			}
			// A progress display may never end its line.
			if (!skipping && rest.length - at > 2 * MAX_LINE_BYTES) {
				lines.piece("stdout", withoutInnerTimes(rest.subarray(at)));
				lines.end();
				skipping = true;
			}
			if (skipping) at = rest.length;
		} else {
			while (rest.length - at >= 8) {
				const end = at + 8 + rest.readUInt32BE(at + 4);
				if (rest.length < end) break;
				const stream = STREAMS[rest[at]];
				if (stream) lines.piece(stream, rest.subarray(at + 8, end));
				at = end;
			}
		}
		rest = rest.subarray(at);
	};
};

/** Follow a container's log from a time on (nanoseconds, that one included). */
const follow = ({ id, terminal, from, onLine, onEnd }) => {
	const since = `${from / 1_000_000_000n}.${String(from % 1_000_000_000n).padStart(9, "0")}`;
	const lines = lineReader(onLine);
	return dockerStream(`/containers/${id}/logs?follow=1&stdout=1&stderr=1&timestamps=1&since=${since}`, {
		onData: splitter(terminal, lines),
		onEnd: (err) => {
			if (!err) lines.end();
			onEnd(err);
		},
	});
};

// --- sending to one destination -----------------------------------------------------

const requestFor = async (batch) => {
	const server = (await internalPeer.selfName()) || (await hostName());
	const groups = new Map();
	for (const { from, time, stream, text } of batch) {
		if (!groups.has(from.id)) {
			groups.set(from.id, {
				// Loki makes labels of these four.
				resource: {
					"service.name": from.service || from.name,
					"service.namespace": from.stack.name,
					"service.instance.id": server,
					"container.name": from.name,
				},
				records: [],
			});
		}
		groups.get(from.id).records.push({ time, text, attributes: { "log.iostream": stream } });
	}
	return pack(encodeLogs([...groups.values()]));
};

class Shipper {
	constructor(d) {
		this.d = d;
		let kept = null;
		try {
			kept = JSON.parse(d.log_positions);
		} catch {
			// Starts over, from now.
		}
		/** When it began to take logs: older lines aren't sent. */
		this.since = BigInt(kept?.since || nanosNow());
		/** Container id → time of the last line it took. */
		this.taken = new Map(Object.entries(kept?.taken || {}).map(([id, time]) => [id, BigInt(time)]));
		this.changed = !kept;
		/** Container id → time of the last line read, which may still be waiting here. */
		this.seen = new Map();

		/** Container id → its log being followed. */
		this.readers = new Map();
		/** Stopped containers read to the end: id → { status, started }. */
		this.finished = new Map();
		/** Container id → when to ask for its log again. */
		this.unreadable = new Map();

		/** Lines read and not sent yet, and their size. */
		this.queue = [];
		this.size = 0;
		this.limit = BATCH_BYTES;
		/** Lines it couldn't take. Until it does, nothing is read. */
		this.held = null;
		/** Containers that don't take part: nothing more is sent of them. */
		this.left = new Set();
		this.failures = 0;
		this.timer = null;
		this.sending = false;
		/** The request being sent, as a promise. */
		this.underWay = null;
		this.closed = false;
		this.ending = false;
		this.status = { last_ok: null, error: null, error_since: null };
	}

	/** Follow the logs that should be, and no others. */
	async look(containers) {
		for (const map of [this.taken, this.seen, this.finished, this.unreadable]) {
			for (const id of map.keys()) if (!containers.some((c) => c.id === id)) map.delete(id);
		}
		this.left = new Set(containers.filter((c) => !c.sends).map((c) => c.id));
		const open = [];
		for (const c of containers) {
			const reader = this.readers.get(c.id);
			if (!c.sends) {
				if (reader || this.held) this.drop(c.id);
				// What it writes meanwhile isn't sent later either.
				this.taken.set(c.id, nanosNow());
				continue;
			}
			if (reader) {
				reader.from = c;
				continue;
			}
			if (this.held || !["running", "paused", "restarting", "exited"].includes(c.state)) continue;
			if (c.state === "exited" && this.finished.get(c.id)?.status === c.status) continue;
			if (Date.now() < (this.unreadable.get(c.id) || 0)) continue;
			open.push(c);
		}
		await eachOf(open, AT_ONCE, (c) =>
			this.read(c).catch((err) => {
				this.unreadable.set(c.id, Date.now() + LOOK_EVERY_MS);
				debug(logger, `Logs of ${c.name}: ${err.message}`);
			}),
		);
	}

	async read(c) {
		const { State: state, Config: config } = await dockerGet(`/containers/${c.id}/json`);
		const finished = { status: c.status, started: state?.StartedAt };
		if (c.state === "exited" && this.finished.get(c.id)?.started === finished.started) {
			// Not started again since, only longer ago.
			this.finished.set(c.id, finished);
			return;
		}
		if (this.closed || this.ending || this.held || this.readers.has(c.id)) return;
		const last = this.seen.get(c.id) ?? this.taken.get(c.id);
		const from = [last === undefined ? this.since : last + 1n, nanosNow() - DAY].reduce((a, b) => (a > b ? a : b));
		const reader = { from: c };
		reader.log = follow({
			id: c.id,
			terminal: !!config?.Tty,
			from,
			onLine: (line) => this.add({ from: reader.from, ...line }),
			onEnd: (err) => {
				if (this.readers.get(c.id) === reader) this.readers.delete(c.id);
				if (!err) this.finished.set(c.id, finished);
				else if (err.status) this.unreadable.set(c.id, Date.now() + UNREADABLE_MS);
			},
		});
		this.readers.set(c.id, reader);
		if (this.size > QUEUE_BYTES) reader.log.pause();
	}

	/** Stop reading a container's log, and forget what was read of it, also what couldn't be sent yet. */
	drop(id) {
		this.readers.get(id)?.log.close();
		this.readers.delete(id);
		this.seen.delete(id);
		this.queue = this.queue.filter((line) => line.from.id !== id);
		this.size = this.queue.reduce((n, line) => n + line.size, 0);
		this.held = this.held?.filter((line) => line.from.id !== id) ?? null;
	}

	add(line) {
		this.seen.set(line.from.id, line.time);
		line.size = Buffer.byteLength(line.text) + LINE_OVERHEAD;
		this.queue.push(line);
		this.size += line.size;
		if (this.size > QUEUE_BYTES) for (const r of this.readers.values()) r.log.pause();
		if (this.size >= this.limit) this.flush();
		else this.flushIn(BATCH_WAIT_MS);
	}

	flushIn(ms) {
		if (this.timer || this.sending || this.closed || this.ending) return;
		this.timer = setTimeout(() => this.flush(), ms);
	}

	/** The next lines to send, oldest first, no more than go in one request. */
	take() {
		let size = 0;
		let n = 0;
		while (n < this.queue.length && (!n || size + this.queue[n].size <= this.limit)) size += this.queue[n++].size;
		this.size -= size;
		if (this.size < QUEUE_BYTES / 2) for (const r of this.readers.values()) r.log.resume();
		return this.queue.splice(0, n);
	}

	/** Send what's there, unless that's under way. */
	flush() {
		if (!this.sending && !this.closed && !this.ending) this.underWay = this.sendAll();
	}

	/** Lines that come in meanwhile wait for the next time, unless they fill a request. */
	async sendAll() {
		this.sending = true;
		clearTimeout(this.timer);
		this.timer = null;
		let wait = BATCH_WAIT_MS;
		try {
			do {
				// Nothing may be left of the lines held, when their stacks were left out since.
				if (this.held && !this.held.length) {
					this.held = null;
					lookSoon();
				}
				const batch = this.held || this.take();
				if (!batch.length) break;
				const result = await send(this.d, "logs", await requestFor(batch));
				if (this.closed) return;
				const seconds = this.settle(batch, result);
				if (seconds) {
					wait = seconds * 1000;
					break;
				}
			} while (this.size >= this.limit && !this.ending);
		} catch (err) {
			logger.warn(`Logs for ${this.d.name}: ${err.message}`);
		} finally {
			this.sending = false;
			if (this.held || this.queue.length) this.flushIn(wait);
		}
	}

	/** What an answer means for the lines sent. Gives seconds to wait when they have to be sent again. */
	settle(batch, result) {
		const { status } = this;
		if (result.ok) {
			Object.assign(status, { last_ok: new Date().toISOString(), error: result.note, error_since: null });
			this.failures = 0;
		} else {
			status.error = result.error;
			status.error_since ??= new Date().toISOString();
			if (result.status === 413 && batch.length > 1 && this.limit > MIN_BATCH_BYTES) {
				this.limit = Math.max(MIN_BATCH_BYTES, this.limit / 2);
				this.queue = [...batch, ...this.queue];
				this.size += batch.reduce((n, line) => n + line.size, 0);
				this.held = null;
				return 0.1;
			}
			if (!REFUSES_LINES.has(result.status)) {
				// The lines after these are read again, from Docker, once these are taken.
				this.held = batch.filter((line) => !this.left.has(line.from.id));
				for (const { log } of this.readers.values()) log.close();
				this.readers.clear();
				this.seen.clear();
				this.finished.clear();
				this.queue = [];
				this.size = 0;
				this.failures += 1;
				const own = RETRY_AFTER[Math.min(this.failures, RETRY_AFTER.length) - 1];
				return Math.max(own, result.retry || 0);
			}
		}
		for (const line of batch) this.taken.set(line.from.id, line.time);
		this.changed = true;
		if (this.held) {
			this.held = null;
			lookSoon();
		}
		return 0;
	}

	/** Its settings changed, or it answered: don't wait any longer. */
	again() {
		if (this.held) this.flush();
	}

	/** Its places, when they changed since the last time. */
	places() {
		if (!this.changed) return null;
		this.changed = false;
		return JSON.stringify({
			since: String(this.since),
			taken: Object.fromEntries([...this.taken].map(([id, time]) => [id, String(time)])),
		});
	}

	/** Send nothing more. Resolves once the answer to a request under way is noted. */
	async end() {
		this.ending = true;
		clearTimeout(this.timer);
		for (const { log } of this.readers.values()) log.close();
		this.readers.clear();
		await this.underWay;
	}

	close() {
		this.closed = true;
		clearTimeout(this.timer);
		for (const { log } of this.readers.values()) log.close();
		this.readers.clear();
	}
}

// --- all destinations ----------------------------------------------------------------

/** Destination id → its shipper. */
const shippers = new Map();

/** Past the model, which would note it as a change of the destination. */
const store = (id, places) =>
	destinationModel.knex()("otlp_destination").where("id", id).update({ log_positions: places });

const savePlaces = async () => {
	for (const [id, shipper] of shippers) {
		const places = shipper.places();
		if (places) await store(id, places);
	}
};

const covers = (domain, host) =>
	domain.startsWith("*.")
		? host.slice(host.indexOf(".")) === domain.slice(1).toLowerCase()
		: domain.toLowerCase() === host;

/**
 * Ids of the stacks on this server that these destinations' addresses lead to:
 * through a proxy host here, or by a container's name or address.
 */
const receivers = async (destinations, containers) => {
	const found = new Set();
	if (!destinations.length) return found;
	const proxies = await proxyHostModel.query().where("is_deleted", 0).andWhere("enabled", 1);
	for (const d of destinations) {
		const url = new URL(d.url);
		const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
		const proxy = proxies.find((p) => (p.domain_names || []).some((name) => covers(name, host)));
		if (proxy?.stack_id) {
			found.add(proxy.stack_id);
			continue;
		}
		const target = String(proxy?.forward_host || host).toLowerCase();
		const port = Number(proxy?.forward_port || url.port || (url.protocol === "https:" ? 443 : 80));
		for (const c of containers) {
			const names = [c.name, c.service, makeAlias(c.stack.name, c.service), ...c.addresses];
			if (
				names.some((name) => name.toLowerCase() === target) ||
				(target === "host.docker.internal" && c.ports.includes(port))
			) {
				found.add(c.stack.id);
			}
		}
	}
	return found;
};

/** What a stack sends: "all" (metrics and logs), "metrics" or "off". */
export const sendsOf = (stack, receiving) =>
	stack.telemetry === "on" ? (receiving.has(stack.id) ? "metrics" : "all") : stack.telemetry;

const takesLogs = (d) => d.enabled && d.send_logs;

/** Ids of the stacks that receive the logs, as last seen. */
let lastReceiving = new Set();

/** The stacks' containers right now, and which stacks receive logs. */
const survey = async (destinations) => {
	const stacks = await stackModel.query().where("is_deleted", 0);
	const containers = await stackContainers(stacks, { all: true });
	lastReceiving = await receivers(destinations, containers);
	return { containers, receiving: lastReceiving };
};

let looking = null;
let lastProblem = "";
let ending = false;

const lookOnce = async () => {
	const all = await destinationModel.query();
	const wanted = all.filter(takesLogs);
	for (const [id, shipper] of shippers) {
		if (wanted.some((d) => d.id === id)) continue;
		shipper.close();
		shippers.delete(id);
	}
	// Switched on again later, it starts from then.
	for (const d of all) if (!takesLogs(d) && d.log_positions) await store(d.id, null);
	if (!wanted.length) return;

	for (const d of wanted) {
		const shipper = shippers.get(d.id);
		if (!shipper) shippers.set(d.id, new Shipper(d));
		else {
			const changed = JSON.stringify([d.url, d.auth, d.username, d.secret, d.headers]);
			const before = shipper.d;
			shipper.d = d;
			if (changed !== JSON.stringify([before.url, before.auth, before.username, before.secret, before.headers])) {
				shipper.again();
			}
		}
	}
	const { containers, receiving } = await survey(wanted);
	const list = containers.map((c) => ({ ...c, sends: sendsOf(c.stack, receiving) === "all" }));
	await Promise.all([...shippers.values()].map((s) => s.look(list)));
	await savePlaces();
};

const look = () => {
	if (ending) return looking;
	looking ??= lookOnce()
		.then(() => {
			lastProblem = "";
		})
		.catch((err) => {
			if (err.message !== lastProblem) logger.warn(`Stacks' logs: ${err.message}`);
			lastProblem = err.message;
		})
		.finally(() => {
			looking = null;
		});
	return looking;
};
/** Look once more, after a look that's under way: it may have missed what just changed. */
const lookSoon = () => {
	Promise.resolve(looking).then(look);
};

const internalStackLogs = {
	/** How sending logs to a destination goes. Null while it takes none. */
	status: (id) => {
		const shipper = shippers.get(id);
		if (!shipper) return null;
		const { last_ok, error, error_since } = shipper.status;
		return {
			last_ok,
			error,
			error_since,
			// Where it goes on once the destination takes lines again.
			waiting_since: shipper.held?.length ? isoOf(shipper.held[0].time) : null,
		};
	},

	/** Send a line of CompHost's own, to see whether they arrive. */
	test: async (d) => {
		const server = (await internalPeer.selfName()) || (await hostName());
		const result = await send(
			d,
			"logs",
			await pack(
				encodeLogs([
					{
						resource: { "service.name": "comphost", "service.instance.id": server },
						records: [{ time: nanosNow(), text: `This is a test line from CompHost on ${server}` }],
					},
				]),
			),
		);
		if (result.ok) shippers.get(d.id)?.again();
		return result;
	},

	/** Ids of the stacks here that receive the logs. As last seen while Docker doesn't answer. */
	receiving: async () => {
		const destinations = (await destinationModel.query()).filter(takesLogs);
		if (!destinations.length) return new Set();
		return survey(destinations).then(
			({ receiving }) => receiving,
			() => lastReceiving,
		);
	},

	/** Something changed: which destinations there are, or which stacks take part. */
	changed: lookSoon,

	init: () => {
		setInterval(look, LOOK_EVERY_MS);
		setTimeout(look, 5000);
	},

	/**
	 * Before the end: send nothing more, and keep the places, so that no line is
	 * sent twice. An answer that takes too long isn't waited for: its lines are
	 * sent again rather than not at all.
	 */
	stop: async () => {
		ending = true;
		const answers = Promise.all([...shippers.values()].map((s) => s.end()));
		await Promise.race([answers, new Promise((ok) => setTimeout(ok, END_WITHIN_MS))]);
		await savePlaces();
	},
};

export default internalStackLogs;
