import express from "express";
import internalFleet from "../internal/fleet.js";
import internalToken from "../internal/token.js";
import { clearSessionCookie, setSessionCookie } from "../lib/express/cookies.js";
import jwtdecode from "../lib/express/jwt-decode.js";
import apiValidator from "../lib/validator/api.js";
import { debug, express as logger } from "../logger.js";
import { getValidationSchema } from "../schema/index.js";

const router = express.Router({
	caseSensitive: true,
	strict: true,
	mergeParams: true,
});

router
	.route("/")
	.options((_, res) => {
		res.sendStatus(204);
	})

	/**
	 * GET /tokens
	 *
	 * Get a new Token, given they already have a token they want to refresh
	 * We also piggy back on to this method, allowing admins to get tokens
	 * for services like Job board and Worker.
	 */
	.get(jwtdecode(), async (req, res, next) => {
		try {
			const data = await internalToken.getFreshToken(res.locals.access, {
				expiry: typeof req.query.expiry !== "undefined" ? req.query.expiry : null,
				scope: typeof req.query.scope !== "undefined" ? req.query.scope : null,
			});
			// Keep the browser session cookie in step with the refreshed token.
			setSessionCookie(req, res, data);
			res.status(200).send(data);
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	})

	/**
	 * POST /tokens
	 *
	 * Create a new Token
	 */
	.post(async (req, res, next) => {
		try {
			const data = await apiValidator(getValidationSchema("/tokens", "post"), req.body);
			const result = await internalToken.getTokenFromEmail(data);
			setSessionCookie(req, res, result);
			res.status(200).send(result);
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	});

router
	.route("/2fa")
	.options((_, res) => {
		res.sendStatus(204);
	})

	/**
	 * POST /tokens/2fa
	 *
	 * Verify 2FA code and get full token
	 */
	.post(async (req, res, next) => {
		try {
			const { challenge_token, code } = await apiValidator(getValidationSchema("/tokens/2fa", "post"), req.body);
			const result = await internalToken.verify2FA(challenge_token, code);
			setSessionCookie(req, res, result);
			res.status(200).send(result);
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	});

/**
 * DELETE /tokens
 *
 * End the browser session. While impersonating another user this steps back to
 * the original session instead of logging out, which is what the UI expects.
 */
router.route("/").delete((req, res) => {
	const { restored } = clearSessionCookie(req, res);
	res.status(200).send({ restored });
});

/**
 * GET /tokens/ticket?t=…&to=/path — sign in with a one-time ticket another
 * paired instance obtained for its admin (the fleet view's "Open"). Sets the
 * session cookie, then a tiny page records the session for the app (it keeps
 * the expiry in localStorage) and goes on to `to`.
 */
router.get("/ticket", async (req, res) => {
	const fail = () => res.redirect(302, "/login");
	try {
		const user = await internalFleet.redeemTicket(String(req.query.t || ""));
		if (!user) return fail();
		const data = await internalToken.getTokenFromUser(user);
		setSessionCookie(req, res, data);
		// Only a path on this site: "/x", never "//host" or "/\host".
		const to = /^\/(?![/\\])/.test(String(req.query.to || "")) ? String(req.query.to) : "/";
		const session = JSON.stringify(JSON.stringify({ expires: data.expires, depth: 1 }));
		res.setHeader("Cache-Control", "no-store");
		res.status(200)
			.type("html")
			.send(
				`<!doctype html><meta charset="utf-8"><title>Signing in…</title><script>localStorage.setItem("session", ${session});location.replace(${JSON.stringify(to)});</script>`,
			);
	} catch (err) {
		debug(logger, `GET /tokens/ticket: ${err}`);
		fail();
	}
});

export default router;
