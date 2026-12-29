// Sign-in through an OpenID Connect provider (authorization code flow with
// PKCE). Only existing users sign in this way, matched by the email address
// the provider vouches for; nobody is created. The provider's own two-factor
// rules apply to these sessions (token attrs.sso, see internal/mfa.js).
import { createHash, createPublicKey, randomBytes } from "node:crypto";
import jwt from "jsonwebtoken";
import Access from "../lib/access.js";
import errs from "../lib/error.js";
import { report } from "../lib/events.js";
import { global as logger } from "../logger.js";
import userModel from "../models/user.js";
import internalAuditLog from "./audit-log.js";
import internalComphostSetting from "./comphost-setting.js";

const SETTING_KEY = "oidc";
const FETCH_MS = 10 * 1000;
const DISCOVERY_MS = 60 * 60 * 1000;
const STATE_MS = 10 * 60 * 1000;
const ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512"];

/** Why a sign-in didn't work, as a code the sign-in page explains. */
export class OidcError extends Error {
	constructor(code, message) {
		super(message || code);
		this.code = code;
	}
}

/** state → { nonce, verifier, to, at, source }, oldest first */
const pending = new Map();
/** Sign-ins one address may have open, and all of them together. */
const MAX_PER_SOURCE = 20;
const MAX_PENDING = 20000;

/** Forget what expired, and the oldest ones over the limits: never refuse a new one. */
const makeRoom = (source) => {
	const mine = [];
	for (const [k, v] of pending) {
		if (Date.now() - v.at > STATE_MS) pending.delete(k);
		else if (v.source === source) mine.push(k);
	}
	for (const k of mine.slice(0, Math.max(0, mine.length - MAX_PER_SOURCE + 1))) pending.delete(k);
	for (const k of pending.keys()) {
		if (pending.size < MAX_PENDING) break;
		pending.delete(k);
	}
};
/** issuer → { at, doc, jwks } */
const discovered = new Map();

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const trimSlash = (s) => String(s || "").replace(/\/+$/, "");

const getJson = async (url, opts = {}) => {
	const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(FETCH_MS) });
	const text = await res.text();
	let json = null;
	try {
		json = JSON.parse(text);
	} catch {
		json = null;
	}
	if (!res.ok) {
		const why = json?.error_description || json?.error || text.slice(0, 200) || res.statusText;
		throw new Error(`${new URL(url).host} answered ${res.status}: ${why}`);
	}
	if (!json) throw new Error(`${new URL(url).host} didn't answer JSON`);
	return json;
};

/** The provider's configuration (and its keys, fetched as needed). */
const discover = async (issuer, { fresh = false } = {}) => {
	const key = trimSlash(issuer);
	const known = discovered.get(key);
	if (!fresh && known && Date.now() - known.at < DISCOVERY_MS) return known;
	const doc = await getJson(`${key}/.well-known/openid-configuration`);
	for (const field of ["issuer", "authorization_endpoint", "token_endpoint", "jwks_uri"]) {
		if (!doc[field]) throw new Error(`The provider's configuration has no ${field}`);
	}
	if (trimSlash(doc.issuer) !== key) {
		throw new Error(`The provider calls itself ${doc.issuer}: use that as the issuer`);
	}
	const entry = { at: Date.now(), doc, jwks: null };
	discovered.set(key, entry);
	return entry;
};

/** The provider's signing key for this token, refetching once if it rotated. */
const signingKey = async (entry, header) => {
	for (const fresh of [false, true]) {
		if (!entry.jwks || fresh) entry.jwks = await getJson(entry.doc.jwks_uri);
		const keys = (entry.jwks.keys || []).filter((k) => !k.use || k.use === "sig");
		const jwk = header.kid ? keys.find((k) => k.kid === header.kid) : keys.length === 1 ? keys[0] : null;
		if (jwk) return createPublicKey({ key: jwk, format: "jwk" });
	}
	throw new Error("The provider's keys don't include the one this sign-in was signed with");
};

/** Full internal access, for the audit entry of a sign-in. */
const systemAccess = async () => {
	const access = new Access(null);
	await access.load(true);
	return access;
};

const config = async () => (await internalComphostSetting.getRaw(SETTING_KEY)) || {};

const ready = (c) => !!(c.enabled && c.issuer && c.clientId && c.baseUrl);

const redirectUri = (c) => `${trimSlash(c.baseUrl)}/api/oidc/callback`;

