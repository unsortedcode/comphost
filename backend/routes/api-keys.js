// /api/api-keys — admins list, make and revoke the keys /api/v1 takes.
import express from "express";
import internalApiKey from "../internal/api-key.js";
import jwtdecode from "../lib/express/jwt-decode.js";
import { debug, express as logger } from "../logger.js";

const router = express.Router({ caseSensitive: true, strict: true, mergeParams: true });

const answer = (fn) => async (req, res, next) => {
	try {
		res.status(200).send(await fn(req, res));
	} catch (err) {
		debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
		next(err);
	}
};

router
	.route("/")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(answer((_, res) => internalApiKey.list(res.locals.access)))
	.post(answer((req, res) => internalApiKey.create(res.locals.access, req.body || {})));

router
	.route("/:key_id")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.delete(
		answer((req, res) => internalApiKey.revoke(res.locals.access, Number.parseInt(req.params.key_id, 10) || 0)),
	);

export default router;
