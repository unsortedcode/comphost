import { migrate as logger } from "../logger.js";

const migrateName = "webhook";

/**
 * Migrate — webhooks, and what was sent to them.
 *
 * `url` and `secret` are sealed (lib/secrets.js). `stacks` null means every
 * stack, future ones included. `state` holds what a webhook was already told
 * (which updates, certificates and full disks), so nothing is sent twice.
 * `next_attempt` is in seconds since 1970. API keys get a right to manage
 * webhooks, off for the ones that exist.
 *
 * @param   {Object} knex
 * @returns {Promise}
 */
const up = async (knex) => {
	logger.info(`[${migrateName}] Migrating Up...`);
	await knex.schema.createTable("webhook", (table) => {
		table.increments().primary();
		table.dateTime("created_on").notNull();
		table.dateTime("modified_on").notNull();
		table.integer("created_by").notNull().unsigned();
		table.integer("api_key_id").nullable().unsigned();
		table.string("name").notNull();
		table.text("url").notNull();
		table.text("secret").notNull();
		table.json("events").notNull();
		table.json("stacks").nullable();
		table.integer("storage_percent").notNull().unsigned().defaultTo(10);
		table.integer("enabled").notNull().unsigned().defaultTo(1);
		table.json("state").nullable();
	});
	await knex.schema.createTable("webhook_delivery", (table) => {
		table.increments().primary();
		table.dateTime("created_on").notNull();
		table.dateTime("modified_on").notNull();
		table.integer("webhook_id").notNull().unsigned().index();
		table.string("message_id", 64).notNull();
		table.string("event", 64).notNull();
		table.text("body").notNull();
		table.string("status", 16).notNull().defaultTo("pending");
		table.integer("attempts").notNull().unsigned().defaultTo(0);
		table.integer("next_attempt").notNull().unsigned().defaultTo(0);
		table.integer("status_code").nullable().unsigned();
		table.text("error").nullable();
		table.index(["status", "next_attempt"]);
	});
	await knex.schema.alterTable("api_key", (table) => {
		table.integer("webhooks").notNull().unsigned().defaultTo(0);
	});
	logger.info(`[${migrateName}] webhook tables created`);
};

/**
 * @param   {Object} knex
 * @returns {Promise}
 */
const down = async (knex) => {
	logger.info(`[${migrateName}] Migrating Down...`);
	await knex.schema.alterTable("api_key", (table) => {
		table.dropColumn("webhooks");
	});
	await knex.schema.dropTableIfExists("webhook_delivery");
	await knex.schema.dropTableIfExists("webhook");
};

export { down, up };
