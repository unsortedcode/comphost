import { Model } from "objection";
import db from "../db.js";
import now from "./now_helper.js";

Model.knex(db());

class PeerSyncItem extends Model {
	$beforeInsert() {
		this.created_on = now();
		this.modified_on = now();
	}

	$beforeUpdate() {
		this.modified_on = now();
	}

	static get name() {
		return "PeerSyncItem";
	}
	static get tableName() {
		return "peer_sync_item";
	}
}

export default PeerSyncItem;
