// The containers of CompHost's stacks, as Docker's API lists them: for what's
// measured of them and for their logs.
import { dockerGet } from "../lib/docker-api.js";
import internalStack from "./stack.js";

/**
 * @param {Array<Object>} stacks  database rows
 * @param {{all?: boolean}} [options]  all: stopped ones too
 * @returns {Promise<Array<{id: string, name: string, service: string, stack: Object, state: string, status: string, addresses: string[], ports: number[]}>>}
 *          `status`: Docker's words, such as "Exited (0) 2 hours ago"
 */
export const stackContainers = async (stacks, { all = false } = {}) => {
	if (!stacks.length) return [];
	const stackOf = internalStack.finder(stacks);
	return (await dockerGet(`/containers/json${all ? "?all=1" : ""}`))
		.map((c) => {
			const label = (name) => c.Labels?.[`com.docker.compose.${name}`] || "";
			return {
				id: c.Id,
				name: String(c.Names?.[0] || "").replace(/^\//, ""),
				service: label("service"),
				// `compose run` and the like: over in a moment, under a name of its own.
				oneOff: label("oneoff").toLowerCase() === "true",
				stack: stackOf({ workingDir: label("project.working_dir"), project: label("project") }),
				state: c.State,
				status: c.Status,
				addresses: Object.values(c.NetworkSettings?.Networks || {})
					.flatMap((n) => [n.IPAddress, n.GlobalIPv6Address])
					.filter(Boolean),
				ports: (c.Ports || []).map((p) => p.PublicPort).filter(Boolean),
			};
		})
		.filter((c) => c.stack && !c.oneOff);
};

/** Do something with each item, `atOnce` at a time. */
export const eachOf = async (items, atOnce, work) => {
	const waiting = [...items];
	await Promise.all(
		Array.from({ length: Math.min(atOnce, waiting.length) }, async () => {
			while (waiting.length) await work(waiting.shift());
		}),
	);
};
