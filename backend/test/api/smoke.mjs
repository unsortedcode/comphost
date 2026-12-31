// Smoke test against a running CompHost, from outside its container (so the
// calls aren't from loopback and every sign-in rule applies):
//
//   node test/api/smoke.mjs http://127.0.0.1:8081 admin@example.com 'the-password'
//
// The admin must be a fresh first admin without a second factor; the script
// sets one up. Needs only Node 22 (fetch, crypto). Exits 1 on any failure.
//
// CompHost sends webhooks back to this script, to this machine's own address;
// set HOOK_HOST if the container reaches it by another name.
import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import zlib from "node:zlib";

const [BASE = "http://127.0.0.1:81", EMAIL = "admin@example.com", PASSWORD = "changeme"] = process.argv.slice(2);
const API = `${BASE.replace(/\/$/, "")}/api`;

let failed = 0;
// In GitHub Actions a failure is also an annotation: readable on the run's
// page (and through the API) without opening the log.
const annotate = (text) => {
	if (!process.env.GITHUB_ACTIONS) return;
	const escaped = text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
	console.log(`::error title=Smoke test::${escaped}`);
};
let lastCheck = "";
const check = (name, ok, detail = "") => {
	lastCheck = name;
	if (!ok) {
		failed++;
		annotate(`${name}${detail ? ` — ${detail}` : ""}`);
	}
	console.log(`${ok ? "ok  " : "FAIL"}  ${name}${!ok && detail ? ` — ${detail}` : ""}`);
};
// A crash (a thrown error, a call that got no answer) fails the run too, saying
// where it happened and why, rather than leaving a bare exit code.
const crashed = (err) => {
	const where = lastCheck ? `after "${lastCheck}"` : "before the first check";
	const cause = err?.cause ? `\ncause: ${err.cause.stack || err.cause.code || err.cause}` : "";
	const text = `crashed ${where}: ${err?.stack || err}${cause}`;
	annotate(text);
	console.log(`FAIL  ${text}`);
	process.exit(1);
};
process.on("uncaughtException", crashed);
process.on("unhandledRejection", crashed);

const call = async (method, path, opts = {}, tries = 0) => {
	const { body, token, headers = {}, raw } = opts;
	const res = await fetch(API + path, {
		method,
		headers: {
			...(body !== undefined && !raw ? { "Content-Type": "application/json" } : {}),
			...(token ? { Authorization: `Bearer ${token}` } : {}),
			...headers,
		},
		body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
		redirect: "manual",
	});
	// nginx lets through 10 sign-in calls a minute (5 at once): wait like a person would.
	if (res.status === 429 && tries < 12) {
		await res.text();
		await new Promise((ok) => setTimeout(ok, 6500));
		return call(method, path, opts, tries + 1);
	}
	const text = await res.text();
	let json = text;
	try {
		json = JSON.parse(text);
	} catch {}
	return { status: res.status, json, headers: res.headers };
};
const why = (r) => `${r.status} ${r.json?.error?.message || (typeof r.json === "string" ? r.json.slice(0, 120) : "")}`;

/** RFC 6238 code for a base32 secret, as an authenticator app shows it. */
const totp = (secret, at = Date.now()) => {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
	let bits = "";
	for (const c of secret.replace(/=+$/, "").toUpperCase()) bits += alphabet.indexOf(c).toString(2).padStart(5, "0");
	const key = Buffer.from(bits.match(/.{8}/g).map((b) => Number.parseInt(b, 2)));
	const counter = Buffer.alloc(8);
	counter.writeBigUInt64BE(BigInt(Math.floor(at / 30000)));
	const h = crypto.createHmac("sha1", key).update(counter).digest();
	const o = h[h.length - 1] & 15;
	return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, "0");
};

const signIn = async (identity, secret) => {
	const r = await call("POST", "/tokens", { body: { identity, secret } });
	if (r.json?.requires_2fa) return { challenge: r.json.challenge_token };
	return { token: r.json?.token, r };
};

