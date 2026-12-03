import { Model } from "objection";
import db from "../db.js";
import { convertBoolFieldsToInt, convertIntFieldsToBool } from "../lib/helpers.js";
import { openRow, sealRow } from "../lib/secrets.js";
import now from "./now_helper.js";

Model.knex(db());

/** Sealed in the database (lib/secrets.js); models hand them out readable. */
const SECRET_COLUMNS = ["secret"];
const SECRET_PATHS = {};

const boolFields = ["is_deleted"];

class RegistryCredential extends Model {
	$beforeInsert() {
		this.created_on = now();
		this.modified_on = now();
		if (typeof this.meta === "undefined") this.meta = {};
	}

	$beforeUpdate() {
		this.modified_on = now();
	}

	$parseDatabaseJson(json) {
		return openRow(
			convertIntFieldsToBool(super.$parseDatabaseJson(json), boolFields),
			SECRET_COLUMNS,
			SECRET_PATHS,
		);
	}

	$formatDatabaseJson(json) {
		return super.$formatDatabaseJson(
			sealRow(convertBoolFieldsToInt(json, boolFields), SECRET_COLUMNS, SECRET_PATHS),
		);
	}

	static get name() {
		return "RegistryCredential";
	}
	static get tableName() {
		return "registry_credential";
	}
	static get jsonAttributes() {
		return ["meta"];
	}
}

export default RegistryCredential;
