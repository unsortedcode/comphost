// Proxy hosts that send visitors to a unix socket on this server.
//
// Until 1.1.2 a forward host of the form `unix:/path` was accepted, also from
// users who may only manage proxy hosts, and nginx can reach the Docker socket:
// such a host puts control of the whole server on a public domain. They can't
// be made any more (lib/nginx-input.js); this closes ones that already exist,
// at every start, since their nginx config outlives an upgrade.
//
// Left alone, with a warning: a host an admin owns that goes to some other
// socket. An app may be served that way on purpose.
import { socketTargetsOf } from "../lib/nginx-input.js";
import { global as logger } from "../logger.js";
import proxyHostModel from "../models/proxy_host.js";
import userModel from "../models/user.js";
import internalAuditLog from "./audit-log.js";
import internalNginx from "./nginx.js";

const DOCKER_SOCKET = /docker[^/]*\.sock/i;

const internalSocketHosts = {
	/**
	 * Disable the hosts described above.
	 * @returns {Promise<number[]>} their ids
	 */
	close: async () => {
		const hosts = await proxyHostModel.query().where("is_deleted", 0).andWhere("enabled", 1);
		const closed = [];
		for (const host of hosts) {
			const targets = socketTargetsOf(host);
			if (!targets.length) continue;
			const names = (host.domain_names || []).join(", ");
			const owner = await userModel.query().findById(host.owner_user_id);
			if ((owner?.roles || []).includes("admin") && !targets.some((t) => DOCKER_SOCKET.test(t))) {
				logger.warn(`Proxy host ${names} forwards to a socket on this server (${targets.join(", ")})`);
				continue;
			}
			await proxyHostModel.query().patch({ enabled: 0 }).where("id", host.id);
			await internalNginx.deleteConfig("proxy_host", host);
			closed.push(host.id);
			logger.warn(`Disabled proxy host ${names}: it exposed ${targets.join(", ")} on this server`);
			await internalAuditLog
				.add(
					{ token: { getUserId: () => host.owner_user_id } },
					{
						action: "disabled",
						object_type: "proxy-host",
						object_id: host.id,
						meta: {
							domain_names: host.domain_names,
							reason: "It forwarded to a unix socket on this server",
						},
					},
				)
				.catch((err) => logger.warn(`Audit log: ${err.message}`));
		}
		if (closed.length) await internalNginx.reload();
		return closed;
	},
};

export default internalSocketHosts;
