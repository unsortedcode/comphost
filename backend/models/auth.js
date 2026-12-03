// Objection Docs:
// http://vincit.github.io/objection.js/

import bcrypt from "bcrypt";
import { Model } from "objection";
import db from "../db.js";
import { convertBoolFieldsToInt, convertIntFieldsToBool } from "../lib/helpers.js";
import { openRow, sealRow } from "../lib/secrets.js";
import now from "./now_helper.js";
import User from "./user.js";

Model.knex(db());

/** Sealed in the database (lib/secrets.js); models hand them out readable. */
const SECRET_COLUMNS = [];
const SECRET_PATHS = { meta: ["totp_secret", "totp_pending_secret"] };

const boolFields = ["is_deleted"];

function encryptPassword() {
	if (this.type === "password" && this.secret) {
		return bcrypt.hash(this.secret, 13).then((hash) => {
			this.secret = hash;
		});
	}

	return null;
}

class Auth extends Model {
	$beforeInsert(queryContext) {
		this.created_on = now();
		this.modified_on = now();

		// Default for meta
		if (typeof this.meta === "undefined") {
			this.meta = {};
		}

		return encryptPassword.apply(this, queryContext);
	}

	$beforeUpdate(queryContext) {
		this.modified_on = now();
		return encryptPassword.apply(this, queryContext);
	}

	$parseDatabaseJson(json) {
		const thisJson = super.$parseDatabaseJson(json);
		return openRow(convertIntFieldsToBool(thisJson, boolFields), SECRET_COLUMNS, SECRET_PATHS);
	}

	$formatDatabaseJson(json) {
		const thisJson = sealRow(convertBoolFieldsToInt(json, boolFields), SECRET_COLUMNS, SECRET_PATHS);
		return super.$formatDatabaseJson(thisJson);
	}

	/**
	 * Verify a plain password against the encrypted password
	 *
	 * @param {String} password
	 * @returns {Promise}
	 */
	verifyPassword(password) {
		return bcrypt.compare(password, this.secret);
	}

	static get name() {
		return "Auth";
	}

	static get tableName() {
		return "auth";
	}

	static get jsonAttributes() {
		return ["meta"];
	}

	static get relationMappings() {
		return {
			user: {
				relation: Model.HasOneRelation,
				modelClass: User,
				join: {
					from: "auth.user_id",
					to: "user.id",
				},
				filter: {
					is_deleted: 0,
				},
			},
		};
	}
}

export default Auth;
