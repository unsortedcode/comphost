import { Model } from "objection";
import db from "../db.js";
import now from "./now_helper.js";

Model.knex(db());

/** One message to one webhook, with how sending it went. */
class WebhookDelivery extends Model {
	$beforeInsert() {
		this.created_on = now();
		this.modified_on = now();
	}

	$beforeUpdate() {
		this.modified_on = now();
	}

	static get name() {
		return "WebhookDelivery";
	}

	static get tableName() {
		return "webhook_delivery";
	}
}

export default WebhookDelivery;
