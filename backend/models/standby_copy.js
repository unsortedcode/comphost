import { Model } from "objection";
import db from "../db.js";
import now from "./now_helper.js";

Model.knex(db());

class StandbyCopy extends Model {
	$beforeInsert() {
		this.created_on = now();
		this.modified_on = now();
	}

	$beforeUpdate() {
		this.modified_on = now();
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
