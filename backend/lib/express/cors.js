// Cross-origin access to the API is for clients that send a Bearer token. The
// browser UI is same-origin and signs in with a cookie, so credentials are never
// allowed cross-origin: another site's script — even one on a sibling subdomain
// or another port of the same IP, which the SameSite cookie doesn't stop — can't
// read anything with an admin's session.
export default (req, res, next) => {
	if (req.headers.origin) {
		res.set({
			"Access-Control-Allow-Origin": "*",
			"Access-Control-Allow-Methods": "OPTIONS, GET, POST, PUT, DELETE",
			"Access-Control-Allow-Headers":
				"Content-Type, Cache-Control, Pragma, Expires, Authorization, X-Dataset-Total, X-Dataset-Offset, X-Dataset-Limit",
			"Access-Control-Max-Age": 5 * 60,
			"Access-Control-Expose-Headers": "X-Dataset-Total, X-Dataset-Offset, X-Dataset-Limit",
		});
	}
	next();
};
