// CompHost-specific settings API (admin-only): Cloudflare, backups, etc.
import express from "express";
import internalBackup from "../internal/backup.js";
import internalCloudflare from "../internal/cloudflare.js";
import internalRegistry from "../internal/registry.js";
import internalSecrets from "../internal/secrets.js";
import internalSmtpRelay from "../internal/smtp-relay.js";
import jwtdecode from "../lib/express/jwt-decode.js";
import validator from "../lib/validator/index.js";
import { debug, express as logger } from "../logger.js";

const router = express.Router({ caseSensitive: true, strict: true, mergeParams: true });

/**
 * /api/comphost/cloudflare — get (masked) / set Cloudflare config.
 */
router
	.route("/cloudflare/check")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	/**
	 * POST /api/comphost/cloudflare/check — what Cloudflare currently holds for
	 * these domains. Read-only; drives the pre-save warning in the host modals.
	 */
	.post(async (req, res, next) => {
		try {
			await req.res.locals.access.can("settings:list");
			const domains = Array.isArray(req.body?.domains) ? req.body.domains.slice(0, 25) : [];
			res.status(200).send(await internalCloudflare.checkDomains(domains));
		} catch (err) {
			debug(logger, `${req.method} ${req.path}: ${err}`);
			next(err);
		}
	});

router
	.route("/cloudflare")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(async (req, res, next) => {
		try {
			await req.res.locals.access.can("settings:list");
			res.status(200).send(await internalCloudflare.getConfigMasked());
		} catch (err) {
			debug(logger, `${req.method} ${req.path}: ${err}`);
			next(err);
		}
	})
	.post(async (req, res, next) => {
		try {
			await res.locals.access.can("settings:update");
			const data = await validator(
				{
					additionalProperties: false,
					properties: {
						api_token: { type: "string" },
						email: { type: "string" },
						proxied: { type: "boolean" },
						public_ip: { type: "string" },
					},
				},
				req.body,
			);
			const result = await internalCloudflare.setConfig({
				apiToken: data.api_token,
				email: data.email,
				proxied: data.proxied,
				publicIp: data.public_ip,
			});
			res.status(200).send(result);
		} catch (err) {
			debug(logger, `${req.method} ${req.path}: ${err}`);
			next(err);
		}
	});

/**
 * Private registry logins — /api/comphost/registries
 */
router
	.route("/registries")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(async (req, res, next) => {
		try {
			res.status(200).send(await internalRegistry.getAll(res.locals.access));
		} catch (err) {
			debug(logger, `${req.method} ${req.path}: ${err}`);
			next(err);
		}
	})
	.post(async (req, res, next) => {
		try {
			const data = await validator(
				{
					additionalProperties: false,
					required: ["name", "registry", "username", "secret"],
					properties: {
						name: { type: "string", minLength: 1 },
						registry: { type: "string", minLength: 1 },
						username: { type: "string", minLength: 1 },
						secret: { type: "string", minLength: 1 },
					},
				},
				req.body,
			);
			res.status(201).send(await internalRegistry.create(res.locals.access, data));
		} catch (err) {
			debug(logger, `${req.method} ${req.path}: ${err}`);
			next(err);
		}
	});

router
	.route("/registries/:id")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.delete(async (req, res, next) => {
		try {
			res.status(200).send(await internalRegistry.delete(res.locals.access, Number.parseInt(req.params.id, 10)));
		} catch (err) {
			debug(logger, `${req.method} ${req.path}: ${err}`);
			next(err);
		}
	});

/**
 * The key stored secrets are sealed with — GET /api/comphost/secret-key (where
 * it comes from), POST …/reveal { password } (the key file, to move into .env),
 * DELETE …/file (once .env holds the same key).
 */
router
	.route("/secret-key")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(async (_req, res, next) => {
		try {
			res.status(200).send(await internalSecrets.status(res.locals.access));
		} catch (err) {
			next(err);
		}
	});

router
	.route("/secret-key/reveal")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(async (req, res, next) => {
		try {
			const data = await validator(
				{
					additionalProperties: false,
					required: ["password"],
					properties: { password: { type: "string", minLength: 1, maxLength: 200 } },
				},
				req.body,
			);
			res.setHeader("Cache-Control", "no-store");
			res.status(200).send(await internalSecrets.revealKeyFile(res.locals.access, data.password));
		} catch (err) {
			next(err);
		}
	});

