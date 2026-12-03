import { migrate as logger } from "../logger.js";

const migrateName = "peer_scopes";

/** Everything a paired server could do before scopes existed (groups are new). */
const LEGACY = [
	"fleet.view",
	"fleet.manage",
	"login",
	"stacks.receive",
	"standby",
	"settings.read",
	"settings.write",
	"sync",
];

/**
 * Migrate — what each paired server may do here, chosen by this server's admin.
 *
 * peer.scopes: granted to that server (existing pairings keep everything they
 * could do; new ones start with the fleet view). peer.group_member: on a group
 * master, which servers it introduces to each other. peer_invite gains the
 * scopes it grants, a certificate the joining server must present (when a
 * group master vouches for it), and a note (who introduced it).
 *
 * @param   {Object} knex
 * @returns {Promise}
 */
const up = async (knex) => {
	logger.info(`[${migrateName}] Migrating Up...`);
	await knex.schema.table("peer", (table) => {
		table.json("scopes").nullable();
		table.integer("group_member").notNull().unsigned().defaultTo(0);
	});
	await knex.schema.table("peer_invite", (table) => {
		table.json("scopes").nullable();
		table.string("expect_fingerprint").notNull().defaultTo("");
		table.string("note").notNull().defaultTo("");
	});
	const n = await knex("peer").update({ scopes: JSON.stringify(LEGACY) });
	logger.info(`[${migrateName}] ${n} existing pairing(s) keep what they could do`);
};

/**
 * @param   {Object} knex
 * @returns {Promise}
 */
const down = async (knex) => {
	logger.info(`[${migrateName}] Migrating Down...`);
	await knex.schema.table("peer", (table) => {
		table.dropColumn("scopes");
		table.dropColumn("group_member");
	});
	await knex.schema.table("peer_invite", (table) => {
		table.dropColumn("scopes");
		table.dropColumn("expect_fingerprint");
		table.dropColumn("note");
	});
};

export { down, up };
