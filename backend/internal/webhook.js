// Webhooks: when something happens here, POST it as JSON to a URL.
//
// - Events about the server (sign-ins, disk, certificates) and about stacks:
//   all of them, future ones included, or the ones chosen.
// - Each message is signed as Standard Webhooks describes (webhook-id,
//   webhook-timestamp, webhook-signature), so the receiver can check it.
// - What isn't answered with a 2xx is sent again, over about ten hours.
// - A webhook belongs to the admin who made it, and to the API key if one made
//   it: it's off while they aren't active, like the keys themselves.
//
// Code that notices an event calls report() (lib/events.js). What nobody
// notices by itself (a stack that went down, a full disk, a new image, an
// expiring certificate) is looked for here every minute, if a webhook asks.
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import { ProxyAgent } from "proxy-agent";
import Access from "../lib/access.js";
import { isBusy } from "../lib/compose/busy.js";
import orchestrator from "../lib/compose/orchestrator.js";
import errs from "../lib/error.js";
import { listen } from "../lib/events.js";
import { global as logger } from "../logger.js";
import apiKeyModel from "../models/api_key.js";
import certificateModel from "../models/certificate.js";
import stackModel from "../models/stack.js";
import userModel from "../models/user.js";
import webhookModel from "../models/webhook.js";
import deliveryModel from "../models/webhook_delivery.js";
import pjson from "../package.json" with { type: "json" };
import { keyExpired, ownerProblem } from "./api-key.js";
import internalAuditLog from "./audit-log.js";
import internalComphostSetting from "./comphost-setting.js";
import internalPeer from "./peer.js";
import internalStack from "./stack.js";

/** Every event, and what it's about. */
export const EVENTS = {
	"login.failed": "server",
	"login.succeeded": "server",
	"storage.low": "server",
	"certificate.expiring": "server",
	"stack.update-available": "stack",
	"stack.down": "stack",
	"stack.recovered": "stack",
	"stack.action": "stack",
	"stack.drift": "stack",
	"stack.backup-failed": "stack",
	"stack.backup-succeeded": "stack",
};
const TEST_EVENT = "webhook.test";

const TICK_MS = 60 * 1000;
const TIMEOUT_MS = 10 * 1000;
/** Seconds to wait after the 1st, 2nd… failed try; after the last one it's given up. */
const RETRY_AFTER = [60, 5 * 60, 30 * 60, 2 * 3600, 8 * 3600];
const AT_ONCE = 8;
/** Kept per webhook, once sent or given up. */
const KEEP_DELIVERIES = 100;
/** A receiver that's gone for long doesn't pile up more than this. */
const MAX_WAITING = 500;
/** How old a stack's last update check may get before it's repeated. */
const CHECK_UPDATES_MS = 12 * 3600 * 1000;
const CHECKS_PER_TICK = 10;
/** Days before a certificate expires at which it's said: once each. */
const EXPIRY_STAGES = [14, 3, 0];
const DAY_MS = 24 * 3600 * 1000;
/** Failed sign-ins reported one by one per window; the rest are counted. */
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGINS_PER_WINDOW = 20;
/** Looks in a row a service must be down (or back) before it's said. */
const LOOKS = 2;
const WATCH_KEY = "webhook_watch";

const nowSec = () => Math.floor(Date.now() / 1000);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const internalAccess = async () => {
	const access = new Access(null);
	await access.load(true);
	return access;
};

// --- where a webhook may go -----------------------------------------------------

/**
 * This container itself, link-local (cloud metadata) and multicast. Other
 * private addresses are fine: receivers often live on the same network.
 */
const blocked = new net.BlockList();
blocked.addSubnet("0.0.0.0", 8);
blocked.addSubnet("127.0.0.0", 8);
blocked.addSubnet("169.254.0.0", 16);
blocked.addSubnet("224.0.0.0", 4);
blocked.addAddress("::", "ipv6");
blocked.addAddress("::1", "ipv6");
blocked.addSubnet("fe80::", 10, "ipv6");
blocked.addSubnet("ff00::", 8, "ipv6");
const isBlocked = (ip) => blocked.check(ip, net.isIPv6(ip) ? "ipv6" : "ipv4");

