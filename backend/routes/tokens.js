import express from "express";
import internalFleet from "../internal/fleet.js";
import internalMfa from "../internal/mfa.js";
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
			// A cookie session never needs to see its token: returning it would
			// hand a long-lived credential to any script that can make this request.
			if (res.locals.authVia === "cookie") {
				res.status(200).send({ expires: data.expires });
				return;
			}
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
			const result = await internalToken.getTokenFromEmail(data, undefined, req.ip);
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
			const result = await internalToken.verify2FA(challenge_token, code, undefined, req.ip);
			setSessionCookie(req, res, result);
			res.status(200).send(result);
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	});

/** POST /tokens/2fa/passkey/options { challenge_token } — what the browser needs to use a passkey */
router.post("/2fa/passkey/options", async (req, res, next) => {
	try {
		const token = typeof req.body?.challenge_token === "string" ? req.body.challenge_token : "";
		res.status(200).send(await internalMfa.loginOptions(token, req));
	} catch (err) {
		debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
		next(err);
	}
});

/** POST /tokens/2fa/passkey { challenge_token, response } — sign in with the passkey's answer */
router.post("/2fa/passkey", async (req, res, next) => {
	try {
		const token = typeof req.body?.challenge_token === "string" ? req.body.challenge_token : "";
		const result = await internalToken.verifyPasskey(token, req.body?.response, undefined, req);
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
/** Only a plain path on this site, e.g. "/stacks/12": no host, scheme or control characters. */
const SAFE_PATH = /^\/(?:[A-Za-z0-9_.~-]+(?:\/[A-Za-z0-9_.~-]+)*\/?)?$/;

/** For HTML attributes. */
const escapeHtml = (value) =>
	String(value).replace(
		/[&<>"']/g,
		(c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
	);

router.get("/ticket", async (req, res) => {
	const fail = () => res.redirect(302, "/login");
	try {
		const user = await internalFleet.redeemTicket(String(req.query.t || ""));
		if (!user) return fail();
		const data = await internalToken.getTokenFromUser(user);
		setSessionCookie(req, res, data);
		const to = SAFE_PATH.test(String(req.query.to || "")) ? String(req.query.to) : "/";
		// No inline script (the admin CSP only allows scripts from this site): the
		// values ride in attributes, read by /api/tokens/ticket.js.
		res.setHeader("Cache-Control", "no-store");
		res.status(200)
			.type("html")
			.send(
				`<!doctype html><html data-expires="${escapeHtml(data.expires)}" data-to="${escapeHtml(to)}"><meta charset="utf-8"><title>Signing in…</title><script src="/api/tokens/ticket.js"></script></html>`,
			);
	} catch (err) {
		debug(logger, `GET /tokens/ticket: ${err}`);
		fail();
	}
});

/** The script for the ticket page: record the session for the app, then go on. */
router.get("/ticket.js", (_, res) => {
	res.setHeader("Cache-Control", "no-store");
	res.type("application/javascript").send(
		`(function(){var d=document.documentElement;try{localStorage.setItem("session",JSON.stringify({expires:d.getAttribute("data-expires"),depth:1}));}catch(e){}var to=d.getAttribute("data-to")||"/";if(to.charAt(0)!=="/"||to.charAt(1)==="/"){to="/";}location.replace(to);})();`,
	);
});

export default router;
