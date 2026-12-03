// Pairing CompHost instances.
//
// B creates a one-time pairing code (its address, an invite id and a secret).
// A pastes it: A calls B's /api/peer/pair with the secret, its own address and
// the key B must use to call A; B answers with the key A must use to call B.
// From then on every call carries `Authorization: Peer <id>:<key>`, where <id>
// is the caller's row on the receiving side. Keys are stored hashed on the side
// that checks them.
//
// TLS: the other side's certificate must be publicly trusted, unless pairing
// was confirmed as "not trusted" — then the certificate seen while pairing is
// pinned by its SHA-256 fingerprint and every later call must present it.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import errs from "../lib/error.js";
import { global as logger } from "../logger.js";
import now from "../models/now_helper.js";
import peerModel from "../models/peer.js";
import peerInviteModel from "../models/peer_invite.js";
import pjson from "../package.json" with { type: "json" };
import { repoDirOf } from "../routes/peer-repo.js";
import internalAuditLog from "./audit-log.js";
import internalComphostSetting from "./comphost-setting.js";

const INVITE_MINUTES = 10;
/**
 * Another server's name as we show and mail it: one line of printable text, at
 * most 100 characters. It ends up in mail subjects and audit entries.
 */
export const cleanPeerName = (name) =>
	Array.from(String(name ?? ""))
		.map((c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? " " : c))
		.join("")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 100) || "peer";

const TIMEOUT_MS = 30 * 1000;
/** No answer from another server is bigger than this (fleet summaries, logs). */
const MAX_ANSWER_BYTES = 32 * 1024 * 1024;
/** A TLS handshake that hasn't finished by then never will. */
const HANDSHAKE_MS = 15 * 1000;

const sha256 = (s) => createHash("sha256").update(String(s)).digest("hex");
const newKey = () => randomBytes(32).toString("base64url");
const sameHash = (a, b) => {
	const x = Buffer.from(String(a), "hex");
	const y = Buffer.from(String(b), "hex");
	return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
};

