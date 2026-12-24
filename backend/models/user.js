// Objection Docs:
// http://vincit.github.io/objection.js/

import { Model } from "objection";
import db from "../db.js";
import { convertBoolFieldsToInt, convertIntFieldsToBool } from "../lib/helpers.js";
import now from "./now_helper.js";
import UserPermission from "./user_permission.js";

Model.knex(db());

const boolFields = ["is_deleted", "is_disabled"];

class User extends Model {
	$beforeInsert() {
		this.created_on = now();
		this.modified_on = now();

		// Default for roles
		if (typeof this.roles === "undefined") {
			this.roles = [];
		}
	}

	$beforeUpdate() {
		this.modified_on = now();
	}

	$parseDatabaseJson(json) {
		const thisJson = super.$parseDatabaseJson(json);
		// Stored without a scheme (or with http), it would load over plain http on
		// an admin page opened that way, which the page's policy doesn't allow.
		if (thisJson.avatar) thisJson.avatar = thisJson.avatar.replace(/^(http:)?\/\//i, "https://");
		return convertIntFieldsToBool(thisJson, boolFields);
	}

	$formatDatabaseJson(json) {
		const thisJson = convertBoolFieldsToInt(json, boolFields);
		return super.$formatDatabaseJson(thisJson);
	}

	// Only the sign-in check needs it; it isn't part of a user in the API.
	$formatJson(json) {
		const thisJson = super.$formatJson(json);
		delete thisJson.sessions_since;
		return thisJson;
	}

	static get name() {
		return "User";
	}

	static get tableName() {
		return "user";
	}

	static get jsonAttributes() {
		return ["roles"];
	}

	static get relationMappings() {
		return {
			permissions: {
				relation: Model.HasOneRelation,
				modelClass: UserPermission,
				join: {
					from: "user.id",
					to: "user_permission.user_id",
				},
			},
		};
	}
}

export default User;
