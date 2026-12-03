import { Model } from "objection";
import db from "../db.js";
import { openRow, sealRow } from "../lib/secrets.js";
import now from "./now_helper.js";

Model.knex(db());

/** Sealed in the database (lib/secrets.js); models hand them out readable. */
const SECRET_COLUMNS = ["their_key"];
const SECRET_PATHS = { meta: ["repo_password"] };

class Peer extends Model {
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
		return "Peer";
	}
	static get tableName() {
		return "peer";
	}
	static get jsonAttributes() {
		return ["meta", "sync_categories", "scopes"];
	}
}

export default Peer;
