import { migrate as logger } from "../logger.js";

const migrateName = "peer_sync";

/**
 * Migrate — what a master manages on a follower.
 *
 * peer_sync_item: one row per setting the master keeps in sync here
 * (category + the master's key for it + the local row's id, 0 for one-of-a-kind
 * settings). It marks those settings read-only here and tells the next sync
 * which ones the master has since removed.
 *
 * @param   {Object} knex
 * @returns {Promise}
 */
const up = async (knex) => {
	logger.info(`[${migrateName}] Migrating Up...`);
	await knex.schema.createTable("peer_sync_item", (table) => {
		table.increments().primary();
		table.dateTime("created_on").notNull();
		table.dateTime("modified_on").notNull();
		table.integer("peer_id").notNull().unsigned();
		table.string("category").notNull();
		table.string("item_key").notNull();
		table.integer("local_id").notNull().unsigned().defaultTo(0);
		table.unique(["peer_id", "category", "item_key"]);
		table.index(["category", "local_id"]);
	});
	logger.info(`[${migrateName}] peer_sync_item created`);
};

/**
 * @param   {Object} knex
 * @returns {Promise}
 */
const down = (knex) => {
	logger.info(`[${migrateName}] Migrating Down...`);
	return knex.schema.dropTableIfExists("peer_sync_item");
};

export { down, up };
