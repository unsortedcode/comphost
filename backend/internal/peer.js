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
 * What a paired server may do here. Each side's admin chooses for the other;
 * every /api/peer call needs its scope.
 */
export const PEER_SCOPES = [
	"fleet.view",
	"fleet.manage",
	"fleet.edit",
	"login",
	"stacks.receive",
	"standby",
	"settings.read",
	"settings.write",
	"sync",
	"group",
];
/** A new pairing, unless its admin chooses more: seeing this server in the fleet view. */
export const DEFAULT_SCOPES = ["fleet.view"];
/**
 * Only this server's own admin gives these, pairing by pairing. A group master
 * can't hand them to its members: "fleet.edit" is as good as full control of
 * the server (a compose file can mount anything on it).
 */
export const PERSONAL_SCOPES = ["group", "fleet.edit"];

export const cleanScopes = (list) =>
	Array.isArray(list) ? PEER_SCOPES.filter((s) => list.includes(s)) : [...DEFAULT_SCOPES];

const SCOPE_WORDS = {
	"fleet.view": "see its health and stacks",
	"fleet.manage": "run, stop and update its stacks and read their logs",
	"fleet.edit": "change the compose files and .env of its stacks",
	login: "sign in to it",
	"stacks.receive": "move and copy stacks to it",
	standby: "keep standby copies there",
	"settings.read": "copy its settings",
	"settings.write": "copy settings to it",
	sync: "keep its settings in sync",
	group: "introduce it to its group and set what members may do there",
};

