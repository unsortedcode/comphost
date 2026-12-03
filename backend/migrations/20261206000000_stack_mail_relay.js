import { migrate as logger } from "../logger.js";

const migrateName = "stack_mail_relay";

const parse = (value) => {
	if (value && typeof value === "object") return value;
	try {
		return JSON.parse(value || "{}");
	} catch {
		return {};
	}
};

/**
 * Migrate — which stacks may send through the mail relay, and as whom.
 *
 * Until now any container on the comphost network could. To keep what works
 * working: when the relay is on, every existing stack keeps access (any
 * sender), and so do other containers on the network. New stacks start
 * without; an admin allows them on the stack's page.
 *
 * @param   {Object} knex
 * @returns {Promise}
 */
const up = async (knex) => {
	logger.info(`[${migrateName}] Migrating Up...`);
	await knex.schema.createTable("stack_mail_relay", (table) => {
		table.increments().primary();
		table.dateTime("created_on").notNull();
		table.dateTime("modified_on").notNull();
		table.integer("stack_id").notNull().unsigned().unique();
		table.integer("enabled").notNull().unsigned().defaultTo(0);
		table.json("senders").notNull();
	});

	const row = await knex("comphost_setting").where("key", "smtp_relay").first();
	const settings = parse(row?.value);
	if (row && settings.enabled) {
		const now = knex.fn.now();
		const stacks = await knex("stack").select("id").where("is_deleted", 0);
		for (const s of stacks) {
			await knex("stack_mail_relay").insert({
				created_on: now,
				modified_on: now,
				stack_id: s.id,
				enabled: 1,
				senders: "[]",
			});
		}
		await knex("comphost_setting")
			.where("key", "smtp_relay")
			.update({ value: JSON.stringify({ ...settings, allow_other_containers: true }) });
		logger.info(`[${migrateName}] relay is on: ${stacks.length} existing stack(s) keep access`);
	}
	logger.info(`[${migrateName}] stack_mail_relay table created`);
};

/**
 * @param   {Object} knex
 * @returns {Promise}
 */
const down = (knex) => {
	logger.info(`[${migrateName}] Migrating Down...`);
	return knex.schema.dropTableIfExists("stack_mail_relay");
};

export { down, up };
