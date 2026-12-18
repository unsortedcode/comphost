// The page a sign-in that arrives by navigation ends on (a fleet ticket, SSO):
// the session cookie is already set, and /api/tokens/ticket.js records the
// session for the app (it keeps the expiry in localStorage), then goes on.
// No inline script: the admin CSP only allows scripts from this site.

/** Only a plain path on this site, e.g. "/stacks/12": no host, scheme or control characters. */
export const SAFE_PATH = /^\/(?:[A-Za-z0-9_.~-]+(?:\/[A-Za-z0-9_.~-]+)*\/?)?$/;

/** For HTML attributes. */
const escapeHtml = (value) =>
	String(value).replace(
		/[&<>"']/g,
		(c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
	);

/** `to` if it is a plain path here, else "/". */
export const safePath = (to) => (SAFE_PATH.test(String(to || "")) ? String(to) : "/");

/**
 * @param {Object} res
 * @param {{expires: string}} session  what internalToken issued
 * @param {string} to                  where to go next (checked)
 */
export const sendSessionPage = (res, session, to) => {
	res.setHeader("Cache-Control", "no-store");
	res.status(200)
		.type("html")
		.send(
			`<!doctype html><html data-expires="${escapeHtml(session.expires)}" data-to="${escapeHtml(safePath(to))}"><meta charset="utf-8"><title>Signing in…</title><script src="/api/tokens/ticket.js"></script></html>`,
		);
};
