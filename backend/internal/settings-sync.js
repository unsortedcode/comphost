// Keeping settings in sync from a master to its followers.
//
// A pairing is independent (each side keeps its own settings), or one side is
// the master for chosen categories and the other follows. The master pushes
// those categories every few minutes (and on "Sync Now"); the follower creates
// what's new, replaces what differs and removes what the master no longer has
// — but only what it took from the master, recorded in peer_sync_item. Those
// settings are read-only on the follower (internal/sync-guard.js); its own
// settings are never touched.
//
// Users sync with their password hashes and two-factor setup, so one login
// works everywhere. A follower's admins keep admin, and its last admin is
// never removed.
import Access from "../lib/access.js";
import errs from "../lib/error.js";
import { sealPaths } from "../lib/secrets.js";
import { global as logger } from "../logger.js";
import authModel from "../models/auth.js";
import peerModel from "../models/peer.js";
import peerSyncItemModel from "../models/peer_sync_item.js";
import userModel from "../models/user.js";
import pjson from "../package.json" with { type: "json" };
import internalAccessList from "./access-list.js";
import internalAuditLog from "./audit-log.js";
import internalBackup from "./backup.js";
import internalCertificate from "./certificate.js";
import internalObservability from "./observability.js";
import internalPeer from "./peer.js";
import internalRegistry from "./registry.js";
import internalSettingsTransfer from "./settings-transfer.js";
import internalSmtpRelay from "./smtp-relay.js";
import internalSyncGuard from "./sync-guard.js";
import internalUser from "./user.js";

const PUSH_EVERY_MS = 5 * 60 * 1000;
const ROLES = ["independent", "master"];
/** One-of-a-kind settings: never removed by a sync, only no longer managed. */
const SINGLETONS = new Set(["cloudflare", "default-site", "mail-relay:settings"]);

/**
 * Local wall-clock "YYYY-MM-DD HH:MM:SS", as CompHost stores times. A plain
 * string: models/now_helper's raw SQL only works through the models, not in raw
 * knex writes or in JSON.
 */
