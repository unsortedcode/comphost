import { Model } from "objection";
import db from "../db.js";
import { openRow, sealRow } from "../lib/secrets.js";
import now from "./now_helper.js";

Model.knex(db());

/** Sealed in the database (lib/secrets.js): a URL often carries a token itself. */
const SECRET_COLUMNS = ["url", "secret"];

/** Where to POST what happens here (internal/webhook.js). */
class Webhook extends Model {
	$beforeInsert() {
		this.created_on = now();
		this.modified_on = now();
	}

	$beforeUpdate() {
		this.modified_on = now();
	}

	$formatDatabaseJson(json) {
		return super.$formatDatabaseJson(sealRow(json, SECRET_COLUMNS));
	}

	$parseDatabaseJson(json) {
		return openRow(super.$parseDatabaseJson(json), SECRET_COLUMNS);
	}

	static get name() {
		return "Webhook";
	}

	static get tableName() {
		return "webhook";
	}

	static get jsonAttributes() {
		return ["events", "stacks", "state"];
	}
}

export default Webhook;