/** dns.lookup that refuses those addresses, so a name can't lead there either. */
const safeLookup = (host, options, done) => {
	dns.lookup(host, { ...options, all: true }, (err, list) => {
		if (err) return done(err);
		const bad = list.find((a) => isBlocked(a.address));
		if (bad) return done(new Error(`${host} leads to ${bad.address}, where webhooks can't go`));
		return options.all ? done(null, list) : done(null, list[0].address, list[0].family);
	});
};

const checkUrl = (value) => {
	const text = String(value || "").trim();
	let url;
	try {
		url = new URL(text);
	} catch {
		throw new errs.ValidationError("Enter the whole URL, like https://example.com/hook");
	}
	if (!["https:", "http:"].includes(url.protocol)) {
		throw new errs.ValidationError("The URL must start with https:// or http://");
	}
	if (text.length > 2000) throw new errs.ValidationError("The URL is too long");
	const host = url.hostname.replace(/^\[|\]$/g, "");
	if (host === "localhost" || (net.isIP(host) && isBlocked(host))) {
		throw new errs.ValidationError(
			`${host} is CompHost's own container. Use an address other machines or containers can reach`,
		);
	}
	return text;
};

const behindProxy = () =>
	["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY"].some((n) => process.env[n] || process.env[n.toLowerCase()]);

/** POST and give back the status code. Redirects aren't followed. */
const post = (url, headers, body) =>
	new Promise((resolve, reject) => {
		const target = new URL(checkUrl(url));
		const req = (target.protocol === "https:" ? https : http).request(
			target,
			{
				method: "POST",
				headers: { ...headers, "Content-Length": Buffer.byteLength(body) },
				lookup: safeLookup,
				agent: behindProxy() ? new ProxyAgent() : false,
				signal: AbortSignal.timeout(TIMEOUT_MS),
			},
			(res) => {
				resolve(res.statusCode);
				res.on("error", () => null);
				res.destroy();
			},
		);
		req.on("error", (err) =>
			reject(
				err.name === "TimeoutError" || err.code === "ABORT_ERR" ? new Error("No answer in 10 seconds") : err,
			),
		);
		req.end(body);
	});

const newSecret = () => `whsec_${randomBytes(32).toString("base64")}`;

const sign = (secret, id, timestamp, body) =>
	`v1,${createHmac("sha256", Buffer.from(secret.slice("whsec_".length), "base64"))
		.update(`${id}.${timestamp}.${body}`)
		.digest("base64")}`;

// --- who a webhook belongs to -----------------------------------------------------

/** For several webhooks: id → why it's off ("deleted", "key-revoked"…) or null. */
const problemsOf = async (hooks) => {
	const [users, keys] = await Promise.all([
		userModel.query().whereIn("id", [...new Set(hooks.map((h) => h.created_by))]),
		apiKeyModel.query().whereIn("id", [...new Set(hooks.map((h) => h.api_key_id).filter(Boolean))]),
	]);
	return new Map(
		hooks.map((h) => {
			let problem = ownerProblem(users.find((u) => u.id === h.created_by));
			if (!problem && h.api_key_id) {
				const key = keys.find((k) => k.id === h.api_key_id);
				if (!key) problem = "key-revoked";
				else if (keyExpired(key)) problem = "key-expired";
			}
			return [h.id, problem];
		}),
	);
};

/** Webhooks that are on, and whose owner is active. */
const activeHooks = async () => {
	const hooks = await webhookModel.query().where("enabled", 1);
	if (!hooks.length) return [];
	const problems = await problemsOf(hooks);
	return hooks.filter((h) => !problems.get(h.id));
};

const covers = (hook, stackId) => !Array.isArray(hook.stacks) || hook.stacks.includes(Number(stackId));

// --- sending ------------------------------------------------------------------------

