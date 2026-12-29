// API keys for scripts and dashboards (/api/v1). A key is shown once, when it
// is made; only its SHA-256 is stored. It reads, or also operates, all stacks or
// a chosen few, until it expires or is revoked, and only while the admin who
// made it is one: disabled, deleted or no longer an admin turns it off. Managing
// webhooks (/api/v1/webhooks) is a right of its own, whatever the level.
import { createHash, randomBytes } from "node:crypto";
import errs from "../lib/error.js";
import apiKeyModel from "../models/api_key.js";
import stackModel from "../models/stack.js";
import userModel from "../models/user.js";
import internalAuditLog from "./audit-log.js";

export const LEVELS = ["read", "operate"];
const PREFIX = "chk_";
/** Shown in lists to tell keys apart: "chk_" and the next 6 characters. */
const SHOWN = PREFIX.length + 6;
/** last_used_on is written at most this often per key. */
const TOUCH_MS = 60 * 1000;

const sha256 = (s) => createHash("sha256").update(String(s)).digest("hex");

/** "YYYY-MM-DD HH:MM:SS" in UTC, which every database takes for a DATETIME. */
const sqlUtc = (d) => d.toISOString().slice(0, 19).replace("T", " ");
const isoUtc = (v) => (v ? `${String(v).replace(" ", "T")}Z` : null);

const touched = new Map();

/**
 * Why a key made by this user doesn't work, or null when it does.
 * @param   {Object|undefined} user  the maker's row
 * @returns {"deleted"|"disabled"|"not-admin"|null}
 */
export const ownerProblem = (user) => {
	if (!user || user.is_deleted) return "deleted";
	if (user.is_disabled) return "disabled";
	return user.roles?.includes("admin") ? null : "not-admin";
};

/** Is this key's row past its end? */
export const keyExpired = (row) => !!row.expires_on && Date.parse(isoUtc(row.expires_on)) <= Date.now();

/** What the API and the UI show of a key: never the hash. */
const shape = (row, owner) => ({
	id: row.id,
	name: row.name,
	prefix: row.prefix,
	level: row.level,
	webhooks: !!row.webhooks,
	stacks: Array.isArray(row.stacks) ? row.stacks : null,
	created_on: row.created_on,
	created_by: row.created_by,
	owner: owner?.name || null,
	owner_problem: ownerProblem(owner),
	expires_on: isoUtc(row.expires_on),
	last_used_on: isoUtc(row.last_used_on),
	last_used_ip: row.last_used_ip || null,
	expired: keyExpired(row),
});

const internalApiKey = {
	LEVELS,

	list: async (access) => {
		await access.can("settings:update");
		const rows = await apiKeyModel.query().orderBy("name", "ASC");
		const owners = await userModel.query().whereIn("id", [...new Set(rows.map((r) => r.created_by))]);
		const byId = new Map(owners.map((u) => [u.id, u]));
		return rows.map((row) => shape(row, byId.get(row.created_by)));
	},

	/**
	 * Make a key. Returns it with `key` set: the only time it is shown.
	 * @param {Object} data { name, level, webhooks?: boolean, stacks: null | number[], expires_days?: number }
	 */
	create: async (access, data) => {
		await access.can("settings:update");
		const name = String(data?.name || "").trim();
		if (!name) throw new errs.ValidationError("Give the key a name");
		if (name.length > 100) throw new errs.ValidationError("The name is too long");
		const level = LEVELS.includes(data?.level) ? data.level : null;
		if (!level) throw new errs.ValidationError("The level must be read or operate");
		let stacks = null;
		if (Array.isArray(data?.stacks)) {
			const ids = [...new Set(data.stacks.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
			if (!ids.length) throw new errs.ValidationError("Choose at least one stack, or all stacks");
			const found = await stackModel.query().where("is_deleted", 0).whereIn("id", ids);
			if (found.length !== ids.length) throw new errs.ValidationError("One of the chosen stacks doesn't exist");
			stacks = ids;
		}
		let expires = null;
		if (data?.expires_days !== undefined && data?.expires_days !== null && data.expires_days !== "") {
			const days = Number(data.expires_days);
			if (!Number.isInteger(days) || days < 1 || days > 3650)
				throw new errs.ValidationError("The key must expire in 1 to 3650 days, or never");
			expires = sqlUtc(new Date(Date.now() + days * 86400 * 1000));
		}
		const key = PREFIX + randomBytes(30).toString("base64url");
		const row = await apiKeyModel.query().insertAndFetch({
			created_by: access.token.getUserId(1),
			name,
			prefix: key.slice(0, SHOWN),
			hash: sha256(key),
			level,
			webhooks: data?.webhooks === true ? 1 : 0,
			stacks,
			expires_on: expires,
		});
		await internalAuditLog.add(access, {
			action: "created",
			object_type: "api-key",
			object_id: row.id,
			meta: {
				name,
				level,
				webhooks: !!row.webhooks,
				stacks: stacks ? stacks.length : "all",
				expires_on: isoUtc(expires),
			},
		});
		return { ...shape(row, await userModel.query().findById(row.created_by)), key };
	},

	revoke: async (access, id) => {
		await access.can("settings:update");
		const row = await apiKeyModel.query().findById(id);
		if (!row) throw new errs.ItemNotFoundError(id);
		await apiKeyModel.query().deleteById(id);
		touched.delete(row.id);
		await internalAuditLog.add(access, {
			action: "deleted",
			object_type: "api-key",
			object_id: row.id,
			meta: { name: row.name, prefix: row.prefix },
		});
		return true;
	},

	/**
	 * The key a request carries, if it is valid: { id, name, level, webhooks, stacks, created_by }.
	 * Unknown, expired and malformed keys all answer null, as does one whose
	 * maker isn't an active admin (asked each time, so it takes effect at once).
	 */
	authenticate: async (key, ip) => {
		if (typeof key !== "string" || !key.startsWith(PREFIX) || key.length > 200) return null;
		const row = await apiKeyModel.query().where("hash", sha256(key)).first();
		if (!row) return null;
		if (keyExpired(row)) return null;
		if (ownerProblem(await userModel.query().findById(row.created_by))) return null;
		const last = touched.get(row.id) || 0;
		if (Date.now() - last > TOUCH_MS) {
			touched.set(row.id, Date.now());
			await apiKeyModel
				.query()
				.where("id", row.id)
				.patch({ last_used_on: sqlUtc(new Date()), last_used_ip: String(ip || "").slice(0, 64) || null })
				.catch(() => null);
		}
		return {
			id: row.id,
			name: row.name,
			prefix: row.prefix,
			level: row.level,
			webhooks: !!row.webhooks,
			stacks: Array.isArray(row.stacks) ? row.stacks : null,
			created_by: row.created_by,
		};
	},

	/** May this key see the stack? */
	covers: (key, stackId) => !key.stacks || key.stacks.includes(Number(stackId)),
};

export default internalApiKey;
