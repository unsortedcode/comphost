// What happens on this server, for whoever wants to know (webhooks). Code that
// notices something calls report(); it never waits for, or fails because of,
// what listeners do with it.
import { global as logger } from "../logger.js";

const listeners = new Set();

/** @param {(name: string, details: Object) => void|Promise<void>} fn */
export const listen = (fn) => listeners.add(fn);

/**
 * @param {string} name     e.g. "login.failed" (internal/webhook.js has the list)
 * @param {Object} details  { stack?: {id, name}, message: string, data: Object }
 */
export const report = (name, details) => {
	for (const fn of listeners) {
		Promise.resolve()
			.then(() => fn(name, details))
			.catch((err) => logger.warn(`Event ${name}: ${err.message}`));
	}
};
