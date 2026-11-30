import { migrate as logger } from "../logger.js";

const migrateName = "stack_access";

/**
 * Migrate — per-stack access for users other than a stack's owner, and limits
 * on what a user may do with stacks.
 *
 * stack_grant: gives a user a role on one stack — viewer (status, logs),
 * operator (deploy/restart/stop/update), editor (compose, .env, settings) or
 * owner (expose, delete, manage access).
 *
 * user_permission gains:
 *   stack_quota   — how many stacks the user may own; null = no limit
 *   stack_console — may open a shell in a container (editor or above)
 *   stack_expose  — may publish a stack on a domain or port (owner)
 * Both rights default to on, so existing users keep what they could do.
 *
 * @param   {Object} knex
 * @returns {Promise}
 */
const up = (knex) => {
	logger.info(`[${migrateName}] Migrating Up...`);
	return knex.schema
		.createTable("stack_grant", (table) => {
			table.increments().primary();
			table.dateTime("created_on").notNull();
			table.dateTime("modified_on").notNull();
			table.integer("stack_id").notNull().unsigned();
			table.integer("user_id").notNull().unsigned();
			table.string("role").notNull();
			table.unique(["stack_id", "user_id"]);
		})
		.then(() =>
			knex.schema.table("user_permission", (table) => {
				table.integer("stack_quota").nullable();
				table.integer("stack_console").notNull().unsigned().defaultTo(1);
				table.integer("stack_expose").notNull().unsigned().defaultTo(1);
			}),
		)
		.then(() => {
			logger.info(`[${migrateName}] stack_grant table and user_permission stack limits added`);
		});
};

/**
 * @param   {Object} knex
 * @returns {Promise}
 */
const down = (knex) => {
	logger.info(`[${migrateName}] Migrating Down...`);
	return knex.schema.dropTableIfExists("stack_grant").then(() =>
		knex.schema.table("user_permission", (table) => {
			table.dropColumn("stack_quota");
			table.dropColumn("stack_console");
			table.dropColumn("stack_expose");
		}),
	);
};

export { down, up };
