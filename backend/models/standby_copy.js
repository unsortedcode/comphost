import { Model } from "objection";
import db from "../db.js";
import { openRow, sealRow } from "../lib/secrets.js";
import now from "./now_helper.js";

Model.knex(db());

/** Sealed in the database (lib/secrets.js); models hand them out readable. */
const SECRET_COLUMNS = [];
const SECRET_PATHS = { options: ["repo_password"] };

class StandbyCopy extends Model {
	$beforeInsert() {
		this.created_on = now();
		this.modified_on = now();
	}

	$beforeUpdate() {
		this.modified_on = now();
	}

	$formatDatabaseJson(json) {
		return super.$formatDatabaseJson(sealRow(json, SECRET_COLUMNS, SECRET_PATHS));
	}

	$parseDatabaseJson(json) {
		return openRow(super.$parseDatabaseJson(json), SECRET_COLUMNS, SECRET_PATHS);
	}

	static get name() {
		return "StandbyCopy";
	}
	static get tableName() {
		return "standby_copy";
	}
	static get jsonAttributes() {
		return ["options", "meta"];
	}
}

export default StandbyCopy;
