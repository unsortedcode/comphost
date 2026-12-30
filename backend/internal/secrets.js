// Startup and Settings for secrets at rest (lib/secrets.js does the sealing).

import fs from "node:fs";
import errs from "../lib/error.js";
import { envMatchesFile, initKey, isSealed, KEY_FILE, keyFileContent, keyStatus } from "../lib/secrets.js";
import { global as logger } from "../logger.js";
import accessListAuthModel from "../models/access_list_auth.js";
import authModel from "../models/auth.js";
import backupTargetModel from "../models/backup_target.js";
import certificateModel from "../models/certificate.js";
import comphostSettingModel from "../models/comphost_setting.js";
import otlpDestinationModel from "../models/otlp_destination.js";
import peerModel from "../models/peer.js";
import registryCredentialModel from "../models/registry_credential.js";
import smtpUpstreamModel from "../models/smtp_upstream.js";
import standbyCopyModel from "../models/standby_copy.js";
import webhookModel from "../models/webhook.js";
import internalAuditLog from "./audit-log.js";

const CHECK_KEY = "secret_check";

/** Models with sealed fields, and where to look for a value still in the clear. */
const SEALED = [
	{ model: peerModel, columns: ["their_key"], paths: { meta: ["repo_password"] } },
	{ model: smtpUpstreamModel, columns: ["password"] },
	{ model: webhookModel, columns: ["url", "secret"] },
	{ model: otlpDestinationModel, columns: ["secret", "headers"] },
	{ model: registryCredentialModel, columns: ["secret"] },
	{ model: accessListAuthModel, columns: ["password"] },
	{ model: standbyCopyModel, paths: { options: ["repo_password"] } },
	{
		model: backupTargetModel,
		paths: { config: ["secret_access_key", "private_key", "password", "restic_password"] },
	},
	{ model: authModel, paths: { meta: ["totp_secret", "totp_pending_secret"] } },
	{ model: certificateModel, paths: { meta: ["certificate_key", "dns_provider_credentials"] } },
];

const parse = (v) => {
	if (v && typeof v === "object") return v;
	try {
		return JSON.parse(v || "null");
	} catch {
		return null;
	}
};

const valueAt = (obj, path) =>
	path.split(".").reduce((node, p) => (node && typeof node === "object" ? node[p] : undefined), obj);

/** Does this raw database row still hold a secret in the clear? */
const hasPlain = (raw, { columns = [], paths = {} }) =>
	columns.some((c) => typeof raw[c] === "string" && raw[c] !== "" && !isSealed(raw[c])) ||
	Object.entries(paths).some(([attr, list]) => {
		const obj = parse(raw[attr]);
		return list.some((p) => {
			const v = valueAt(obj, p);
			return typeof v === "string" && v !== "" && !isSealed(v);
		});
	});

const internalSecrets = {
	/**
	 * At start, before anything reads a secret: load the key, then seal what's
	 * still stored in the clear (installs from before 0.25, raw writes).
	 */
	init: async () => {
		const row = await comphostSettingModel.query().where("key", CHECK_KEY).first();
		const { check } = initKey(row?.value?.check || null);
		if (check) {
			if (row) await comphostSettingModel.query().where("key", CHECK_KEY).patch({ value: { check } });
			else await comphostSettingModel.query().insert({ key: CHECK_KEY, value: { check } });
		}
		if (keyStatus().mismatch) return; // sealing more with a key that doesn't fit would only add to it
		let sealed = 0;
		for (const spec of SEALED) {
			const knex = spec.model.knex();
			const raws = await knex(spec.model.tableName);
			for (const raw of raws) {
				if (!hasPlain(raw, spec)) continue;
				// Read through the model (opens what's sealed, passes the rest) and
				// write the same values back: the model seals them on the way.
				const row = await spec.model.query().findById(raw.id);
				const patch = {};
				for (const c of spec.columns || []) patch[c] = row[c];
				for (const attr of Object.keys(spec.paths || {})) patch[attr] = row[attr];
				await spec.model.query().patch(patch).where("id", raw.id);
				sealed++;
			}
		}
		// The Cloudflare token lives in a generic setting.
		const cf = await comphostSettingModel.query().where("key", "cloudflare").first();
		if (cf?.value?.apiToken && !isSealed(cf.value.apiToken)) {
			const { default: internalComphostSetting } = await import("./comphost-setting.js");
			await internalComphostSetting.setRaw("cloudflare", cf.value);
			sealed++;
		}
		if (sealed) logger.info(`Secrets: sealed ${sealed} stored record(s) that were still in the clear`);
	},

	/** Where the key comes from (Settings → General). */
	status: async (access) => {
		await access.can("settings:list");
		return { ...keyStatus(), env_matches_file: envMatchesFile() };
	},

	/**
	 * The key file's content, to put into .env as COMPHOST_SECRET_KEY. Asks for
	 * the admin's password again: whoever has this and a copy of the database
	 * has every stored secret.
	 */
	revealKeyFile: async (access, password) => {
		await access.can("settings:update");
		const auth = await authModel
			.query()
			.where("user_id", access.token.getUserId(0))
			.andWhere("type", "password")
			.first();
		if (!auth || !(await auth.verifyPassword(String(password || "")))) {
			throw new errs.ValidationError("That isn't your password");
		}
		const key = keyFileContent();
		if (!key) throw new errs.ValidationError("There's no key file: the key is set in COMPHOST_SECRET_KEY");
		await internalAuditLog.add(access, {
			action: "viewed-secret-key",
			object_type: "setting",
			object_id: 0,
			meta: { file: KEY_FILE },
		});
		return { key, line: `COMPHOST_SECRET_KEY=${key}` };
	},

	/** Once COMPHOST_SECRET_KEY holds the same key, the file in /data can go. */
	removeKeyFile: async (access) => {
		await access.can("settings:update");
		if (!envMatchesFile()) {
			throw new errs.ValidationError(
				"COMPHOST_SECRET_KEY isn't set to the key file's content yet; removing the file now would lose the key",
			);
		}
		fs.rmSync(KEY_FILE, { force: true });
		await internalAuditLog.add(access, {
			action: "deleted",
			object_type: "setting",
			object_id: 0,
			meta: { secret_key_file: KEY_FILE },
		});
		return keyStatus();
	},
};

export default internalSecrets;
