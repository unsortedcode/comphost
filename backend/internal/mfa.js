// Second sign-in factors: an authenticator app (TOTP, internal/2fa.js) or
// passkeys (WebAuthn, here), and the rule that admins need one.
//
// Escape hatches, for whoever runs the server and edits its .env:
//   COMPHOST_ADMIN_2FA=optional  admins aren't made to set one up
//   COMPHOST_DISABLE_2FA=true    nobody is asked for a second factor at all
//                                (locked out: lost phone and backup codes)
import { createHash } from "node:crypto";
import net from "node:net";
import {
	generateAuthenticationOptions,
	generateRegistrationOptions,
	verifyAuthenticationResponse,
	verifyRegistrationResponse,
} from "@simplewebauthn/server";
import errs from "../lib/error.js";
import { sessionEnded } from "../lib/session.js";
import { global as logger } from "../logger.js";
import authModel from "../models/auth.js";
import now from "../models/now_helper.js";
import TokenModel from "../models/token.js";
import userModel from "../models/user.js";
import userPasskeyModel from "../models/user_passkey.js";
import internalAuditLog from "./audit-log.js";
import loginGuard from "./login-guard.js";

const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v || "").trim());
/** Nobody is asked for a second factor (the lock-out escape hatch). */
export const MFA_OFF = truthy(process.env.COMPHOST_DISABLE_2FA);
/** Admins must have a second factor before they can do anything. */
export const ADMIN_REQUIRED =
	!MFA_OFF && !/^(optional|off|no|false|0)$/i.test(String(process.env.COMPHOST_ADMIN_2FA || "required").trim());

if (MFA_OFF) logger.warn("COMPHOST_DISABLE_2FA is set: sign-in asks nobody for a second factor");

const CHALLENGE_MS = 5 * 60 * 1000;
const FACTOR_CACHE_MS = 30 * 1000;
/** Pending WebAuthn challenges: key -> { challenge, rpID, userId, at } */
const challenges = new Map();
/** userId -> { at, has } */
const factorCache = new Map();

const hash = (v) => createHash("sha256").update(String(v)).digest("hex");

/** The browser's WebAuthn answer, sent as a JSON string (so no client rewrites its keys). */
const answerOf = (response) => {
	if (typeof response !== "string") return response;
	try {
		return JSON.parse(response);
	} catch {
		throw new errs.ValidationError("That isn't a passkey answer");
	}
};

const keep = (key, value) => {
	const t = Date.now();
	for (const [k, c] of challenges) if (t - c.at > CHALLENGE_MS) challenges.delete(k);
	if (challenges.size > 10000) challenges.clear();
	challenges.set(key, { ...value, at: t });
};

const take = (key) => {
	const c = challenges.get(key);
	challenges.delete(key);
	return c && Date.now() - c.at <= CHALLENGE_MS ? c : null;
};

/**
 * The domain passkeys belong to for this request, and the page's origin. A
 * passkey only works on the domain it was made on, which must be a name (not
 * an IP address) on https — or localhost.
 */
export const relyingParty = (req) => {
	const rpID = String(req.hostname || "").toLowerCase();
	if (!rpID || net.isIP(rpID)) {
		throw new errs.ValidationError(
			"Passkeys need the admin page at a domain name (https://…), not an IP address; use the authenticator app here",
		);
	}
	const origin = String(req.headers.origin || "");
	let fits = false;
	try {
		const u = new URL(origin);
		fits = u.hostname === rpID && (u.protocol === "https:" || rpID === "localhost");
	} catch {
		fits = false;
	}
	if (!fits) throw new errs.ValidationError("Passkeys need the admin page on https:// at its own domain");
	return { rpID, origin };
};

/** Does this user have a second factor: an authenticator app or a passkey? */
const factorsOf = async (userId) => {
	const auth = await authModel.query().where("user_id", userId).andWhere("type", "password").first();
	const passkeys = await userPasskeyModel.query().where("user_id", userId).resultSize();
	return { totp: auth?.meta?.totp_enabled === true, passkeys };
};

