// /api/v1 — for scripts and dashboards, with an API key (Settings → API Keys):
//   Authorization: Bearer chk_…   or   X-API-Key: chk_…
// Every key reads; keys that may operate also run actions and read logs, and
// keys that may manage webhooks do that. Documented in comphost-docs/API.md.
import express from "express";
import internalApiKey from "../internal/api-key.js";
import internalApiV1 from "../internal/api-v1.js";
import errs from "../lib/error.js";
import { debug, express as logger } from "../logger.js";

const router = express.Router({ caseSensitive: true, strict: false, mergeParams: true });

const keyOf = (req) => {
	const header = String(req.headers["x-api-key"] || "").trim();
	if (header) return header;
	const [scheme, value] = String(req.headers.authorization || "").split(" ");
	return scheme === "Bearer" ? value : "";
};

router.use(async (req, res, next) => {
	try {
		const key = await internalApiKey.authenticate(keyOf(req), req.ip);
		if (!key) throw new errs.AuthenticationRequiredError("A valid API key is required");
		res.locals.apiKey = key;
		res.setHeader("Cache-Control", "no-store");
		next();
	} catch (err) {
		next(err);
	}
});

const answer = (fn) => async (req, res, next) => {
	try {
		res.status(200).send(await fn(req, res.locals.apiKey));
	} catch (err) {
		debug(logger, `${req.method.toUpperCase()} /v1${req.path}: ${err}`);
		next(err);
	}
};

const { webhooks } = internalApiV1;

const id = (req) => {
	const n = Number.parseInt(req.params.stack_id, 10);
	if (!Number.isInteger(n) || n < 1) throw new errs.ValidationError("Not a stack id");
	return n;
};

/** GET /api/v1 — this server, its health, and what the key may do */
router.get(
	"/",
	answer((_, key) => internalApiV1.about(key)),
);

/** GET /api/v1/stacks — every stack the key covers, with status */
router.get(
	"/stacks",
	answer((_, key) => internalApiV1.stacks(key)),
);

/** GET /api/v1/stacks/:id */
router.get(
	"/stacks/:stack_id",
	answer((req, key) => internalApiV1.stack(key, id(req))),
);

/** GET /api/v1/stacks/:id/logs?tail=200 — keys that may operate */
router.get(
	"/stacks/:stack_id/logs",
	answer((req, key) => internalApiV1.logs(key, id(req), req.query.tail)),
);

/** POST /api/v1/stacks/:id/:action — deploy, restart, stop, down, pause, resume, update, check-updates */
router.post(
	"/stacks/:stack_id/:action",
	answer((req, key) => internalApiV1.action(key, id(req), req.params.action)),
);

/** GET /api/v1/webhooks/events — the events there are */
router.get(
	"/webhooks/events",
	answer((_, key) => webhooks.events(key)),
);

/** GET, POST /api/v1/webhooks — those this key made; make one */
router.get(
	"/webhooks",
	answer((_, key) => webhooks.list(key)),
);
router.post(
	"/webhooks",
	answer((req, key) => webhooks.create(key, req.body || {})),
);

/** GET, PATCH, DELETE /api/v1/webhooks/:id */
router.get(
	"/webhooks/:webhook_id",
	answer((req, key) => webhooks.get(key, req.params.webhook_id)),
);
router.patch(
	"/webhooks/:webhook_id",
	answer((req, key) => webhooks.update(key, req.params.webhook_id, req.body || {})),
);
router.delete(
	"/webhooks/:webhook_id",
	answer((req, key) => webhooks.remove(key, req.params.webhook_id)),
);

/** POST /api/v1/webhooks/:id/test, …/secret — send a test; make a new signing secret */
router.post(
	"/webhooks/:webhook_id/test",
	answer((req, key) => webhooks.test(key, req.params.webhook_id)),
);
router.post(
	"/webhooks/:webhook_id/secret",
	answer((req, key) => webhooks.renewSecret(key, req.params.webhook_id)),
);

/** GET /api/v1/webhooks/:id/deliveries, POST …/:delivery_id/resend */
router.get(
	"/webhooks/:webhook_id/deliveries",
	answer((req, key) => webhooks.deliveries(key, req.params.webhook_id)),
);
router.post(
	"/webhooks/:webhook_id/deliveries/:delivery_id/resend",
	answer((req, key) => webhooks.resend(key, req.params.webhook_id, req.params.delivery_id)),
);

export default router;
