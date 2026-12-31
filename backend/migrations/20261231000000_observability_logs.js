import { migrate as logger } from "../logger.js";

const migrateName = "observability_logs";

/**
 * Migrate — stacks' logs, sent to the same destinations as the metrics.
 *
 * `log_positions` is how far a destination got in each container's log
 * (internal/stack-logs.js); null while it takes no logs. A stack's `telemetry`
 * is now "on" (the default: all, but a stack that receives the logs doesn't
 * send its own), "all", "metrics" or "off".
 *
 * @param   {Object} knex
 * @returns {Promise}
 */
const up = async (knex) => {
	logger.info(`[${migrateName}] Migrating Up...`);
	await knex.schema.alterTable("otlp_destination", (table) => {
		table.integer("send_logs").notNull().unsigned().defaultTo(0);
		table.text("log_positions", "mediumtext").nullable();
	});
	logger.info(`[${migrateName}] otlp_destination table altered`);
};

/**
 * @param   {Object} knex
 * @returns {Promise}
 */
const down = async (knex) => {
	logger.info(`[${migrateName}] Migrating Down...`);
	await knex.schema.alterTable("otlp_destination", (table) => {
		table.dropColumn("send_logs");
		table.dropColumn("log_positions");
	});
};

export { down, up };
