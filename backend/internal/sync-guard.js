// Settings a master keeps in sync are read-only on the follower.
//
// Kept apart from internal/settings-sync.js (which imports every settings
// module) so those modules can call the guard without an import cycle. The
// sync's own writes run inside `asSync()` and pass.
import { AsyncLocalStorage } from "node:async_hooks";
import errs from "../lib/error.js";
import peerModel from "../models/peer.js";
import peerSyncItemModel from "../models/peer_sync_item.js";

const context = new AsyncLocalStorage();

const internalSyncGuard = {
	/** Run `fn` as the sync itself: the guard lets its writes through. */
	asSync: (fn) => context.run({ sync: true }, fn),

	/**
	 * Throw if the setting is managed by a master. `id` is the local row's id;
	 * one-of-a-kind settings (Cloudflare, the default site, relay settings) use
	 * `key` with id 0.
	 * @param {string} category  as in internal/settings-transfer.js
	 * @param {number} [id]
	 * @param {string} [key]
	 */
	assertNotManaged: async (category, id, key) => {
		if (context.getStore()?.sync) return;
		const q = peerSyncItemModel.query().where("category", category);
		if (id) q.andWhere("local_id", Number(id));
		else if (key) q.andWhere("item_key", key);
		else return;
		const item = await q.first();
		if (!item) return;
		const peer = await peerModel.query().findById(item.peer_id);
		if (!peer || peer.role !== "follower") return;
		throw new errs.ValidationError(`Managed by ${peer.name}: change it there`);
	},

	/** { category: { "<local id or key>": "<master name>" } } for badges in the UI. */
	managedMap: async () => {
		const [items, peers] = await Promise.all([
			peerSyncItemModel.query(),
			peerModel.query().where("role", "follower"),
		]);
		const names = new Map(peers.map((p) => [p.id, p.name]));
		const out = {};
		for (const i of items) {
			if (!names.has(i.peer_id)) continue;
			out[i.category] = out[i.category] || {};
			out[i.category][i.local_id || i.item_key] = names.get(i.peer_id);
		}
		return out;
	},
};

export default internalSyncGuard;