/** One try. `once`: a test, not repeated. Always changes the row, or throws. */
const attempt = async (delivery, { once = false } = {}) => {
	const hook = await webhookModel.query().findById(delivery.webhook_id);
	const problem = hook ? (await problemsOf([hook])).get(hook.id) : "deleted";
	const patch = { attempts: delivery.attempts + 1, status_code: null, error: null };
	if (problem || (!hook.enabled && !once)) {
		Object.assign(patch, { attempts: delivery.attempts, status: "failed", error: "The webhook is off" });
	} else {
		const timestamp = String(nowSec());
		try {
			patch.status_code = await post(
				hook.url,
				{
					"Content-Type": "application/json",
					"User-Agent": `CompHost/${pjson.version}`,
					"webhook-id": delivery.message_id,
					"webhook-timestamp": timestamp,
					"webhook-signature": sign(hook.secret, delivery.message_id, timestamp, delivery.body),
				},
				delivery.body,
			);
			if (patch.status_code < 200 || patch.status_code > 299) {
				patch.error =
					patch.status_code >= 300 && patch.status_code < 400
						? `Answered ${patch.status_code}, a redirect: use the address it leads to`
						: `Answered ${patch.status_code}`;
			}
		} catch (err) {
			patch.error = String(err.message || err.code || err).slice(0, 500);
		}
		const wait = once ? undefined : RETRY_AFTER[delivery.attempts];
		if (!patch.error) patch.status = "ok";
		else if (wait) Object.assign(patch, { status: "pending", next_attempt: nowSec() + wait });
		else patch.status = "failed";
	}
	return deliveryModel.query().patchAndFetchById(delivery.id, patch);
};

let draining = null;
let drainAgain = false;

/** Send what's due, a few at a time. */
const drain = () => {
	if (draining) {
		drainAgain = true;
		return;
	}
	draining = (async () => {
		for (;;) {
			const due = await deliveryModel
				.query()
				.where("status", "pending")
				.andWhere("next_attempt", "<=", nowSec())
				.orderBy("id")
				.limit(AT_ONCE);
			if (!due.length) return;
			await Promise.all(due.map((d) => attempt(d)));
		}
	})()
		.catch((err) => logger.warn(`Webhooks: ${err.message}`))
		.finally(() => {
			draining = null;
			if (drainAgain) {
				drainAgain = false;
				drain();
			}
		});
};

/** Write a message for a webhook; drain() sends it. */
const enqueue = async (hook, event, { stack, message, data }, nextAttempt = nowSec()) => {
	const id = `msg_${randomUUID()}`;
	const body = JSON.stringify({
		id,
		event,
		created_on: new Date().toISOString(),
		server: { name: (await internalPeer.selfName()) || os.hostname(), version: pjson.version },
		message,
		...(stack ? { stack: { id: stack.id, name: stack.name } } : {}),
		data: data || {},
	});
	return deliveryModel.query().insertAndFetch({
		webhook_id: hook.id,
		message_id: id,
		event,
		body,
		status: "pending",
		next_attempt: nextAttempt,
	});
};

const waitingFor = (hook) =>
	deliveryModel.query().where("webhook_id", hook.id).andWhere("status", "pending").resultSize();

/** Send an event to the webhooks that want it, or only to those given. */
const send = async (event, details, only) => {
	const hooks = (only || (await activeHooks())).filter(
		(h) => h.events.includes(event) && (EVENTS[event] === "server" || covers(h, details.stack?.id)),
	);
	for (const hook of hooks) {
		if ((await waitingFor(hook)) >= MAX_WAITING) {
			logger.warn(`Webhook ${hook.name}: ${MAX_WAITING} messages are waiting already; dropped ${event}`);
			continue;
		}
		await enqueue(hook, event, details);
	}
	if (hooks.length) drain();
};

// Anyone can cause failed sign-ins: past a number, they're counted and sent as one.
const logins = { since: 0, sent: 0, held: 0 };

const loginFailed = async (details) => {
	if (Date.now() - logins.since > LOGIN_WINDOW_MS) {
		await flushLogins();
		Object.assign(logins, { since: Date.now(), sent: 0 });
	}
	if (logins.sent >= LOGINS_PER_WINDOW) {
		logins.held += 1;
		return;
	}
	logins.sent += 1;
	await send("login.failed", { ...details, data: { ...details.data, count: 1 } });
};

const flushLogins = async () => {
	if (!logins.held || Date.now() - logins.since <= LOGIN_WINDOW_MS) return;
	const count = logins.held;
	logins.held = 0;
	await send("login.failed", {
		message: `${plural(count, "more failed sign-in")} in ${LOGIN_WINDOW_MS / 60000} minutes`,
		data: { account: null, ip: null, method: null, locked_out: null, count },
	});
};

