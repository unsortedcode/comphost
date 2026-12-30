import { migrate as logger } from "../logger.js";

const migrateName = "observability";

/**
 * Migrate — where metrics are sent (OTLP), and which stacks take part.
 *
 * `secret` (the password or token) and `headers` are sealed (lib/secrets.js).
 * A stack's `telemetry` is "on", which existing and new stacks get, or "off".
 *
 * @param   {Object} knex
 * @returns {Promise}
 */
const up = async (knex) => {
	logger.info(`[${migrateName}] Migrating Up...`);
	await knex.schema.createTable("otlp_destination", (table) => {
		table.increments().primary();
		table.dateTime("created_on").notNull();
		table.dateTime("modified_on").notNull();
		table.string("name").notNull();
		table.text("url").notNull();
		table.string("auth", 16).notNull().defaultTo("none");
		table.string("username").notNull().defaultTo("");
		table.text("secret").notNull();
		table.text("headers").notNull();
		table.integer("send_host").notNull().unsigned().defaultTo(1);
		table.integer("send_stacks").notNull().unsigned().defaultTo(1);
		table.integer("enabled").notNull().unsigned().defaultTo(1);
	});
	await knex.schema.alterTable("stack", (table) => {
		table.string("telemetry", 16).notNull().defaultTo("on");
	});
	logger.info(`[${migrateName}] otlp_destination table created`);
};

/**
 * @param   {Object} knex
 * @returns {Promise}
 */
const down = async (knex) => {
	logger.info(`[${migrateName}] Migrating Down...`);
	await knex.schema.alterTable("stack", (table) => {
		table.dropColumn("telemetry");
	});
	await knex.schema.dropTableIfExists("otlp_destination");
};

export { down, up };
