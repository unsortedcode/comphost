import { Model } from "objection";
import db from "../db.js";
import now from "./now_helper.js";

Model.knex(db());

class PeerInvite extends Model {
	$beforeInsert() {
		this.created_on = now();
		this.modified_on = now();
	}

	$beforeUpdate() {
		this.modified_on = now();
	}

	static get name() {
		return "PeerInvite";
	}
	static get tableName() {
		return "peer_invite";
	}

	static get jsonAttributes() {
		return ["scopes"];
	}
}

export default PeerInvite;
