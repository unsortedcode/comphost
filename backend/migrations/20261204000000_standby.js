import { migrate as logger } from "../logger.js";

const migrateName = "standby";

/**
 * Migrate — warm standby copies of stacks on a paired server.
 *
 * stack_standby (on the primary): which stack keeps a standby where, how
 * often it's refreshed, and how the last refresh went.
 * standby_copy (on the standby server): a stack another server keeps here,
 * the latest run it sent, and whether its primary is healthy, down (alerted)
 * or replaced by this copy (failed over).
 *
 * @param   {Object} knex
 * @returns {Promise}
 */
const up = async (knex) => {
	logger.info(`[${migrateName}] Migrating Up...`);
	await knex.schema.createTable("stack_standby", (table) => {
		table.increments().primary();
		table.dateTime("created_on").notNull();
		table.dateTime("modified_on").notNull();
		table.integer("stack_id").notNull().unsigned().unique();
		table.integer("peer_id").notNull().unsigned();
		table.integer("interval_minutes").notNull().unsigned().defaultTo(15);
		table.integer("enabled").notNull().unsigned().defaultTo(1);
		table.integer("exposures").notNull().unsigned().defaultTo(1);
		table.integer("cloudflare").notNull().unsigned().defaultTo(0);
		table.dateTime("last_sync").nullable();
		table.string("last_status").notNull().defaultTo("");
		table.text("error").nullable();
	});
	await knex.schema.createTable("standby_copy", (table) => {
		table.increments().primary();
		table.dateTime("created_on").notNull();
		table.dateTime("modified_on").notNull();
		table.integer("peer_id").notNull().unsigned();
		table.string("source_stack").notNull();
		table.string("name").notNull();
		table.string("last_run_time").notNull().defaultTo("");
		table.dateTime("last_update").nullable();
		table.dateTime("primary_last_ok").nullable();
		table.string("state").notNull().defaultTo("watching"); // watching | alerted | failed_over
		table.json("options").notNull();
		table.json("meta").notNull();
		table.unique(["peer_id", "source_stack"]);
	});
	logger.info(`[${migrateName}] standby tables created`);
};

/**
 * @param   {Object} knex
 * @returns {Promise}
 */
const down = (knex) => {
	logger.info(`[${migrateName}] Migrating Down...`);
	return knex.schema.dropTableIfExists("standby_copy").then(() => knex.schema.dropTableIfExists("stack_standby"));
};

export { down, up };
