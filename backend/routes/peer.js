// The API paired CompHost instances call on each other — /api/peer. Every
// route but /pair needs `Authorization: Peer <id>:<key>` (see internal/peer.js);
// user tokens aren't accepted here, and peer keys aren't accepted anywhere else.
import express from "express";
import internalPeer from "../internal/peer.js";
import internalSettingsTransfer from "../internal/settings-transfer.js";
import errs from "../lib/error.js";
import validator from "../lib/validator/index.js";
import { debug, express as logger } from "../logger.js";

const router = express.Router({ caseSensitive: true, strict: true, mergeParams: true });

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

export default router;
