import { migrate as logger } from "../logger.js";

const migrateName = "peer_role";

/**
 * Migrate — how a pairing relates the two instances.
 *
 * independent: each keeps its own settings; the fleet view shows both.
 * master:      this instance is the source of the categories in sync_categories.
 * follower:    this instance follows the other for those categories.
 *
 * @param   {Object} knex
 * @returns {Promise}
 */
const up = async (knex) => {
	logger.info(`[${migrateName}] Migrating Up...`);
	await knex.schema.alterTable("peer", (table) => {
		table.string("role").notNull().defaultTo("independent");
		table.json("sync_categories").nullable();
	});
	logger.info(`[${migrateName}] peer.role added; existing pairings are independent`);
};

/**
 * @param   {Object} knex
 * @returns {Promise}
 */
const down = async (knex) => {
	logger.info(`[${migrateName}] Migrating Down...`);
	await knex.schema.alterTable("peer", (table) => {
		table.dropColumn("role");
		table.dropColumn("sync_categories");
	});
};

export { down, up };
