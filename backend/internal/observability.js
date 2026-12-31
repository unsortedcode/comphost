// Metrics and logs for an observability stack, pushed over OTLP (HTTP, protobuf).
//
// - Every minute each destination gets the metrics it's set up for: this
//   server's, its stacks' or both (internal/metrics.js). Stacks' logs go out as
//   they're written (internal/stack-logs.js). All stacks take part unless an
//   admin leaves one out.
// - Metrics a destination can't take right now wait, and is sent in order once it
//   can; after half an hour the oldest goes. What it refuses isn't sent again.
// - A paired master can keep destinations in sync; every server sends its own
//   figures directly, under its own name.
import errs from "../lib/error.js";
import { encodeMetrics } from "../lib/otlp.js";
import { EXAMPLE_URL, headerPairs, pack, send } from "../lib/otlp-send.js";
import { checkUrl } from "../lib/outbound.js";
import { global as logger } from "../logger.js";
import destinationModel from "../models/otlp_destination.js";
import stackModel from "../models/stack.js";
import pjson from "../package.json" with { type: "json" };
import internalAuditLog from "./audit-log.js";
import internalFleet from "./fleet.js";
import { hostMetrics, hostName, stackMetrics } from "./metrics.js";
import internalPeer from "./peer.js";
import internalStackLogs, { sendsOf } from "./stack-logs.js";
import internalSyncGuard from "./sync-guard.js";

const PUSH_EVERY_MS = 60 * 1000;
/** Pushes kept for a destination that can't be reached: one a minute. */
const MAX_WAITING = 30;
/** Seconds until a destination that couldn't take one is asked again: the last one from then on. */
const RETRY_AFTER = [30, 60, 120, 300];
/** How long a destination must have failed before the fleet view says so. */
const FAILING_MS = 3 * 60 * 1000;

const AUTHS = ["none", "basic", "bearer"];
const MASK = "••••••••";
/** The request's own, which a header of the admin's would break. */
const OWN_HEADERS = ["content-type", "content-encoding", "content-length", "host", "connection", "transfer-encoding"];
const CATEGORY = "observability";
/** What a stack may be set to send. */
export const STACK_SENDS = ["all", "metrics", "off"];

/** Destination id → the metrics that wait for it and how it went lately. */
const states = new Map();
const stateOf = (id) => {
	if (!states.has(id)) {
		states.set(id, {
			waiting: [],
			failures: 0,
			next: 0,
			last_ok: null,
			values: null,
			error: null,
			error_since: null,
			busy: null,
		});
	}
	return states.get(id);
};

const count = (metrics) => metrics.reduce((n, m) => n + m.points.length, 0);

// --- sending ------------------------------------------------------------------------

/** Note how a request went. */
const remember = (state, result, values) => {
	if (result.ok) {
		Object.assign(state, {
			failures: 0,
			next: 0,
			last_ok: new Date().toISOString(),
			values,
			error: result.note,
			error_since: null,
		});
		return;
	}
	state.failures += 1;
	state.error = result.error;
	state.error_since ??= new Date().toISOString();
};

/** Send what waits for a destination, oldest first, until it can't take more. */
const drain = (d, { now = false } = {}) => {
	const state = stateOf(d.id);
	if (state.busy) return state.busy;
	if (!now && Date.now() < state.next) return Promise.resolve();
	state.busy = (async () => {
		while (state.waiting.length) {
			const [first] = state.waiting;
			const result = await send(d, "metrics", first.body);
			remember(state, result, first.values);
			if (!result.ok && result.retry !== false) {
				const own = RETRY_AFTER[Math.min(state.failures, RETRY_AFTER.length) - 1];
				state.next = Date.now() + Math.max(result.retry, own) * 1000;
				return;
			}
			if (state.waiting[0] === first) state.waiting.shift();
		}
	})().finally(() => {
		state.busy = null;
	});
	return state.busy;
};

// --- measuring ----------------------------------------------------------------------

/** What's sent now: the host's and the stacks' metrics, where asked for. One failing doesn't lose the other. */
const measure = async ({ host, stacks }) => {
	const part = (what, promise) =>
		promise.catch((err) => {
			logger.warn(`Observability, ${what}: ${err.message}`);
			return [];
		});
	const [hostPart, stackPart] = await Promise.all([
		host ? part("host metrics", hostMetrics()) : [],
		stacks
			? part(
					"stack metrics",
					stackModel
						.query()
						.where("is_deleted", 0)
						.andWhereNot("telemetry", "off")
						.then((rows) => stackMetrics(rows)),
				)
			: [],
	]);
	return { time: BigInt(Date.now()) * 1_000_000n, host: hostPart, stacks: stackPart };
};