/** The settings as the API shows them (snake_case, like the rest of it): never the secret. */
const masked = (c) => ({
	enabled: !!c.enabled,
	issuer: c.issuer || "",
	client_id: c.clientId || "",
	secret_set: !!c.clientSecret,
	label: c.label || "",
	scopes: c.scopes || "openid email profile",
	base_url: c.baseUrl || "",
	accept_unverified: !!c.acceptUnverified,
	redirect_uri: c.baseUrl ? redirectUri(c) : "",
});

const internalOidc = {
	getConfig: async (access) => {
		await access.can("settings:update");
		return masked(await config());
	},

	/**
	 * Save the settings (snake_case keys, as masked() shows them). With SSO on,
	 * the provider must answer its discovery document first. An empty
	 * client_secret keeps the saved one; null clears it.
	 */
	setConfig: async (access, data) => {
		await access.can("settings:update");
		const current = await config();
		const text = (v, fallback = "") => (typeof v === "string" ? v.trim() : fallback);
		const next = {
			enabled: data.enabled !== undefined ? !!data.enabled : !!current.enabled,
			issuer: trimSlash(text(data.issuer, current.issuer || "")),
			clientId: text(data.client_id, current.clientId || ""),
			clientSecret:
				data.client_secret === null
					? ""
					: text(data.client_secret) !== ""
						? text(data.client_secret)
						: current.clientSecret || "",
			label: text(data.label, current.label || "").slice(0, 60),
			scopes: text(data.scopes, current.scopes || "openid email profile") || "openid email profile",
			baseUrl: trimSlash(text(data.base_url, current.baseUrl || "")),
			acceptUnverified:
				data.accept_unverified !== undefined ? !!data.accept_unverified : !!current.acceptUnverified,
		};
		for (const [field, value] of [
			["issuer", next.issuer],
			["baseUrl", next.baseUrl],
		]) {
			if (!value) continue;
			let u;
			try {
				u = new URL(value);
			} catch {
				throw new errs.ValidationError(
					`${field === "issuer" ? "The issuer" : "This server's address"} isn't a URL`,
				);
			}
			const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname) || u.hostname.endsWith(".localhost");
			if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) {
				throw new errs.ValidationError(
					`${field === "issuer" ? "The issuer" : "This server's address"} must start with https://`,
				);
			}
		}
		if (!next.scopes.split(/\s+/).includes("openid")) next.scopes = `openid ${next.scopes}`;
		if (next.enabled) {
			if (!next.issuer || !next.clientId || !next.baseUrl) {
				throw new errs.ValidationError("SSO needs the issuer, the client ID and this server's address");
			}
			try {
				await discover(next.issuer, { fresh: true });
			} catch (err) {
				throw new errs.ValidationError(`The provider couldn't be reached: ${err.message}`);
			}
		}
		await internalComphostSetting.setRaw(SETTING_KEY, next);
		await internalAuditLog.add(access, {
			action: "updated",
			object_type: "setting",
			object_id: 0,
			meta: { name: "sso", enabled: next.enabled, issuer: next.issuer },
		});
		return masked(next);
	},

	/** For the sign-in page (public): the button, or null. */
	publicInfo: async () => {
		const c = await config().catch(() => ({}));
		if (!ready(c)) return null;
		return { label: c.label || "", start: `${trimSlash(c.baseUrl)}/api/oidc/start` };
	},

	/**
	 * Where to send the browser to sign in, and the state its cookie keeps.
	 * @param {string} to        where to go afterwards
	 * @param {string} [source]  the browser's address
	 */
	start: async (to, source = "") => {
		const c = await config();
		if (!ready(c)) throw new OidcError("off");
		const { doc } = await discover(c.issuer);
		makeRoom(source);
		const state = b64url(randomBytes(24));
		const nonce = b64url(randomBytes(24));
		const verifier = b64url(randomBytes(48));
		pending.set(state, { nonce, verifier, to, at: Date.now(), source });
		const url = new URL(doc.authorization_endpoint);
		url.searchParams.set("response_type", "code");
		url.searchParams.set("client_id", c.clientId);
		url.searchParams.set("redirect_uri", redirectUri(c));
		url.searchParams.set("scope", c.scopes || "openid email profile");
		url.searchParams.set("state", state);
		url.searchParams.set("nonce", nonce);
		url.searchParams.set("code_challenge", b64url(createHash("sha256").update(verifier).digest()));
		url.searchParams.set("code_challenge_method", "S256");
		return { url: url.toString(), state, secure: c.baseUrl.startsWith("https:") };
	},

	/**
	 * Finish a sign-in: the user it is for, and where they were going.
	 * @param {Object} query    the callback's query (code, state, error)
	 * @param {string} cookie   the state the browser's cookie kept
	 */
	callback: async (query, cookie, ip) => {
		const c = await config();
		if (!ready(c)) throw new OidcError("off");
		const state = String(query.state || "");
		const flow = pending.get(state);
		pending.delete(state);
		// The state must be the one this browser started with: otherwise someone
		// could sign a visitor in as themselves with a link.
		if (!flow || !cookie || cookie !== state || Date.now() - flow.at > STATE_MS) throw new OidcError("expired");
		if (query.error) throw new OidcError("denied", String(query.error_description || query.error));
		if (!query.code) throw new OidcError("failed", "No code came back");

		const entry = await discover(c.issuer);
		const { doc } = entry;
		const body = new URLSearchParams({
			grant_type: "authorization_code",
			code: String(query.code),
			redirect_uri: redirectUri(c),
			code_verifier: flow.verifier,
		});
		const headers = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" };
		const methods = doc.token_endpoint_auth_methods_supported || ["client_secret_basic"];
		if (c.clientSecret && !methods.includes("client_secret_basic") && methods.includes("client_secret_post")) {
			body.set("client_id", c.clientId);
			body.set("client_secret", c.clientSecret);
		} else if (c.clientSecret) {
			const enc = (s) => encodeURIComponent(s);
			headers.Authorization = `Basic ${Buffer.from(`${enc(c.clientId)}:${enc(c.clientSecret)}`).toString("base64")}`;
		} else {
			body.set("client_id", c.clientId);
		}
		let tokens;
		try {
			tokens = await getJson(doc.token_endpoint, { method: "POST", headers, body });
		} catch (err) {
			throw new OidcError("failed", err.message);
		}
		if (!tokens.id_token) throw new OidcError("failed", "The provider sent no ID token");

		let claims;
		try {
			const header = jwt.decode(tokens.id_token, { complete: true })?.header || {};
			const alg = String(header.alg || "");
			let key;
			if (/^HS(256|384|512)$/.test(alg) && c.clientSecret) key = Buffer.from(c.clientSecret);
			else if (ALGORITHMS.includes(alg)) key = await signingKey(entry, header);
			else throw new Error(`Unsupported signature ${alg || "(none)"}`);
			claims = jwt.verify(tokens.id_token, key, {
				algorithms: [alg],
				issuer: doc.issuer,
				audience: c.clientId,
				clockTolerance: 60,
			});
		} catch (err) {
			throw new OidcError("failed", `The ID token didn't check out: ${err.message}`);
		}
		if (claims.nonce !== flow.nonce) throw new OidcError("failed", "The ID token is for another sign-in");
		if (Array.isArray(claims.aud) && claims.aud.length > 1 && claims.azp !== c.clientId) {
			throw new OidcError("failed", "The ID token is for another client");
		}

		let email = claims.email;
		let verified = claims.email_verified;
		if (!email && doc.userinfo_endpoint && tokens.access_token) {
			try {
				const info = await getJson(doc.userinfo_endpoint, {
					headers: { Authorization: `Bearer ${tokens.access_token}`, Accept: "application/json" },
				});
				if (info.sub === claims.sub) {
					email = info.email;
					verified = info.email_verified;
				}
			} catch (err) {
				logger.warn(`SSO: the provider's user info couldn't be read: ${err.message}`);
			}
		}
		email = String(email || "")
			.trim()
			.toLowerCase();
		if (!email) throw new OidcError("no-email");
		if (!(verified === true || verified === "true") && !c.acceptUnverified) throw new OidcError("unverified");

		const user = await userModel.query().where("is_deleted", 0).andWhereRaw("lower(email) = ?", [email]).first();
		if (!user) throw new OidcError("no-user", email);
		if (user.is_disabled) throw new OidcError("disabled", email);

		await internalAuditLog.add(await systemAccess(), {
			user_id: user.id,
			action: "signed-in-sso",
			object_type: "user",
			object_id: user.id,
			meta: { name: user.email, via: new URL(doc.issuer).host, ip: ip || null },
		});
		report("login.succeeded", {
			message: `${user.email} signed in with single sign-on from ${ip || "an unknown address"}`,
			data: { account: user.email, ip: ip || null, method: "sso" },
		});
		return { user, to: flow.to };
	},
};

export default internalOidc;