/** Turn on an authenticator app for the signed-in user; returns its secret and backup codes. */
const enableTotp = async (token) => {
	const setup = await call("POST", "/users/me/2fa", { token });
	if (!setup.json?.secret) throw new Error(`2FA setup: ${why(setup)}`);
	const on = await call("POST", "/users/me/2fa/enable", { token, body: { code: totp(setup.json.secret) } });
	if (!on.json?.backup_codes) throw new Error(`2FA enable: ${why(on)}`);
	return { secret: setup.json.secret, backupCodes: on.json.backup_codes };
};

// --- up -------------------------------------------------------------------------
const deadline = Date.now() + 180 * 1000;
let last = "no answer";
for (;;) {
	const r = await call("GET", "/").catch((err) => {
		last = err.cause?.code || err.message;
		return null;
	});
	if (r?.status === 200 && r.json?.status === "OK") break;
	if (r) last = why(r);
	if (Date.now() > deadline) {
		const text = `CompHost didn't answer on ${API} within 3 minutes (last: ${last})`;
		annotate(text);
		console.log(`FAIL  ${text}`);
		process.exit(1);
	}
	await new Promise((ok) => setTimeout(ok, 2000));
}
check("API answers", true);

// --- the admin: a second factor before anything else ------------------------------
const first = await signIn(EMAIL, PASSWORD);
check("admin signs in", !!first.token, first.r && why(first.r));
let admin = first.token;
const held = await call("GET", "/nginx/proxy-hosts", { token: admin });
check("admin without a second factor is held to setting one up", held.status === 403, why(held));
const mfa = await call("GET", "/users/me/mfa", { token: admin });
check("…and is told so", mfa.json?.required === true, why(mfa));
const { secret: adminSecret, backupCodes } = await enableTotp(admin);
const after = await call("GET", "/nginx/proxy-hosts", { token: admin });
check("with an authenticator app the admin gets in", after.status === 200, why(after));

// a fresh sign-in now needs the code
const again = await signIn(EMAIL, PASSWORD);
check("sign-in asks for the code", !!again.challenge);
const wrong = await call("POST", "/tokens/2fa", { body: { challenge_token: again.challenge, code: "000000" } });
check("a wrong code is refused", wrong.status >= 400, why(wrong));
const right = await call("POST", "/tokens/2fa", {
	body: { challenge_token: again.challenge, code: totp(adminSecret) },
});
check("the right code signs in", !!right.json?.token, why(right));
if (right.json?.token) admin = right.json.token;
const viaBackup = await signIn(EMAIL, PASSWORD);
const backup = await call("POST", "/tokens/2fa", {
	body: { challenge_token: viaBackup.challenge, code: backupCodes[0] },
});
check("a backup code signs in", !!backup.json?.token, why(backup));
const reused = await signIn(EMAIL, PASSWORD);
const again2 = await call("POST", "/tokens/2fa", {
	body: { challenge_token: reused.challenge, code: backupCodes[0] },
});
check("…once", again2.status >= 400, why(again2));

// --- unauthenticated surface -------------------------------------------------------
const upload = await call("POST", "/nginx/certificates/validate", {
	raw: "--x\r\nContent-Disposition: form-data; name=\"certificate\"; filename=\"a.pem\"\r\n\r\nx\r\n--x--\r\n",
	headers: { "Content-Type": "multipart/form-data; boundary=x" },
});
check("uploads need a signed-in user", upload.status === 401, why(upload));
const cors = await call("GET", "/", { headers: { Origin: "https://elsewhere.example" } });
check(
	"no credentialed cross-origin access",
	cors.headers.get("access-control-allow-credentials") !== "true" &&
		cors.headers.get("access-control-allow-origin") !== "https://elsewhere.example",
);
const anon = await call("GET", "/users", {});
check("the API needs a token", anon.status === 401 || anon.status === 403, why(anon));