router
	.route("/secret-key/file")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.delete(async (_req, res, next) => {
		try {
			res.status(200).send(await internalSecrets.removeKeyFile(res.locals.access));
		} catch (err) {
			next(err);
		}
	});

/**
 * Backup targets — /api/comphost/backup/targets
 */
router
	.route("/backup/targets")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(async (req, res, next) => {
		try {
			res.status(200).send(await internalBackup.getAllTargets(res.locals.access));
		} catch (err) {
			debug(logger, `${req.method} ${req.path}: ${err}`);
			next(err);
		}
	})
	.post(async (req, res, next) => {
		try {
			const data = await validator(
				{
					additionalProperties: false,
					required: ["name", "type", "config"],
					properties: {
						name: { type: "string", minLength: 1, maxLength: 100 },
						type: { type: "string", enum: ["s3", "ssh"] },
						config: { type: "object" },
						enabled: { type: "boolean" },
						schedule_hours: { type: "integer", minimum: 0 },
					},
				},
				req.body,
			);
			res.status(201).send(await internalBackup.createTarget(res.locals.access, data));
		} catch (err) {
			debug(logger, `${req.method} ${req.path}: ${err}`);
			next(err);
		}
	});

/**
 * POST /api/comphost/backup/targets/:id/test — verify the target really works
 * (SSH: connect + writable path; S3: bucket reachable).
 */
router
	.route("/backup/targets/:id/test")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(async (req, res, next) => {
		try {
			res.status(200).send(await internalBackup.testTarget(res.locals.access, Number.parseInt(req.params.id, 10)));
		} catch (err) {
			debug(logger, `${req.method} ${req.path}: ${err}`);
			next(err);
		}
	});

/** Recovery kit for a target — GET /api/comphost/backup/targets/:id/recovery-kit (download) */
router
	.route("/backup/targets/:id/recovery-kit")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(async (req, res, next) => {
		try {
			const kit = await internalBackup.recoveryKit(res.locals.access, Number.parseInt(req.params.id, 10));
			res.setHeader("Content-Type", "text/plain; charset=utf-8");
			res.setHeader("Content-Disposition", `attachment; filename="${kit.filename}"`);
			res.status(200).send(kit.text);
		} catch (err) {
			debug(logger, `${req.method} ${req.path}: ${err}`);
			next(err);
		}
	});

/** Prune and sample-check a target's repository — POST /api/comphost/backup/targets/:id/check */
router
	.route("/backup/targets/:id/check")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(async (req, res, next) => {
		try {
			res.status(200).send(
				await internalBackup.checkTarget(res.locals.access, Number.parseInt(req.params.id, 10)),
			);
		} catch (err) {
			debug(logger, `${req.method} ${req.path}: ${err}`);
			next(err);
		}
	});

/** POST /api/comphost/backup/targets/:id/forget-host-key — the SSH server's key changed on purpose */
router
	.route("/backup/targets/:id/forget-host-key")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(async (req, res, next) => {
		try {
			res.status(200).send(
				await internalBackup.forgetHostKey(res.locals.access, Number.parseInt(req.params.id, 10)),
			);
		} catch (err) {
			debug(logger, `${req.method} ${req.path}: ${err}`);
			next(err);
		}
	});

router
	.route("/backup/targets/:id")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.put(async (req, res, next) => {
		try {
			const id = Number.parseInt(req.params.id, 10);
			const data = await validator(
				{
					additionalProperties: false,
					properties: {
						name: { type: "string", minLength: 1, maxLength: 100 },
						type: { type: "string" },
						config: { type: "object" },
						enabled: { type: "boolean" },
						schedule_hours: { type: "integer", minimum: 0 },
					},
				},
				req.body,
			);
			res.status(200).send(await internalBackup.updateTarget(res.locals.access, id, data));
		} catch (err) {
			debug(logger, `${req.method} ${req.path}: ${err}`);
			next(err);
		}
	})
	.delete(async (req, res, next) => {
		try {
			const id = Number.parseInt(req.params.id, 10);
			res.status(200).send(await internalBackup.deleteTarget(res.locals.access, id));
		} catch (err) {
			debug(logger, `${req.method} ${req.path}: ${err}`);
			next(err);
		}
	});

