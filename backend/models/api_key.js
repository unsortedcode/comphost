import { Model } from "objection";
import db from "../db.js";
import now from "./now_helper.js";

Model.knex(db());

/** A key scripts use on /api/v1: only its hash is stored. */
class ApiKey extends Model {
	$beforeInsert() {
		this.created_on = now();
		this.modified_on = now();
	}

	$beforeUpdate() {
		this.modified_on = now();
	}

	static get name() {
		return "ApiKey";
	}

	static get tableName() {
		return "api_key";
	}

	static get jsonAttributes() {
		return ["stacks"];
	}
}

export default ApiKey;