const unknown = await call("POST", "/tokens", { body: { identity: "nobody@example.com", secret: "not-it" } });
const known = await call("POST", "/tokens", { body: { identity: EMAIL, secret: "not-it" } });
check(
	"a failed sign-in doesn't say whether the account exists",
	unknown.status === known.status && JSON.stringify(unknown.json?.error) === JSON.stringify(known.json?.error),
	`${why(unknown)} / ${why(known)}`,
);

// --- one bad request doesn't stop the service ----------------------------------------
/** The API answers now, and still does a moment later. */
const stillUp = async () => {
	await new Promise((ok) => setTimeout(ok, 700));
	return (await call("GET", "/").catch(() => null))?.status === 200;
};
for (const kind of ["proxy-hosts", "redirection-hosts", "dead-hosts", "streams"]) {
	for (const action of ["enable", "disable"]) {
		const r = await call("POST", `/nginx/${kind}/1/${action}`);
		check(`${kind} ${action} needs a signed-in user`, r.status === 401 || r.status === 403, why(r));
	}
}
check("…and refusing it leaves the service up", await stillUp());
const badCookie = await call("GET", "/", { headers: { Cookie: "a=%E0%A4%A" } });
check("a malformed cookie is no error", badCookie.status === 200, why(badCookie));
/** Open the terminal WebSocket without a ticket and send a frame that isn't one. */
const badFrame = await new Promise((done) => {
	const { hostname, port, host } = new URL(BASE);
	let answer = "";
	const socket = net.connect(Number(port) || 80, hostname, () =>
		socket.write(
			`GET /api/stacks/terminal?ticket=none HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
		),
	);
	socket.on("data", (d) => {
		if (!answer) socket.write(Buffer.from([0xff, 0xff, 0, 0, 0, 0]));
		answer += d.toString("latin1");
	});
	socket.on("error", () => null);
	setTimeout(() => {
		socket.destroy();
		done(answer.split("\r\n")[0]);
	}, 1000);
});
check("the terminal's WebSocket answers", badFrame.includes("101"), badFrame);
check("…and a malformed frame leaves the service up", await stillUp());

// --- hosts can't lead to the server itself -------------------------------------------
const socketHost = await call("POST", "/nginx/proxy-hosts", {
	token: admin,
	body: {
		domain_names: ["smoke-socket.invalid"],
		forward_scheme: "http",
		forward_host: "unix:/var/run/docker.sock:/version?x=",
		forward_port: 80,
	},
});
check(
	"a proxy host can't forward to a unix socket",
	socketHost.status === 400 && /socket/.test(socketHost.json?.error?.message || ""),
	why(socketHost),
);

// --- a restricted user and the compose policy --------------------------------------
const stamp = Date.now().toString(36);
const userEmail = `smoke-${stamp}@example.com`;
const userPassword = crypto.randomBytes(12).toString("base64url");
// One without a password first, so the next one's id and its password's differ.
const passwordless = await call("POST", "/users", {
	token: admin,
	body: { name: "No Password", nickname: "smoke", email: `np-${userEmail}`, roles: [], is_disabled: false },
});
const created = await call("POST", "/users", {
	token: admin,
	body: {
		name: "Smoke Test",
		nickname: "smoke",
		email: userEmail,
		roles: [],
		is_disabled: false,
		auth: { type: "password", secret: userPassword },
	},
});
check("admin creates a user", !!created.json?.id, why(created));
check(
	"…who gets their own permissions",
	created.json?.email === userEmail && created.json?.permissions?.visibility === "user",
	why(created),
);
if (passwordless.json?.id) await call("DELETE", `/users/${passwordless.json.id}`, { token: admin });
const userId = created.json?.id;
const granted = await call("PUT", `/users/${userId}/permissions`, {
	token: admin,
	body: { stacks: "manage", stack_trusted: false },
});
check("…and lets them manage stacks", granted.status === 200, why(granted));
const user = (await signIn(userEmail, userPassword)).token;
check("the user signs in without a second factor", !!user);

const privileged = "services:\n  app:\n    image: alpine:3.20\n    privileged: true\n    volumes: [/etc:/hostetc]\n";
const clean = "services:\n  app:\n    image: alpine:3.20\n    command: [sleep, infinity]\n    volumes: [./data:/data]\n";
const refused = await call("POST", "/stacks", { token: user, body: { name: `smoke${stamp}`, compose_content: privileged } });
check(
	"a privileged compose file is refused, naming the rule",
	refused.status === 400 && /privileged/.test(refused.json?.error?.message || ""),
	why(refused),
);
const accepted = await call("POST", "/stacks", { token: user, body: { name: `smoke${stamp}`, compose_content: clean } });
check("a clean one is accepted", !!accepted.json?.id, why(accepted));
// --- a stack's files over the fleet calls (peer 0 is this server) ---
{
	const files = `/fleet/0/stacks/${accepted.json?.id}`;
	const read = await call("GET", `${files}/compose`, { token: admin });
	check("an admin reads a compose file through the fleet", read.json?.content === clean, why(read));
	const stale = await call("PUT", `${files}/compose`, {
		token: admin,
		body: { content: clean, previous: "0".repeat(64) },
	});
	check("…an outdated copy doesn't overwrite it", stale.status === 400, why(stale));
	const saved = await call("PUT", `${files}/compose`, {
		token: admin,
		body: { content: `${clean}# edited\n`, previous: read.json?.version || "" },
	});
	check("…and the current one does", /# edited/.test(saved.json?.content || ""), why(saved));
	const env = await call("PUT", `${files}/env`, {
		token: admin,
		body: { variables: [{ name: "SMOKE", value: "1" }] },
	});
	check("…and sets a value in .env", env.json?.content === "SMOKE=1\n", why(env));
	// Compose file and .env in one save, by the stack's owner.
	const own = `/stacks/${accepted.json?.id}`;
	const broken = await call("PUT", own, {
		token: user,
		body: { compose_content: "services:\n  app: [", env_content: "LATER=1\n" },
	});
	const kept = await call("GET", `${own}/env`, { token: user });
	const intact = broken.status === 400 && kept.json?.content === "SMOKE=1\n";
	check("a broken compose file keeps the .env sent with it out too", intact, why(broken));
	const keyed = `${clean}    environment:\n      LATER: \${LATER:?set it}\n`;
	const both = await call("PUT", own, {
		token: user,
		body: { compose_content: keyed, env_content: "SMOKE=1\nLATER=2\n", env_previous: kept.json?.version || "" },
	});
	check("…and a good one is saved with it", both.json?.missing_required?.length === 0, why(both));
	const sneaky = await call("PUT", own, {
		token: user,
		body: { compose_content: keyed, env_content: "COMPOSE_FILE=/etc/other.yaml\n" },
	});
	const byPolicy = sneaky.status === 400 && /policy[^]*COMPOSE_FILE/.test(sneaky.json?.error?.message || "");
	check("…but not with a .env the policy refuses", byPolicy, why(sneaky));
	const alone = await call("GET", "/fleet/0", { token: admin });
	const listed = alone.json?.stacks?.some((s) => s.id === accepted.json?.id);
	check("one server of the fleet answers alone", alone.json?.self === true && listed, why(alone));
	const aloneUser = await call("GET", "/fleet/0", { token: user });
	check("…and only to an admin", aloneUser.status === 403, why(aloneUser));
	const notAnAdmin = await call("GET", `${files}/env`, { token: user });
	check("the fleet is for admins, even for one's own stack", notAnAdmin.status === 403, why(notAnAdmin));
	const stranger = await call("GET", `/peer${files.replace("/0", "")}/env`, {
		headers: { Authorization: `Peer 1:${"x".repeat(43)}` },
	});
	check("a server that isn't paired gets nothing", stranger.status === 401, why(stranger));
}
if (accepted.json?.id) await call("DELETE", `/stacks/${accepted.json.id}`, { token: admin });

// --- API keys (/api/v1) and the SSO logo --------------------------------------------
const logo = await fetch(`${BASE.replace(/\/$/, "")}/logo.svg`);
check("/logo.svg is served", logo.status === 200 && /svg/.test(logo.headers.get("content-type") || ""), `${logo.status}`);
const health = await call("GET", "/", {});
check("SSO is off until set up", health.json?.sso === null, JSON.stringify(health.json?.sso));
const keyMade = await call("POST", "/api-keys", { token: admin, body: { name: "smoke", level: "read", stacks: null } });
const key = keyMade.json?.key;
check("an admin makes a read-only API key", /^chk_/.test(key || ""), why(keyMade));
const keyList = await call("GET", "/api-keys", { token: admin });
check(
	"…and the list never shows the key",
	Array.isArray(keyList.json) && keyList.json.length > 0 && !JSON.stringify(keyList.json).includes(key || "chk_"),
	why(keyList),
);
const noKey = await call("GET", "/v1/stacks", {});
check("/api/v1 needs a key", noKey.status === 401, why(noKey));
const listed = await call("GET", "/v1/stacks", { headers: { "X-API-Key": key || "" } });
check("a read-only key lists the stacks", Array.isArray(listed.json?.stacks), why(listed));
const about = await call("GET", "/v1", { token: key });
check("…and the server's health", typeof about.json?.host?.cpus === "number", why(about));
const readAct = await call("POST", "/v1/stacks/1/restart", { token: key });
check("…but runs nothing", readAct.status === 403, why(readAct));
const notAdmin = await call("GET", "/api-keys", { token: key });
check("an API key isn't a session", notAdmin.status === 401 || notAdmin.status === 403, why(notAdmin));
// A key belongs to the admin who made it.
const ownerEmail = `smoke-admin-${stamp}@example.com`;
const ownerMade = await call("POST", "/users", {
	token: admin,
	body: {
		name: "Smoke Admin",
		nickname: "smoke",
		email: ownerEmail,
		roles: ["admin"],
		is_disabled: false,
		auth: { type: "password", secret: userPassword },
	},
});
const owner = (await signIn(ownerEmail, userPassword)).token;
if (owner) await enableTotp(owner);
const theirs = await call("POST", "/api-keys", { token: owner, body: { name: "theirs", level: "read", stacks: null } });
const useTheirs = async () => (await call("GET", "/v1/stacks", { token: theirs.json?.key })).status;
check("another admin's key works", (await useTheirs()) === 200, why(theirs));
const setOwner = (body) => call("PUT", `/users/${ownerMade.json?.id}`, { token: admin, body });
await setOwner({ is_disabled: true });
check("…not while that admin is disabled", (await useTheirs()) === 401);
await setOwner({ is_disabled: false });
check("…again once they are enabled", (await useTheirs()) === 200);
await setOwner({ roles: [] });
check("…and not when they are no longer an admin", (await useTheirs()) === 401);
await setOwner({ roles: ["admin"] });
await call("DELETE", `/users/${ownerMade.json?.id}`, { token: admin });
check("…or were deleted", (await useTheirs()) === 401);
const offList = await call("GET", "/api-keys", { token: admin });
check(
	"the list says why it is off",
	offList.json?.find?.((k) => k.id === theirs.json?.id)?.owner_problem === "deleted",
	why(offList),
);
if (theirs.json?.id) await call("DELETE", `/api-keys/${theirs.json.id}`, { token: admin });
if (keyMade.json?.id) await call("DELETE", `/api-keys/${keyMade.json.id}`, { token: admin });
const revoked = await call("GET", "/v1/stacks", { token: key });
check("a revoked key is refused", revoked.status === 401, why(revoked));

// --- webhooks: signed, not to the server itself, and within the key's rights --------
const inbox = [];
const receiver = http.createServer((req, res) => {
	let body = "";
	req.on("data", (d) => {
		body += d;
	});
	req.on("end", () => {
		inbox.push({ headers: req.headers, body });
		res.writeHead(204).end();
	});
});
await new Promise((ok) => receiver.listen(0, "0.0.0.0", ok));
// This machine as the container sees it. HOOK_HOST names it where that isn't its own address.
const myAddress =
	process.env.HOOK_HOST ||
	Object.values(os.networkInterfaces())
		.flat()
		.find((a) => a.family === "IPv4" && !a.internal)?.address;
const inboxUrl = `http://${myAddress}:${receiver.address().port}/hook`;
const hookBody = (more) => ({ name: "smoke", url: inboxUrl, events: ["login.failed"], ...more });
const hook = await call("POST", "/webhooks", { token: admin, body: hookBody() });
check("an admin adds a webhook", /^whsec_/.test(hook.json?.secret || ""), why(hook));
const hookTest = await call("POST", `/webhooks/${hook.json?.id}/test`, { token: admin });
check(
	"…its test message arrives",
	hookTest.json?.status === "ok" && inbox.length === 1,
	hookTest.json?.error || why(hookTest),
);
const stranger = `hook-${Date.now().toString(36)}@example.com`;
await call("POST", "/tokens", { body: { identity: stranger, secret: "not-the-password" } });
const toldOf = () => inbox.find((m) => JSON.parse(m.body).data?.account === stranger);
for (let i = 0; i < 40 && !toldOf(); i++) await new Promise((ok) => setTimeout(ok, 250));
const told = toldOf() || { headers: {}, body: "" };
check("…and a failed sign-in is told", !!told.body, `${inbox.length} messages`);
const signature = crypto
	.createHmac("sha256", Buffer.from(String(hook.json?.secret).slice(6), "base64"))
	.update(`${told.headers["webhook-id"]}.${told.headers["webhook-timestamp"]}.${told.body}`)
	.digest("base64");
check("…with a signature that checks out", told.headers["webhook-signature"] === `v1,${signature}`);
const inward = await call("POST", "/webhooks", { token: admin, body: hookBody({ url: "http://127.0.0.1:3000/" }) });
check("a webhook can't go to the server itself", inward.status === 400, why(inward));
const hookKey = async (body) =>
	(await call("POST", "/api-keys", { token: admin, body: { name: "smoke-hooks", level: "read", stacks: null, ...body } }))
		.json;
const without = await hookKey();
const withRight = await hookKey({ webhooks: true });
const noRight = await call("GET", "/v1/webhooks", { token: without?.key });
check("a key needs the right to manage webhooks", noRight.status === 403, why(noRight));
const byKey = await call("POST", "/v1/webhooks", { token: withRight?.key, body: hookBody({ name: "by key" }) });
const keySees = await call("GET", "/v1/webhooks", { token: withRight?.key });
check(
	"…and sees only those it made",
	!!byKey.json?.id && keySees.json?.webhooks?.map((h) => h.id).join() === String(byKey.json.id),
	why(byKey),
);
await call("DELETE", `/api-keys/${withRight?.id}`, { token: admin });
const hooksLeft = await call("GET", "/webhooks", { token: admin });
check(
	"revoking a key turns its webhooks off",
	hooksLeft.json?.find?.((h) => h.id === byKey.json?.id)?.problem === "key-revoked",
	why(hooksLeft),
);
await call("DELETE", `/api-keys/${without?.id}`, { token: admin });
for (const h of [hook, byKey]) if (h.json?.id) await call("DELETE", `/webhooks/${h.json.id}`, { token: admin });
receiver.closeAllConnections();
receiver.close();

// --- observability: metrics and logs pushed over OTLP, with a sign-in ----------------
const pushes = [];
const otlp = http.createServer((req, res) => {
	const chunks = [];
	req.on("data", (c) => chunks.push(c));
	req.on("end", () => {
		const signedIn = req.headers.authorization === `Basic ${Buffer.from("smoke:pä:ss").toString("base64")}`;
		if (signedIn) pushes.push({ path: req.url, headers: req.headers, body: zlib.gunzipSync(Buffer.concat(chunks)) });
		res.writeHead(signedIn ? 200 : 401).end();
	});
});
await new Promise((ok) => otlp.listen(0, "0.0.0.0", ok));
const otlpUrl = `http://${myAddress}:${otlp.address().port}/otlp`;
const goal = { name: "smoke", url: `${otlpUrl}/v1/metrics`, auth: "basic", username: "smoke", secret: "pä:ss" };
const place = await call("POST", "/observability/destinations", { token: admin, body: goal });
check("an admin adds where metrics go", place.json?.url === otlpUrl, why(place));
check("…and its password isn't shown again", !!place.json && !JSON.stringify(place.json).includes(goal.secret));
const placeUrl = `/observability/destinations/${place.json?.id}`;
const pushed = await call("POST", `${placeUrl}/test`, { token: admin });
check("…they arrive, signed in", pushed.json?.metrics?.ok === true && pushes.length > 0, why(pushed));
check("…and no logs, which weren't chosen", pushed.json?.logs === null, why(pushed));
const push = pushes[0] || { headers: {}, body: Buffer.alloc(0) };
check(
	"…as OTLP metrics of this server",
	push.path === "/otlp/v1/metrics" &&
		push.headers["content-type"] === "application/x-protobuf" &&
		["system.memory.limit", "system.cpu.load_average.1m", "system.filesystem.usage", "service.instance.id"].every((s) =>
			push.body.includes(s),
		),
	push.path,
);
const nothing = await call("PUT", placeUrl, { token: admin, body: { send_host: false, send_stacks: false } });
check("something has to be sent", nothing.status === 400, why(nothing));
pushes.length = 0;
const logsOnly = { send_host: false, send_stacks: false, send_logs: true };
await call("PUT", placeUrl, { token: admin, body: logsOnly });
const logged = await call("POST", `${placeUrl}/test`, { token: admin });
const line = pushes.find((p) => p.path === "/otlp/v1/logs");
check(
	"logs go there too, once chosen",
	logged.json?.logs?.ok === true && logged.json.metrics === null && !!line?.body.includes("service.name"),
	why(logged),
);
await call("PUT", placeUrl, { token: admin, body: { secret: "wrong" } });
const turnedAway = await call("POST", `${placeUrl}/test`, { token: admin });
check("a wrong password is said", /401/.test(turnedAway.json?.logs?.error || ""), why(turnedAway));
const elsewhere = await call("PUT", placeUrl, { token: admin, body: { url: "http://elsewhere.example/otlp" } });
check("the password isn't taken along to another server", elsewhere.status === 400, why(elsewhere));
const toItself = await call("PUT", placeUrl, { token: admin, body: { url: "http://127.0.0.1:3000/", secret: "x" } });
check("metrics can't go to the server itself", toItself.status === 400, why(toItself));
if (user) {
	const peek = await call("GET", "/observability", { token: user });
	check("only admins see where metrics go", peek.status === 403, why(peek));
	const optOut = await call("PUT", "/observability/stacks", { token: user, body: { stacks: [] } });
	check("…and only they choose what stacks send", optOut.status === 403, why(optOut));
}
if (place.json?.id) await call("DELETE", placeUrl, { token: admin });
otlp.closeAllConnections();
otlp.close();

// --- an admin resets someone's second factor ---------------------------------------
if (user) {
	await enableTotp(user);
	const before = await call("GET", `/users/${userId}/mfa`, { token: admin });
	check("the user has an authenticator app", before.json?.totp === true, why(before));
	const self = await call("POST", `/users/${userId}/2fa/reset`, { token: user });
	check("a user can't reset it themselves this way", self.status === 403 || self.status === 400, why(self));
	const reset = await call("POST", `/users/${userId}/2fa/reset`, { token: admin });
	check("an admin resets it", reset.json?.ok === true && reset.json?.removed_totp === true, why(reset));
	const old = await call("GET", "/users/me", { token: user });
	check("…which ends the user's sessions", [400, 401, 403].includes(old.status), why(old));
	const renewed = await call("GET", "/tokens", { token: user });
	check("…and they can't be renewed", renewed.status === 401, why(renewed));
	const plain = await signIn(userEmail, userPassword);
	check("…and they sign in with the password alone", !!plain.token);
}
if (userId) await call("DELETE", `/users/${userId}`, { token: admin });

console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
