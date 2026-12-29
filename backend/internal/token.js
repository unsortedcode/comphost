import crypto from "node:crypto";
import bcrypt from "bcrypt";
import _ from "lodash";
import errs from "../lib/error.js";
import { parseDatePeriod } from "../lib/helpers.js";
import { sessionEnded } from "../lib/session.js";
import authModel from "../models/auth.js";
import TokenModel from "../models/token.js";
import userModel from "../models/user.js";
import twoFactor from "./2fa.js";
import loginGuard from "./login-guard.js";
import internalMfa from "./mfa.js";

const ERROR_MESSAGE_INVALID_AUTH = "Invalid email or password";
const ERROR_MESSAGE_INVALID_AUTH_I18N = "error.invalid-auth";
const ERROR_MESSAGE_INVALID_2FA = "Invalid verification code";
const ERROR_MESSAGE_INVALID_2FA_I18N = "error.invalid-2fa";

/** No token lives longer than this, whatever a client asks for. */
const MAX_TOKEN_MS = 7 * 24 * 3600 * 1000;

/** A requested lifetime, capped at a week. */
const cappedExpiry = (expiry) => {
	const wanted = expiry || "1d";
	const until = parseDatePeriod(wanted);
	if (until === null) throw new errs.AuthError(`Invalid expiry time: ${wanted}`);
	return until.valueOf() - Date.now() > MAX_TOKEN_MS ? "7d" : wanted;
};

/**
 * Compared against when there is no such account, so both answers take as long:
 * the hash of random bytes nobody kept, at the cost models/auth.js uses.
 */
const NO_ACCOUNT_HASH = "$2b$13$koZ9NzwqZFJhaTif3JL.guWPMAYWBzqKtoTW/CzNAasBi36HCzmXW";

