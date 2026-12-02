// This server's stable identity, independent of its container (whose hostname
// changes on every recreate). Backups are tagged with it, so retention and
// restores only ever act on this server's own runs in a shared repository.
import crypto from "node:crypto";
import os from "node:os";
import internalComphostSetting from "./comphost-setting.js";

let cached = null;

const internalInstance = {
	/**
	 * { id, host, legacyHosts }: `host` is what new backups are tagged with;
	 * `legacyHosts` the container hostnames this server tagged runs with before
	 * it had a stable identity (kept so their retention still applies).
	 */
	get: async () => {
		if (cached) return cached;
		let row = await internalComphostSetting.getRaw("instance_id");
		if (!row?.id) {
			row = { id: crypto.randomUUID(), legacy_hosts: [os.hostname()] };
			await internalComphostSetting.setRaw("instance_id", row);
		}
		cached = {
			id: row.id,
			host: `comphost-${row.id.replace(/-/g, "").slice(0, 12)}`,
			legacyHosts: Array.isArray(row.legacy_hosts) ? row.legacy_hosts : [],
		};
		return cached;
	},

	/** Whether a run's host is this server (or a host from before it had an id). */
	isOwnHost: async (host) => {
		const me = await internalInstance.get();
		if (!host || host === me.host || me.legacyHosts.includes(host)) return true;
		// Runs from before stable ids carried a container hostname (12 hex): they
		// can't be told apart from another server's, so they count as ours.
		return !String(host).startsWith("comphost-");
	},
};

export default internalInstance;
