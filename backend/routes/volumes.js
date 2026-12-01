// Storage overview — /api/volumes.
import express from "express";
import internalVolumes from "../internal/volumes.js";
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

/** GET /api/volumes[?refresh=1] — volumes and stack folders with sizes and users */
router
	.route("/")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(answer((req, res) => internalVolumes.list(res.locals.access, { refresh: req.query.refresh === "1" })));

/** DELETE /api/volumes/:name — remove a volume no container uses (admin) */
router
	.route("/:name")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.delete(answer((req, res) => internalVolumes.removeOrphan(res.locals.access, req.params.name)));

export default router;