export default {
	/**
	 * @param   {Object} data
	 * @param   {String} data.identity
	 * @param   {String} data.secret
	 * @param   {String} [data.scope]
	 * @param   {String} [data.expiry]
	 * @param   {String} [issuer]
	 * @param   {String} [source]  the client's address, for the sign-in lockout
	 * @returns {Promise}
	 */
	getTokenFromEmail: async (data, issuer, source) => {
		const Token = TokenModel();

		data.scope = data.scope || "user";
		data.expiry = cappedExpiry(data.expiry);

		loginGuard.check(data.identity, source);
		// One answer for a wrong password and for an account that doesn't exist:
		// which addresses have an account here is nobody's business.
		const refuse = () => {
			loginGuard.failed(data.identity, source, "password");
			return new errs.AuthError(ERROR_MESSAGE_INVALID_AUTH, ERROR_MESSAGE_INVALID_AUTH_I18N);
		};

		const user = await userModel
			.query()
			.where("email", data.identity.toLowerCase().trim())
			.andWhere("is_deleted", 0)
			.andWhere("is_disabled", 0)
			.first();

		const auth = user
			? await authModel.query().where("user_id", "=", user.id).where("type", "=", "password").first()
			: null;
		if (!auth) {
			await bcrypt.compare(String(data.secret), NO_ACCOUNT_HASH);
			throw refuse();
		}

		const valid = await auth.verifyPassword(data.secret);
		if (!valid) {
			throw refuse();
		}

		if (data.scope !== "user" && _.indexOf(user.roles, data.scope) === -1) {
			// The scope requested doesn't exist as a role against the user,
			// you shall not pass.
			throw new errs.AuthError(`Invalid scope: ${data.scope}`);
		}

		// A second factor (passkey or authenticator app), when the user has one.
		const methods = await internalMfa.methodsFor(user.id);
		if (methods.length) {
			// Return challenge token instead of full token
			const challengeToken = await Token.create({
				iss: issuer || "api",
				attrs: {
					id: user.id,
				},
				scope: ["2fa-challenge"],
				expiresIn: "5m",
			});

			return {
				requires_2fa: true,
				challenge_token: challengeToken.token,
				methods,
			};
		}

		// Create a moment of the expiry expression
		const expiry = parseDatePeriod(data.expiry);
		if (expiry === null) {
			throw new errs.AuthError(`Invalid expiry time: ${data.expiry}`);
		}
		loginGuard.succeeded(data.identity, source, "password");

		const signed = await Token.create({
			iss: issuer || "api",
			attrs: {
				id: user.id,
			},
			scope: [data.scope],
			expiresIn: data.expiry,
		});

		return {
			token: signed.token,
			expires: expiry.toISOString(),
		};
	},

	/**
	 * @param {Access} access
	 * @param {Object} [data]
	 * @param {String} [data.expiry]
	 * @param {String} [data.scope]   Only considered if existing token scope is admin
	 * @returns {Promise}
	 */
	getFreshToken: async (access, data) => {
		const Token = TokenModel();
		const thisData = data || {};

		thisData.expiry = cappedExpiry(thisData.expiry);

		// A 2FA challenge can't be turned into a session by refreshing it.
		if ((access?.token.get("scope") || []).includes("2fa-challenge")) {
			throw new errs.AuthError("Finish signing in first");
		}

		if (access?.token.getUserId(0)) {
			// A disabled or deleted user's token isn't renewed.
			const current = await userModel
				.query()
				.where("id", access.token.getUserId(0))
				.andWhere("is_deleted", 0)
				.andWhere("is_disabled", 0)
				.first();
			// 401: the app goes to the sign-in page.
			if (!current) throw new errs.AuthenticationRequiredError("This account is no longer active");
			// Nor is a session that was signed out: it would come back as a new one.
			if (sessionEnded(current, access.token.get("iat"))) {
				throw new errs.AuthenticationRequiredError("This session was signed out");
			}
			// Create a moment of the expiry expression
			const expiry = parseDatePeriod(thisData.expiry);
			if (expiry === null) {
				throw new errs.AuthError(`Invalid expiry time: ${thisData.expiry}`);
			}

			const token_attrs = {
				id: access.token.getUserId(0),
			};
			// A refreshed SSO session stays one (see getTokenFromUser).
			if (access.token.get("attrs")?.sso) token_attrs.sso = true;

			// Only admins can request otherwise scoped tokens
			let scope = access.token.get("scope");
			if (thisData.scope && access.token.hasScope("admin")) {
				scope = [thisData.scope];

				if (thisData.scope === "job-board" || thisData.scope === "worker") {
					token_attrs.id = 0;
				}
			}

			const signed = await Token.create({
				iss: "api",
				scope: scope,
				attrs: token_attrs,
				expiresIn: thisData.expiry,
			});

			return {
				token: signed.token,
				expires: expiry.toISOString(),
			};
		}
		throw new errs.AssertionFailedError("Existing token contained invalid user data");
	},

	/**
	 * Verify 2FA code and return full token
	 * @param {string} challengeToken
	 * @param {string} code
	 * @param {string} [expiry]
	 * @param {string} [source]  the client's address, for the sign-in lockout
	 * @returns {Promise}
	 */
	verify2FA: async (challengeToken, code, expiry, source) => {
		const Token = TokenModel();
		const tokenExpiry = cappedExpiry(expiry);
		const challengeId = crypto.createHash("sha256").update(String(challengeToken)).digest("hex");
		if (loginGuard.challengeSpent(challengeId)) {
			throw new errs.AuthError("Too many wrong codes. Sign in again.");
		}

		// Verify challenge token
		let tokenData;
		try {
			tokenData = await Token.load(challengeToken);
		} catch {
			throw new errs.AuthError("Invalid or expired challenge token");
		}

		// Check scope
		if (!tokenData.scope || tokenData.scope[0] !== "2fa-challenge") {
			throw new errs.AuthError("Invalid challenge token");
		}

		const userId = tokenData.attrs?.id;
		if (!userId) {
			throw new errs.AuthError("Invalid challenge token");
		}

		// Wrong codes count against the challenge and the account, like passwords.
		const user = await userModel
			.query()
			.where("id", userId)
			.andWhere("is_deleted", 0)
			.andWhere("is_disabled", 0)
			.first();
		if (!user || sessionEnded(user, tokenData.iat)) {
			throw new errs.AuthError("Invalid challenge token");
		}
		loginGuard.check(user.email, source);

		// Verify 2FA code
		const valid = await twoFactor.verifyForLogin(userId, code);
		if (!valid) {
			loginGuard.challengeFailed(challengeId);
			loginGuard.failed(user.email, source, "code");
			throw new errs.AuthError(ERROR_MESSAGE_INVALID_2FA, ERROR_MESSAGE_INVALID_2FA_I18N);
		}
		loginGuard.succeeded(user.email, source, "code");

		// Create full token
		const expiryDate = parseDatePeriod(tokenExpiry);
		if (expiryDate === null) {
			throw new errs.AuthError(`Invalid expiry time: ${tokenExpiry}`);
		}

		const signed = await Token.create({
			iss: "api",
			attrs: {
				id: userId,
			},
			scope: ["user"],
			expiresIn: tokenExpiry,
		});

		return {
			token: signed.token,
			expires: expiryDate.toISOString(),
		};
	},

	/**
	 * Sign in with a passkey after the password step: the browser's answer to
	 * GET /tokens/2fa/passkey options.
	 * @param {string} challengeToken
	 * @param {Object} response  the WebAuthn assertion, as @simplewebauthn/browser gives it
	 * @param {string} [expiry]
	 * @param {Object} req       for the domain and origin the passkey must match
	 */
	verifyPasskey: async (challengeToken, response, expiry, req) => {
		const Token = TokenModel();
		const tokenExpiry = cappedExpiry(expiry);
		const user = await internalMfa.verifyLogin(challengeToken, response, req);
		const expiryDate = parseDatePeriod(tokenExpiry);
		const signed = await Token.create({
			iss: "api",
			attrs: { id: user.id },
			scope: ["user"],
			expiresIn: tokenExpiry,
		});
		return { token: signed.token, expires: expiryDate.toISOString() };
	},

	/**
	 * A session for a user who proved who they are some other way (a fleet
	 * ticket, SSO). `extra.sso` marks a session the identity provider vouched
	 * for: its two-factor rules apply instead of CompHost's.
	 * @param   {Object} user
	 * @param   {Object} [extra]  { sso }
	 * @returns {Promise}
	 */
	getTokenFromUser: async (user, extra = {}) => {
		const expire = "1d";
		const Token = TokenModel();
		const expiry = parseDatePeriod(expire);

		const signed = await Token.create({
			iss: "api",
			attrs: {
				id: user.id,
				...(extra.sso ? { sso: true } : {}),
			},
			scope: ["user"],
			expiresIn: expire,
		});

		return {
			token: signed.token,
			expires: expiry.toISOString(),
			user: user,
		};
	},
};
