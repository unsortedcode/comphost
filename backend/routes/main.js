import express from "express";
import internalComphostSetting from "../internal/comphost-setting.js";
import internalOidc from "../internal/oidc.js";
import { isCI } from "../lib/config.js";
import errs from "../lib/error.js";
import logRequest from "../lib/express/log-request.js";
import pjson from "../package.json" with { type: "json" };
import { isSetup } from "../setup.js";
import apiKeysRoutes from "./api-keys.js";
import auditLogRoutes from "./audit-log.js";
import ciRoutes from "./ci.js";
import comphostRoutes from "./comphost.js";
import domainsRoutes from "./domains.js";
import fleetRoutes from "./fleet.js";
import accessListsRoutes from "./nginx/access_lists.js";
import certificatesHostsRoutes from "./nginx/certificates.js";
import deadHostsRoutes from "./nginx/dead_hosts.js";
import proxyHostsRoutes from "./nginx/proxy_hosts.js";
import redirectionHostsRoutes from "./nginx/redirection_hosts.js";
import streamsRoutes from "./nginx/streams.js";
import observabilityRoutes from "./observability.js";
import oidcRoutes from "./oidc.js";
import peerRoutes from "./peer.js";
import peersRoutes from "./peers.js";
import reportsRoutes from "./reports.js";
import schemaRoutes from "./schema.js";
import settingsRoutes from "./settings.js";
import stacksRoutes from "./stacks.js";
import standbyRoutes from "./standby.js";
import tokensRoutes from "./tokens.js";
import usersRoutes from "./users.js";
import v1Routes from "./v1.js";
import versionRoutes from "./version.js";
import volumesRoutes from "./volumes.js";
import webhooksRoutes from "./webhooks.js";

const router = express.Router({
	caseSensitive: true,
	strict: true,
	mergeParams: true,
});

router.use(logRequest);

/**
 * Health Check
 * GET /api
 */
router.get("/", async (_, res /*, next*/) => {
	const version = pjson.version.split("-").shift().split(".");
	const setup = await isSetup();

	// The name an admin gave this server (Settings → General), shown in place of
	// "CompHost" — on the login page too, so it's part of this public answer.
	const name = (await internalComphostSetting.getRaw("instance").catch(() => null))?.name || "";
	// The sign-in page's SSO button, when SSO is set up.
	const sso = setup ? await internalOidc.publicInfo() : null;

	res.status(200).send({
		status: "OK",
		setup,
		name,
		sso,
		version: {
			major: Number.parseInt(version.shift(), 10),
			minor: Number.parseInt(version.shift(), 10),
			revision: Number.parseInt(version.shift(), 10),
		},
	});
});

router.use("/schema", schemaRoutes);
router.use("/tokens", tokensRoutes);
router.use("/oidc", oidcRoutes);
router.use("/v1", v1Routes);
router.use("/api-keys", apiKeysRoutes);
router.use("/users", usersRoutes);
router.use("/audit-log", auditLogRoutes);
router.use("/reports", reportsRoutes);
router.use("/settings", settingsRoutes);
router.use("/stacks", stacksRoutes);
router.use("/standby", standbyRoutes);
router.use("/comphost", comphostRoutes);
router.use("/domains", domainsRoutes);
router.use("/fleet", fleetRoutes);
router.use("/peers", peersRoutes);
router.use("/peer", peerRoutes);
router.use("/version", versionRoutes);
router.use("/volumes", volumesRoutes);
router.use("/webhooks", webhooksRoutes);
router.use("/observability", observabilityRoutes);
router.use("/nginx/proxy-hosts", proxyHostsRoutes);
router.use("/nginx/redirection-hosts", redirectionHostsRoutes);
router.use("/nginx/dead-hosts", deadHostsRoutes);
router.use("/nginx/streams", streamsRoutes);
router.use("/nginx/access-lists", accessListsRoutes);
router.use("/nginx/certificates", certificatesHostsRoutes);

// Only include CI routes if we're in a CI environment
if (isCI()) {
	router.use("/ci", ciRoutes);
}

/**
 * API 404 for all other routes
 *
 * ALL /api/*
 */
router.all(/(.+)/, (req, _, next) => {
	req.params.page = req.params["0"];
	next(new errs.ItemNotFoundError(req.params.page));
});

export default router;
