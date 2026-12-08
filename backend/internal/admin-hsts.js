// HSTS for admin domains set up before 0.21.
//
// Since 0.21 the installer and Settings → Secure admin panel turn on HSTS for
// the admin domain's proxy host. Hosts made earlier have it off. This turns it
// on once, at start, for the admin host only, and only where it's safe: https
// is forced with a Let's Encrypt certificate (a browser that has seen HSTS
// can't click through a certificate warning, so a self-signed or expired
// certificate would lock it out). An admin who turns it off again afterwards
// is left alone: the step runs once.
import { global as logger } from "../logger.js";
import proxyHostModel from "../models/proxy_host.js";
import internalAuditLog from "./audit-log.js";
import internalComphostSetting from "./comphost-setting.js";
import internalNginx from "./nginx.js";

const DONE_KEY = "admin_hsts_upgrade";

const internalAdminHsts = {
	/** Turn HSTS on for existing admin hosts that qualify; once per install. */
	upgradeOnce: async () => {
		if ((await internalComphostSetting.getRaw(DONE_KEY))?.done) return [];
		const hosts = await proxyHostModel
			.query()
			.where("is_deleted", 0)
			.withGraphFetched("[certificate, access_list.[clients, items]]");
		const upgraded = [];
		for (const host of hosts) {
			const isAdminHost = host.meta?.comphost_admin_panel === true && host.forward_host === "127.0.0.1";
			const safe =
				host.ssl_forced &&
				host.certificate_id > 0 &&
				host.certificate?.provider === "letsencrypt" &&
				!host.certificate?.is_deleted;
			if (!isAdminHost || !safe || host.hsts_enabled) continue;
			await proxyHostModel.query().patch({ hsts_enabled: true }).where("id", host.id);
			const fresh = await proxyHostModel
				.query()
				.findById(host.id)
				.withGraphFetched("[certificate, access_list.[clients, items]]");
			try {
				await internalNginx.configure(proxyHostModel, "proxy_host", fresh);
			} catch (err) {
				// Put it back rather than leave a host nginx won't load.
				await proxyHostModel.query().patch({ hsts_enabled: false }).where("id", host.id);
				logger.warn(`Couldn't turn on HSTS for ${host.domain_names.join(", ")}: ${err.message}`);
				continue;
			}
			upgraded.push(host.domain_names.join(", "));
			await internalAuditLog
				.add(
					{ token: { getUserId: () => host.owner_user_id || 1 } },
					{
						action: "updated",
						object_type: "proxy-host",
						object_id: host.id,
						meta: { domain_names: host.domain_names, hsts_enabled: true, by: "upgrade to 0.28" },
					},
				)
				.catch(() => null);
		}
		await internalComphostSetting.setRaw(DONE_KEY, { done: true, at: new Date().toISOString(), upgraded });
		if (upgraded.length) logger.info(`HSTS turned on for the admin domain: ${upgraded.join("; ")}`);
		return upgraded;
	},
};

export default internalAdminHsts;
