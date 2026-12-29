// /api/webhooks — admins manage where events are sent (internal/webhook.js).
import express from "express";
import internalWebhook from "../internal/webhook.js";
import jwtdecode from "../lib/express/jwt-decode.js";
import { debug, express as logger } from "../logger.js";

const router = express.Router({ caseSensitive: true, strict: true, mergeParams: true });

const answer = (fn) => async (req, res, next) => {
	try {
		res.status(200).send(await fn(res.locals.access, req));
	} catch (err) {
		debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
		next(err);
	}
};

router
	.route("/")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(answer((access) => internalWebhook.list(access)))
	.post(answer((access, req) => internalWebhook.create(access, req.body || {})));

router
	.route("/:webhook_id")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.put(answer((access, req) => internalWebhook.update(access, req.params.webhook_id, req.body || {})))
	.delete(answer((access, req) => internalWebhook.remove(access, req.params.webhook_id)));

/** Send a test message now and say how it went */
router
	.route("/:webhook_id/test")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(answer((access, req) => internalWebhook.test(access, req.params.webhook_id)));

/** Make a new signing secret; the answer is the only time it's shown */
router
	.route("/:webhook_id/secret")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(answer((access, req) => internalWebhook.renewSecret(access, req.params.webhook_id)));

/** What was sent lately */
router
	.route("/:webhook_id/deliveries")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(answer((access, req) => internalWebhook.deliveries(access, req.params.webhook_id)));

router
	.route("/:webhook_id/deliveries/:delivery_id/resend")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(answer((access, req) => internalWebhook.resend(access, req.params.webhook_id, req.params.delivery_id)));

export default router;