// --- watching: what has to be looked for ----------------------------------------------

/** Save what a webhook was told, if that changed. */
const remember = async (hook, part, value) => {
	const state = { ...(hook.state || {}), [part]: value };
	if (JSON.stringify(hook.state?.[part] ?? null) === JSON.stringify(value)) return;
	hook.state = state;
	await webhookModel.query().patch({ state }).where("id", hook.id);
};

const wanting = (hooks, ...events) => hooks.filter((h) => events.some((e) => h.events.includes(e)));

/** New images, from each stack's last check; one message per stack and new image. */
const lookForUpdates = async (hooks, stacks) => {
	for (const hook of wanting(hooks, "stack.update-available")) {
		const told = {};
		for (const stack of stacks.filter((s) => covers(hook, s.id))) {
			const images = stack.meta?.update_images || [];
			if (!images.length) continue;
			const keys = images.map((i) => `${i.service}@${i.digest}`);
			const known = hook.state?.updates?.[stack.id] || [];
			told[stack.id] = keys;
			if (keys.every((k) => known.includes(k))) continue;
			const services = images.map((i) => i.service);
			await send(
				"stack.update-available",
				{
					stack,
					message: `${stack.name}: ${images.length === 1 ? "a new image" : "new images"} for ${services.join(", ")}`,
					data: { count: images.length, images },
				},
				[hook],
			);
		}
		await remember(hook, "updates", told);
	}
};

let checking = false;
/** Stacks whose check failed: not tried again until it would be due. */
const tried = new Map();

/** Nothing else checks for new images by itself, so do it for the stacks a webhook covers. */
const checkForUpdates = async (hooks, stacks) => {
	const wanted = wanting(hooks, "stack.update-available");
	if (checking || !wanted.length) return;
	const due = stacks
		.filter((s) => wanted.some((h) => covers(h, s.id)) && !s.meta?.moved_to && !isBusy(s.id))
		.filter((s) => {
			// A check from before 1.3 counted the new images without saying which.
			const counted = s.meta?.update_count > 0 && !s.meta.update_images;
			const checked = counted ? 0 : Date.parse(s.meta?.update_checked_on || "") || 0;
			return Date.now() - Math.max(checked, tried.get(s.id) || 0) > CHECK_UPDATES_MS;
		})
		.filter((s) => orchestrator.findComposeFile(internalStack.pathOf(s)))
		.slice(0, CHECKS_PER_TICK);
	if (!due.length) return;
	checking = true;
	try {
		const access = await internalAccess();
		for (const stack of due) {
			tried.set(stack.id, Date.now());
			await internalStack
				.checkUpdates(access, stack.id)
				.catch((err) => logger.warn(`Update check of ${stack.name}: ${err.message}`));
		}
	} finally {
		checking = false;
	}
};

/** Free space where CompHost's data and the stacks' files are. */
const disks = () => {
	const found = [];
	for (const path of ["/data", orchestrator.getStacksDir()]) {
		try {
			const st = fs.statfsSync(path);
			const disk = { path, total_bytes: st.blocks * st.bsize, free_bytes: st.bavail * st.bsize };
			// The same disk seen twice is one disk.
			if (!found.some((d) => d.total_bytes === disk.total_bytes && d.free_bytes === disk.free_bytes))
				found.push(disk);
		} catch {
			// not there
		}
	}
	return found.filter((d) => d.total_bytes > 0);
};

const lookAtStorage = async (hooks) => {
	const wanted = wanting(hooks, "storage.low");
	if (!wanted.length) return;
	const found = disks();
	for (const hook of wanted) {
		const told = {};
		for (const disk of found) {
			const free = (disk.free_bytes / disk.total_bytes) * 100;
			const was = !!hook.state?.storage?.[disk.path];
			// Said once, until it's clearly over the limit again.
			if (free >= hook.storage_percent + (was ? 2 : 0)) continue;
			told[disk.path] = true;
			if (was) continue;
			await send(
				"storage.low",
				{
					message: `Only ${free.toFixed(1)}% (${(disk.free_bytes / 1024 ** 3).toFixed(1)} GB) free on the disk with ${disk.path}`,
					data: { ...disk, free_percent: Number(free.toFixed(1)), threshold_percent: hook.storage_percent },
				},
				[hook],
			);
		}
		await remember(hook, "storage", told);
	}
};

