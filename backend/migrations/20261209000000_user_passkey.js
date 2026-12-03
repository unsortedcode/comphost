import { migrate as logger } from "../logger.js";

const migrateName = "user_passkey";

/**
 * Migrate — passkeys (WebAuthn credentials) as a second sign-in factor.
 *
 * One row per credential: its id and public key (neither is secret), the
 * signature counter, the domain it was registered for (a passkey only works on
 * that domain), and when it was last used.
 *
 * @param   {Object} knex
 * @returns {Promise}
 */
const up = async (knex) => {
	logger.info(`[${migrateName}] Migrating Up...`);
	await knex.schema.createTable("user_passkey", (table) => {
		table.increments().primary();
		table.dateTime("created_on").notNull();
		table.dateTime("modified_on").notNull();
		table.integer("user_id").notNull().unsigned();
		table.string("name").notNull().defaultTo("");
		table.string("credential_id", 1024).notNull().unique();
		table.text("public_key").notNull();
		table.bigInteger("counter").notNull().defaultTo(0);
		table.json("transports").nullable();
		table.string("rp_id").notNull();
		table.dateTime("last_used_on").nullable();
		table.index(["user_id"]);
	});
	logger.info(`[${migrateName}] user_passkey table created`);
};

/**
 * @param   {Object} knex
 * @returns {Promise}
 */
const down = (knex) => {
	logger.info(`[${migrateName}] Migrating Down...`);
	return knex.schema.dropTableIfExists("user_passkey");
};

export { down, up };
