import { Model } from "objection";
import db from "../db.js";
import now from "./now_helper.js";

Model.knex(db());

class Peer extends Model {
	$beforeInsert() {
		this.created_on = now();
		this.modified_on = now();
	}

	$beforeUpdate() {
		this.modified_on = now();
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