const lookAtCertificates = async (hooks) => {
	const wanted = wanting(hooks, "certificate.expiring");
	if (!wanted.length) return;
	const certs = (await certificateModel.query().where("is_deleted", 0).whereNotNull("expires_on"))
		.map((c) => {
			const at = new Date(String(c.expires_on).replace(" ", "T")).getTime();
			return { cert: c, at, days: (at - Date.now()) / DAY_MS };
		})
		// Long expired ones are leftovers nobody serves.
		.filter((c) => c.days <= EXPIRY_STAGES[0] && c.days > -1);
	for (const hook of wanted) {
		const told = {};
		for (const { cert, at, days } of certs) {
			const stage = EXPIRY_STAGES.filter((d) => days <= d).pop();
			const key = `${at}/${stage}`;
			told[cert.id] = key;
			if (hook.state?.certificates?.[cert.id] === key) continue;
			const name = cert.nice_name || (cert.domain_names || []).join(", ");
			await send(
				"certificate.expiring",
				{
					message:
						days <= 0
							? `The certificate for ${name} has expired`
							: `The certificate for ${name} expires in ${plural(Math.max(1, Math.round(days)), "day")}`,
					data: {
						id: cert.id,
						name,
						domains: cert.domain_names || [],
						provider: cert.provider,
						expires_on: new Date(at).toISOString(),
						days_left: Math.max(0, Math.floor(days)),
					},
				},
				[hook],
			);
		}
		await remember(hook, "certificates", told);
	}
};

/**
 * Which services should be up, and which were reported down, per stack:
 * { active, stacks: { [id]: { up: [names], down: [names] } } }. Stored, so a
 * stack that doesn't come back after a restart of the server is noticed.
 */
let watch = null;
/** stack id → service → looks in a row it was down (positive) or back (negative). */
const looks = new Map();
/** What CompHost itself just did to a stack: "off" (stopped) or "on" (started). */
const did = new Map();

const lookAtStacks = async (hooks, stacks) => {
	watch ??= (await internalComphostSetting.getRaw(WATCH_KEY)) || { active: false, stacks: {} };
	const before = JSON.stringify(watch);
	const wanted = wanting(hooks, "stack.down", "stack.recovered");
	const watched = stacks.filter((s) => wanted.some((h) => covers(h, s.id)));
	if (!watched.length) {
		watch = { active: false, stacks: {} };
		did.clear();
		looks.clear();
	} else {
		const containers = await internalStack.liveContainers();
		// No containers at all may just mean Docker isn't answering.
		if (!containers.length && (await orchestrator.run(["info", "--format", "{{.ID}}"])).exitCode !== 0) return;
		const known = watch.stacks;
		watch = { active: true, stacks: {} };
		for (const stack of watched) {
			const was = known[stack.id] || { up: [], down: [] };
			if (isBusy(stack.id)) watch.stacks[stack.id] = was;
			else watch.stacks[stack.id] = await lookAtStack(stack, was, containers);
		}
	}
	if (JSON.stringify(watch) !== before) await internalComphostSetting.setRaw(WATCH_KEY, watch);
};

