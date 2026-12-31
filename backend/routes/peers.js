// Paired instances, for the admin UI — /api/peers. The calls the instances
// make to each other live in routes/peer.js.
import express from "express";
import internalPeer, { PEER_SCOPES } from "../internal/peer.js";
import internalPeerGroup from "../internal/peer-group.js";
import internalSettingsSync from "../internal/settings-sync.js";
import internalSettingsTransfer from "../internal/settings-transfer.js";
import jwtdecode from "../lib/express/jwt-decode.js";
import validator from "../lib/validator/index.js";
import { debug, express as logger } from "../logger.js";

/** What a paired server may do here. */
const SCOPES_SCHEMA = { type: "array", maxItems: 20, items: { type: "string", enum: PEER_SCOPES } };

const router = express.Router({ caseSensitive: true, strict: true, mergeParams: true });

const answer = (fn) => async (req, res, next) => {
	try {
		res.status(200).send(await fn(req, res));
	} catch (err) {
		debug(logger, `${req.method.toUpperCase()} ${req.path}: ${err}`);
		next(err);
	}
};

const idOf = (req) => Number.parseInt(req.params.peer_id, 10) || 0;

const transferSchema = {
	additionalProperties: false,
	required: ["categories"],
	properties: {
		categories: { type: "array", items: { type: "string" }, minItems: 1 },
		choices: {
			type: "array",
			items: {
				type: "object",
				required: ["key", "choice"],
				properties: {
					key: { type: "string" },
					choice: { type: "string", enum: ["replace", "skip", "rename"] },
				},
			},
		},
	},
};

/** GET /api/peers — this instance's name and its peers */
router
	.route("/")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(answer((_, res) => internalPeer.list(res.locals.access)));

/** POST /api/peers/refresh — the same, once every peer was asked for its name, version and permissions */
router
	.route("/refresh")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(answer((_, res) => internalPeer.refresh(res.locals.access)));

/** PUT /api/peers/self { name } — how other instances show this one */
router
	.route("/self")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.put(
		answer(async (req, res) => {
			const data = await validator(
				{ additionalProperties: false, required: ["name"], properties: { name: { type: "string" } } },
				req.body,
			);
			return internalPeer.setSelfName(res.locals.access, data.name);
		}),
	);

/** POST /api/peers/invite { url } — a pairing code for the other instance */
router
	.route("/invite")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(
		answer(async (req, res) => {
			const data = await validator(
				{
					additionalProperties: false,
					required: ["url"],
					properties: {
						url: { type: "string", minLength: 1 },
						scopes: SCOPES_SCHEMA,
					},
				},
				req.body,
			);
			return internalPeer.createInvite(res.locals.access, data);
		}),
	);

/** POST /api/peers/pair { code, url, name?, untrusted_cert? } — pair with the code's instance */
router
	.route("/pair")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(
		answer(async (req, res) => {
			const data = await validator(
				{
					additionalProperties: false,
					required: ["code", "url"],
					properties: {
						code: { type: "string", minLength: 1 },
						url: { type: "string", minLength: 1 },
						name: { type: "string" },
						untrusted_cert: { type: "boolean" },
						scopes: SCOPES_SCHEMA,
					},
				},
				req.body,
			);
			return internalPeer.pair(res.locals.access, {
				code: data.code,
				url: data.url,
				name: data.name,
				untrustedCert: !!data.untrusted_cert,
				scopes: data.scopes,
			});
		}),
	);

/** GET /api/peers/group · PUT { member_scopes } — this server's group, as its master */
router
	.route("/group")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(answer((_, res) => internalPeerGroup.get(res.locals.access)))
	.put(
		answer(async (req, res) => {
			const data = await validator(
				{
					additionalProperties: false,
					required: ["member_scopes"],
					properties: { member_scopes: SCOPES_SCHEMA },
				},
				req.body,
			);
			return internalPeerGroup.setMemberScopes(res.locals.access, data.member_scopes);
		}),
	);

/** POST /api/peers/group/connect — pair every member with every other one */
router
	.route("/group/connect")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(answer((_, res) => internalPeerGroup.connect(res.locals.access)));

/** What can be copied — GET /api/peers/categories */
router
	.route("/categories")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(answer(() => internalSettingsTransfer.categories()));

/** What masters manage here — GET /api/peers/managed → { category: { id-or-key: master } } */
router
	.route("/managed")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(answer((_, res) => internalSettingsSync.managed(res.locals.access)));

/** DELETE /api/peers/:id — unpair */
router
	.route("/:peer_id")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.delete(answer((req, res) => internalPeer.remove(res.locals.access, idOf(req))));

/** POST /api/peers/:id/test */
router
	.route("/:peer_id/test")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(answer((req, res) => internalPeer.test(res.locals.access, idOf(req))));

/**
 * Copy settings. `direction` is "send" (from here to the peer) or "fetch"
 * (from the peer to here); preview lists every item as new / same / differs,
 * apply takes { categories, choices: [{ key: "<category>:<item>", choice: "replace" | "skip" | "rename" }] }.
 */
for (const direction of ["send", "fetch"]) {
	for (const step of ["preview", "apply"]) {
		router
			.route(`/:peer_id/settings/${direction}/${step}`)
			.options((_, res) => res.sendStatus(204))
			.all(jwtdecode())
			.post(
				answer(async (req, res) => {
					const data = await validator(transferSchema, req.body);
					return internalSettingsTransfer.withPeer(res.locals.access, idOf(req), direction, step, data);
				}),
			);
	}
}

/** PUT /api/peers/:id/sync { role: master | independent, categories } — keep that server's settings in sync from here */
router
	.route("/:peer_id/sync")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.put(
		answer(async (req, res) => {
			const data = await validator(
				{
					additionalProperties: false,
					required: ["role"],
					properties: {
						role: { type: "string", enum: ["master", "independent"] },
						categories: { type: "array", items: { type: "string" } },
					},
				},
				req.body,
			);
			return internalSettingsSync.setRole(res.locals.access, idOf(req), data);
		}),
	);

/** PUT /api/peers/:id/scopes { scopes } — what that server may do here */
router
	.route("/:peer_id/scopes")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.put(
		answer(async (req, res) => {
			const data = await validator(
				{ additionalProperties: false, required: ["scopes"], properties: { scopes: SCOPES_SCHEMA } },
				req.body,
			);
			return internalPeer.setScopes(res.locals.access, idOf(req), data.scopes);
		}),
	);

/** PUT /api/peers/:id/group { member } — in this server's group or not */
router
	.route("/:peer_id/group")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.put(
		answer(async (req, res) => {
			const data = await validator(
				{ additionalProperties: false, required: ["member"], properties: { member: { type: "boolean" } } },
				req.body,
			);
			return internalPeerGroup.setMember(res.locals.access, idOf(req), data.member);
		}),
	);

/** POST /api/peers/:id/sync/stop — on a follower: stop following that master */
router
	.route("/:peer_id/sync/stop")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(answer((req, res) => internalSettingsSync.stopFollowing(res.locals.access, idOf(req))));

/** POST /api/peers/:id/sync/now */
router
	.route("/:peer_id/sync/now")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(answer((req, res) => internalSettingsSync.push(res.locals.access, idOf(req))));

export default router;
