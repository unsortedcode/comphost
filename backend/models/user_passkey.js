import { Model } from "objection";
import db from "../db.js";
import now from "./now_helper.js";

Model.knex(db());

/** A passkey (WebAuthn credential) a user signs in with as a second factor. */
class UserPasskey extends Model {
	$beforeInsert() {
		this.created_on = now();
		this.modified_on = now();
	}

	$beforeUpdate() {
		this.modified_on = now();
	}

	static get name() {
		return "UserPasskey";
	}

	static get tableName() {
		return "user_passkey";
	}

	static get jsonAttributes() {
		return ["transports"];
	}
}

export default UserPasskey;
