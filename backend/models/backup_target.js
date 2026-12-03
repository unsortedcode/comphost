import { Model } from "objection";
import db from "../db.js";
import { convertBoolFieldsToInt, convertIntFieldsToBool } from "../lib/helpers.js";
import { openRow, sealRow } from "../lib/secrets.js";
import now from "./now_helper.js";
import User from "./user.js";

Model.knex(db());

/** Sealed in the database (lib/secrets.js); models hand them out readable. */
const SECRET_COLUMNS = [];
const SECRET_PATHS = { config: ["secret_access_key", "private_key", "password", "restic_password"] };

const boolFields = ["is_deleted", "enabled"];

class BackupTarget extends Model {
	$beforeInsert() {
		this.created_on = now();
		this.modified_on = now();
		if (typeof this.meta === "undefined") this.meta = {};
		if (typeof this.config === "undefined") this.config = {};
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
		return "BackupTarget";
	}
	static get tableName() {
		return "backup_target";
	}
	static get jsonAttributes() {
		return ["config", "meta"];
	}
	static get relationMappings() {
		return {
			owner: {
				relation: Model.HasOneRelation,
				modelClass: User,
				join: { from: "backup_target.owner_user_id", to: "user.id" },
				modify: (qb) => qb.where("user.is_deleted", 0),
			},
		};
	}
}

export default BackupTarget;
