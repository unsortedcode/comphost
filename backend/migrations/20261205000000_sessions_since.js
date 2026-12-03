import { migrate as logger } from "../logger.js";

const migrateName = "sessions_since";

/**
 * Migrate — user.sessions_since: tokens issued before this moment (unix
 * seconds) no longer count, so "Sign out everywhere" and an admin's password
 * reset end every session that's out there.
 *
 * @param   {Object} knex
 * @returns {Promise}
 */
const up = async (knex) => {
	logger.info(`[${migrateName}] Migrating Up...`);
	await knex.schema.table("user", (table) => {
		table.integer("sessions_since").notNull().unsigned().defaultTo(0);
	});
	logger.info(`[${migrateName}] user.sessions_since added`);
};

/**
 * @param   {Object} knex
 * @returns {Promise}
 */
const down = (knex) => {
	logger.info(`[${migrateName}] Migrating Down...`);
	return knex.schema.table("user", (table) => {
		table.dropColumn("sessions_since");
	});
};

export { down, up };
