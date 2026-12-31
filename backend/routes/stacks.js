// Import the built file directly: composerize's package `main` field isn't
// resolvable under strict Node ESM (works in Dockge only because it runs via tsx).
// Pinned to 1.7.1, so this dist path is stable.
import composerize from "composerize/dist/composerize.js";
import express from "express";
import internalBackup from "../internal/backup.js";
import internalComposePolicy from "../internal/compose-policy.js";
import internalDrift from "../internal/drift.js";
import internalObservability, { STACK_SENDS } from "../internal/observability.js";
import internalRestore from "../internal/restore.js";
import internalSmtpRelay from "../internal/smtp-relay.js";
import internalSnapshot, { MODES as SNAPSHOT_MODES } from "../internal/snapshot.js";
import internalStack from "../internal/stack.js";
import internalStackAccess, { STACK_ROLES } from "../internal/stack-access.js";
import internalStackMove from "../internal/stack-move.js";
import errs from "../lib/error.js";
import jwtdecode from "../lib/express/jwt-decode.js";
import { envEdit } from "../lib/stack-files.js";
import validator from "../lib/validator/index.js";
import { issueTicket } from "../lib/ws/ticket.js";
import { debug, express as logger } from "../logger.js";

const router = express.Router({
	caseSensitive: true,
	strict: true,
	mergeParams: true,
});

const parseId = (raw) => {
	const id = Number.parseInt(raw, 10);
	return Number.isNaN(id) ? null : id;
};

// Shared payload schema for expose (blocking + streaming variants).
// Body arrives snake_case (frontend base.ts decamelizes keys).
const exposeSchema = {
	additionalProperties: false,
	required: ["service", "port", "domain_names"],
	properties: {
		service: { type: "string", minLength: 1 },
		port: { type: "integer", minimum: 1, maximum: 65535 },
		domain_names: { type: "array", items: { type: "string" }, minItems: 1 },
		forward_scheme: { type: "string", enum: ["http", "https"] },
		ssl_forced: { type: "boolean" },
		// "new" = request Let's Encrypt; number = existing cert; else none.
		certificate: {},
		certificate_id: {},
		cloudflare: { type: "boolean" },
		// With certificate "new": DNS-01 through the saved Cloudflare token.
		dns_challenge: { type: "boolean" },
		access_list_id: {},
		// Optional explicit network alias; otherwise a compose-declared alias for
		// the comphost network is used, else <stack>-<service>.
		alias: { type: "string" },
		basic_auth: {
			type: "object",
			additionalProperties: false,
			properties: {
				username: { type: "string" },
				password: { type: "string" },
			},
		},
	},
};

/**
 * /api/stacks
 */
