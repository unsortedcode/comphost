import fs from "node:fs";
import path from "node:path";
import { fingerprintOf } from "../internal/compose-policy.js";
import orchestrator from "../lib/compose/orchestrator.js";
import { migrate as logger } from "../logger.js";

const migrateName = "compose_policy";

const parse = (value) => {
	if (value && typeof value === "object") return value;
	try {
		return JSON.parse(value || "{}");
	} catch {
		return {};
	}
};

/**
 * Migrate — the compose policy for users who aren't trusted with the host.
 *
 * user_permission gains: stack_trusted (no policy; admins always are),
 * stack_ports (host ports they may publish, e.g. "20000-20099"), stack_build,
 * stack_registries (allowed registries; empty = any), and optional caps on
 * memory, CPUs and containers across their stacks. Everyone who isn't an admin
 * starts restricted.
 *
 * Existing stacks keep running as they are: their current files count as
 * accepted, so they can be redeployed unchanged. What changes from now on is
 * checked.
 *
 * @param   {Object} knex
 * @returns {Promise}
 */
const up = async (knex) => {
	logger.info(`[${migrateName}] Migrating Up...`);
	await knex.schema.table("user_permission", (table) => {
		table.integer("stack_trusted").notNull().unsigned().defaultTo(0);
		table.string("stack_ports").notNull().defaultTo("");
		table.integer("stack_build").notNull().unsigned().defaultTo(0);
		table.string("stack_registries").notNull().defaultTo("");
		table.integer("stack_max_memory_mb").nullable();
		table.float("stack_max_cpus").nullable();
		table.integer("stack_max_containers").nullable();
	});

	const stacks = await knex("stack").select("id", "name", "compose_dir", "meta").where("is_deleted", 0);
	let marked = 0;
	for (const s of stacks) {
		const dir = s.compose_dir || path.join(orchestrator.getStacksDir(), s.name);
		if (!fs.existsSync(dir)) continue;
		const meta = { ...parse(s.meta), policy_fingerprint: fingerprintOf(dir) };
		await knex("stack")
			.where("id", s.id)
			.update({ meta: JSON.stringify(meta) });
		marked++;
	}
	logger.info(`[${migrateName}] permissions added; ${marked} existing stack(s) accepted as they are`);
};

/**
 * @param   {Object} knex
 * @returns {Promise}
 */
const down = (knex) => {
	logger.info(`[${migrateName}] Migrating Down...`);
	return knex.schema.table("user_permission", (table) => {
		for (const c of [
			"stack_trusted",
			"stack_ports",
			"stack_build",
			"stack_registries",
			"stack_max_memory_mb",
			"stack_max_cpus",
			"stack_max_containers",
		]) {
			table.dropColumn(c);
		}
	});
};

export { down, up };
