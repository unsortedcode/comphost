// Warm standby for the admin UI — /api/standby.
//   /stack/:id          the standby a stack keeps on a paired server (primary side)
//   /copies             copies other servers keep here, and failing one over
import express from "express";
import internalStandby from "../internal/standby.js";
import jwtdecode from "../lib/express/jwt-decode.js";
import validator from "../lib/validator/index.js";
import { debug, express as logger } from "../logger.js";

const router = express.Router({ caseSensitive: true, strict: true, mergeParams: true });

const int = (v) => Number.parseInt(v, 10) || 0;

const answer = (fn) => async (req, res, next) => {
	try {
		// JSON even for "none": an empty body is not JSON (null is).
		res.status(200).json((await fn(req, res)) ?? null);
	} catch (err) {
		debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
		next(err);
	}
};

/** Server-sent progress, ending with `event: done` or `event: error` (as /stacks/:id/backup/run). */
const streamed = (fn) => async (req, res, next) => {
	try {
		const run = await fn(req, res);
		res.writeHead(200, {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-cache, no-transform",
			Connection: "keep-alive",
			"X-Accel-Buffering": "no",
		});
		const send = (msg) => {
			for (const line of String(msg).split(/\r?\n/)) res.write(`data: ${line}\n`);
			res.write("\n");
			res.flush?.();
		};
		try {
			const result = await run(send);
			res.write(`event: done\ndata: ${JSON.stringify(result ?? {})}\n\n`);
		} catch (err) {
			res.write(`event: error\ndata: ${JSON.stringify({ message: err.message })}\n\n`);
		}
		res.end();
	} catch (err) {
		debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
		if (res.headersSent) res.end();
		else next(err);
	}
};

router
	.route("/stack/:stack_id")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(answer((req, res) => internalStandby.get(res.locals.access, int(req.params.stack_id))))
	.put(
		answer(async (req, res) => {
			const data = await validator(
				{
					additionalProperties: false,
					required: ["peer_id"],
					properties: {
						peer_id: { type: "integer", minimum: 1 },
						interval_minutes: { type: "integer", minimum: 1, maximum: 1440 },
						enabled: { type: "boolean" },
						exposures: { type: "boolean" },
						cloudflare: { type: "boolean" },
					},
				},
				req.body,
			);
			return internalStandby.save(res.locals.access, int(req.params.stack_id), data);
		}),
	)
	.delete(answer((req, res) => internalStandby.remove(res.locals.access, int(req.params.stack_id))));

/** POST /api/standby/stack/:id/sync — refresh the standby now (streamed) */
router
	.route("/stack/:stack_id/sync")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(streamed((req, res) => (send) => internalStandby.syncNow(res.locals.access, int(req.params.stack_id), send)));

router
	.route("/copies")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(answer((_, res) => internalStandby.copies(res.locals.access)));

/** POST /api/standby/copies/:id/failover { name? } — start the copy here (streamed) */
router
	.route("/copies/:copy_id/failover")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(
		streamed(async (req, res) => {
			const data = await validator(
				{ additionalProperties: false, properties: { name: { type: "string" } } },
				req.body || {},
			);
			return (send) => internalStandby.failover(res.locals.access, int(req.params.copy_id), data.name, send);
		}),
	);

router
	.route("/copies/:copy_id")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.delete(answer((req, res) => internalStandby.removeCopy(res.locals.access, int(req.params.copy_id))));

export default router;
