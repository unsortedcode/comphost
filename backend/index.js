#!/usr/bin/env node

import app from "./app.js";
import internalBackup from "./internal/backup.js";
import internalCertificate from "./internal/certificate.js";
import internalDrift from "./internal/drift.js";
import internalIpRanges from "./internal/ip_ranges.js";
import internalObservability from "./internal/observability.js";
import internalRegistry from "./internal/registry.js";
import internalSecrets from "./internal/secrets.js";
import internalSettingsSync from "./internal/settings-sync.js";
import internalSmtpRelay from "./internal/smtp-relay.js";
import internalSocketHosts from "./internal/socket-hosts.js";
import internalStandby from "./internal/standby.js";
import internalWebhook from "./internal/webhook.js";
import { attachStackTerminal } from "./lib/ws/stack-terminal.js";
import { global as logger } from "./logger.js";
import { migrateUp } from "./migrate.js";
import { getCompiledSchema } from "./schema/index.js";
import setup from "./setup.js";
import internalAdminHsts from "./internal/admin-hsts.js";

const IP_RANGES_FETCH_ENABLED = process.env.IP_RANGES_FETCH_ENABLED !== "false";

// A promise nobody waits for must not take the service down: without this, one
// failed request in the wrong place ends the process for everyone.
process.on("unhandledRejection", (err) => {
	logger.error(`Unhandled rejection: ${err?.stack || err}`);
});

async function appStart() {
	return migrateUp()
		.then(() => {
			// The key for stored secrets, before anything reads one.
			return internalSecrets.init();
		})
		.then(setup)
		.then(() => {
			// Only the first start needs the first admin's password; child
			// processes (docker, restic, openssl) don't inherit it.
			delete process.env.INITIAL_ADMIN_EMAIL;
			delete process.env.INITIAL_ADMIN_PASSWORD;
		})
		.then(getCompiledSchema)
		.then(() => {
			if (!IP_RANGES_FETCH_ENABLED) {
				logger.info("IP Ranges fetch is disabled by environment variable");
				return;
			}
			logger.info("IP Ranges fetch is enabled");
			return internalIpRanges.fetch().catch((err) => {
				logger.error("IP Ranges fetch failed, continuing anyway:", err.message);
			});
		})
		.then(() => {
			internalSocketHosts.close().catch((err) => logger.error(`Socket hosts: ${err.message}`));
			internalCertificate.initTimer();
			internalIpRanges.initTimer();
			internalBackup.initTimer();
			internalSettingsSync.initTimer();
			internalStandby.initTimer();
			internalWebhook.init();
			internalObservability.init();
			internalDrift.initWatch();
			internalSmtpRelay.init();
			// Re-apply stored private-registry logins to DOCKER_CONFIG.
			internalRegistry.initSync();
			// Once: HSTS for admin domains secured before 0.21.
			internalAdminHsts.upgradeOnce().catch((err) => logger.warn(`HSTS upgrade: ${err.message}`));

			// Only nginx in this container talks to the backend directly; anything
			// else (another container on the same network) goes through nginx too.
			const host = process.env.COMPHOST_BACKEND_HOST || "127.0.0.1";
			const server = app.listen(3000, host, () => {
				logger.info(`Backend PID ${process.pid} listening on ${host}:3000 ...`);

				// CompHost: attach the stack terminal WebSocket to the same server.
				attachStackTerminal(server);

				process.on("SIGTERM", () => {
					logger.info(`PID ${process.pid} received SIGTERM`);
					const saved = internalObservability.stop().catch((err) => logger.warn(err.message));
					server.close(async () => {
						await saved;
						logger.info("Stopping.");
						process.exit(0);
					});
				});
			});
		})
		.catch((err) => {
			logger.error(`Startup Error: ${err.message}`, err);
			setTimeout(appStart, 1000);
		});
}

try {
	appStart();
} catch (err) {
	logger.fatal(err);
	process.exit(1);
}
