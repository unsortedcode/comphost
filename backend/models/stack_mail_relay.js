import { Model } from "objection";
import db from "../db.js";
import { convertBoolFieldsToInt, convertIntFieldsToBool } from "../lib/helpers.js";
import now from "./now_helper.js";

Model.knex(db());

const boolFields = ["enabled"];

/** Whether a stack may send through the mail relay, and which senders it may use. */
class StackMailRelay extends Model {
	$beforeInsert() {
		this.created_on = now();
		this.modified_on = now();
		if (this.senders === undefined) this.senders = [];
	}

	$beforeUpdate() {
		this.modified_on = now();
	}

	$parseDatabaseJson(json) {
		return convertIntFieldsToBool(super.$parseDatabaseJson(json), boolFields);
	}

	$formatDatabaseJson(json) {
		return super.$formatDatabaseJson(convertBoolFieldsToInt(json, boolFields));
	}

	static get name() {
		return "StackMailRelay";
	}

	static get tableName() {
		return "stack_mail_relay";
	}

	static get jsonAttributes() {
		return ["senders"];
	}
}

export default StackMailRelay;
