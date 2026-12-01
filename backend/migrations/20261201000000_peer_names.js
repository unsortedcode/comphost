import { migrate as logger } from "../logger.js";

const migrateName = "peer_names";

/**
 * Migrate — fix the names of pairings made before 0.14.4.
 *
 * When the instance that made the pairing code had no name set, it answered
 * with the other side's hostname, so the side that pasted the code listed the
 * peer under its own hostname. Those rows get the peer's hostname instead.
 *
 * @param   {Object} knex
 * @returns {Promise}
 */
const up = async (knex) => {
	logger.info(`[${migrateName}] Migrating Up...`);
	const hostOf = (url) => {
		try {
			return new URL(url).hostname;
		} catch {
			return "";
		}
	};
	let fixed = 0;
	for (const row of await knex("peer")) {
		let meta = {};
		try {
			meta = typeof row.meta === "string" ? JSON.parse(row.meta || "{}") : row.meta || {};
		} catch {
			meta = {};
		}
		const own = hostOf(meta.self_url);
		const theirs = hostOf(row.url);
		if (own && theirs && row.name === own && own !== theirs) {
			await knex("peer").where("id", row.id).update({ name: theirs });
			fixed++;
		}
	}
	logger.info(`[${migrateName}] ${fixed} peer name(s) fixed`);
};

/**
 * @returns {Promise}
 */
const down = async () => {
	logger.info(`[${migrateName}] Migrating Down... (nothing to undo)`);
};

export { down, up };