const lookAtStack = async (stack, was, containers) => {
	const mine = did.get(stack.id);
	did.delete(stack.id);
	const count = looks.get(stack.id) || {};
	looks.set(stack.id, count);
	const ignored = stack.meta?.ignore_services || [];
	const byService = {};
	for (const c of containers.filter((x) => x.stack_id === stack.id && !ignored.includes(x.service))) {
		byService[c.service] = [...(byService[c.service] || []), c];
	}
	const running = (s) => !!byService[s]?.some((c) => c.state === "running");
	// Ran to its end and isn't meant to start again: a one-off job, not a failure.
	const finished = (s) =>
		!!byService[s]?.length &&
		byService[s].every((c) => c.state === "exited" && c.exit_code === 0 && (!c.restart || c.restart === "no"));

	// Stopped here, or gone to another server: nothing is supposed to run.
	if (mine === "off" || stack.meta?.moved_to || stack.meta?.failed_over_to) {
		looks.delete(stack.id);
		return { up: [], down: [] };
	}
	// Started here: everything it has should be up, also what never got that far.
	const names = Object.keys(byService);
	const up = new Set(mine === "on" ? names : [...was.up, ...names.filter(running)]);
	const down = new Set(was.down.filter((s) => up.has(s)));
	const fell = [];
	for (const s of up) {
		if (running(s)) {
			count[s] = Math.min(count[s] || 0, 0) - 1;
			if (down.has(s) && count[s] <= -LOOKS) down.delete(s);
		} else if (finished(s)) {
			up.delete(s);
			down.delete(s);
			delete count[s];
		} else {
			count[s] = Math.max(count[s] || 0, 0) + 1;
			if (!down.has(s) && count[s] >= LOOKS) {
				down.add(s);
				fell.push(s);
			}
		}
	}
	if (fell.length) {
		const services = [...down].map((s) => {
			const c = byService[s]?.find((x) => x.state !== "running");
			return { service: s, state: c?.state || "gone", exit_code: c?.state === "exited" ? c.exit_code : null };
		});
		await send("stack.down", {
			stack,
			message: `${stack.name}: ${fell.join(", ")} ${fell.length === 1 ? "isn't" : "aren't"} running`,
			data: { services, still_running: [...up].filter((s) => !down.has(s)) },
		});
	} else if (was.down.length && !down.size) {
		await send("stack.recovered", {
			stack,
			message: `${stack.name} is running again`,
			data: { services: was.down },
		});
	}
	return { up: [...up].sort(), down: [...down].sort() };
};

const prune = async () => {
	for (const { id } of await webhookModel.query().select("id")) {
		const oldest = await deliveryModel
			.query()
			.select("id")
			.where("webhook_id", id)
			.orderBy("id", "DESC")
			.offset(KEEP_DELIVERIES)
			.limit(1)
			.first();
		if (oldest) {
			await deliveryModel
				.query()
				.delete()
				.where("webhook_id", id)
				.andWhere("id", "<=", oldest.id)
				.andWhereNot("status", "pending");
		}
	}
};

let ticking = false;
const tick = async () => {
	if (ticking) return;
	ticking = true;
	const step = (what, promise) => promise.catch((err) => logger.warn(`Webhooks, ${what}: ${err.message}`));
	try {
		const hooks = await activeHooks();
		const stacks = hooks.length ? await stackModel.query().where("is_deleted", 0) : [];
		await step("stacks", lookAtStacks(hooks, stacks));
		await step("updates", lookForUpdates(hooks, stacks));
		await step("storage", lookAtStorage(hooks));
		await step("certificates", lookAtCertificates(hooks));
		await step("sign-ins", flushLogins());
		await step("clean-up", prune());
		step("update checks", checkForUpdates(hooks, stacks));
		drain();
	} finally {
		ticking = false;
	}
};

// --- managing them ----------------------------------------------------------------------

/** When it happened, as the message says it: with its time zone, unlike the column. */
const sentOn = (d) => JSON.parse(d.body).created_on;

const deliveryShape = (d) => ({
	id: d.id,
	message_id: d.message_id,
	event: d.event,
	created_on: sentOn(d),
	status: d.status,
	attempts: d.attempts,
	status_code: d.status_code ?? null,
	error: d.error || null,
	next_attempt: d.status === "pending" ? new Date(d.next_attempt * 1000).toISOString() : null,
	body: d.body,
});

const shape = (h, { problem, owner, last, key }) => ({
	id: h.id,
	name: h.name,
	url: h.url,
	events: h.events,
	stacks: Array.isArray(h.stacks) ? h.stacks : null,
	storage_percent: h.storage_percent,
	enabled: !!h.enabled,
	owner: owner?.name || null,
	api_key: h.api_key_id ? key?.name || "" : null,
	problem: problem || null,
	last_delivery: last
		? {
				status: last.status,
				created_on: sentOn(last),
				status_code: last.status_code ?? null,
				error: last.error || null,
			}
		: null,
});

