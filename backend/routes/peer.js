// The API paired CompHost instances call on each other — /api/peer. Every
// route but /pair needs `Authorization: Peer <id>:<key>` (see internal/peer.js);
// user tokens aren't accepted here, and peer keys aren't accepted anywhere else.
import bodyParser from "body-parser";
import express from "express";
import internalFleet from "../internal/fleet.js";
import internalPeer from "../internal/peer.js";
import internalSettingsSync from "../internal/settings-sync.js";
import internalSettingsTransfer from "../internal/settings-transfer.js";
import internalStackMove from "../internal/stack-move.js";
import internalStandby from "../internal/standby.js";
import errs from "../lib/error.js";
import validator from "../lib/validator/index.js";
import { debug, express as logger } from "../logger.js";
import peerRepoRoutes from "./peer-repo.js";

const router = express.Router({ caseSensitive: true, strict: true, mergeParams: true });

// What another server sends ends up in mail, logs and file names here.
const STACK_NAME = { type: "string", pattern: "^[a-z0-9_-]{1,100}$" };
const RUN_TIME = { type: "string", pattern: "^[0-9][0-9 TZ:.+-]{9,39}$" };

const answer = (fn) => async (req, res, next) => {
	try {
		res.status(200).send(await fn(req, res));
	} catch (err) {
		debug(logger, `peer ${req.method.toUpperCase()} ${req.path}: ${err}`);
		next(err);
	}
};

/** POST /api/peer/pair — the one unauthenticated call; the pairing code's secret is the proof. */
router.post(
	"/pair",
	bodyParser.json({ limit: "16kb", inflate: false }),
	answer(async (req) => {
		const data = await validator(
			{
				additionalProperties: false,
				required: ["invite", "secret", "url", "peer_id", "key"],
				properties: {
					invite: { type: "integer", minimum: 1 },
					secret: { type: "string", minLength: 16 },
					name: { type: "string" },
					url: { type: "string", minLength: 1 },
					peer_id: { type: "integer", minimum: 1 },
					key: { type: "string", minLength: 32 },
					untrusted_cert: { type: "boolean" },
				},
			},
			req.body,
		);
		return internalPeer.acceptPair(data);
	}),
);

// Everything below: a paired peer only.
router.use(async (req, res, next) => {
	try {
		const peer = await internalPeer.authenticate(req.headers.authorization);
		if (!peer) {
			next(new errs.AuthenticationRequiredError("Not a paired instance"));
			return;
		}
		res.locals.peer = peer;
		next();
	} catch (err) {
		next(err);
	}
});

// Settings bundles (certificates included) arrive in one go: up to 25 MB, and
// only parsed for a paired instance. No compressed bodies, so the size is real.
router.use(bodyParser.json({ limit: "25mb", inflate: false }));

/** The restic repository this peer writes stacks into (moves and copies). */
router.use("/repo", peerRepoRoutes);

/** GET /api/peer/hello — name and version, to check the pairing */
router.get(
	"/hello",
	answer(() => internalPeer.hello()),
);

/** POST /api/peer/unpaired — the other side unpaired */
router.post(
	"/unpaired",
	answer((_, res) => internalPeer.forget(res.locals.peer)),
);

/** POST /api/peer/settings/export { categories } — a settings bundle for the caller to import */
router.post(
	"/settings/export",
	answer(async (req, res) => {
		const data = await validator(
			{
				additionalProperties: false,
				required: ["categories"],
				properties: { categories: { type: "array", items: { type: "string" } } },
			},
			req.body,
		);
		return internalSettingsTransfer.exportFor(res.locals.peer, data.categories);
	}),
);

/** POST /api/peer/settings/preview { bundle } — how the caller's bundle compares with what's here */
router.post(
	"/settings/preview",
	answer(async (req) => internalSettingsTransfer.preview(req.body?.bundle)),
);

/** POST /api/peer/settings/apply { bundle, choices } — import the caller's bundle */
router.post(
	"/settings/apply",
	answer(async (req, res) =>
		internalSettingsTransfer.applyFrom(res.locals.peer, req.body?.bundle, req.body?.choices || {}),
	),
);

/** POST /api/peer/stacks/check — would the caller's stack fit here? */
router.post(
	"/stacks/check",
	answer((req, res) => internalStackMove.receiveCheck(res.locals.peer, req.body || {})),
);

