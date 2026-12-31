// /api/observability — admins manage where metrics and logs are sent, and what
// each stack sends (internal/observability.js).
import express from "express";
import internalObservability, { STACK_SENDS } from "../internal/observability.js";
import jwtdecode from "../lib/express/jwt-decode.js";
import validator from "../lib/validator/index.js";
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
	.get(answer((access) => internalObservability.get(access)));

/** What these stacks send; the others stay as they are */
router
	.route("/stacks")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.put(
		answer(async (access, req) => {
			const { stacks } = await validator(
				{
					additionalProperties: false,
					required: ["stacks"],
					properties: {
						stacks: {
							type: "array",
							maxItems: 10000,
							items: {
								type: "object",
								additionalProperties: false,
								required: ["id", "sends"],
								properties: {
									id: { type: "integer", minimum: 1 },
									sends: { type: "string", enum: STACK_SENDS },
								},
							},
						},
					},
				},
				req.body,
			);
			return internalObservability.setStacks(access, stacks);
		}),
	);

router
	.route("/destinations")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(answer((access, req) => internalObservability.create(access, req.body || {})));

router
	.route("/destinations/:destination_id")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.put(answer((access, req) => internalObservability.update(access, req.params.destination_id, req.body || {})))
	.delete(answer((access, req) => internalObservability.remove(access, req.params.destination_id)));

/** Send the figures of right now and a line of log, and say how it went */
router
	.route("/destinations/:destination_id/test")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(answer((access, req) => internalObservability.test(access, req.params.destination_id)));

export default router;
