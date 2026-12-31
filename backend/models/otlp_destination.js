import { Model } from "objection";
import db from "../db.js";
import { convertBoolFieldsToInt, convertIntFieldsToBool } from "../lib/helpers.js";
import { openRow, sealRow } from "../lib/secrets.js";
import now from "./now_helper.js";

Model.knex(db());

const boolFields = ["send_host", "send_stacks", "send_logs", "enabled"];

/** Sealed in the database (lib/secrets.js). `headers`: one "Name: value" per line. */
const SECRET_COLUMNS = ["secret", "headers"];

/** Where metrics and logs are pushed (internal/observability.js). */
class OtlpDestination extends Model {
	$beforeInsert() {
		this.created_on = now();
		this.modified_on = now();
	}

	$beforeUpdate() {
		this.modified_on = now();
	}

	$formatDatabaseJson(json) {
		return super.$formatDatabaseJson(sealRow(convertBoolFieldsToInt(json, boolFields), SECRET_COLUMNS));
	}

	$parseDatabaseJson(json) {
		return openRow(convertIntFieldsToBool(super.$parseDatabaseJson(json), boolFields), SECRET_COLUMNS);
	}

	static get name() {
		return "OtlpDestination";
	}

	static get tableName() {
		return "otlp_destination";
	}
}

export default OtlpDestination;
