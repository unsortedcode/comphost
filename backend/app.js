import bodyParser from "body-parser";
import compression from "compression";
import express from "express";
import { mfaGuard } from "./internal/mfa.js";
import { isDebugMode } from "./lib/config.js";
import { csrfGuard } from "./lib/express/cookies.js";
import cors from "./lib/express/cors.js";
import jwt from "./lib/express/jwt.js";
import { zonedDates } from "./lib/zoned-dates.js";
import { debug, express as logger } from "./logger.js";
import mainRoutes from "./routes/main.js";

/**
 * App
 */
const app = express();
// Uploads are parsed per route, after authentication (lib/express/uploads.js).
// Paired instances' larger bodies are parsed once the peer is authenticated
// (routes/peer.js); everything else gets the default 100 kB.
app.use((req, res, next) => (req.path.startsWith("/peer/") ? next() : bodyParser.json()(req, res, next)));
app.use(bodyParser.urlencoded({ extended: true }));

// Gzip
app.use(compression());

/**
 * General Logging, BEFORE routes
 */

app.disable("x-powered-by");
// The client's address comes from nginx in this container (X-Forwarded-For),
// and from nobody else. (app.enable() took no list: it trusted every hop.)
app.set("trust proxy", "loopback");
app.enable("strict routing");

// pretty print JSON when not live
if (isDebugMode()) {
	app.set("json spaces", 2);
}

app.set("json replacer", zonedDates);

// CORS for everything
app.use(cors);

// General security/cache related headers + server header
app.use((_, res, next) => {
	let x_frame_options = "DENY";

	if (typeof process.env.X_FRAME_OPTIONS !== "undefined" && process.env.X_FRAME_OPTIONS) {
		x_frame_options = process.env.X_FRAME_OPTIONS;
	}

	res.set({
		"X-XSS-Protection": "1; mode=block",
		"X-Content-Type-Options": "nosniff",
		"X-Frame-Options": x_frame_options,
		"Cache-Control": "no-cache, no-store, max-age=0, must-revalidate",
		Pragma: "no-cache",
		Expires: 0,
	});
	next();
});

app.use(jwt());
// Admins without a second factor may only set one up.
app.use(mfaGuard());
app.use(csrfGuard());
app.use("/", mainRoutes);

// production error handler
// no stacktraces leaked to user
app.use((err, _req, res, _next) => {
	const payload = {
		error: {
			code: err.status || 500,
			message: err.public ? err.message : "Internal Error",
		},
	};

	if (typeof err.message_i18n !== "undefined") {
		payload.error.message_i18n = err.message_i18n;
	}

	// Stack traces name files and internals: only in debug mode.
	if (isDebugMode()) {
		payload.debug = {
			stack: typeof err.stack !== "undefined" && err.stack ? err.stack.split("\n") : null,
			previous: err.previous,
		};
	}

	// Not every error is worth logging - but this is good for now until it gets annoying.
	if (typeof err.stack !== "undefined" && err.stack) {
		debug(logger, err.stack);
		if (typeof err.public === "undefined" || !err.public) {
			logger.warn(err.message);
		}
	}

	res.status(err.status || 500).send(payload);
});

export default app;