/** POST /api/peer/stacks/receive — restore a run the caller sent as a new stack (a job) */
router.post(
	"/stacks/receive",
	answer(async (req, res) => {
		const data = await validator(
			{
				additionalProperties: false,
				required: ["source_stack", "run_time", "name", "repo_password"],
				properties: {
					source_stack: STACK_NAME,
					run_time: RUN_TIME,
					name: STACK_NAME,
					exposures: { type: "boolean" },
					cloudflare: { type: "boolean" },
					repo_password: { type: "string", minLength: 1 },
					owner_email: { type: "string" },
					mode: { type: "string", enum: ["move", "copy"] },
				},
			},
			req.body,
		);
		return internalStackMove.receive(res.locals.peer, data);
	}),
);

/** GET /api/peer/stacks/jobs/:id — progress of a receive */
router.get(
	"/stacks/jobs/:job_id",
	answer((req, res) => internalStackMove.job(res.locals.peer, req.params.job_id)),
);

/** POST /api/peer/stacks/stop { name } — the caller moved a stack back; stop the copy here */
router.post(
	"/stacks/stop",
	answer((req, res) => internalStackMove.stopReceived(res.locals.peer, String(req.body?.name || ""))),
);

/** GET /api/peer/fleet/summary — this instance for the caller's fleet view */
router.get(
	"/fleet/summary",
	answer(() => internalFleet.summary()),
);

/** POST /api/peer/fleet/stacks/:id/:action { email } — run an action on a stack here */
router.post(
	"/fleet/stacks/:stack_id/:action",
	answer((req, res) =>
		internalFleet.stackAction({
			id: Number.parseInt(req.params.stack_id, 10) || 0,
			action: req.params.action,
			by: res.locals.peer,
			email: typeof req.body?.email === "string" ? req.body.email : null,
		}),
	),
);

/** GET /api/peer/fleet/stacks/:id/logs?tail=200 */
router.get(
	"/fleet/stacks/:stack_id/logs",
	answer((req) => internalFleet.stackLogs(Number.parseInt(req.params.stack_id, 10) || 0, req.query.tail)),
);

/** POST /api/peer/fleet/login-ticket { email } — a one-time sign-in here for the caller's admin */
router.post(
	"/fleet/login-ticket",
	answer((req, res) => internalFleet.createTicket(res.locals.peer, req.body?.email)),
);

/** POST /api/peer/sync/role { role: follower | independent, categories } — the caller becomes (or stops being) our master */
router.post(
	"/sync/role",
	answer((req, res) => internalSettingsSync.acceptRole(res.locals.peer, req.body || {})),
);

/** POST /api/peer/sync/released — the caller (our follower) stopped following us */
router.post(
	"/sync/released",
	answer((_req, res) => internalSettingsSync.released(res.locals.peer)),
);

/** POST /api/peer/sync/apply { bundle } — the master's settings, to keep in sync here */
router.post(
	"/sync/apply",
	answer((req, res) => internalSettingsSync.apply(res.locals.peer, req.body?.bundle)),
);

/** POST /api/peer/standby/update — the primary sent a fresh run of a stack kept here */
router.post(
	"/standby/update",
	answer(async (req, res) => {
		const data = await validator(
			{
				additionalProperties: false,
				required: ["source_stack", "run_time", "repo_password"],
				properties: {
					source_stack: STACK_NAME,
					run_time: RUN_TIME,
					repo_password: { type: "string", minLength: 1 },
					interval_minutes: { type: "integer" },
					exposures: { type: "boolean" },
					cloudflare: { type: "boolean" },
					images: { type: "array", items: { type: "string" } },
					owner_email: { type: "string" },
				},
			},
			req.body,
		);
		return internalStandby.receiveUpdate(res.locals.peer, data);
	}),
);

/** POST /api/peer/standby/forget { source_stack } — the primary stopped keeping a standby here */
router.post(
	"/standby/forget",
	answer((req, res) => internalStandby.forget(res.locals.peer, String(req.body?.source_stack || ""))),
);

/** GET /api/peer/standby/status?stack= — is it running here (asked by the standby) */
router.get(
	"/standby/status",
	answer((req) => internalStandby.status(String(req.query.stack || ""))),
);

/** POST /api/peer/standby/failed-over { source_stack } — the standby took over: stop it here */
router.post(
	"/standby/failed-over",
	answer((req, res) => internalStandby.failedOver(res.locals.peer, String(req.body?.source_stack || ""))),
);

export default router;