/** Wall-clock string "YYYY-MM-DD HH:MM:SS" in local time, like now(). */
const localStamp = (d) => {
	const pad = (n) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

/**
 * A paired server's address: https only (the pairing key travels with every
 * call), and never a loopback name — that would be "this machine" to whichever
 * server uses it.
 */
const normaliseUrl = (url) => {
	let u;
	try {
		u = new URL(String(url || "").trim());
	} catch {
		throw new errs.ValidationError("That isn't a valid address");
	}
	if (u.protocol !== "https:") {
		throw new errs.ValidationError(
			`Pairing needs both servers on https:// (${u.host || "that address"} isn't): secure the admin panel first`,
		);
	}
	const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
	if (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		/^127\./.test(host) ||
		host === "::1" ||
		host === "0.0.0.0"
	) {
		throw new errs.ValidationError(
			"Open this page at the address the other server should use (its https:// admin domain), not localhost",
		);
	}
	return `${u.protocol}//${u.host}`;
};

const safePeer = (row) =>
	row && {
		id: row.id,
		created_on: row.created_on,
		name: row.name,
		url: row.url,
		status: row.status,
		last_seen: row.last_seen,
		pinned: !!row.cert_fingerprint,
		role: row.role || "independent",
		sync_categories: row.sync_categories || [],
		// Never the transfer repository's password.
		meta: Object.fromEntries(Object.entries(row.meta || {}).filter(([k]) => k !== "repo_password")),
	};

/**
 * createConnection for https.request: connect, finish the TLS handshake, then
 * hand the socket over only if its certificate has the pinned fingerprint
 * (any certificate when `pin` is empty — the moment of pairing).
 */
const pinnedConnection = (pin, seen) => (opts, done) => {
	let called = false;
	const finish = (err, socket) => {
		if (called) return;
		called = true;
		done(err, socket);
	};
	const socket = tls.connect({
		host: opts.host,
		port: Number(opts.port) || 443,
		servername: net.isIP(opts.host) ? undefined : opts.host,
		rejectUnauthorized: false,
	});
	socket.setTimeout(HANDSHAKE_MS, () => {
		socket.destroy();
		finish(new Error(`No TLS handshake with ${opts.host} within ${HANDSHAKE_MS / 1000} s`));
	});
	socket.once("secureConnect", () => {
		socket.setTimeout(0);
		const fp = socket.getPeerCertificate()?.fingerprint256 || "";
		seen(fp);
		if (pin && fp !== pin) {
			socket.destroy();
			finish(new Error("The other side's certificate changed since pairing; re-pair to trust the new one"));
			return;
		}
		finish(null, socket);
	});
	socket.once("error", (err) => finish(err));
};

/**
 * One HTTP(S) call to another CompHost.
 * @param   {string}  url          base, e.g. "https://b.example.com"
 * @param   {string}  method
 * @param   {string}  path         e.g. "/api/peer/hello"
 * @param   {Object}  [o]
 * @param   {Object}  [o.body]     sent as JSON
 * @param   {string}  [o.auth]     Authorization header value
 * @param   {string}  [o.pin]      required certificate fingerprint ("AA:BB:…")
 * @param   {boolean} [o.trustAny] accept any certificate (pairing, "not trusted")
 * @param   {number}  [o.timeoutMs]  for the whole call, not just between packets
 * @returns {Promise<{status: number, json: any, fingerprint: string}>}
 */
const rawRequest = (url, method, path, o = {}) =>
	new Promise((resolveCall, rejectCall) => {
		// A server that answers a byte at a time, or never finishes, still
		// can't hold the call open past its deadline.
		let deadline = null;
		const settle = (fn) => (value) => {
			if (!deadline) return;
			clearTimeout(deadline);
			deadline = null;
			fn(value);
		};
		const resolve = settle(resolveCall);
		const reject = settle(rejectCall);
		const target = new URL(path, url);
		const isHttps = target.protocol === "https:";
		const payload = o.body === undefined ? null : Buffer.from(JSON.stringify(o.body));
		const lax = !!(o.pin || o.trustAny);
		let fingerprint = "";
		const req = (isHttps ? https : http).request(
			target,
			{
				method,
				headers: {
					Accept: "application/json",
					...(payload ? { "Content-Type": "application/json", "Content-Length": payload.length } : {}),
					...(o.auth ? { Authorization: o.auth } : {}),
				},
				timeout: o.timeoutMs || TIMEOUT_MS,
				// defaultPort: without it, a custom connection to an https URL with no
				// port would be made to port 80.
				...(isHttps ? { rejectUnauthorized: !lax, defaultPort: 443 } : {}),
				// A certificate that isn't publicly trusted: do the TLS handshake
				// ourselves and check the fingerprint before a byte of the request
				// (whose Authorization header is a secret) is written.
				...(isHttps && lax
					? {
							createConnection: pinnedConnection(o.pin, (fp) => {
								fingerprint = fp;
							}),
						}
					: {}),
			},
			(res) => {
				const chunks = [];
				let size = 0;
				res.on("data", (c) => {
					size += c.length;
					if (size > MAX_ANSWER_BYTES) {
						req.destroy(new Error(`${target.host} sent more than ${MAX_ANSWER_BYTES >> 20} MB`));
						return;
					}
					chunks.push(c);
				});
				res.on("error", (err) => req.destroy(err));
				res.on("end", () => {
					const text = Buffer.concat(chunks).toString();
					let json = null;
					try {
						json = text ? JSON.parse(text) : null;
					} catch {
						json = { raw: text.slice(0, 300) };
					}
					resolve({ status: res.statusCode || 0, json, fingerprint });
				});
			},
		);
		req.on("timeout", () => req.destroy(new Error(`No answer from ${target.host}`)));
		req.on("error", (err) => {
			const hint =
				err.code === "SELF_SIGNED_CERT_IN_CHAIN" ||
				err.code === "DEPTH_ZERO_SELF_SIGNED_CERT" ||
				err.code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" ||
				err.code === "CERT_HAS_EXPIRED" ||
				err.code === "ERR_TLS_CERT_ALTNAME_INVALID"
					? " — its certificate isn't trusted; pair with “certificate not publicly trusted” to pin it"
					: "";
			reject(new errs.ValidationError(`Couldn't reach ${target.host}: ${err.message}${hint}`));
		});
		deadline = setTimeout(
			() =>
				req.destroy(
					new Error(`${target.host} took longer than ${Math.round((o.timeoutMs || TIMEOUT_MS) / 1000)} s`),
				),
			o.timeoutMs || TIMEOUT_MS,
		);
		if (payload) req.write(payload);
		req.end();
	});

const errorFrom = (res, what) => {
	const msg = res.json?.error?.message || res.json?.message || res.json?.raw || `HTTP ${res.status}`;
	return new errs.ValidationError(`${what}: ${msg}`);
};

const internalPeer = {
	/** This instance's name as other instances show it. */
	selfName: async () => (await internalComphostSetting.getRaw("instance"))?.name || "",

	setSelfName: async (access, name) => {
		await access.can("settings:update");
		const clean = String(name || "")
			.trim()
			.slice(0, 100);
		await internalComphostSetting.setRaw("instance", { name: clean });
		return { name: clean };
	},

	list: async (access) => {
		await access.can("settings:list");
		const rows = await peerModel.query().where("status", "paired").orderBy("name");
		return { self: await internalPeer.selfName(), peers: rows.map(safePeer) };
	},

	/**
	 * A one-time pairing code for another instance to paste. `url` is the
	 * address this instance is reached at (the admin page's own origin).
	 */
	createInvite: async (access, { url }) => {
		await access.can("settings:update");
		const base = normaliseUrl(url);
		const secret = newKey();
		const expires = new Date(Date.now() + INVITE_MINUTES * 60 * 1000);
		const row = await peerInviteModel.query().insertAndFetch({
			secret_hash: sha256(secret),
			expires_on: localStamp(expires),
			used: 0,
			created_by: access.token.getUserId(1),
		});
		const code = Buffer.from(JSON.stringify({ v: 1, url: base, invite: row.id, secret })).toString("base64url");
		return { code, expires_on: row.expires_on, minutes: INVITE_MINUTES };
	},

	/**
	 * Pair with the instance that made `code`. `url` is how that instance
	 * reaches this one; `untrustedCert` pins its certificate instead of
	 * requiring a publicly trusted one.
	 */
	pair: async (access, { code, url, name, untrustedCert }) => {
		await access.can("settings:update");
		let invite;
		try {
			invite = JSON.parse(Buffer.from(String(code || "").trim(), "base64url").toString());
		} catch {
			throw new errs.ValidationError("That isn't a pairing code");
		}
		if (invite?.v !== 1 || !invite.url || !invite.invite || !invite.secret) {
			throw new errs.ValidationError("That isn't a pairing code");
		}
		const remoteUrl = normaliseUrl(invite.url);
		const selfUrl = normaliseUrl(url);
		if (remoteUrl === selfUrl) throw new errs.ValidationError("That code is from this instance");
		if (await peerModel.query().where("url", remoteUrl).andWhere("status", "paired").first()) {
			throw new errs.ValidationError(`Already paired with ${remoteUrl}`);
		}
		const selfName = (name && String(name).trim()) || (await internalPeer.selfName()) || new URL(selfUrl).hostname;

		const keyForThem = newKey();
		const row = await peerModel.query().insertAndFetch({
			name: new URL(remoteUrl).hostname,
			url: remoteUrl,
			our_key_hash: sha256(keyForThem),
			status: "pending",
			created_by: access.token.getUserId(1),
			meta: { self_url: selfUrl },
		});
		try {
			const res = await rawRequest(remoteUrl, "POST", "/api/peer/pair", {
				body: {
					invite: invite.invite,
					secret: invite.secret,
					name: selfName,
					url: selfUrl,
					peer_id: row.id,
					key: keyForThem,
					// May the other side pin this server's certificate if it isn't
					// publicly trusted? Only when this admin accepted that for theirs.
					untrusted_cert: !!untrustedCert,
				},
				trustAny: !!untrustedCert,
			});
			if (res.status !== 200 || !res.json?.peer_id || !res.json?.key) throw errorFrom(res, "Pairing was refused");
			const paired = await peerModel.query().patchAndFetchById(row.id, {
				name: cleanPeerName(res.json.name || row.name),
				remote_id: res.json.peer_id,
				their_key: res.json.key,
				cert_fingerprint: untrustedCert ? res.fingerprint : "",
				status: "paired",
				last_seen: now(),
				meta: { self_url: selfUrl, version: res.json.version || null },
			});
			await internalAuditLog.add(access, {
				action: "paired",
				object_type: "peer",
				object_id: paired.id,
				meta: { name: paired.name, url: paired.url, pinned: !!paired.cert_fingerprint },
			});
			return safePeer(paired);
		} catch (err) {
			await peerModel.query().deleteById(row.id);
			throw err;
		}
	},

	/** The other side of pair(): check the invite, store the caller, answer with our key. */
	acceptPair: async ({ invite, secret, name, url, peer_id, key, untrusted_cert }) => {
		const row = await peerInviteModel.query().findById(Number(invite) || 0);
		const valid =
			row &&
			!row.used &&
			new Date(row.expires_on.replace(" ", "T")) > new Date() &&
			sameHash(sha256(secret), row.secret_hash);
		if (!valid) throw new errs.AuthError("The pairing code is wrong, used or expired");
		// Used exactly once, even when two requests race with the same code.
		const claimed = await peerInviteModel.query().patch({ used: 1 }).where("id", row.id).andWhere("used", 0);
		if (!claimed) throw new errs.AuthError("The pairing code is wrong, used or expired");
		const remoteUrl = normaliseUrl(url);
		// Calls go both ways, so check this side can reach the caller over https
		// now — and pin its certificate if it isn't publicly trusted and the
		// caller's admin accepted that.
		let fingerprint = "";
		try {
			await rawRequest(remoteUrl, "GET", "/api/", { timeoutMs: 15 * 1000 });
		} catch (err) {
			if (!untrusted_cert) {
				throw new errs.ValidationError(
					`This server can't reach ${remoteUrl} over trusted https (${err.message}); if its certificate isn't publicly trusted, tick that when pairing`,
				);
			}
			const probe = await rawRequest(remoteUrl, "GET", "/api/", { trustAny: true, timeoutMs: 15 * 1000 }).catch(
				(e) => {
					throw new errs.ValidationError(`This server can't reach ${remoteUrl}: ${e.message}`);
				},
			);
			fingerprint = probe.fingerprint;
		}
		const keyForThem = newKey();
		const peer = await peerModel.query().insertAndFetch({
			name: cleanPeerName(name || new URL(remoteUrl).hostname),
			url: remoteUrl,
			remote_id: Number(peer_id) || 0,
			our_key_hash: sha256(keyForThem),
			their_key: String(key || ""),
			cert_fingerprint: fingerprint,
			status: "paired",
			last_seen: now(),
			created_by: row.created_by,
			meta: {},
		});
		logger.info(`Paired with ${peer.name} (${peer.url})`);
		await internalAuditLog.add(internalPeer.systemAccess(row.created_by), {
			action: "paired",
			object_type: "peer",
			object_id: peer.id,
			meta: { name: peer.name, url: peer.url, by: "pairing code" },
		});
		return {
			peer_id: peer.id,
			key: keyForThem,
			// Only our own name: remoteUrl is the caller's address, not ours. Without a
			// name set, the caller falls back to our hostname, which it knows.
			name: await internalPeer.selfName(),
			version: pjson.version,
		};
	},

	/** Audit entries made on a peer's behalf are attributed to the admin who paired. */
	systemAccess: (userId) => ({ token: { getUserId: () => userId || 1 } }),

	/**
	 * The peer making a request, from `Authorization: Peer <id>:<key>` or HTTP
	 * Basic with the same pair (restic's REST client speaks Basic). Null if none.
	 */
	authenticate: async (header) => {
		const h = String(header || "");
		let pair = "";
		if (h.startsWith("Peer ")) pair = h.slice(5);
		else if (h.startsWith("Basic ")) pair = Buffer.from(h.slice(6), "base64").toString();
		const i = pair.indexOf(":");
		if (i < 1) return null;
		const id = Number.parseInt(pair.slice(0, i), 10);
		const key = pair.slice(i + 1);
		const peer = id ? await peerModel.query().findById(id) : null;
		if (!peer || peer.status !== "paired" || !sameHash(sha256(key), peer.our_key_hash)) return null;
		// Pairings from before https was required: the key may have crossed the
		// network in the clear. Refused until they're re-paired.
		if (peer.url.startsWith("http:") || String(peer.meta?.self_url || "").startsWith("http:")) return null;
		// last_seen is a coarse "is it alive" — don't write on every request.
		const seen = peer.last_seen ? new Date(peer.last_seen.replace(" ", "T")).getTime() : 0;
		if (Date.now() - seen > 60 * 1000) await peerModel.query().patch({ last_seen: now() }).where("id", peer.id);
		return peer;
	},

	/** Call a paired instance. Throws on transport errors; returns status + JSON. */
	call: async (peer, method, path, body, opts = {}) => {
		if (!String(peer.url).startsWith("https:")) {
			throw new errs.ValidationError(`${peer.name} was paired over plain http: unpair and pair again over https`);
		}
		return internalPeer.rawCall(peer, method, path, body, opts);
	},

	rawCall: (peer, method, path, body, opts = {}) =>
		rawRequest(peer.url, method, path, {
			body,
			auth: `Peer ${peer.remote_id}:${peer.their_key}`,
			pin: peer.cert_fingerprint || undefined,
			...opts,
		}).then((res) => res),

	/** Call and require a 200, with the peer's error message otherwise. */
	callOk: async (peer, method, path, body, what, opts) => {
		const res = await internalPeer.call(peer, method, path, body, opts);
		if (res.status !== 200) throw errorFrom(res, what || peer.name);
		return res.json;
	},

	/** A paired peer by id (admin), with its secrets — for internal callers. */
	getRaw: async (access, id) => {
		await access.can("settings:update");
		const peer = await peerModel.query().findById(id);
		if (!peer || peer.status !== "paired") throw new errs.ItemNotFoundError(id);
		return peer;
	},

	/** Check the pairing works both ways round from here. */
	test: async (access, id) => {
		const peer = await internalPeer.getRaw(access, id);
		const started = Date.now();
		const hello = await internalPeer.callOk(peer, "GET", "/api/peer/hello", undefined, "The pairing didn't work");
		await peerModel
			.query()
			.patch({
				last_seen: now(),
				// The other side may have been given a name since pairing.
				...(hello.name ? { name: cleanPeerName(hello.name) } : {}),
				meta: { ...(peer.meta || {}), version: hello.version },
			})
			.where("id", peer.id);
		return { ok: true, name: hello.name, version: hello.version, ms: Date.now() - started };
	},

	/**
	 * The pinned peer's certificate as PEM, fetched over a connection that
	 * checks the pin — for tools that verify TLS themselves (restic's --cacert).
	 */
	certificatePem: (peer) =>
		new Promise((resolve, reject) => {
			const u = new URL(peer.url);
			pinnedConnection(peer.cert_fingerprint, () => null)(
				{ host: u.hostname, port: Number(u.port) || 443 },
				(err, socket) => {
					if (err) {
						reject(new errs.ValidationError(`Couldn't reach ${u.host}: ${err.message}`));
						return;
					}
					const der = socket.getPeerCertificate(true)?.raw;
					socket.destroy();
					if (!der) {
						reject(new errs.ValidationError(`${u.host} presented no certificate`));
						return;
					}
					const b64 = der
						.toString("base64")
						.match(/.{1,64}/g)
						.join("\n");
					resolve(`-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`);
				},
			);
		}),

	/** What a peer gets from GET /api/peer/hello. */
	hello: async () => ({ name: await internalPeer.selfName(), version: pjson.version }),

	/** Unpair: forget the peer here and tell it to forget us (best effort). */
	remove: async (access, id) => {
		await access.can("settings:update");
		const peer = await peerModel.query().findById(id);
		if (!peer) throw new errs.ItemNotFoundError(id);
		let told = false;
		if (peer.status === "paired") {
			try {
				const res = await internalPeer.call(peer, "POST", "/api/peer/unpaired", {}, { timeoutMs: 10 * 1000 });
				told = res.status === 200;
			} catch (err) {
				logger.warn(`Couldn't tell ${peer.name} about the unpairing: ${err.message}`);
			}
		}
		await peerModel.query().deleteById(peer.id);
		// The stacks it sent here were restored already; the transfer repository goes.
		fs.rmSync(repoDirOf(peer.id), { recursive: true, force: true });
		await internalAuditLog.add(access, {
			action: "unpaired",
			object_type: "peer",
			object_id: peer.id,
			meta: { name: peer.name, url: peer.url, told },
		});
		return { ok: true, told };
	},

	/** The other side unpaired: drop it here too. */
	forget: async (peer) => {
		await peerModel.query().deleteById(peer.id);
		// The stacks it sent here were restored already; the transfer repository goes.
		fs.rmSync(repoDirOf(peer.id), { recursive: true, force: true });
		logger.info(`${peer.name} unpaired from this instance`);
		await internalAuditLog.add(internalPeer.systemAccess(peer.created_by), {
			action: "unpaired",
			object_type: "peer",
			object_id: peer.id,
			meta: { name: peer.name, url: peer.url, by: "the other side" },
		});
		return { ok: true };
	},
};

export default internalPeer;
