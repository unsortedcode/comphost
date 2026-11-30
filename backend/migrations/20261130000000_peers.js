import { migrate as logger } from "../logger.js";

const migrateName = "peers";

/**
 * Migrate — paired CompHost instances.
 *
 * peer: another CompHost this one is paired with. Each side holds the key the
 * other uses to call it (as a SHA-256 hash) and the key it uses to call the
 * other. `remote_id` is this instance's id on the other side, sent with every
 * call. `cert_fingerprint` pins a certificate that isn't publicly trusted.
 * peer_invite: a one-time pairing code (hash of its secret), valid 10 minutes.
 *
 * @param   {Object} knex
 * @returns {Promise}
 */
const up = async (knex) => {
	logger.info(`[${migrateName}] Migrating Up...`);
	await knex.schema.createTable("peer", (table) => {
		table.increments().primary();
		table.dateTime("created_on").notNull();
		table.dateTime("modified_on").notNull();
		table.string("name").notNull();
		table.string("url").notNull();
		table.integer("remote_id").notNull().unsigned().defaultTo(0);
		table.string("our_key_hash").notNull().defaultTo("");
		table.text("their_key").notNull().defaultTo("");
		table.string("cert_fingerprint").notNull().defaultTo("");
		table.string("status").notNull().defaultTo("pending"); // pending | paired
		table.dateTime("last_seen").nullable();
		table.integer("created_by").notNull().unsigned().defaultTo(0);
		table.json("meta").notNull();
	});
	await knex.schema.createTable("peer_invite", (table) => {
		table.increments().primary();
		table.dateTime("created_on").notNull();
		table.dateTime("modified_on").notNull();
		table.string("secret_hash").notNull();
		table.dateTime("expires_on").notNull();
		table.integer("used").notNull().unsigned().defaultTo(0);
		table.integer("created_by").notNull().unsigned().defaultTo(0);
	});
	logger.info(`[${migrateName}] peer tables created`);
};

/**
 * @param   {Object} knex
 * @returns {Promise}
 */
const down = (knex) => {
	logger.info(`[${migrateName}] Migrating Down...`);
	return knex.schema.dropTableIfExists("peer_invite").then(() => knex.schema.dropTableIfExists("peer"));
};

export { down, up };
