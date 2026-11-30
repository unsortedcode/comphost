import { randomBytes } from "node:crypto";
import { migrate as logger } from "../logger.js";

const migrateName = "stack_backup_policies";

const parse = (v) => {
	if (v && typeof v === "object") return v;
	try {
		return JSON.parse(v || "{}") || {};
	} catch {
		return {};
	}
};

/** Old per-target "every N hours" as a cron expression. */
const cronFromHours = (hours) => {
	const h = Number(hours) || 0;
	if (h <= 0) return "";
	if (h < 24) return `0 */${h} * * *`;
	return `0 3 */${Math.max(1, Math.round(h / 24))} * *`;
};

/**
 * Migrate — per-stack backup policies on restic, and a history of runs.
 *
 * stack_backup_policy: which stack is backed up to which target, when, how
 * many snapshots to keep, per-service data modes and per-mount choices.
 * backup_run: every backup, restore and test restore, with its outcome.
 *
 * Existing installs keep their schedules: every target that ran on a schedule
 * gets a policy for every stack with that schedule (that's what it did before:
 * all stacks to that target), per-mount exclusions carry over, and each target
 * gets the repository password restic needs.
 *
 * @param   {Object} knex
 * @returns {Promise}
 */
const up = async (knex) => {
	logger.info(`[${migrateName}] Migrating Up...`);
	await knex.schema.createTable("stack_backup_policy", (table) => {
		table.increments().primary();
		table.dateTime("created_on").notNull();
		table.dateTime("modified_on").notNull();
		table.integer("stack_id").notNull().unsigned();
		table.integer("target_id").notNull().unsigned();
		table.integer("enabled").notNull().unsigned().defaultTo(1);
		table.string("schedule_cron").notNull().defaultTo("");
		table.integer("keep_last").notNull().unsigned().defaultTo(3);
		table.integer("keep_daily").notNull().unsigned().defaultTo(7);
		table.integer("keep_weekly").notNull().unsigned().defaultTo(4);
		table.integer("keep_monthly").notNull().unsigned().defaultTo(6);
		table.json("modes").notNull(); // { service: dump | live | stop | skip }
		table.json("mounts").notNull(); // { "volume:<name>" | "bind:<path>": false } to exclude
		table.integer("notify").notNull().unsigned().defaultTo(1);
		table.integer("test_restore").notNull().unsigned().defaultTo(0);
		table.dateTime("last_run").nullable();
		table.string("last_status").notNull().defaultTo("");
		table.unique(["stack_id", "target_id"]);
	});
	await knex.schema.createTable("backup_run", (table) => {
		table.increments().primary();
		table.dateTime("created_on").notNull();
		table.dateTime("modified_on").notNull();
		table.integer("policy_id").notNull().unsigned().defaultTo(0); // 0 = started by hand
		table.integer("stack_id").notNull().unsigned();
		table.integer("target_id").notNull().unsigned();
		table.string("kind").notNull(); // backup | restore | test-restore
		table.string("status").notNull(); // running | ok | failed
		table.string("run_time").notNull().defaultTo(""); // the snapshot time shared by all parts
		table.bigInteger("bytes_added").notNull().defaultTo(0);
		table.dateTime("finished_on").nullable();
		table.text("error").nullable();
		table.text("log").nullable();
	});

	// Upgrade existing configuration.
	const now = new Date().toISOString().slice(0, 19).replace("T", " ");
	const targets = await knex("backup_target").where("is_deleted", 0);
	const stacks = await knex("stack").where("is_deleted", 0);
	const mounts = await knex("mount_backup");
	let created = 0;
	for (const t of targets) {
		const config = parse(t.config);
		if (!config.restic_password) {
			config.restic_password = randomBytes(24).toString("base64url");
			await knex("backup_target")
				.where("id", t.id)
				.update({ config: JSON.stringify(config) });
		}
		const cron = t.schedule_cron || cronFromHours(t.schedule_hours);
		if (!cron || !t.enabled) continue;
		for (const s of stacks) {
			const excluded = {};
			for (const m of mounts.filter((r) => r.stack_id === s.id)) {
				if (!m.enabled || (m.target_id && m.target_id !== t.id)) excluded[`${m.kind}:${m.source}`] = false;
			}
			await knex("stack_backup_policy").insert({
				created_on: now,
				modified_on: now,
				stack_id: s.id,
				target_id: t.id,
				enabled: 1,
				schedule_cron: cron,
				modes: "{}",
				mounts: JSON.stringify(excluded),
			});
			created++;
		}
	}
	logger.info(`[${migrateName}] tables created; ${created} policies carried over from scheduled targets`);
};

/**
 * @param   {Object} knex
 * @returns {Promise}
 */
const down = (knex) => {
	logger.info(`[${migrateName}] Migrating Down...`);
	return knex.schema.dropTableIfExists("backup_run").then(() => knex.schema.dropTableIfExists("stack_backup_policy"));
};

export { down, up };