const internalMfa = {
	MFA_OFF,
	ADMIN_REQUIRED,

	/** What a sign-in may ask this user for, in the order to offer them. */
	methodsFor: async (userId) => {
		if (MFA_OFF) return [];
		const f = await factorsOf(userId);
		return [...(f.passkeys ? ["passkey"] : []), ...(f.totp ? ["totp"] : [])];
	},

	/** Forget the cached answer after a factor was added or removed. */
	changed: (userId) => factorCache.delete(Number(userId)),

	/** Must this user set up a second factor before doing anything else? */
	needsSetup: async (userId) => {
		if (!ADMIN_REQUIRED || !userId) return false;
		const cached = factorCache.get(userId);
		if (cached && Date.now() - cached.at < FACTOR_CACHE_MS) return cached.needs;
		const user = await userModel.query().where("id", userId).andWhere("is_deleted", 0).first();
		let needs = false;
		if (user && (user.roles || []).includes("admin")) {
			const f = await factorsOf(userId);
			needs = !f.totp && !f.passkeys;
		}
		factorCache.set(userId, { at: Date.now(), needs });
		return needs;
	},

	/** For the UI: the user's factors and the rules that apply. */
	status: async (access, userId) => {
		await access.can("users:password", userId);
		const f = await factorsOf(userId);
		return {
			totp: f.totp,
			passkeys: f.passkeys,
			required:
				ADMIN_REQUIRED && !access.token.get("attrs")?.sso && (await internalMfa.needsSetup(Number(userId))),
			sso: !!access.token.get("attrs")?.sso,
			admins_required: ADMIN_REQUIRED,
			disabled: MFA_OFF,
		};
	},

	/** Refuses to take away the last factor of an admin who needs one. */
	assertCanRemove: async (userId, { dropTotp = false, dropPasskeyId = 0 } = {}) => {
		if (!ADMIN_REQUIRED) return;
		const user = await userModel.query().findById(userId);
		if (!(user?.roles || []).includes("admin")) return;
		const f = await factorsOf(userId);
		const left = (dropTotp ? 0 : f.totp ? 1 : 0) + f.passkeys - (dropPasskeyId ? 1 : 0);
		if (left < 1) {
			throw new errs.ValidationError(
				"Admins need a second factor: add a passkey or an authenticator app before removing this one",
			);
		}
	},

	/**
	 * An admin resets another user's second step: their authenticator app and
	 * passkeys go, and every session of theirs ends. They sign in with the
	 * password alone (an admin is then asked to set up a new second step).
	 */
	resetFor: async (access, userId) => {
		const { isAdminAccess } = await import("../lib/nginx-input.js");
		if (!(await isAdminAccess(access))) {
			throw new errs.PermissionError("Only an admin can reset someone's second sign-in step");
		}
		const id = Number(userId);
		if (access.token.getUserId(0) === id) {
			throw new errs.ValidationError("Change your own second step in your user menu");
		}
		const { default: internalSyncGuard } = await import("./sync-guard.js");
		await internalSyncGuard.assertNotManaged("users", id);
		const user = await userModel.query().where("id", id).andWhere("is_deleted", 0).first();
		if (!user) throw new errs.ItemNotFoundError(id);
		const auth = await authModel.query().where("user_id", id).andWhere("type", "password").first();
		const had = { totp: auth?.meta?.totp_enabled === true, passkeys: 0 };
		if (auth) {
			const meta = { ...(auth.meta || {}) };
			for (const k of ["totp_secret", "totp_enabled", "totp_enabled_at", "backup_codes", "totp_pending_secret"]) {
				delete meta[k];
			}
			await authModel.query().patch({ meta }).where("id", auth.id);
		}
		had.passkeys = await userPasskeyModel.query().delete().where("user_id", id);
		await userModel
			.query()
			.patch({ sessions_since: Math.ceil(Date.now() / 1000) })
			.where("id", id);
		internalMfa.changed(id);
		await internalAuditLog.add(access, {
			action: "updated",
			object_type: "user",
			object_id: id,
			meta: { name: user.name, two_factor_reset: true, removed_totp: had.totp, removed_passkeys: had.passkeys },
		});
		return { ok: true, removed_totp: had.totp, removed_passkeys: had.passkeys };
	},

	// --- passkeys: managing them ----------------------------------------------------

	list: async (access, userId) => {
		await access.can("users:password", userId);
		const rows = await userPasskeyModel.query().where("user_id", userId).orderBy("created_on");
		return rows.map((r) => ({
			id: r.id,
			name: r.name,
			rp_id: r.rp_id,
			created_on: r.created_on,
			last_used_on: r.last_used_on,
		}));
	},

	/** Options for the browser to make a passkey for the signed-in user (their own account only). */
	registrationOptions: async (access, userId, req) => {
		if (access.token.getUserId(0) !== Number(userId)) {
			throw new errs.PermissionError("Passkeys are added by their owner");
		}
		const { rpID } = relyingParty(req);
		const user = await userModel.query().findById(userId);
		const existing = await userPasskeyModel.query().where("user_id", userId).andWhere("rp_id", rpID);
		const { default: internalPeer } = await import("./peer.js");
		const options = await generateRegistrationOptions({
			rpName: (await internalPeer.selfName()) || "CompHost",
			rpID,
			userName: user.email,
			userDisplayName: user.name || user.email,
			userID: new TextEncoder().encode(`comphost-${user.id}`),
			attestationType: "none",
			excludeCredentials: existing.map((c) => ({ id: c.credential_id, transports: c.transports || undefined })),
			authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
		});
		keep(`register:${user.id}`, { challenge: options.challenge, rpID, userId: user.id });
		return options;
	},

	/** Check what the browser made and keep it. */
	register: async (access, userId, { response, name }, req) => {
		if (access.token.getUserId(0) !== Number(userId)) {
			throw new errs.PermissionError("Passkeys are added by their owner");
		}
		const pending = take(`register:${Number(userId)}`);
		if (!pending) throw new errs.ValidationError("That took too long; add the passkey again");
		const { rpID, origin } = relyingParty(req);
		if (rpID !== pending.rpID) throw new errs.ValidationError("The passkey was made for another domain");
		let result;
		try {
			result = await verifyRegistrationResponse({
				response: answerOf(response),
				expectedChallenge: pending.challenge,
				expectedOrigin: origin,
				expectedRPID: rpID,
				requireUserVerification: false,
			});
		} catch (err) {
			throw new errs.ValidationError(`The passkey couldn't be checked: ${err.message}`);
		}
		if (!result.verified || !result.registrationInfo)
			throw new errs.ValidationError("The passkey couldn't be checked");
		const cred = result.registrationInfo.credential;
		const row = await userPasskeyModel.query().insertAndFetch({
			user_id: Number(userId),
			name:
				String(name || "")
					.trim()
					.slice(0, 100) || `Passkey ${new Date().toISOString().slice(0, 10)}`,
			credential_id: cred.id,
			public_key: Buffer.from(cred.publicKey).toString("base64url"),
			counter: cred.counter || 0,
			transports: cred.transports || null,
			rp_id: rpID,
		});
		internalMfa.changed(userId);
		await internalAuditLog.add(access, {
			action: "updated",
			object_type: "user",
			object_id: Number(userId),
			meta: { passkey_added: row.name, domain: rpID },
		});
		return { id: row.id, name: row.name, rp_id: row.rp_id, created_on: row.created_on };
	},

	/** Remove a passkey: its owner, or an admin (recovery). */
	remove: async (access, userId, passkeyId) => {
		await access.can("users:password", userId);
		const row = await userPasskeyModel.query().where("id", passkeyId).andWhere("user_id", userId).first();
		if (!row) throw new errs.ItemNotFoundError(passkeyId);
		await internalMfa.assertCanRemove(Number(userId), { dropPasskeyId: row.id });
		await userPasskeyModel.query().deleteById(row.id);
		internalMfa.changed(userId);
		await internalAuditLog.add(access, {
			action: "updated",
			object_type: "user",
			object_id: Number(userId),
			meta: { passkey_removed: row.name },
		});
		return { ok: true };
	},

	// --- passkeys: signing in -------------------------------------------------------

	/** The user a 2FA challenge (from the password step) is for. */
	challengeUser: async (challengeToken) => {
		let data;
		try {
			data = await TokenModel().load(challengeToken);
		} catch {
			throw new errs.AuthError("Invalid or expired challenge token");
		}
		if (data?.scope?.[0] !== "2fa-challenge" || !data.attrs?.id)
			throw new errs.AuthError("Invalid challenge token");
		const user = await userModel
			.query()
			.where("id", data.attrs.id)
			.andWhere("is_deleted", 0)
			.andWhere("is_disabled", 0)
			.first();
		// The password it was issued for may have been reset since.
		if (!user || sessionEnded(user, data.iat)) throw new errs.AuthError("Invalid challenge token");
		return user;
	},

	/** Options for the browser to sign in with one of the user's passkeys for this domain. */
	loginOptions: async (challengeToken, req) => {
		const user = await internalMfa.challengeUser(challengeToken);
		const { rpID } = relyingParty(req);
		const creds = await userPasskeyModel.query().where("user_id", user.id).andWhere("rp_id", rpID);
		if (!creds.length) {
			throw new errs.ValidationError(
				`None of your passkeys is for ${rpID}: sign in at the domain you made them on, or use the authenticator app`,
			);
		}
		const options = await generateAuthenticationOptions({
			rpID,
			allowCredentials: creds.map((c) => ({ id: c.credential_id, transports: c.transports || undefined })),
			userVerification: "preferred",
		});
		keep(`login:${hash(challengeToken)}`, { challenge: options.challenge, rpID, userId: user.id });
		return options;
	},

	/**
	 * Check the browser's passkey answer; returns the user on success. Wrong
	 * answers count against the challenge and the account, like codes.
	 */
	verifyLogin: async (challengeToken, raw, req) => {
		const response = answerOf(raw);
		const user = await internalMfa.challengeUser(challengeToken);
		const challengeId = hash(challengeToken);
		if (loginGuard.challengeSpent(challengeId))
			throw new errs.AuthError("Too many failed attempts. Sign in again.");
		loginGuard.check(user.email, req.ip);
		const fail = (why) => {
			loginGuard.challengeFailed(challengeId);
			loginGuard.failed(user.email, req.ip, "passkey");
			return new errs.AuthError(why);
		};
		const pending = take(`login:${challengeId}`);
		if (!pending || pending.userId !== user.id) throw fail("The passkey request expired; try again");
		const { rpID, origin } = relyingParty(req);
		if (rpID !== pending.rpID) throw fail("The passkey answer came from another domain");
		const cred = await userPasskeyModel
			.query()
			.where("credential_id", String(response?.id || ""))
			.andWhere("user_id", user.id)
			.andWhere("rp_id", rpID)
			.first();
		if (!cred) throw fail("That passkey isn't one of yours here");
		let result;
		try {
			result = await verifyAuthenticationResponse({
				response,
				expectedChallenge: pending.challenge,
				expectedOrigin: origin,
				expectedRPID: rpID,
				credential: {
					id: cred.credential_id,
					publicKey: new Uint8Array(Buffer.from(cred.public_key, "base64url")),
					counter: Number(cred.counter) || 0,
					transports: cred.transports || undefined,
				},
				requireUserVerification: false,
			});
		} catch (err) {
			throw fail(`The passkey couldn't be checked: ${err.message}`);
		}
		if (!result.verified) throw fail("The passkey couldn't be checked");
		await userPasskeyModel
			.query()
			.patch({ counter: result.authenticationInfo.newCounter, last_used_on: now() })
			.where("id", cred.id);
		loginGuard.succeeded(user.email, req.ip, "passkey");
		return user;
	},
};

