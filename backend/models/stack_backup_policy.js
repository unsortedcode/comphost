import { Model } from "objection";
import db from "../db.js";
import { convertBoolFieldsToInt, convertIntFieldsToBool } from "../lib/helpers.js";
import BackupTarget from "./backup_target.js";
import now from "./now_helper.js";

Model.knex(db());

const boolFields = ["enabled", "notify", "test_restore"];

class StackBackupPolicy extends Model {
	$beforeInsert() {
		this.created_on = now();
		this.modified_on = now();
		if (typeof this.modes === "undefined") this.modes = {};
		if (typeof this.mounts === "undefined") this.mounts = {};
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

	/** The policies that can still run: a removed target leaves its own behind. */
	static live() {
		return StackBackupPolicy.query().whereIn("target_id", BackupTarget.query().select("id").where("is_deleted", 0));
	}

	static get name() {
		return "StackBackupPolicy";
	}
	static get tableName() {
		return "stack_backup_policy";
	}
	static get jsonAttributes() {
		return ["modes", "mounts"];
	}
}

export default StackBackupPolicy;