const stamp = (d = new Date()) => {
	const p = (n) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

let timer = null;
let pushing = false;

const internalAccess = async () => {
	const access = new Access(null);
	await access.load(true);
	return access;
};

/** The local row's id for an item (0 for one-of-a-kind settings). */
const localIdOf = (local) => (local && typeof local === "object" && Number(local.id)) || 0;

/** Remove a setting the master no longer has. */
const REMOVE = {
	registries: (access, id) => internalRegistry.delete(access, id),
	"backup-targets": (access, id) => internalBackup.deleteTarget(access, id),
	"mail-relay": async (_access, id, key) => {
		if (key.startsWith("route:")) await internalSmtpRelay.deleteRoute(id);
		else if (key.startsWith("upstream:")) await internalSmtpRelay.deleteUpstream(id);
	},
	"access-lists": (access, id) => internalAccessList.delete(access, { id }),
	certificates: (access, id) => internalCertificate.delete(access, { id }),
	observability: (access, id) => internalObservability.remove(access, id),
	users: async (access, id) => {
		const user = await userModel.query().findById(id);
		if ((user?.roles || []).includes("admin")) {
			const admins = await userModel.query().where("is_deleted", 0).andWhere("is_disabled", 0);
			if (admins.filter((u) => (u.roles || []).includes("admin")).length <= 1) {
				return "kept: it's the last admin here";
			}
		}
		await internalUser.delete(access, { id });
	},
};

/** The categories a master may sync, as settings-transfer knows them. */
const categoryKeys = () => internalSettingsTransfer.categories().map((c) => c.key);

/** What every version that syncs knows; one before 1.4.0 doesn't say what it follows. */
const FIRST_CATEGORIES = [
	"cloudflare",
	"registries",
	"backup-targets",
	"mail-relay",
	"access-lists",
	"certificates",
	"default-site",
	"users",
];

/** Tell a server to follow this one for these kinds of settings. */
const askToFollow = (peer, categories) =>
	internalPeer.callOk(peer, "POST", "/api/peer/sync/role", { role: "follower", categories }, `${peer.name} refused`);

/** Export for a follower: the transfer bundle, plus users' password hashes and 2FA. */
const exportForSync = async (categories) => {
	const bundle = await internalSettingsTransfer.exportSettings(categories);
	if (bundle.categories.users) {
		const users = await userModel.query().where("is_deleted", 0);
		const auths = await authModel.query().where("type", "password").andWhere("is_deleted", 0);
		for (const item of bundle.categories.users) {
			const u = users.find((x) => x.email.toLowerCase() === item.key);
			const a = u && auths.find((x) => x.user_id === u.id);
			if (a) item.data.auth = { secret: a.secret, meta: a.meta || {} };
		}
	}
	return bundle;
};

/** Write a user's password hash and 2FA as they are (the auth model would re-hash). */
const writeAuth = async (userId, auth) => {
	const knex = authModel.knex();
	const row = await knex("auth").where({ user_id: userId, type: "password" }).first();
	// Raw, so the 2FA secret is sealed here as the auth model would.
	const meta = sealPaths(auth.meta || {}, ["totp_secret", "totp_pending_secret"]);
	const values = { secret: auth.secret, meta: JSON.stringify(meta), modified_on: stamp(), is_deleted: 0 };
	if (row) await knex("auth").where("id", row.id).update(values);
	else await knex("auth").insert({ ...values, user_id: userId, type: "password", created_on: stamp() });
};

const internalSettingsSync = {
	ROLES,

	// --- master side ------------------------------------------------------------

	/**
	 * Make this instance the master of `peerId` for `categories`, or stop
	 * (role "independent"). The follower is told and can refuse.
	 */
	setRole: async (access, peerId, { role, categories }) => {
		await access.can("settings:update");
		if (!ROLES.includes(role)) throw new errs.ValidationError(`Unknown role ${role}`);
		const peer = await internalPeer.getRaw(access, peerId);
		if (peer.role === "follower") {
			throw new errs.ValidationError(`This server follows ${peer.name}; stop that on ${peer.name} first`);
		}
		const cats = role === "master" ? (categories || []).filter((c) => categoryKeys().includes(c)) : [];
		if (role === "master" && !cats.length)
			throw new errs.ValidationError("Choose at least one kind of setting to sync");
		if (role === "master") await askToFollow(peer, cats);
		else {
			await internalPeer.callOk(
				peer,
				"POST",
				"/api/peer/sync/role",
				{ role: "independent", categories: [] },
				`${peer.name} refused`,
			);
		}
		await peerModel.query().patch({ role, sync_categories: cats }).where("id", peer.id);
		await internalAuditLog.add(access, {
			action: role === "master" ? "sync-started" : "sync-stopped",
			object_type: "peer",
			object_id: peer.id,
			meta: { name: peer.name, categories: cats },
		});
		if (role === "master") return internalSettingsSync.push(access, peer.id);
		return { ok: true };
	},

	/** Push the synced categories to one follower now. */
	push: async (access, peerId) => {
		if (access) await access.can("settings:update");
		const peer = await peerModel.query().findById(peerId);
		if (!peer || peer.status !== "paired" || peer.role !== "master") {
			throw new errs.ValidationError("This server isn't the master of that one");
		}
		const started = Date.now();
		let status;
		try {
			const wanted = peer.sync_categories || [];
			const bundle = await exportForSync(wanted);
			const send = () =>
				internalPeer.callOk(
					peer,
					"POST",
					"/api/peer/sync/apply",
					{ bundle },
					`${peer.name} couldn't apply the sync`,
					{ timeoutMs: 5 * 60 * 1000 },
				);
			let result = await send();
			// A kind of setting it didn't know when it was asked to follow. Updated
			// since, it's asked again; else say so, rather than leave it out quietly.
			const unknown = (r) => wanted.filter((c) => !(r.following || FIRST_CATEGORIES).includes(c));
			if (result.following && unknown(result).length) {
				await askToFollow(peer, wanted);
				result = await send();
			}
			const changed = (result.applied || []).filter((a) => !["same", "kept", "skipped"].includes(a.action));
			const failed = (result.applied || []).filter((a) => a.action === "failed");
			const skipped = (result.applied || []).filter((a) => a.action === "skipped");
			status = {
				at: stamp(),
				ok: !failed.length && !unknown(result).length,
				changed: changed.length,
				failed: [
					...failed.map((f) => `${f.category} ${f.name}: ${f.note}`),
					...unknown(result).map((c) => `${c}: ${peer.name} runs a CompHost too old for it. Update it there`),
				],
				skipped: skipped.map((f) => `${f.category} ${f.name}`),
				ms: Date.now() - started,
			};
		} catch (err) {
			status = { at: stamp(), ok: false, error: err.message, ms: Date.now() - started };
		}
		const fresh = await peerModel.query().findById(peer.id);
		const wasOk = fresh.meta?.sync?.ok !== false;
		await peerModel
			.query()
			.patch({ meta: { ...(fresh.meta || {}), sync: status } })
			.where("id", peer.id);
		// Mail on the change to failing, not on every failed attempt.
		if (!status.ok && wasOk) {
			internalSettingsSync
				.notifyAdmins(
					`Settings sync to ${peer.name} failed`,
					`CompHost couldn't keep the settings on ${peer.name} (${peer.url}) in sync:\n\n${status.error || status.failed.join("\n")}\n\nIt tries again every few minutes.`,
				)
				.catch(() => null);
		}
		return status;
	},

	/** Push to every follower; called by the timer. */
	pushAll: async () => {
		if (pushing) return;
		pushing = true;
		try {
			// Side by side: one unreachable follower doesn't delay the others.
			const followers = await peerModel.query().where("role", "master").andWhere("status", "paired");
			await Promise.allSettled(
				followers.map((p) =>
					internalSettingsSync
						.push(null, p.id)
						.catch((err) => logger.warn(`Sync to ${p.name}: ${err.message}`)),
				),
			);
		} finally {
			pushing = false;
		}
	},

	initTimer: () => {
		if (timer) return;
		timer = setInterval(() => {
			internalSettingsSync.pushAll().catch((err) => logger.error(`Settings sync: ${err.message}`));
		}, PUSH_EVERY_MS);
		logger.info("Settings sync started (every 5 minutes, for servers this one is master of)");
	},

	/** Mail every admin with an address, through the relay (if it's set up). */
	notifyAdmins: async (subject, text) => {
		const admins = (await userModel.query().where("is_deleted", 0).andWhere("is_disabled", 0)).filter((u) =>
			(u.roles || []).includes("admin"),
		);
		for (const a of admins) {
			await internalSmtpRelay.sendSystemMail(a.email, subject, text).catch((err) => {
				logger.warn(`Couldn't mail ${a.email}: ${err.message}`);
			});
		}
	},

	// --- follower side (called by the master) ------------------------------------

	/** The master starts or stops managing this instance. */
	acceptRole: async (peer, { role, categories }) => {
		if (role === "independent") {
			await peerModel.query().patch({ role: "independent", sync_categories: [] }).where("id", peer.id);
			const freed = await peerSyncItemModel.query().delete().where("peer_id", peer.id);
			await internalAuditLog.add(await internalAccess(), {
				user_id: peer.created_by || 1,
				action: "sync-stopped",
				object_type: "peer",
				object_id: peer.id,
				meta: { name: peer.name, released: freed },
			});
			return { ok: true };
		}
		if (role !== "follower") throw new errs.ValidationError(`Unknown role ${role}`);
		// Becoming a follower is this server's admin's choice.
		await internalPeer.requireScope(peer, "sync");
		if (peer.role === "master") {
			throw new errs.ValidationError(`This server is already the master of ${peer.name}`);
		}
		const cats = (categories || []).filter((c) => categoryKeys().includes(c));
		// One master per kind of setting.
		const others = await peerModel.query().where("role", "follower").whereNot("id", peer.id);
		for (const o of others) {
			const overlap = (o.sync_categories || []).filter((c) => cats.includes(c));
			if (overlap.length) {
				throw new errs.ValidationError(`${o.name} already keeps ${overlap.join(", ")} in sync here`);
			}
		}
		await peerModel.query().patch({ role: "follower", sync_categories: cats }).where("id", peer.id);
		// Categories no longer synced: release what was taken for them.
		await peerSyncItemModel.query().delete().where("peer_id", peer.id).whereNotIn("category", cats);
		await internalAuditLog.add(await internalAccess(), {
			user_id: peer.created_by || 1,
			action: "sync-started",
			object_type: "peer",
			object_id: peer.id,
			meta: { name: peer.name, categories: cats, following: true },
		});
		return { ok: true, name: await internalPeer.selfName(), version: pjson.version };
	},

	/**
	 * This server's admin stops following its master: the items it managed stay
	 * as they are, now local and editable. The master is told when it can be
	 * reached, so it stops pushing.
	 */
	stopFollowing: async (access, peerId) => {
		await access.can("settings:update");
		const peer = await internalPeer.getRaw(access, peerId);
		if (peer.role !== "follower") throw new errs.ValidationError(`This server doesn't follow ${peer.name}`);
		await peerModel.query().patch({ role: "independent", sync_categories: [] }).where("id", peer.id);
		const freed = await peerSyncItemModel.query().delete().where("peer_id", peer.id);
		let told = true;
		await internalPeer.call(peer, "POST", "/api/peer/sync/released", {}).catch(() => {
			told = false;
		});
		await internalAuditLog.add(access, {
			action: "sync-stopped",
			object_type: "peer",
			object_id: peer.id,
			meta: { name: peer.name, released: freed, following: false, told },
		});
		return { ok: true, told };
	},

	/** The follower stopped following us: stop pushing to it. */
	released: async (peer) => {
		if (peer.role !== "master") return { ok: true };
		await peerModel.query().patch({ role: "independent", sync_categories: [] }).where("id", peer.id);
		await internalAuditLog.add(await internalAccess(), {
			user_id: peer.created_by || 1,
			action: "sync-stopped",
			object_type: "peer",
			object_id: peer.id,
			meta: { name: peer.name, by_follower: true },
		});
		return { ok: true };
	},

	/** Apply the master's bundle: create, replace, remove — only what it manages. */
	apply: async (peer, bundle) => {
		if (peer.role !== "follower") throw new errs.ValidationError("This server doesn't follow the caller");
		if (!bundle || bundle.v !== 1 || typeof bundle.categories !== "object") {
			throw new errs.ValidationError("That isn't a settings bundle this version understands");
		}
		const access = await internalAccess();
		const allowed = new Set(peer.sync_categories || []);
		const categories = Object.fromEntries(internalSettingsTransfer.categories().map((c) => [c.key, c]));
		const CATS = internalSettingsTransfer.CATEGORIES;
		const ledger = await peerSyncItemModel.query().where("peer_id", peer.id);
		const applied = [];
		const ctx = {
			access,
			userId: peer.created_by || 1,
			users: [],
			audit: () => null,
			newName: (item) => item.name,
		};

		await internalSyncGuard.asSync(async () => {
			for (const key of Object.keys(bundle.categories)) {
				const cat = CATS[key];
				if (!cat || !categories[key] || !allowed.has(key)) continue;
				ctx.category = key;
				const items = bundle.categories[key] || [];
				for (const item of items) {
					let action = "same";
					let note;
					try {
						const local = await cat.local(item);
						const exists = ledger.find((l) => l.category === key && l.item_key === item.key);
						// Something of this server's own with the same name stays its own:
						// a master never takes over a local item, let alone a local
						// account's password. (Singletons — one Cloudflare setup, one
						// default site — are what following that category means.)
						if (local && !exists && !SINGLETONS.has(key) && !SINGLETONS.has(`${key}:${item.key}`)) {
							applied.push({
								category: key,
								key: item.key,
								name: item.name,
								action: "skipped",
								note: "exists here already and stays this server's own",
							});
							continue;
						}
						const auth = key === "users" ? item.data.auth : null;
						if (auth) delete item.data.auth;
						if (!local) {
							note = await cat.apply(item, null, "replace", ctx);
							action = "created";
						} else if (!cat.compare(item, local)) {
							note = await cat.apply(item, local, "replace", ctx);
							action = "replaced";
						}
						const after = action === "same" ? local : await cat.local(item);
						if (auth && after?.id) {
							const current = await authModel
								.query()
								.where({ user_id: after.id, type: "password" })
								.first();
							if (
								current?.secret !== auth.secret ||
								JSON.stringify(current?.meta || {}) !== JSON.stringify(auth.meta || {})
							) {
								await writeAuth(after.id, auth);
								if (action === "same") action = "replaced";
							}
						}
						const localId = localIdOf(after);
						if (!exists) {
							await peerSyncItemModel.query().insert({
								peer_id: peer.id,
								category: key,
								item_key: item.key,
								local_id: localId,
							});
						} else if (exists.local_id !== localId) {
							await peerSyncItemModel.query().patch({ local_id: localId }).where("id", exists.id);
						}
					} catch (err) {
						action = "failed";
						note = err.message;
						logger.warn(`Sync from ${peer.name}, ${key} ${item.name}: ${err.message}`);
					}
					applied.push({ category: key, key: item.key, name: item.name, action, note });
				}

				// What the master no longer has. Routes go before the servers they use.
				const present = new Set(items.map((i) => i.key));
				const gone = ledger
					.filter((l) => l.category === key && !present.has(l.item_key))
					.sort(
						(a, b) =>
							(a.item_key.startsWith("route:") ? -1 : 0) - (b.item_key.startsWith("route:") ? -1 : 0),
					);
				for (const l of gone) {
					let action = "removed";
					let note;
					try {
						if (
							!SINGLETONS.has(key) &&
							!SINGLETONS.has(`${key}:${l.item_key}`) &&
							REMOVE[key] &&
							l.local_id
						) {
							// A string is why it was kept; anything else is the delete's own result.
							const why = await REMOVE[key](access, l.local_id, l.item_key);
							if (typeof why === "string") {
								action = "kept";
								note = why;
							}
						} else {
							action = "released";
						}
						await peerSyncItemModel.query().deleteById(l.id);
					} catch (err) {
						action = "failed";
						note = err.message;
					}
					applied.push({ category: key, key: l.item_key, name: l.item_key, action, note });
				}
			}
		});

		const changed = applied.filter((a) => !["same", "kept", "skipped"].includes(a.action));
		if (changed.length) {
			await internalAuditLog.add(access, {
				user_id: peer.created_by || 1,
				action: "synced-settings",
				object_type: "peer",
				object_id: peer.id,
				meta: {
					name: peer.name,
					changed: changed.length,
					items: changed.slice(0, 20).map((a) => `${a.category}/${a.name}: ${a.action}`),
				},
			});
		}
		await peerModel
			.query()
			.patch({
				meta: {
					...(peer.meta || {}),
					sync: { at: stamp(), ok: !applied.some((a) => a.action === "failed"), changed: changed.length },
				},
			})
			.where("id", peer.id);
		return { applied, following: peer.sync_categories || [] };
	},

	/** For the UI: which local settings a master manages (badges, disabled buttons). */
	managed: async (access) => {
		await access.can("settings:list");
		return internalSyncGuard.managedMap();
	},
};

export default internalSettingsSync;
