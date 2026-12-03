// Objection Docs:
// http://vincit.github.io/objection.js/

import { Model } from "objection";
import db from "../db.js";
import { convertBoolFieldsToInt, convertIntFieldsToBool } from "../lib/helpers.js";
import now from "./now_helper.js";

Model.knex(db());

// CompHost stack rights, stored as 0/1
const boolFields = ["stack_console", "stack_expose", "stack_trusted", "stack_build"];

class UserPermission extends Model {
	$beforeInsert () {
		this.created_on  = now();
		this.modified_on = now();
	}

	$beforeUpdate () {
		this.modified_on = now();
	}

	$parseDatabaseJson (json) {
		return convertIntFieldsToBool(super.$parseDatabaseJson(json), boolFields);
	}

	$formatDatabaseJson (json) {
		return super.$formatDatabaseJson(convertBoolFieldsToInt(json, boolFields));
	}

	static get name () {
		return 'UserPermission';
	}

	static get tableName () {
		return 'user_permission';
	}
}

export default UserPermission;