/**
 * Express middleware: an admin without a second factor can only set one up
 * (and sign out); everything else answers 403 until they have. Mounted after
 * the token is read and before the routes.
 */
const ALLOWED = [
	[/^\/$/, ["GET"]],
	[/^\/tokens(\/.*)?$/, null],
	[/^\/users\/(me|\d+)$/, ["GET"]],
	[/^\/users\/(me|\d+)\/(2fa|passkeys|mfa)(\/.*)?$/, null],
	[/^\/users\/(me|\d+)\/sign-out-everywhere$/, null],
	[/^\/schema$/, ["GET"]],
];
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
export const mfaGuard = () => async (req, res, next) => {
	if (!ADMIN_REQUIRED || !res.locals.token) return next();
	// From inside the container (the installers' setup calls): whoever runs code
	// there has the database anyway. nginx only takes X-Real-IP from loopback,
	// so nothing outside looks like this.
	if (LOOPBACK.has(req.ip)) return next();
	if (ALLOWED.some(([re, methods]) => re.test(req.path) && (!methods || methods.includes(req.method)))) return next();
	let userId = 0;
	try {
		const data = await TokenModel().load(res.locals.token);
		if ((data.scope || []).includes("2fa-challenge")) return next();
		// Signed in through SSO: the identity provider's two-factor rules apply.
		if (data.attrs?.sso) return next();
		userId = Number(data.attrs?.id) || 0;
	} catch {
		return next(); // an invalid token is the routes' business
	}
	try {
		if (await internalMfa.needsSetup(userId)) {
			const err = new Error(
				"Set up a second sign-in factor first (a passkey or an authenticator app): admins need one",
			);
			err.status = 403;
			err.public = true;
			err.message_i18n = "error.2fa-setup-required";
			return next(err);
		}
	} catch (err) {
		return next(err);
	}
	return next();
};

export default internalMfa;