/** The request a destination gets of it. */
const requestFor = async (d, measured) => {
	const metrics = [...(d.send_host ? measured.host : []), ...(d.send_stacks ? measured.stacks : [])];
	const host = await hostName();
	const body = encodeMetrics({
		resource: {
			"service.name": "comphost",
			// Prometheus makes this the "instance" label: the server's name as CompHost shows it.
			"service.instance.id": (await internalPeer.selfName()) || host,
			"service.version": pjson.version,
			"host.name": host,
		},
		scope: { name: "comphost", version: pjson.version },
		time: measured.time,
		metrics,
	});
	return { body: await pack(body), values: count(metrics) };
};

let pushing = false;

const takesMetrics = (d) => d.send_host || d.send_stacks;

/** Measure once and send it to every destination that's on. */
const push = async () => {
	if (pushing) return;
	pushing = true;
	try {
		const all = (await destinationModel.query().where("enabled", 1)).filter(takesMetrics);
		for (const id of states.keys()) if (!all.some((d) => d.id === id)) states.delete(id);
		if (!all.length) return;
		const measured = await measure({
			host: all.some((d) => d.send_host),
			stacks: all.some((d) => d.send_stacks),
		});
		for (const d of all) {
			const { waiting } = stateOf(d.id);
			waiting.push(await requestFor(d, measured));
			waiting.splice(0, waiting.length - MAX_WAITING);
			drain(d);
		}
	} finally {
		pushing = false;
	}
};
const pushSoon = () => push().catch((err) => logger.warn(`Observability: ${err.message}`));
/** A destination was added, changed or taken away. */
const destinationsChanged = () => {
	pushSoon();
	internalStackLogs.changed();
};

// --- managing destinations ------------------------------------------------------------

/** How each kind of data gets there; null for what isn't sent. */
const statusOf = (d) => {
	const state = states.get(d.id);
	const logs = d.send_logs ? internalStackLogs.status(d.id) : null;
	return {
		metrics: takesMetrics(d)
			? {
					last_ok: state?.last_ok || null,
					values: state?.values ?? null,
					error: state?.error || null,
					failing: !!state?.error_since,
					waiting: state?.waiting.length || 0,
				}
			: null,
		logs: d.send_logs
			? {
					last_ok: logs?.last_ok || null,
					error: logs?.error || null,
					failing: !!logs?.error_since,
					waiting_since: logs?.waiting_since || null,
				}
			: null,
	};
};

const shape = (d) => ({
	id: d.id,
	name: d.name,
	url: d.url,
	auth: d.auth,
	username: d.username,
	has_secret: !!d.secret,
	headers: headerPairs(d.headers)
		.map(([name]) => `${name}: ${MASK}`)
		.join("\n"),
	send_host: d.send_host,
	send_stacks: d.send_stacks,
	send_logs: d.send_logs,
	enabled: d.enabled,
	status: statusOf(d),
});