/**
 * GET /api/comphost/backup/config — download a config backup zip.
 */
router
	.route("/backup/config")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(async (req, res, next) => {
		try {
			await res.locals.access.can("settings:list");
			const stamp = new Date().toISOString().replace(/[:.]/g, "-");
			res.setHeader("Content-Type", "application/zip");
			res.setHeader("Content-Disposition", `attachment; filename="comphost-config-${stamp}.zip"`);
			await internalBackup.configBackupStream(res);
		} catch (err) {
			debug(logger, `${req.method} ${req.path}: ${err}`);
			next(err);
		}
	});

/**
 * SMTP relay — /api/comphost/smtp. Admin settings: reads need settings:list,
 * changes settings:update.
 */
const smtpHandler = (permission, schema, fn) => async (req, res, next) => {
	try {
		await res.locals.access.can(permission);
		const data = schema ? await validator(schema, req.body) : {};
		res.status(200).send(await fn(data, req));
	} catch (err) {
		debug(logger, `${req.method} ${req.path}: ${err}`);
		next(err);
	}
};
const idOf = (req) => Number.parseInt(req.params.id, 10);

const upstreamSchema = {
	additionalProperties: false,
	required: ["name", "host", "port", "security"],
	properties: {
		name: { type: "string", minLength: 1 },
		host: { type: "string", minLength: 1 },
		port: { type: "integer", minimum: 1, maximum: 65535 },
		security: { type: "string", enum: ["none", "starttls", "tls"] },
		username: { type: "string" },
		password: { type: "string" },
	},
};
const routeSchema = {
	additionalProperties: false,
	required: ["match", "upstream_id"],
	properties: {
		match: { type: "string", minLength: 1 },
		upstream_id: { type: "integer", minimum: 1 },
		rewrite_from: { type: "string" },
		keep_reply_to: { type: "boolean" },
	},
};

router
	.route("/smtp")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.get(smtpHandler("settings:list", null, () => internalSmtpRelay.getConfig()))
	.post(
		smtpHandler(
			"settings:update",
			{
				additionalProperties: false,
				properties: {
					enabled: { type: "boolean" },
					max_size_mb: { type: "integer", minimum: 1, maximum: 100 },
					system_from: { type: "string" },
					allow_other_containers: { type: "boolean" },
				},
			},
			(data) => internalSmtpRelay.setSettings(data),
		),
	);

router
	.route("/smtp/upstreams")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(smtpHandler("settings:update", upstreamSchema, (data) => internalSmtpRelay.saveUpstream(data)));

router
	.route("/smtp/upstreams/:id")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.put(
		smtpHandler("settings:update", upstreamSchema, (data, req) =>
			internalSmtpRelay.saveUpstream({ ...data, id: idOf(req) }),
		),
	)
	.delete(smtpHandler("settings:update", null, (_, req) => internalSmtpRelay.deleteUpstream(idOf(req))));

router
	.route("/smtp/upstreams/:id/test")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(smtpHandler("settings:update", null, (_, req) => internalSmtpRelay.testUpstream(idOf(req))));

router
	.route("/smtp/routes")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(smtpHandler("settings:update", routeSchema, (data) => internalSmtpRelay.saveRoute(data)));

router
	.route("/smtp/routes/:id")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.put(
		smtpHandler("settings:update", routeSchema, (data, req) =>
			internalSmtpRelay.saveRoute({ ...data, id: idOf(req) }),
		),
	)
	.delete(smtpHandler("settings:update", null, (_, req) => internalSmtpRelay.deleteRoute(idOf(req))));

router
	.route("/smtp/test")
	.options((_, res) => res.sendStatus(204))
	.all(jwtdecode())
	.post(
		smtpHandler(
			"settings:update",
			{
				additionalProperties: false,
				required: ["from", "to"],
				properties: { from: { type: "string", minLength: 3 }, to: { type: "string", minLength: 3 } },
			},
			(data) => internalSmtpRelay.sendTest(data),
		),
	);

export default router;