router
	.route("/")
	.options((_, res) => {
		res.sendStatus(204);
	})
	.all(jwtdecode())

	/**
	 * GET /api/stacks
	 */
	.get(async (req, res, next) => {
		try {
			const data = await validator(
				{
					additionalProperties: false,
					properties: {
						expand: { $ref: "common#/properties/expand" },
						query: { $ref: "common#/properties/query" },
					},
				},
				{
					expand: typeof req.query.expand === "string" ? req.query.expand.split(",") : null,
					query: typeof req.query.query === "string" ? req.query.query : null,
				},
			);
			const rows = await internalStack.getAll(res.locals.access, data.expand, data.query);
			const backups = await internalSnapshot.statusByStack();
			for (const row of rows) {
				row.drift_count = internalDrift.openCount(row.id);
				// "failed" when any enabled backup policy's last run failed
				row.backup_status = backups[row.id] || null;
			}
			res.status(200).send(rows);
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	})

	/**
	 * POST /api/stacks
	 */
	.post(async (req, res, next) => {
		try {
			const payload = await validator(
				{
					additionalProperties: false,
					required: ["name", "compose_content"],
					properties: {
						name: { type: "string", minLength: 1, pattern: "^[a-z0-9_-]+$" },
						compose_content: { type: "string", minLength: 1 },
						compose_file_name: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\\.ya?ml$" },
						// Written before the compose file is checked, so a stack can
						// arrive complete with its settings.
						env_content: { type: "string" },
					},
				},
				req.body,
			);
			const result = await internalStack.create(res.locals.access, payload);
			res.status(201).send(result);
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	});

/**
 * POST /api/stacks/env-check — the variables a compose file uses, checked
 * against a .env, before anything is saved.
 */
router
	.route("/env-check")
	.options((_, res) => {
		res.sendStatus(204);
	})
	.all(jwtdecode())
	.post(async (req, res, next) => {
		try {
			const data = await validator(
				{
					additionalProperties: false,
					required: ["compose_content"],
					properties: {
						compose_content: { type: "string" },
						env_content: { type: "string" },
					},
				},
				req.body,
			);
			res.status(200).send(await internalStack.checkEnv(res.locals.access, data));
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	});

/**
 * POST /api/stacks/composerize — convert a `docker run ...` command to compose YAML.
 */
router
	.route("/composerize")
	.options((_, res) => {
		res.sendStatus(204);
	})
	.all(jwtdecode())
	.post(async (req, res, next) => {
		try {
			// Any authenticated user with stacks view can convert; it's a pure helper.
			await res.locals.access.can("stacks:list");
			const data = await validator(
				{
					additionalProperties: false,
					required: ["command"],
					properties: { command: { type: "string", minLength: 1 } },
				},
				req.body,
			);
			const compose = composerize(data.command);
			res.status(200).send({ compose });
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	});


/**
 * Where a stack can be backed up to — GET /api/stacks/backup-targets. Names
 * only; the targets themselves are admin settings.
 */
router
	.route("/backup-targets")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(async (req, res, next) => {
		try {
			await res.locals.access.can("stacks:list");
			res.status(200).send(await internalBackup.targetChoices());
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	});

/**
 * Stacks with saved runs in a target — GET /api/stacks/restore-sources?target_id=
 * (what "Restore from Backup" offers).
 */
router
	.route("/restore-sources")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(async (req, res, next) => {
		try {
			res
				.status(200)
				.send(await internalRestore.sources(res.locals.access, Number.parseInt(req.query.target_id, 10) || 0));
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	});

/**
 * A saved run as a new stack — POST /api/stacks/restore
 * { target_id, source_stack, run_time, name, exposures?, cloudflare? }, streamed
 * like backup/run; `event: done` carries the new stack's id.
 */
router
	.route("/restore")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(async (req, res, next) => {
		try {
			const data = await validator(
				{
					additionalProperties: false,
					required: ["target_id", "source_stack", "run_time", "name"],
					properties: {
						target_id: { type: "integer", minimum: 1 },
						source_stack: { type: "string", minLength: 1 },
						run_time: { type: "string", minLength: 1 },
						name: { type: "string", minLength: 1 },
						exposures: { type: "boolean" },
						cloudflare: { type: "boolean" },
					},
				},
				req.body,
			);
			await streamed(res, (send) =>
				internalRestore.asNew(
					res.locals.access,
					{
						targetId: data.target_id,
						sourceStack: data.source_stack,
						runTime: data.run_time,
						name: data.name,
						exposures: !!data.exposures,
						cloudflare: !!data.cloudflare,
					},
					send,
				),
			);
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			if (res.headersSent) res.end();
			else next(err);
		}
	});

/**
 * GET /api/stacks/discover — compose projects on this host not yet managed by
 * CompHost (for adopting an existing box).
 */
router
	.route("/discover")
	.options((_, res) => {
		res.sendStatus(204);
	})
	.all(jwtdecode())
	.get(async (req, res, next) => {
		try {
			res.status(200).send(await internalStack.discover(res.locals.access));
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	});

/**
 * GET /api/stacks/browse?path=/opt — list directories CompHost can see, marking
 * the ones that contain a compose file. Lets a stopped project (invisible to
 * `docker compose ls`) be found and adopted.
 */
router
	.route("/browse")
	.options((_, res) => {
		res.sendStatus(204);
	})
	.all(jwtdecode())
	.get(async (req, res, next) => {
		try {
			res.status(200).send(await internalStack.browse(res.locals.access, req.query.path));
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	});

/**
 * POST /api/stacks/adopt — register an existing compose project in place.
 */
router
	.route("/adopt")
	.options((_, res) => {
		res.sendStatus(204);
	})
	.all(jwtdecode())
	.post(async (req, res, next) => {
		try {
			const payload = await validator(
				{
					additionalProperties: false,
					required: ["name"],
					properties: {
						name: { type: "string", minLength: 1, pattern: "^[a-z0-9_-]+$" },
						compose_dir: { type: "string" },
					},
				},
				req.body,
			);
			res.status(201).send(await internalStack.adopt(res.locals.access, payload));
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	});

/**
 * Specific stack — /api/stacks/123
 */
router
	.route("/:stack_id")
	.options((_, res) => {
		res.sendStatus(204);
	})
	.all(jwtdecode())

	.get(async (req, res, next) => {
		try {
			const id = parseId(req.params.stack_id);
			const data = await validator(
				{
					additionalProperties: false,
					properties: { expand: { $ref: "common#/properties/expand" } },
				},
				{ expand: typeof req.query.expand === "string" ? req.query.expand.split(",") : null },
			);
			const row = await internalStack.get(res.locals.access, { id, expand: data.expand });
			res.status(200).send(row);
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	})

	.put(async (req, res, next) => {
		try {
			const id = parseId(req.params.stack_id);
			const payload = await validator(
				{
					additionalProperties: false,
					properties: {
						compose_content: { type: "string" },
						compose_file_name: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\\.ya?ml$" },
						previous: { type: "string" },
						env_content: { type: "string" },
						env_previous: { type: "string" },
					},
				},
				req.body,
			);
			payload.id = id;
			const result = await internalStack.update(res.locals.access, payload);
			res.status(200).send(result);
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	})

	.delete(async (req, res, next) => {
		try {
			const id = parseId(req.params.stack_id);
			const result = await internalStack.delete(res.locals.access, { id });
			res.status(200).send(result);
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	});


/**
 * GET /api/stacks/123/updates — per-service image update check.
 */
router
	.route("/:stack_id/updates")
	.options((_, res) => {
		res.sendStatus(204);
	})
	.all(jwtdecode())
	.get(async (req, res, next) => {
		try {
			res.status(200).send(await internalStack.checkUpdates(res.locals.access, parseId(req.params.stack_id)));
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	});

/** Server-sent events: headers, and a sender that splits multi-line messages. */
const sse = (res) => {
	res.writeHead(200, {
		"Content-Type": "text/event-stream",
		"Cache-Control": "no-cache, no-transform",
		Connection: "keep-alive",
		"X-Accel-Buffering": "no",
	});
	return (msg) => {
		for (const line of String(msg).split(/\r?\n/)) {
			res.write(`data: ${line}\n`);
		}
		res.write("\n");
		res.flush?.();
	};
};

/**
 * Run `fn(send)` behind a server-sent-events response: progress lines, then
 * `event: done` with its result or `event: error` with the message.
 */
const streamed = async (res, fn) => {
	const send = sse(res);
	try {
		const result = await fn(send);
		res.write(`event: done
data: ${JSON.stringify(result ?? {})}

`);
	} catch (err) {
		res.write(`event: error
data: ${JSON.stringify({ message: err.message })}

`);
	}
	res.end();
};

const pairOf = (value) => ({ type: "array", minItems: 2, maxItems: 2, prefixItems: [{ type: "string" }, value] });
const policySchema = {
	additionalProperties: false,
	required: ["target_id"],
	properties: {
		target_id: { type: "integer", minimum: 1 },
		enabled: { type: "boolean" },
		schedule_cron: { type: "string" },
		keep_last: { type: "integer", minimum: 0 },
		keep_daily: { type: "integer", minimum: 0 },
		keep_weekly: { type: "integer", minimum: 0 },
		keep_monthly: { type: "integer", minimum: 0 },
		modes: { type: "object", additionalProperties: { type: "string", enum: SNAPSHOT_MODES } },
		mounts: { type: "object", additionalProperties: { type: "boolean" } },
		// The same as [name, value] pairs, which win when given.
		mode_list: { type: "array", items: pairOf({ type: "string", enum: SNAPSHOT_MODES }) },
		mount_list: { type: "array", items: pairOf({ type: "boolean" }) },
		notify: { type: "boolean" },
		test_restore: { type: "boolean" },
	},
};

/** A GET handler returning fn(req)'s result. */
const answer = (fn) => async (req, res, next) => {
	try {
		res.status(200).send(await fn(req, res));
	} catch (err) {
		debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
		next(err);
	}
};

const targetIdOf = (req) => Number.parseInt(req.query.target_id, 10) || 0;

/**
 * What a backup of this stack contains — GET /api/stacks/123/backup/plan?target_id=
 */
router
	.route("/:stack_id/backup/plan")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(answer((req, res) => internalSnapshot.plan(res.locals.access, parseId(req.params.stack_id), targetIdOf(req))));

/**
 * Backup policies — GET / PUT /api/stacks/123/backup/policies
 */
router
	.route("/:stack_id/backup/policies")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(answer((req, res) => internalSnapshot.policies(res.locals.access, parseId(req.params.stack_id))))
	.put(
		answer(async (req, res) =>
			internalSnapshot.savePolicy(
				res.locals.access,
				parseId(req.params.stack_id),
				await validator(policySchema, req.body),
			),
		),
	);

router
	.route("/:stack_id/backup/policies/:policy_id")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.delete(
		answer((req, res) =>
			internalSnapshot.deletePolicy(res.locals.access, parseId(req.params.stack_id), parseId(req.params.policy_id)),
		),
	);

/**
 * The compose policy for this stack — GET /api/stacks/123/policy (does it apply
 * to the caller; is the stack exempt), PUT { exempt } (admins).
 */
router
	.route("/:stack_id/policy")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(
		answer(async (req, res) => {
			const stack = await internalStackAccess.require(res.locals.access, parseId(req.params.stack_id), "viewer");
			return {
				applies: await internalComposePolicy.appliesTo(res.locals.access),
				exempt: !!stack.meta?.policy_exempt,
			};
		}),
	)
	.put(
		answer(async (req, res) =>
			internalComposePolicy.setExempt(
				res.locals.access,
				parseId(req.params.stack_id),
				(
					await validator(
						{
							additionalProperties: false,
							required: ["exempt"],
							properties: { exempt: { type: "boolean" } },
						},
						req.body,
					)
				).exempt,
			),
		),
	);

/**
 * Sending mail through the relay — GET /api/stacks/123/mail-relay (anyone who
 * sees the stack), PUT { enabled, senders } (admins).
 */
router
	.route("/:stack_id/mail-relay")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(
		answer(async (req, res) => {
			const id = parseId(req.params.stack_id);
			await internalStackAccess.require(res.locals.access, id, "viewer");
			return internalSmtpRelay.getStackAccess(id);
		}),
	)
	.put(
		answer(async (req, res) =>
			internalSmtpRelay.setStackAccess(
				res.locals.access,
				parseId(req.params.stack_id),
				await validator(
					{
						additionalProperties: false,
						required: ["enabled"],
						properties: {
							enabled: { type: "boolean" },
							senders: { type: "array", maxItems: 50, items: { type: "string", maxLength: 254 } },
						},
					},
					req.body,
				),
			),
		),
	);

/**
 * What it sends to the observability stack — GET /api/stacks/123/telemetry
 * (anyone who sees the stack), PUT { sends } (admins).
 */
router
	.route("/:stack_id/telemetry")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(
		answer(async (req, res) => {
			const id = parseId(req.params.stack_id);
			await internalStackAccess.require(res.locals.access, id, "viewer");
			return internalObservability.stack(id);
		}),
	)
	.put(
		answer(async (req, res) =>
			internalObservability.setStack(
				res.locals.access,
				parseId(req.params.stack_id),
				await validator(
					{
						additionalProperties: false,
						required: ["sends"],
						properties: { sends: { type: "string", enum: STACK_SENDS } },
					},
					req.body,
				),
			),
		),
	);

/** Backup history — GET /api/stacks/123/backup/runs */
router
	.route("/:stack_id/backup/runs")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(answer((req, res) => internalSnapshot.runs(res.locals.access, parseId(req.params.stack_id))));

/** Saved runs in a target — GET /api/stacks/123/backup/snapshots?target_id= */
router
	.route("/:stack_id/backup/snapshots")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(
		answer((req, res) =>
			internalSnapshot.snapshots(res.locals.access, parseId(req.params.stack_id), targetIdOf(req)),
		),
	);

/**
 * Back up now, with progress — POST /api/stacks/123/backup/run { target_id },
 * streamed as server-sent events ending with `event: done` or `event: error`.
 */
router
	.route("/:stack_id/backup/run")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(async (req, res, next) => {
		try {
			const id = parseId(req.params.stack_id);
			const data = await validator(
				{ additionalProperties: false, required: ["target_id"], properties: { target_id: { type: "integer" } } },
				req.body,
			);
			const send = sse(res);
			try {
				const run = await internalSnapshot.backupNow(res.locals.access, id, data.target_id, send);
				res.write(`event: done\ndata: ${JSON.stringify({ id: run.id, bytes_added: run.bytes_added })}\n\n`);
			} catch (err) {
				res.write(`event: error\ndata: ${JSON.stringify({ message: err.message })}\n\n`);
			}
			res.end();
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			if (res.headersSent) res.end();
			else next(err);
		}
	});

/** Paired instances this stack can move to — GET /api/stacks/123/move/targets */
router
	.route("/:stack_id/move/targets")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(answer((req, res) => internalStackMove.targets(res.locals.access, parseId(req.params.stack_id))));

/** Would it fit there — POST /api/stacks/123/move/check { peer_id, name? } */
router
	.route("/:stack_id/move/check")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(
		answer(async (req, res) => {
			const data = await validator(
				{
					additionalProperties: false,
					required: ["peer_id"],
					properties: { peer_id: { type: "integer", minimum: 1 }, name: { type: "string" } },
				},
				req.body,
			);
			return internalStackMove.check(res.locals.access, parseId(req.params.stack_id), data.peer_id, data.name);
		}),
	);

/**
 * Move or copy to a paired instance — POST /api/stacks/123/move
 * { peer_id, mode, name?, exposures?, cloudflare?, warmup? }, streamed like backup/run.
 */
router
	.route("/:stack_id/move")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(async (req, res, next) => {
		try {
			const id = parseId(req.params.stack_id);
			const data = await validator(
				{
					additionalProperties: false,
					required: ["peer_id", "mode"],
					properties: {
						peer_id: { type: "integer", minimum: 1 },
						mode: { type: "string", enum: ["move", "copy"] },
						name: { type: "string" },
						exposures: { type: "boolean" },
						cloudflare: { type: "boolean" },
						warmup: { type: "boolean" },
					},
				},
				req.body,
			);
			await streamed(res, (send) =>
				internalStackMove.transfer(
					res.locals.access,
					id,
					{
						peerId: data.peer_id,
						mode: data.mode,
						name: data.name,
						exposures: !!data.exposures,
						cloudflare: !!data.cloudflare,
						warmup: data.warmup !== false,
					},
					send,
				),
			);
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			if (res.headersSent) res.end();
			else next(err);
		}
	});

/** Undo a move — POST /api/stacks/123/move/undo */
router
	.route("/:stack_id/move/undo")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(answer((req, res) => internalStackMove.startHereAgain(res.locals.access, parseId(req.params.stack_id))));

/** A saved run's contents — GET /api/stacks/123/backup/preview?target_id=&run_time= */
router
	.route("/:stack_id/backup/preview")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(
		answer((req, res) =>
			internalRestore.preview(
				res.locals.access,
				parseId(req.params.stack_id),
				targetIdOf(req),
				String(req.query.run_time || ""),
			),
		),
	);

/**
 * Put the stack back to a saved run — POST /api/stacks/123/backup/restore
 * { target_id, run_time, parts? }, streamed like backup/run.
 */
router
	.route("/:stack_id/backup/restore")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(async (req, res, next) => {
		try {
			const id = parseId(req.params.stack_id);
			const data = await validator(
				{
					additionalProperties: false,
					required: ["target_id", "run_time"],
					properties: {
						target_id: { type: "integer", minimum: 1 },
						run_time: { type: "string", minLength: 1 },
						parts: { type: "array", items: { type: "string" } },
					},
				},
				req.body,
			);
			await streamed(res, (send) =>
				internalRestore.inPlace(res.locals.access, id, data.target_id, data.run_time, data.parts, send),
			);
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			if (res.headersSent) res.end();
			else next(err);
		}
	});

/**
 * Services list — GET /api/stacks/123/services
 */
/**
 * Who has access to a stack — GET /api/stacks/123/access (owner role).
 */
router
	.route("/:stack_id/access")
	.options((_, res) => {
		res.sendStatus(204);
	})
	.all(jwtdecode())
	.get(async (req, res, next) => {
		try {
			res.status(200).send(await internalStackAccess.listGrants(res.locals.access, parseId(req.params.stack_id)));
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	});

/**
 * Users a stack's owner can give access to — GET /api/stacks/123/access/candidates
 */
router
	.route("/:stack_id/access/candidates")
	.options((_, res) => {
		res.sendStatus(204);
	})
	.all(jwtdecode())
	.get(async (req, res, next) => {
		try {
			res.status(200).send(
				await internalStackAccess.grantCandidates(
					res.locals.access,
					parseId(req.params.stack_id),
					typeof req.query.email === "string" ? req.query.email : "",
				),
			);
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	});

/**
 * Give a user a role on a stack, or take it away —
 * PUT /api/stacks/123/access/7 { role } · DELETE /api/stacks/123/access/7
 */
router
	.route("/:stack_id/access/:user_id")
	.options((_, res) => {
		res.sendStatus(204);
	})
	.all(jwtdecode())
	.put(async (req, res, next) => {
		try {
			const data = await validator(
				{
					additionalProperties: false,
					required: ["role"],
					properties: { role: { type: "string", enum: STACK_ROLES } },
				},
				req.body,
			);
			res.status(200).send(
				await internalStackAccess.setGrant(
					res.locals.access,
					parseId(req.params.stack_id),
					parseId(req.params.user_id),
					data.role,
				),
			);
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	})
	.delete(async (req, res, next) => {
		try {
			res.status(200).send(
				await internalStackAccess.setGrant(
					res.locals.access,
					parseId(req.params.stack_id),
					parseId(req.params.user_id),
					null,
				),
			);
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	});

/**
 * Drift watch findings for a stack — GET /api/stacks/123/drift
 */
router
	.route("/:stack_id/drift")
	.options((_, res) => {
		res.sendStatus(204);
	})
	.all(jwtdecode())
	.get(async (req, res, next) => {
		try {
			const id = parseId(req.params.stack_id);
			await internalStack.get(res.locals.access, { id });
			res.status(200).send(internalDrift.forStack(id));
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	});

/**
 * Accept the compose file as edited outside CompHost — POST /api/stacks/123/drift/accept
 */
router
	.route("/:stack_id/drift/accept")
	.options((_, res) => {
		res.sendStatus(204);
	})
	.all(jwtdecode())
	.post(async (req, res, next) => {
		try {
			const id = parseId(req.params.stack_id);
			res.status(200).send(await internalDrift.accept(res.locals.access, id));
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	});

router
	.route("/:stack_id/services")
	.options((_, res) => {
		res.sendStatus(204);
	})
	.all(jwtdecode())
	.get(async (req, res, next) => {
		try {
			const id = parseId(req.params.stack_id);
			const rows = await internalStack.services(res.locals.access, id);
			res.status(200).send(rows);
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	});


/**
 * Per-stack .env — GET/PUT /api/stacks/123/env
 */
/**
 * A fresh SSH key pair for a stack's .env — POST /api/stacks/123/env/ssh-keygen
 * { type: ed25519 | rsa }. Nothing is stored; the editor puts it in .env.
 */
router
	.route("/:stack_id/env/ssh-keygen")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(
		answer(async (req, res) => {
			const id = parseId(req.params.stack_id);
			const stack = await internalStackAccess.require(res.locals.access, id, "editor");
			const type = req.body?.type === "rsa" ? "rsa" : "ed25519";
			const key = await internalBackup.generateSshKey(`${stack.name}@comphost`, type);
			return { private_key: key.privateKey, public_key: key.publicKey, type };
		}),
	);

/**
 * POST /api/stacks/123/env/preview — the .env as it would be with these edits
 * (content, variables), for the editor's draft. Nothing is written.
 */
router
	.route("/:stack_id/env/preview")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(
		answer(async (req, res) => {
			const payload = await validator({ additionalProperties: false, properties: envEdit }, req.body);
			return internalStack.previewEnv(res.locals.access, parseId(req.params.stack_id), payload);
		}),
	);

router
	.route("/:stack_id/env")
	.options((_, res) => {
		res.sendStatus(204);
	})
	.all(jwtdecode())
	.get(async (req, res, next) => {
		try {
			res.status(200).send(await internalStack.getEnv(res.locals.access, parseId(req.params.stack_id)));
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	})
	.put(async (req, res, next) => {
		try {
			const payload = await validator(
				{
					additionalProperties: false,
					properties: { ...envEdit, previous: { type: "string" } },
				},
				req.body,
			);
			res.status(200).send(await internalStack.setEnv(res.locals.access, parseId(req.params.stack_id), payload));
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	});

/**
 * POST /api/stacks/123/terminal-ticket — mint a single-use ticket for the
 * terminal WebSocket. Authorisation happens here, over normal authenticated
 * REST, so the session JWT never has to travel in a WebSocket URL.
 */
router
	.route("/:stack_id/terminal-ticket")
	.options((_, res) => {
		res.sendStatus(204);
	})
	.all(jwtdecode())
	.post(async (req, res, next) => {
		try {
			const payload = await validator(
				{
					additionalProperties: false,
					required: ["service"],
					properties: {
						service: { type: "string", maxLength: 255, pattern: "^[a-zA-Z0-9_][a-zA-Z0-9._-]*$" },
						shell: { type: "string", enum: ["sh", "bash"] },
					},
				},
				req.body,
			);
			const id = parseId(req.params.stack_id);
			// Throws unless the caller may open a shell in this stack; also gives us
			// the resolved compose dir, so the socket handler needs no further lookup.
			const target = await internalStack.execTarget(res.locals.access, id, payload.service);
			const { ticket, expiresIn } = issueTicket({
				service: payload.service,
				shell: payload.shell || "sh",
				target,
			});
			res.status(201).send({ ticket, expiresIn });
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	});

/**
 * PUT /api/stacks/123/ignored-services — services to leave out of the status,
 * for one-shot init/migration containers that exit 0 by design.
 */
router
	.route("/:stack_id/ignored-services")
	.options((_, res) => {
		res.sendStatus(204);
	})
	.all(jwtdecode())
	.put(async (req, res, next) => {
		try {
			const payload = await validator(
				{
					additionalProperties: false,
					required: ["services"],
					properties: {
						services: { type: "array", items: { type: "string", maxLength: 255 } },
					},
				},
				req.body,
			);
			res.status(200).send(
				await internalStack.setIgnoredServices(res.locals.access, parseId(req.params.stack_id), payload.services),
			);
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	});

/**
 * Expose a service as a TCP/UDP stream — POST /api/stacks/123/expose-stream
 */
router
	.route("/:stack_id/expose-stream")
	.options((_, res) => {
		res.sendStatus(204);
	})
	.all(jwtdecode())
	.post(async (req, res, next) => {
		try {
			const payload = await validator(
				{
					additionalProperties: false,
					required: ["service", "port", "incoming_port"],
					properties: {
						service: { type: "string", minLength: 1 },
						port: { type: "integer", minimum: 1, maximum: 65535 },
						incoming_port: { type: "integer", minimum: 1, maximum: 65535 },
						tcp: { type: "boolean" },
						udp: { type: "boolean" },
						alias: { type: "string" },
					},
				},
				req.body,
			);
			const result = await internalStack.exposeStream(res.locals.access, {
				id: parseId(req.params.stack_id),
				...payload,
			});
			res.status(201).send(result);
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	});

/**
 * Expose a service — POST /api/stacks/123/expose
 * Creates a proxy host targeting the service over the comphost network.
 */
router
	.route("/:stack_id/expose")
	.options((_, res) => {
		res.sendStatus(204);
	})
	.all(jwtdecode())
	.post(async (req, res, next) => {
		try {
			const id = parseId(req.params.stack_id);
			const payload = await validator(exposeSchema, req.body);
			const result = await internalStack.expose(res.locals.access, {
				id,
				service: payload.service,
				port: payload.port,
				domain_names: payload.domain_names,
				forward_scheme: payload.forward_scheme,
				ssl_forced: payload.ssl_forced,
				certificate: payload.certificate,
				certificate_id: payload.certificate_id,
				cloudflare: payload.cloudflare,
				dns_challenge: payload.dns_challenge,
				access_list_id: payload.access_list_id,
				basic_auth: payload.basic_auth,
			});
			res.status(201).send(result);
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	});

/**
 * Streaming expose — POST /api/stacks/123/expose/stream
 * Same payload as /expose, but streams step progress as SSE (cert issuance can
 * take 30s+), ending with `event: done` carrying the created proxy host.
 */
router
	.route("/:stack_id/expose/stream")
	.options((_, res) => {
		res.sendStatus(204);
	})
	.all(jwtdecode())
	.post(async (req, res, next) => {
		try {
			const id = parseId(req.params.stack_id);
			const payload = await validator(exposeSchema, req.body);

			res.writeHead(200, {
				"Content-Type": "text/event-stream",
				"Cache-Control": "no-cache, no-transform",
				Connection: "keep-alive",
				"X-Accel-Buffering": "no",
			});
			const send = (msg) => {
				for (const line of String(msg).split(/\r?\n/)) {
					res.write(`data: ${line}\n`);
				}
				res.write("\n");
				res.flush?.();
			};

			try {
				const result = await internalStack.expose(
					res.locals.access,
					{
						id,
						service: payload.service,
						port: payload.port,
						domain_names: payload.domain_names,
						forward_scheme: payload.forward_scheme,
						ssl_forced: payload.ssl_forced,
						certificate: payload.certificate,
						certificate_id: payload.certificate_id,
						cloudflare: payload.cloudflare,
						dns_challenge: payload.dns_challenge,
						access_list_id: payload.access_list_id,
						basic_auth: payload.basic_auth,
						alias: payload.alias,
					},
					send,
				);
				res.write(`event: done\ndata: ${JSON.stringify({ id: result.id })}\n\n`);
			} catch (err) {
				res.write(`event: error\ndata: ${JSON.stringify({ message: err.message })}\n\n`);
			}
			res.end();
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			if (res.headersSent) {
				res.end();
			} else {
				next(err);
			}
		}
	});

/**
 * Live logs stream — GET /api/stacks/123/logs
 * Streams `docker compose logs -f` as Server-Sent Events. The frontend reads this
 * with fetch() (so it can send the Bearer header, which EventSource cannot).
 */
router
	.route("/:stack_id/logs")
	.options((_, res) => {
		res.sendStatus(204);
	})
	.all(jwtdecode())
	.get(async (req, res, next) => {
		try {
			const id = parseId(req.params.stack_id);
			const { child } = await internalStack.logStream(res.locals.access, id);

			res.writeHead(200, {
				"Content-Type": "text/event-stream",
				// no-transform tells the compression middleware (and proxies) NOT to
				// buffer/gzip this stream, which would defeat live streaming.
				"Cache-Control": "no-cache, no-transform",
				Connection: "keep-alive",
				"X-Accel-Buffering": "no",
			});

			const send = (chunk) => {
				// SSE: prefix each line with "data: "
				const text = chunk.toString();
				for (const line of text.split(/\r?\n/)) {
					res.write(`data: ${line}\n`);
				}
				res.write("\n");
				res.flush?.();
			};
			child.stdout.on("data", send);
			child.stderr.on("data", send);
			child.on("close", () => {
				res.write("event: end\ndata: \n\n");
				res.end();
			});

			// Kill the compose logs process when the client disconnects.
			req.on("close", () => {
				child.kill("SIGTERM");
			});
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			next(err);
		}
	});

/**
 * Lifecycle actions — POST /api/stacks/123/<action>
 */
const lifecycleActions = {
	deploy: internalStack.deploy,
	down: internalStack.down,
	stop: internalStack.stop,
	restart: internalStack.restart,
	pause: internalStack.pause,
	unpause: internalStack.unpause,
	update: internalStack.updateStack,
};

/**
 * Streaming lifecycle — POST /api/stacks/123/stream/deploy
 * Same actions as below, but streams the live `docker compose` output as SSE so
 * the UI can show progress instead of blocking on a slow up/pull. Ends with an
 * `event: done` carrying the exit code.
 */
router
	.route("/:stack_id/stream/:action")
	.options((_, res) => {
		res.sendStatus(204);
	})
	.all(jwtdecode())
	.post(async (req, res, next) => {
		try {
			const id = parseId(req.params.stack_id);
			const handler = lifecycleActions[req.params.action];
			if (!handler) {
				throw new errs.ValidationError(`Unknown action: ${req.params.action}`);
			}

			res.writeHead(200, {
				"Content-Type": "text/event-stream",
				// no-transform stops the compression middleware buffering the stream.
				"Cache-Control": "no-cache, no-transform",
				Connection: "keep-alive",
				"X-Accel-Buffering": "no",
			});

			const send = (chunk) => {
				for (const line of chunk.toString().split(/\r?\n/)) {
					res.write(`data: ${line}\n`);
				}
				res.write("\n");
				res.flush?.();
			};

			try {
				const result = await handler(res.locals.access, { id }, send);
				res.write(`event: done\ndata: ${JSON.stringify({ exitCode: result.exitCode })}\n\n`);
			} catch (err) {
				res.write(`event: error\ndata: ${JSON.stringify({ message: err.message })}\n\n`);
			}
			res.end();
		} catch (err) {
			debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
			if (res.headersSent) {
				res.end();
			} else {
				next(err);
			}
		}
	});

for (const [action, handler] of Object.entries(lifecycleActions)) {
	router
		.route(`/:stack_id/${action}`)
		.options((_, res) => {
			res.sendStatus(204);
		})
		.all(jwtdecode())
		.post(async (req, res, next) => {
			try {
				const id = parseId(req.params.stack_id);
				const result = await handler(res.locals.access, { id });
				res.status(200).send(result);
			} catch (err) {
				debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
				next(err);
			}
		});
}

export default router;