/** Header lines as entered; a masked value keeps what `before` has under that name. */
const cleanHeaders = (text, before) => {
	const stored = new Map(headerPairs(before).map(([name, value]) => [name.toLowerCase(), value]));
	const lines = String(text || "")
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	if (lines.length > 20) throw new errs.ValidationError("That's more than 20 headers");
	return lines
		.map((line) => {
			const m = /^([A-Za-z0-9!#$%&'*+.^_`|~-]+)\s*:\s*(\S.*)$/.exec(line);
			if (!m) throw new errs.ValidationError(`Write each header as "Name: value": ${line.slice(0, 60)}`);
			const [, name] = m;
			const value = m[2] === MASK ? stored.get(name.toLowerCase()) : m[2];
			if (!value) throw new errs.ValidationError(`Enter a value for the header ${name}`);
			if (OWN_HEADERS.includes(name.toLowerCase())) {
				throw new errs.ValidationError(`CompHost sets the header ${name} itself`);
			}
			// As Node checks them when sending; said now instead.
			if (/[^\t\x20-\x7e\x80-\xff]/.test(value)) {
				throw new errs.ValidationError(`The value of ${name} has characters a header can't carry`);
			}
			return `${name}: ${value}`;
		})
		.join("\n");
};

/** What was entered, checked. `before`: the destination as it is, when one is changed. */
const clean = async (d, before) => {
	const name = String(d.name || "").trim();
	if (!name) throw new errs.ValidationError("Give the destination a name");
	if (name.length > 100) throw new errs.ValidationError("The name is too long");
	const others = await destinationModel.query();
	if (others.some((o) => o.id !== before?.id && o.name.toLowerCase() === name.toLowerCase())) {
		throw new errs.ValidationError(`There is a destination called ${name} already`);
	}

	// The address without what's added per kind of data, which some copy along.
	const entered = new URL(checkUrl(d.url, EXAMPLE_URL));
	if (entered.username || entered.password) {
		throw new errs.ValidationError("Enter the user and password in their own fields, not in the address");
	}
	entered.hash = "";
	entered.pathname = entered.pathname.replace(/\/+$/, "").replace(/\/v1\/(metrics|logs|traces)$/, "");
	const url = entered.toString().replace(/\/$/, "");

	const auth = String(d.auth || "none");
	if (!AUTHS.includes(auth)) throw new errs.ValidationError(`Unknown sign-in: use ${AUTHS.join(", ")}`);
	const username = auth === "basic" ? String(d.username || "").trim() : "";
	if (auth === "basic" && !username) throw new errs.ValidationError("Enter the user");
	if (username.includes(":")) throw new errs.ValidationError("A user with a colon can't be sent with basic auth");
	if (username.length > 250) throw new errs.ValidationError("The user is too long");

	// What's stored stays when nothing new is entered, but isn't sent to another server.
	const moved = before && new URL(before.url).origin !== new URL(url).origin;
	const kept = before && before.auth === auth ? before.secret : "";
	let secret = "";
	if (auth !== "none") {
		const what = auth === "basic" ? "password" : "token";
		secret = String(d.secret || "") || (moved ? "" : kept);
		if (!secret && moved && kept) {
			throw new errs.ValidationError(`Enter the ${what} again: the address leads to another server now`);
		}
		if (!secret) throw new errs.ValidationError(`Enter the ${what}`);
		if (secret.length > 4000) throw new errs.ValidationError(`The ${what} is too long`);
		if (auth === "bearer" && /[^\x21-\x7e]/.test(secret)) {
			throw new errs.ValidationError("The token has characters a header can't carry");
		}
	}
	const headers = d.headers === undefined ? before?.headers || "" : cleanHeaders(d.headers, before?.headers);
	if (moved && headers && (d.headers === undefined || String(d.headers).includes(MASK))) {
		throw new errs.ValidationError("Enter the headers' values again: the address leads to another server now");
	}

	const flag = (value, otherwise) => (value === undefined ? otherwise : !!value);
	const values = {
		name,
		url,
		auth,
		username,
		secret,
		headers,
		send_host: flag(d.send_host, true),
		send_stacks: flag(d.send_stacks, true),
		send_logs: flag(d.send_logs, false),
		enabled: flag(d.enabled, true),
	};
	if (!values.send_host && !values.send_stacks && !values.send_logs) {
		throw new errs.ValidationError("Choose at least one thing to send");
	}
	return values;
};

const FIELDS = ["name", "url", "auth", "username", "headers", "send_host", "send_stacks", "send_logs", "enabled"];

const find = async (id) => {
	const d = await destinationModel.query().findById(Number(id) || 0);
	if (!d) throw new errs.ItemNotFoundError(id);
	return d;
};

const audit = (access, action, d) =>
	internalAuditLog.add(access, {
		action,
		object_type: "otlp-destination",
		object_id: d.id,
		meta: {
			name: d.name,
			host: new URL(d.url).host,
			sends: { host: d.send_host, stacks: d.send_stacks, logs: d.send_logs },
		},
	});

const stackOf = async (id) => {
	const stack = await stackModel.query().where("is_deleted", 0).andWhere("id", id).first();
	if (!stack) throw new errs.ItemNotFoundError(id);
	return stack;
};

const internalObservability = {
	/** The destinations, and what each stack sends. */
	get: async (access) => {
		await access.can("settings:update");
		const [destinations, stacks, receiving] = await Promise.all([
			destinationModel.query().orderBy("name", "ASC"),
			stackModel.query().where("is_deleted", 0).orderBy("name", "ASC"),
			internalStackLogs.receiving(),
		]);
		return {
			destinations: destinations.map(shape),
			stacks: stacks.map((s) => ({
				id: s.id,
				name: s.name,
				sends: sendsOf(s, receiving),
				receives_logs: receiving.has(s.id),
			})),
		};
	},

	create: async (access, data) => {
		await access.can("settings:update");
		const d = await destinationModel.query().insertAndFetch(await clean(data || {}));
		await audit(access, "created", d);
		destinationsChanged();
		return shape(d);
	},

	/** Change what's given; the rest stays. An empty secret keeps the stored one. */
	update: async (access, id, data) => {
		await access.can("settings:update");
		await internalSyncGuard.assertNotManaged(CATEGORY, Number(id));
		const before = await find(id);
		const now = Object.fromEntries(FIELDS.filter((f) => f !== "headers").map((f) => [f, before[f]]));
		const given = Object.fromEntries(
			[...FIELDS, "secret"].filter((f) => data?.[f] !== undefined).map((f) => [f, data[f]]),
		);
		const saved = await destinationModel
			.query()
			.patchAndFetchById(before.id, await clean({ ...now, ...given }, before));
		// What waited was meant for where it went before.
		states.delete(saved.id);
		await audit(access, "updated", saved);
		destinationsChanged();
		return shape(saved);
	},

	remove: async (access, id) => {
		await access.can("settings:update");
		await internalSyncGuard.assertNotManaged(CATEGORY, Number(id));
		const d = await find(id);
		await destinationModel.query().deleteById(d.id);
		states.delete(d.id);
		await audit(access, "deleted", d);
		destinationsChanged();
		return true;
	},

	/** Send the figures of right now and a line of log, also while it's switched off, and say how each went. */
	test: async (access, id) => {
		await access.can("settings:update");
		const d = await find(id);
		const [metrics, logs] = await Promise.all([
			takesMetrics(d) ? internalObservability.testMetrics(d) : null,
			d.send_logs ? internalStackLogs.test(d) : null,
		]);
		return {
			metrics,
			logs: logs && { ok: logs.ok, error: logs.ok ? logs.note : logs.error },
		};
	},

	testMetrics: async (d) => {
		const state = stateOf(d.id);
		// What waits goes first: some destinations take figures only in order.
		await drain(d, { now: true });
		if (state.waiting.length) return { ok: false, error: state.error, values: 0 };
		const request = await requestFor(d, await measure({ host: d.send_host, stacks: d.send_stacks }));
		const result = await send(d, "metrics", request.body);
		remember(state, result, request.values);
		return { ok: result.ok, error: result.ok ? result.note : result.error, values: request.values };
	},

	/** What a stack sends, and how many destinations take it: for its page. */
	stack: async (id) => {
		const [stack, destinations, receiving] = await Promise.all([
			stackOf(id),
			destinationModel.query().where("enabled", 1),
			internalStackLogs.receiving(),
		]);
		return {
			sends: sendsOf(stack, receiving),
			receives_logs: receiving.has(stack.id),
			metrics: destinations.filter((d) => d.send_stacks).length,
			logs: destinations.filter((d) => d.send_logs).length,
		};
	},

	/** What a stack sends: STACK_SENDS. Admins only: it's their view of the server. */
	setStack: async (access, id, { sends }) => {
		await access.can("settings:update");
		const stack = await stackOf(id);
		const receiving = await internalStackLogs.receiving();
		if (sendsOf(stack, receiving) !== sends) {
			// A stack that receives the logs sends its own only when that's been chosen for it.
			const telemetry = sends === "all" && !receiving.has(stack.id) ? "on" : sends;
			await stackModel.query().patch({ telemetry }).where("id", stack.id);
			await internalAuditLog.add(access, {
				action: "updated",
				object_type: "stack",
				object_id: stack.id,
				meta: { name: stack.name, observability: sends },
			});
			internalStackLogs.changed();
		}
		return internalObservability.stack(stack.id);
	},

	/** The same for several: [{ id, sends }]. */
	setStacks: async (access, stacks) => {
		await access.can("settings:update");
		for (const { id } of stacks) await stackOf(id);
		for (const { id, sends } of stacks) await internalObservability.setStack(access, id, { sends });
		return internalObservability.get(access);
	},

	/** Before the end: remember how far the logs got. */
	stop: () => internalStackLogs.stop(),

	init: () => {
		setInterval(pushSoon, PUSH_EVERY_MS);
		setTimeout(pushSoon, 5000);
		internalStackLogs.init();
		internalFleet.addSummarySection(async () => {
			const long = (since) => since && Date.now() - new Date(since) > FAILING_MS;
			const failing = [];
			for (const d of await destinationModel.query().where("enabled", 1)) {
				const metrics = takesMetrics(d) ? states.get(d.id) : null;
				const logs = internalStackLogs.status(d.id);
				if (long(metrics?.error_since)) failing.push({ name: d.name, kind: "metrics", error: metrics.error });
				if (long(logs?.error_since)) failing.push({ name: d.name, kind: "logs", error: logs.error });
			}
			return { observability: { failing } };
		});
		logger.info(
			"Observability started (metrics every minute and logs as they come, where a destination is set up)",
		);
	},
};

export default internalObservability;
