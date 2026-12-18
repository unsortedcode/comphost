import { migrate as logger } from "../logger.js";

const migrateName = "api_key";

/**
 * Migrate — API keys for scripts and dashboards (/api/v1).
 *
 * Only a hash of each key is kept (the key is shown once, when made), with the
 * first characters to tell keys apart. A key reads, or also operates, all
 * stacks or the ones listed in `stacks`, until `expires_on` if set.
 *
 * @param   {Object} knex
 * @returns {Promise}
 */
const up = async (knex) => {
	logger.info(`[${migrateName}] Migrating Up...`);
	await knex.schema.createTable("api_key", (table) => {
		table.increments().primary();
		table.dateTime("created_on").notNull();
		table.dateTime("modified_on").notNull();
		table.integer("created_by").notNull().unsigned();
		table.string("name").notNull();
		table.string("prefix", 32).notNull();
		table.string("hash", 64).notNull().unique();
		table.string("level", 16).notNull().defaultTo("read");
		table.json("stacks").nullable();
		table.dateTime("expires_on").nullable();
		table.dateTime("last_used_on").nullable();
		table.string("last_used_ip", 64).nullable();
	});
	logger.info(`[${migrateName}] api_key table created`);
};

/**
 * @param   {Object} knex
 * @returns {Promise}
 */
const down = (knex) => {
	logger.info(`[${migrateName}] Migrating Down...`);
	return knex.schema.dropTableIfExists("api_key");
};

export { down, up };
