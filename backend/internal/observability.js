// Metrics for an observability stack, pushed over OTLP (HTTP, protobuf).
//
// - Every minute each destination gets what it's set up for: this server's
//   figures, its stacks' or both (internal/metrics.js). All stacks take part
//   unless an admin leaves one out.
// - What a destination can't take right now waits, and is sent in order once it
//   can; after half an hour the oldest goes. What it refuses isn't sent again.
// - A paired master can keep destinations in sync; every server sends its own
//   figures directly, under its own name.
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import errs from "../lib/error.js";
import { encodeMetrics, partialSuccess, refusalText } from "../lib/otlp.js";
import { checkUrl, post } from "../lib/outbound.js";
import { global as logger } from "../logger.js";
import destinationModel from "../models/otlp_destination.js";
import stackModel from "../models/stack.js";
import pjson from "../package.json" with { type: "json" };
import internalAuditLog from "./audit-log.js";
import internalFleet from "./fleet.js";
import { hostMetrics, hostName, stackMetrics } from "./metrics.js";
import internalPeer from "./peer.js";
import internalSyncGuard from "./sync-guard.js";

const compress = promisify(gzip);

const PUSH_EVERY_MS = 60 * 1000;
const TIMEOUT_MS = 15 * 1000;
/** Pushes kept for a destination that can't be reached: one a minute. */
const MAX_WAITING = 30;
/** Seconds until a destination that couldn't take one is asked again: the last one from then on. */
const RETRY_AFTER = [30, 60, 120, 300];
const MAX_RETRY_AFTER = 15 * 60;
/** Answers after which the same request may be sent again (OTLP specification). */
const RETRYABLE = new Set([408, 429, 502, 503, 504]);
/** How long a destination must have failed before the fleet view says so. */
const FAILING_MS = 3 * 60 * 1000;
const KEEP_ANSWER = 4096;

const AUTHS = ["none", "basic", "bearer"];
const MASK = "••••••••";
/** The request's own, which a header of the admin's would break. */
const OWN_HEADERS = ["content-type", "content-encoding", "content-length", "host", "connection", "transfer-encoding"];
const CATEGORY = "observability";

/** Destination id → what waits for it and how it went lately. */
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

/** "Name: value" lines as pairs. */
const headerPairs = (text) =>
	String(text || "")
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.map((line) => {
			const at = line.indexOf(":");
			return [line.slice(0, at).trim(), line.slice(at + 1).trim()];
		});

const authorization = (d) => {
	if (d.auth === "basic")
		return { Authorization: `Basic ${Buffer.from(`${d.username}:${d.secret}`, "utf8").toString("base64")}` };
	if (d.auth === "bearer") return { Authorization: `Bearer ${d.secret}` };
	return {};
};

const metricsUrl = (url) => {
	const u = new URL(url);
	u.pathname = `${u.pathname.replace(/\/+$/, "")}/v1/metrics`;
	return u.toString();
};

/** What an answer that isn't a yes means. */
const explain = (d, answer) => {
	const { status } = answer;
	const said = refusalText(answer).slice(0, 300);
	const why = (text) => `Answered ${status}${text ? `: ${text}` : ""}${said ? ` (${said})` : ""}`;
	if (status === 401 || status === 403) {
		return why(d.auth === "none" ? "it asks for a sign-in" : "the sign-in isn't accepted");
	}
	if (status === 404 || status === 405) {
		return why(`nothing takes metrics at ${metricsUrl(d.url)}. Prometheus's own address ends in /api/v1/otlp`);
	}
	if (status >= 300 && status < 400) return why("a redirect. Use the address it leads to");
	if (status === 429) return why("it takes no more for now");
	return said ? `Answered ${status}: ${said}` : `Answered ${status}`;
};

/**
 * One request. Gives `{ ok, note }`, or `{ ok: false, error, retry }` where
 * `retry` is false when it's no use sending the same again, else seconds the
 * destination asked to wait (0: it didn't say).
 */
const send = async (d, body) => {
	let answer;
	try {
		answer = await post(checkUrl(metricsUrl(d.url), "https://otlp.example.com"), {
			headers: {
				...Object.fromEntries(headerPairs(d.headers)),
				...authorization(d),
				"Content-Type": "application/x-protobuf",
				"Content-Encoding": "gzip",
				"User-Agent": `CompHost/${pjson.version}`,
			},
			body,
			timeoutMs: TIMEOUT_MS,
			keep: KEEP_ANSWER,
		});
	} catch (err) {
		return { ok: false, error: String(err.message || err.code || err).slice(0, 500), retry: 0 };
	}
	if (answer.status >= 200 && answer.status < 300) {
		const partial = partialSuccess(answer);
		return {
			ok: true,
			note: partial
				? `It refused ${partial.rejected} of the values${partial.message ? `: ${partial.message.slice(0, 300)}` : ""}`
				: null,
		};
	}
	const error = explain(d, answer);
	if (!RETRYABLE.has(answer.status)) return { ok: false, error, retry: false };
	const wait = answer.headers["retry-after"];
	const seconds = Number(wait) || (new Date(wait || 0).getTime() - Date.now()) / 1000;
	return { ok: false, error, retry: Math.min(Math.max(0, Math.ceil(seconds) || 0), MAX_RETRY_AFTER) };
};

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
			const result = await send(d, first.body);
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
	return { body: await compress(body), values: count(metrics) };
};

