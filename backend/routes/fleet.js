// The fleet view for the admin UI — /api/fleet: this instance and every
// paired one. The instances answer each other on /api/peer/fleet/*.
import express from "express";
import internalFleet from "../internal/fleet.js";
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

const int = (v) => Number.parseInt(v, 10) || 0;

/** GET /api/fleet — every instance with its summary (or why it couldn't be reached) */
router
	.route("/")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(answer((_, res) => internalFleet.all(res.locals.access)));

/** POST /api/fleet/:peer/stacks/:id/:action — peer 0 is this instance */
router
	.route("/:peer_id/stacks/:stack_id/:action")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(
		answer((req, res) =>
			internalFleet.action(
				res.locals.access,
				int(req.params.peer_id),
				int(req.params.stack_id),
				req.params.action,
			),
		),
	);

/** GET /api/fleet/:peer/stacks/:id/logs?tail= */
router
	.route("/:peer_id/stacks/:stack_id/logs")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(
		answer((req, res) =>
			internalFleet.logs(res.locals.access, int(req.params.peer_id), int(req.params.stack_id), req.query.tail),
		),
	);

/** POST /api/fleet/:peer/open { path? } — a one-time sign-in link for that instance */
router
	.route("/:peer_id/open")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(answer((req, res) => internalFleet.open(res.locals.access, int(req.params.peer_id), req.body?.path)));

export default router;