const shapes = async (hooks) => {
	if (!hooks.length) return [];
	const [problems, users, keys] = await Promise.all([
		problemsOf(hooks),
		userModel.query().whereIn("id", [...new Set(hooks.map((h) => h.created_by))]),
		apiKeyModel.query().whereIn("id", [...new Set(hooks.map((h) => h.api_key_id).filter(Boolean))]),
	]);
	return Promise.all(
		hooks.map(async (h) =>
			shape(h, {
				problem: problems.get(h.id),
				owner: users.find((u) => u.id === h.created_by),
				key: keys.find((k) => k.id === h.api_key_id),
				last: await deliveryModel.query().where("webhook_id", h.id).orderBy("id", "DESC").first(),
			}),
		),
	);
};

/** What was entered, checked. `key`: the API key that asks, with its limits. */
const clean = async (d, key) => {
	const name = String(d.name || "").trim();
	if (!name) throw new errs.ValidationError("Give the webhook a name");
	if (name.length > 100) throw new errs.ValidationError("The name is too long");
	const events = Array.isArray(d.events) ? [...new Set(d.events)] : [];
	const unknown = events.filter((e) => !Object.hasOwn(EVENTS, String(e)));
	if (unknown.length) {
		throw new errs.ValidationError(`Unknown event ${unknown.join(", ")}: use ${Object.keys(EVENTS).join(", ")}`);
	}
	if (!events.length) throw new errs.ValidationError("Choose at least one event");
	const forServer = events.filter((e) => EVENTS[e] === "server");

	let stacks = null;
	if (d.stacks !== null && d.stacks !== undefined && !Array.isArray(d.stacks)) {
		throw new errs.ValidationError("stacks must be a list of stack ids, or null for all stacks");
	}
	if (Array.isArray(d.stacks) && forServer.length < events.length) {
		stacks = [...new Set(d.stacks.map(Number))];
		if (!stacks.length) throw new errs.ValidationError("Choose at least one stack, or all stacks");
		const found = await stackModel.query().where("is_deleted", 0).whereIn("id", stacks.filter(Number.isInteger));
		if (found.length !== stacks.length) throw new errs.ValidationError("One of the chosen stacks doesn't exist");
	}
	if (key?.stacks) {
		if (forServer.length) {
			throw new errs.ValidationError(
				`This key covers only some stacks, so its webhooks can't get events about the server: ${forServer.join(", ")}`,
			);
		}
		stacks ??= key.stacks;
		if (!stacks.every((id) => key.stacks.includes(id))) {
			throw new errs.ValidationError("This key doesn't cover all of those stacks");
		}
	}

	const percent = d.storage_percent === undefined || d.storage_percent === null ? 10 : Number(d.storage_percent);
	if (!Number.isInteger(percent) || percent < 1 || percent > 50) {
		throw new errs.ValidationError("The free space to warn at must be 1 to 50 percent");
	}
	return {
		name,
		url: checkUrl(d.url),
		events: Object.keys(EVENTS).filter((e) => events.includes(e)),
		stacks,
		storage_percent: percent,
		enabled: d.enabled === undefined || d.enabled ? 1 : 0,
	};
};

const FIELDS = ["name", "url", "events", "stacks", "storage_percent", "enabled"];

/**
 * Admins manage every webhook. An API key with the right to manage webhooks
 * (`key`) sees and changes only those it made.
 */
const find = async (access, id, key) => {
	await access.can("settings:update");
	const query = webhookModel.query().where("id", Number(id) || 0);
	if (key) query.andWhere("api_key_id", key.id);
	const hook = await query.first();
	if (!hook) throw new errs.ItemNotFoundError(id);
	return hook;
};

const audit = (access, action, hook, key) =>
	internalAuditLog.add(access, {
		...(key ? { user_id: key.created_by } : {}),
		action,
		object_type: "webhook",
		object_id: hook.id,
		meta: {
			name: hook.name,
			host: new URL(hook.url).host,
			events: hook.events,
			stacks: hook.stacks ? hook.stacks.length : "all",
			...(key ? { via: `API key ${key.name} (${key.prefix}…)` } : {}),
		},
	});