let pushing = false;

/** Measure once and send it to every destination that's on. */
const push = async () => {
	if (pushing) return;
	pushing = true;
	try {
		const all = await destinationModel.query().where("enabled", 1);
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

// --- managing destinations ------------------------------------------------------------

const shape = (d) => {
	const state = states.get(d.id);
	return {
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
		enabled: d.enabled,
		status: {
			last_ok: state?.last_ok || null,
			values: state?.values ?? null,
			error: state?.error || null,
			failing: !!state?.error_since,
			waiting: state?.waiting.length || 0,
		},
	};
};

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
	const entered = new URL(checkUrl(d.url, "https://otlp.example.com"));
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
		enabled: flag(d.enabled, true),
	};
	if (!values.send_host && !values.send_stacks) {
		throw new errs.ValidationError("Choose at least one kind of metrics to send");
	}
	return values;
};

const FIELDS = ["name", "url", "auth", "username", "headers", "send_host", "send_stacks", "enabled"];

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
		meta: { name: d.name, host: new URL(d.url).host, sends: { host: d.send_host, stacks: d.send_stacks } },
	});

const internalObservability = {
	/** The destinations, and the stacks left out. */
	get: async (access) => {
		await access.can("settings:update");
		const [destinations, stacks] = await Promise.all([
			destinationModel.query().orderBy("name", "ASC"),
			stackModel.query().where("is_deleted", 0).andWhere("telemetry", "off").orderBy("name", "ASC"),
		]);
		return {
			destinations: destinations.map(shape),
			left_out: stacks.map((s) => ({ id: s.id, name: s.name })),
		};
	},

	create: async (access, data) => {
		await access.can("settings:update");
		const d = await destinationModel.query().insertAndFetch(await clean(data || {}));
		await audit(access, "created", d);
		pushSoon();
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
		pushSoon();
		return shape(saved);
	},

	remove: async (access, id) => {
		await access.can("settings:update");
		await internalSyncGuard.assertNotManaged(CATEGORY, Number(id));
		const d = await find(id);
		await destinationModel.query().deleteById(d.id);
		states.delete(d.id);
		await audit(access, "deleted", d);
		return true;
	},

	/** Send the figures of right now, also while it's switched off, and say how it went. */
	test: async (access, id) => {
		await access.can("settings:update");
		const d = await find(id);
		const state = stateOf(d.id);
		// What waits goes first: some destinations take figures only in order.
		await drain(d, { now: true });
		if (state.waiting.length) return { ok: false, error: state.error, values: 0 };
		const request = await requestFor(d, await measure({ host: d.send_host, stacks: d.send_stacks }));
		const result = await send(d, request.body);
		remember(state, result, request.values);
		return { ok: result.ok, error: result.ok ? result.note : result.error, values: request.values };
	},

	/** Whether a stack's metrics are sent: for its page. */
	stack: async (id) => {
		const [stack, destinations] = await Promise.all([
			stackModel.query().where("is_deleted", 0).andWhere("id", id).first(),
			destinationModel.query().where("enabled", 1).andWhere("send_stacks", 1),
		]);
		if (!stack) throw new errs.ItemNotFoundError(id);
		return { enabled: stack.telemetry !== "off", destinations: destinations.length };
	},

	/** Leave a stack out, or let it take part again. Admins only: it's their view of the server. */
	setStack: async (access, id, { enabled }) => {
		await access.can("settings:update");
		const stack = await stackModel.query().where("is_deleted", 0).andWhere("id", id).first();
		if (!stack) throw new errs.ItemNotFoundError(id);
		if ((stack.telemetry !== "off") !== enabled) {
			await stackModel
				.query()
				.patch({ telemetry: enabled ? "on" : "off" })
				.where("id", stack.id);
			await internalAuditLog.add(access, {
				action: "updated",
				object_type: "stack",
				object_id: stack.id,
				meta: { name: stack.name, metrics_sent: enabled },
			});
		}
		return internalObservability.stack(stack.id);
	},

	/** Leave out exactly these stacks; every other one takes part. */
	setLeftOut: async (access, ids) => {
		await access.can("settings:update");
		const wanted = new Set(ids.map(Number));
		const stacks = await stackModel.query().where("is_deleted", 0);
		if (![...wanted].every((id) => stacks.some((s) => s.id === id))) {
			throw new errs.ValidationError("One of the chosen stacks doesn't exist");
		}
		for (const s of stacks) await internalObservability.setStack(access, s.id, { enabled: !wanted.has(s.id) });
		return internalObservability.get(access);
	},

	init: () => {
		setInterval(pushSoon, PUSH_EVERY_MS);
		setTimeout(pushSoon, 5000);
		internalFleet.addSummarySection(async () => {
			const names = new Map((await destinationModel.query().where("enabled", 1)).map((d) => [d.id, d.name]));
			return {
				observability: {
					failing: [...states]
						.filter(
							([id, s]) =>
								names.has(id) && Date.now() - new Date(s.error_since || Date.now()) > FAILING_MS,
						)
						.map(([id, s]) => ({ name: names.get(id), error: s.error })),
				},
			};
		});
		logger.info("Observability started (metrics every minute, where a destination is set up)");
	},
};

export default internalObservability;
