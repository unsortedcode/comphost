// /api/oidc — single sign-on through an OpenID Connect provider.
//   GET /api/oidc/start?to=/path   the sign-in page's button goes here
//   GET /api/oidc/callback         the provider sends the browser back here
//   GET|POST /api/oidc/config      the settings (admins)
import express from "express";
import internalOidc, { OidcError } from "../internal/oidc.js";
import internalToken from "../internal/token.js";
import { report } from "../lib/events.js";
import { isSecure, parseCookies, setSessionCookie } from "../lib/express/cookies.js";
import jwtdecode from "../lib/express/jwt-decode.js";
import { safePath, sendSessionPage } from "../lib/express/session-page.js";
import { debug, global as globalLogger, express as logger } from "../logger.js";

const router = express.Router({ caseSensitive: true, strict: true, mergeParams: true });

// Lax, not Strict like the session: the provider sends the browser back from
// its own site, and a Strict cookie wouldn't come along.
const STATE_COOKIE = "comphost_oidc";
const stateCookie = (value, secure, maxAge) =>
	[
		`${STATE_COOKIE}=${encodeURIComponent(value)}`,
		"Path=/api/oidc",
		"SameSite=Lax",
		"HttpOnly",
		...(secure ? ["Secure"] : []),
		`Max-Age=${maxAge}`,
	].join("; ");

const toLogin = (res, code) => res.redirect(302, `/login?sso=${encodeURIComponent(code)}`);

router.get("/start", async (req, res) => {
	try {
		const { url, state, secure } = await internalOidc.start(safePath(req.query.to), req.ip);
		res.setHeader("Cache-Control", "no-store");
		res.setHeader("Set-Cookie", stateCookie(state, secure || isSecure(req), 600));
		res.redirect(302, url);
	} catch (err) {
		globalLogger.warn(`SSO sign-in couldn't start: ${err.message}`);
		toLogin(res, err instanceof OidcError ? err.code : "unreachable");
	}
});

router.get("/callback", async (req, res) => {
	res.setHeader("Set-Cookie", stateCookie("", isSecure(req), 0));
	try {
		const cookie = parseCookies(req)[STATE_COOKIE] || "";
		const { user, to } = await internalOidc.callback(req.query || {}, cookie, req.ip);
		const session = await internalToken.getTokenFromUser(user, { sso: true });
		setSessionCookie(req, res, session);
		sendSessionPage(res, session, to);
	} catch (err) {
		const code = err instanceof OidcError ? err.code : "failed";
		globalLogger.warn(`SSO sign-in refused (${code}): ${err.message}`);
		// Someone the provider knows was turned away; "expired" is only an old tab.
		if (!["expired", "off"].includes(code)) {
			const account = ["no-user", "disabled"].includes(code) ? err.message : null;
			report("login.failed", {
				message: `Failed single sign-on${account ? ` as ${account}` : ""} from ${req.ip}`,
				data: { account, ip: req.ip || null, method: "sso", locked_out: false },
			});
		}
		toLogin(res, code);
	}
});

router
	.route("/config")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(async (_, res, next) => {
		try {
			res.status(200).send(await internalOidc.getConfig(res.locals.access));
		} catch (err) {
			debug(logger, `GET /oidc/config: ${err}`);
			next(err);
		}
	})
	.post(async (req, res, next) => {
		try {
			res.status(200).send(await internalOidc.setConfig(res.locals.access, req.body || {}));
		} catch (err) {
			debug(logger, `POST /oidc/config: ${err}`);
			next(err);
		}
	});

export default router;