/** Does the paired server `peer` have any of these scopes here? */
export const hasScope = (peer, ...scopes) => scopes.some((s) => (peer?.scopes || []).includes(s));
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
export const normaliseUrl = (url) => {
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
		// What it may do here, and (as it last said) what this server may do there.
		scopes: row.scopes || [],
		granted: row.meta?.granted || null,
		group_member: !!row.group_member,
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
	// Not CompHost's own answer but a web server's page in front of it: its title says it all.
	const page = /<title>([^<]{1,200})<\/title>/i.exec(res.json?.raw || "")?.[1];
	const msg = res.json?.error?.message || res.json?.message || page || res.json?.raw || `HTTP ${res.status}`;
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
	createInvite: async (access, { url, scopes }) => {
		await access.can("settings:update");
		return internalPeer.newInvite({ url, scopes, createdBy: access.token.getUserId(1) });
	},

	/**
	 * The code itself. `scopes` is what the server that uses it may do here;
	 * `expectFingerprint` the certificate it must present (a group master
	 * vouching for it); `note` who asked for the code.
	 */
	newInvite: async ({ url, scopes, createdBy, expectFingerprint = "", note = "" }) => {
		const base = normaliseUrl(url);
		const secret = newKey();
		const expires = new Date(Date.now() + INVITE_MINUTES * 60 * 1000);
		const row = await peerInviteModel.query().insertAndFetch({
			secret_hash: sha256(secret),
			expires_on: localStamp(expires),
			used: 0,
			created_by: createdBy || 1,
			scopes: cleanScopes(scopes),
			expect_fingerprint: expectFingerprint || "",
			note: note || "",
		});
		const code = Buffer.from(JSON.stringify({ v: 1, url: base, invite: row.id, secret })).toString("base64url");
		return { code, expires_on: row.expires_on, minutes: INVITE_MINUTES };
	},

	/**
	 * Pair with the instance that made `code`. `url` is how that instance
	 * reaches this one; `untrustedCert` pins its certificate instead of
	 * requiring a publicly trusted one.
	 */
	pair: async (access, { code, url, name, untrustedCert, scopes }) => {
		await access.can("settings:update");
		const paired = await internalPeer.pairWithCode({
			code,
			url,
			name,
			untrustedCert,
			scopes,
			createdBy: access.token.getUserId(1),
		});
		await internalAuditLog.add(access, {
			action: "paired",
			object_type: "peer",
			object_id: paired.id,
			meta: { name: paired.name, url: paired.url, pinned: paired.pinned, scopes: paired.scopes },
		});
		return paired;
	},

	/**
	 * pair() without the admin check: also how a group member joins another
	 * when its master introduces them (`pin`: the certificate the master knows
	 * the other one by; `meta`: kept on the pairing).
	 */
	pairWithCode: async ({ code, url, name, untrustedCert, scopes, createdBy, pin = "", meta = {} }) => {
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
			created_by: createdBy || 1,
			scopes: cleanScopes(scopes),
			meta: { self_url: selfUrl },
		});
		const pinned = !!(pin || untrustedCert);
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
					untrusted_cert: pinned,
				},
				...(pin ? { pin } : { trustAny: !!untrustedCert }),
			});
			if (res.status !== 200 || !res.json?.peer_id || !res.json?.key) throw errorFrom(res, "Pairing was refused");
			const paired = await peerModel.query().patchAndFetchById(row.id, {
				name: cleanPeerName(res.json.name || row.name),
				remote_id: res.json.peer_id,
				their_key: res.json.key,
				cert_fingerprint: pinned ? res.fingerprint : "",
				status: "paired",
				last_seen: now(),
				meta: {
					...meta,
					self_url: selfUrl,
					version: res.json.version || null,
					granted: res.json.scopes || null,
				},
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
			if (row.expect_fingerprint) {
				// A group master vouched for this server: it must present the
				// certificate the master knows it by.
				const probe = await rawRequest(remoteUrl, "GET", "/api/", {
					pin: row.expect_fingerprint,
					timeoutMs: 15 * 1000,
				});
				fingerprint = probe.fingerprint;
			} else {
				await rawRequest(remoteUrl, "GET", "/api/", { timeoutMs: 15 * 1000 });
			}
		} catch (err) {
			if (row.expect_fingerprint) {
				throw new errs.ValidationError(
					`${remoteUrl} doesn't present the certificate its group knows it by (${err.message})`,
				);
			}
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
		if (await peerModel.query().where("url", remoteUrl).andWhere("status", "paired").first()) {
			throw new errs.ValidationError(`Already paired with ${remoteUrl}`);
		}
		const keyForThem = newKey();
		const scopes = cleanScopes(row.scopes);
		const introducedBy = /^group:\d+$/.test(row.note || "") ? Number(row.note.slice(6)) : 0;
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
			scopes,
			meta: introducedBy ? { introduced_by: introducedBy } : {},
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
			// What the caller may do here.
			scopes,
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
		await internalPeer.noteHello(peer, hello);
		return { ok: true, name: hello.name, version: hello.version, ms: Date.now() - started };
	},

	/**
	 * Keep what a peer said of itself: its admin may have named it, updated it
	 * or changed what this server may do there since pairing.
	 * @returns {Promise<Object>}  the peer as it's kept now
	 */
	noteHello: async (peer, hello) => {
		// The one read at the start may be older than another change of it.
		const { meta } = (await peerModel.query().findById(peer.id)) || peer;
		return peerModel.query().patchAndFetchById(peer.id, {
			last_seen: now(),
			...(hello.name ? { name: cleanPeerName(hello.name) } : {}),
			meta: { ...(meta || {}), version: hello.version || null, granted: hello.scopes || null },
		});
	},

	/** Ask every peer who it is by now. One that doesn't answer stays as it was. */
	refresh: async (access) => {
		await access.can("settings:list");
		const peers = await peerModel.query().where("status", "paired");
		await Promise.all(
			peers.map((p) =>
				internalPeer
					.callOk(p, "GET", "/api/peer/hello", undefined, p.name, { timeoutMs: 8000 })
					.then((hello) => internalPeer.noteHello(p, hello))
					.catch(() => null),
			),
		);
		return internalPeer.list(access);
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

	/** What a peer gets from GET /api/peer/hello: also what it may do here. */
	hello: async (peer) => ({
		name: await internalPeer.selfName(),
		version: pjson.version,
		scopes: peer?.scopes || [],
	}),

	/** Refuses unless the calling server was given one of these scopes here. */
	requireScope: async (peer, ...scopes) => {
		if (hasScope(peer, ...scopes)) return;
		throw new errs.ValidationError(
			`${(await internalPeer.selfName()) || "That server"} hasn't allowed ${peer?.name || "this server"} to ${SCOPE_WORDS[scopes[0]] || scopes[0]} (${scopes.join(" or ")})`,
		);
	},

	/**
	 * This server's admin decides what `peerId` may do here. The other side is
	 * told (best effort); taking away "sync" stops following it.
	 */
	setScopes: async (access, peerId, scopes) => {
		await access.can("settings:update");
		const peer = await internalPeer.getRaw(access, peerId);
		const next = cleanScopes(scopes);
		await peerModel.query().patch({ scopes: next }).where("id", peer.id);
		await internalAuditLog.add(access, {
			action: "updated",
			object_type: "peer",
			object_id: peer.id,
			meta: { name: peer.name, scopes: next, before: peer.scopes || [] },
		});
		if (peer.role === "follower" && !next.includes("sync")) {
			const { default: internalSettingsSync } = await import("./settings-sync.js");
			await internalSettingsSync.stopFollowing(access, peer.id).catch(() => null);
		}
		let told = true;
		await internalPeer
			.call(peer, "POST", "/api/peer/grants", { scopes: next }, { timeoutMs: 10 * 1000 })
			.catch(() => {
				told = false;
			});
		return { scopes: next, told };
	},

	/** The other side changed what this server may do there. */
	receiveGrants: async (peer, scopes) => {
		const fresh = await peerModel.query().findById(peer.id);
		await peerModel
			.query()
			.patch({ meta: { ...(fresh?.meta || {}), granted: cleanScopes(scopes) } })
			.where("id", peer.id);
		return { ok: true };
	},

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
