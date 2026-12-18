import { openPaths, sealPaths } from "../lib/secrets.js";
import comphostSettingModel from "../models/comphost_setting.js";

/** Settings holding secrets, and where: sealed in the database (lib/secrets.js). */
const SEALED = { cloudflare: ["apiToken"], oidc: ["clientSecret"] };

/**
 * Generic CompHost settings store (admin-only via the routes). Values are JSON.
 * Secrets listed in SEALED are sealed at rest here; masking them for display
 * is the caller's concern (e.g. the Cloudflare module).
 */
const internalComphostSetting = {
	/**
	 * Get a raw setting value by key (returns null if unset). Not access-checked —
	 * internal callers use this; the route layer enforces admin.
	 * @param   {string} key
	 * @returns {Promise<any>}
	 */
	getRaw: async (key) => {
		const row = await comphostSettingModel.query().where("key", key).first();
		if (!row) return null;
		return SEALED[key] ? openPaths(row.value, SEALED[key]) : row.value;
	},

	/**
	 * Upsert a setting value.
	 * @param   {string} key
	 * @param   {any}    value
	 * @returns {Promise<any>}
	 */
	setRaw: async (key, plain) => {
		const value = SEALED[key] ? sealPaths(plain, SEALED[key]) : plain;
		const existing = await comphostSettingModel.query().where("key", key).first();
		if (existing) {
			await comphostSettingModel.query().where("key", key).patch({ value });
		} else {
			await comphostSettingModel.query().insert({ key, value });
		}
		return plain;
	},
};

export default internalComphostSetting;