const internalWebhook = {
	/** The events there are, and what each is about. */
	events: () => Object.entries(EVENTS).map(([name, about]) => ({ name, about })),

	list: async (access, key) => {
		await access.can("settings:update");
		const query = webhookModel.query().orderBy("name", "ASC");
		if (key) query.where("api_key_id", key.id);
		return shapes(await query);
	},

	get: async (access, id, key) => (await shapes([await find(access, id, key)]))[0],

	/** Make one. The answer has its `secret`: the only time it's shown. */
	create: async (access, data, key) => {
		await access.can("settings:update");
		const values = await clean(data || {}, key);
		const secret = newSecret();
		const hook = await webhookModel.query().insertAndFetch({
			...values,
			secret,
			state: {},
			created_by: key ? key.created_by : access.token.getUserId(1),
			api_key_id: key ? key.id : null,
		});
		await audit(access, "created", hook, key);
		return { ...(await shapes([hook]))[0], secret };
	},

	/** Change what's given; the rest stays. */
	update: async (access, id, data, key) => {
		const hook = await find(access, id, key);
		const known = await stackModel.query().select("id").where("is_deleted", 0);
		const now = {
			...hook,
			// Stacks deleted since don't stand in the way of changing something else.
			stacks: Array.isArray(hook.stacks) ? hook.stacks.filter((s) => known.some((k) => k.id === s)) : null,
		};
		const given = Object.fromEntries(FIELDS.filter((f) => data?.[f] !== undefined).map((f) => [f, data[f]]));
		const values = await clean({ ...now, ...given }, key);
		// An admin who saves one whose owner is gone takes it over.
		const problem = key ? null : (await problemsOf([hook])).get(hook.id);
		if (problem) Object.assign(values, { created_by: access.token.getUserId(1), api_key_id: null });
		const saved = await webhookModel.query().patchAndFetchById(hook.id, values);
		await audit(access, "updated", saved, key);
		return (await shapes([saved]))[0];
	},

	remove: async (access, id, key) => {
		const hook = await find(access, id, key);
		await webhookModel.query().deleteById(hook.id);
		await deliveryModel.query().delete().where("webhook_id", hook.id);
		await audit(access, "deleted", hook, key);
		return true;
	},

	/** A new signing secret; the old one stops being used at once. */
	renewSecret: async (access, id, key) => {
		const hook = await find(access, id, key);
		const secret = newSecret();
		await webhookModel.query().patch({ secret }).where("id", hook.id);
		await audit(access, "updated", hook, key);
		return { secret };
	},

	/** Send a test message now, also while it's switched off, and say how it went. */
	test: async (access, id, key) => {
		const hook = await find(access, id, key);
		// Not for drain(): sent once, here.
		const row = await enqueue(
			hook,
			TEST_EVENT,
			{ message: `Test of the webhook ${hook.name}`, data: { events: hook.events, stacks: hook.stacks } },
			nowSec() + 3600,
		);
		return deliveryShape(await attempt(row, { once: true }));
	},

	/** The latest messages, newest first. */
	deliveries: async (access, id, key) => {
		const hook = await find(access, id, key);
		const rows = await deliveryModel.query().where("webhook_id", hook.id).orderBy("id", "DESC").limit(50);
		return rows.map(deliveryShape);
	},

	/** Send one again, with the same id, so a receiver that did get it can tell. */
	resend: async (access, id, deliveryId, key) => {
		const hook = await find(access, id, key);
		const row = await deliveryModel
			.query()
			.where("webhook_id", hook.id)
			.andWhere("id", Number(deliveryId) || 0)
			.first();
		if (!row) throw new errs.ItemNotFoundError(deliveryId);
		await deliveryModel
			.query()
			.patch({ status: "pending", next_attempt: nowSec() + 3600 })
			.where("id", row.id);
		return deliveryShape(await attempt({ ...row, attempts: 0 }));
	},

	init: () => {
		listen(async (event, details) => {
			if (event === "stack.action" && details.data?.ok) {
				did.set(details.stack.id, ["stop", "down", "pause"].includes(details.data.action) ? "off" : "on");
			}
			if (event === "login.failed") await loginFailed(details);
			else await send(event, details);
		});
		setInterval(() => tick().catch((err) => logger.warn(`Webhooks: ${err.message}`)), TICK_MS);
		drain();
		logger.info("Webhooks started (1m tick)");
	},
};

export default internalWebhook;
