import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ZipArchive } from "archiver";
import orchestrator from "../lib/compose/orchestrator.js";
import errs from "../lib/error.js";
import restic from "../lib/restic.js";
import { global as logger } from "../logger.js";
import backupTargetModel from "../models/backup_target.js";
import internalAuditLog from "./audit-log.js";
import internalRestore from "./restore.js";
import internalSnapshot from "./snapshot.js";
import internalSyncGuard from "./sync-guard.js";

// Secret keys masked in API responses.
const SECRET_KEYS = ["secret_access_key", "private_key", "password", "restic_password"];
const MASK = "••••••••";
// Repository upkeep (prune + sampled integrity check) at most this often.
const MAINTAIN_EVERY_MS = 7 * 24 * 3600 * 1000;

const maskConfig = (config = {}) => {
	const out = { ...config };
	for (const k of SECRET_KEYS) {
		if (out[k]) out[k] = MASK;
	}
	return out;
};
const maskTarget = (row) => (row ? { ...row, config: maskConfig(row.config) } : row);

/**
 * Spawn a command, capturing stderr; resolve on exit 0, reject otherwise.
 * @param {string} cmd @param {string[]} args @param {Object} [opts]
 */
const runCmd = (cmd, args, opts = {}) =>
	new Promise((resolve, reject) => {
		const child = spawn(cmd, args, { env: { ...process.env, UV_USE_IO_URING: "0" }, ...opts });
		let stderr = "";
		child.stderr?.on("data", (d) => {
			stderr += d.toString();
		});
		child.on("error", reject);
		child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}: ${stderr}`))));
	});

let running = false;

/**
 * Backup targets (where snapshots go), the config backup, and the scheduler.
 * Stack snapshots themselves live in internal/snapshot.js.
 */
const internalBackup = {
	/**
	 * Config backup: a zip of CompHost's own configuration (database, keys,
	 * nginx configs, each stack's compose file and .env), piped to a stream.
	 * @param   {import("stream").Writable} stream
	 * @returns {Promise<void>}
	 */
	configBackupStream: (stream) => {
		return new Promise((resolve, reject) => {
			const archive = new ZipArchive({ zlib: { level: 9 } });
			archive.on("error", reject);
			archive.on("end", resolve);
			archive.pipe(stream);

			for (const f of ["/data/database.sqlite", "/data/keys.json"]) {
				if (fs.existsSync(f)) {
					archive.file(f, { name: `data/${path.basename(f)}` });
				}
			}
			// The key isn't in here, on purpose: whoever has this file alone
			// shouldn't be able to read the passwords in the database.
			archive.append(
				[
					"The passwords and tokens in data/database.sqlite are encrypted with COMPHOST_SECRET_KEY",
					"(or, without it, /data/secret.key). That key isn't in this archive: keep it with it,",
					"or the stored secrets can't be read after restoring.",
					"",
				].join("\n"),
				{ name: "README-secrets.txt" },
			);
			if (fs.existsSync("/data/nginx")) {
				archive.directory("/data/nginx", "data/nginx");
			}
			const stacksDir = orchestrator.getStacksDir();
			if (fs.existsSync(stacksDir)) {
				for (const entry of fs.readdirSync(stacksDir, { withFileTypes: true })) {
					if (!entry.isDirectory()) continue;
					const dir = path.join(stacksDir, entry.name);
					const composeFile = orchestrator.findComposeFile(dir);
					if (composeFile) {
						archive.file(composeFile, { name: `stacks/${entry.name}/${path.basename(composeFile)}` });
					}
					const envFile = path.join(dir, ".env");
					if (fs.existsSync(envFile)) {
						archive.file(envFile, { name: `stacks/${entry.name}/.env` });
					}
				}
			}

			archive.finalize();
		});
	},

	// --- Backup targets -------------------------------------------------------

	/**
	 * Generate an ed25519 keypair for an SSH target. The public half is shown in
	 * the UI so it can be added to the remote host's authorized_keys.
	 * @returns {Promise<{privateKey: string, publicKey: string}>}
	 */
	generateSshKey: async (comment = "comphost-backup", type = "ed25519") => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "comphost-key-"));
		const keyPath = path.join(dir, "id_key");
		const kind = type === "rsa" ? ["-t", "rsa", "-b", "4096"] : ["-t", "ed25519"];
		try {
			await runCmd("ssh-keygen", [...kind, "-N", "", "-C", comment, "-f", keyPath]);
			return {
				privateKey: fs.readFileSync(keyPath, "utf8"),
				publicKey: fs.readFileSync(`${keyPath}.pub`, "utf8").trim(),
			};
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	},

	/**
	 * Verify a target by opening (or creating) its backup repository — which
	 * proves the credentials, the path and write access in one go.
	 * @returns {Promise<{ok: boolean, message: string}>}
	 */
	testTarget: async (access, id) => {
		await access.can("settings:list");
		const target = await internalBackup.getTargetRaw(id);
		if (!target) throw new errs.ItemNotFoundError(id);
		try {
			const created = await restic.init(target);
			return {
				ok: true,
				message: created
					? "Connected, and created the backup repository."
					: "Connected; the backup repository is ready.",
			};
		} catch (err) {
			return { ok: false, message: err.message };
		}
	},

	createTarget: async (access, data) => {
		await access.can("settings:update");
		const config = { ...(data.config || {}) };
		if (data.type === "ssh") Object.assign(config, restic.checkSshConfig(config));
		// SSH target with no key supplied → generate one and surface the public half
		// so the user can install it on the remote host.
		if (data.type === "ssh" && !config.private_key) {
			const { privateKey, publicKey } = await internalBackup.generateSshKey();
			config.private_key = privateKey;
			config.public_key = publicKey;
		}
		// Backups are encrypted with this; it's in the recovery kit.
		config.restic_password = randomBytes(24).toString("base64url");
		const row = await backupTargetModel.query().insertAndFetch({
			name: data.name,
			type: data.type,
			config,
			schedule_cron: "",
			enabled: true,
			schedule_hours: 0,
			owner_user_id: access.token.getUserId(1),
			meta: {},
		});
		await internalAuditLog.add(access, {
			action: "created",
			object_type: "backup-target",
			object_id: row.id,
			meta: { name: row.name, type: row.type },
		});
		return maskTarget(row);
	},

	getAllTargets: async (access) => {
		await access.can("settings:list");
		const rows = await backupTargetModel.query().where("is_deleted", 0).orderBy("name");
		return rows.map(maskTarget);
	},

	/**
	 * Targets for choosing where a stack goes — names only, no settings. Anyone
	 * who may edit a stack's backup policy needs to pick one.
	 */
	targetChoices: async () => {
		const rows = await backupTargetModel.query().where("is_deleted", 0).orderBy("name");
		return rows.map((t) => ({ id: t.id, name: t.name, type: t.type }));
	},

	updateTarget: async (access, id, data) => {
		await internalSyncGuard.assertNotManaged("backup-targets", id);
		await access.can("settings:update");
		const existing = await backupTargetModel.query().where("is_deleted", 0).andWhere("id", id).first();
		if (!existing) throw new errs.ItemNotFoundError(id);
		const patch = {};
		// The type stays what it was: its config (and backups) belong to it.
		for (const k of ["name", "enabled", "schedule_hours"]) if (data[k] !== undefined) patch[k] = data[k];
		if (data.config !== undefined) {
			// Secrets come back masked; keep the stored ones. The repository
			// password never changes: it's what the existing backups are encrypted with.
			const merged = { ...existing.config, ...data.config };
			for (const s of SECRET_KEYS) {
				if (data.config[s] === MASK || data.config[s] === undefined || s === "restic_password") {
					merged[s] = existing.config[s];
				}
			}
			if (existing.type === "ssh") {
				Object.assign(merged, restic.checkSshConfig(merged));
				// Another server: its host key is learnt afresh.
				const before = restic.checkSshConfig(existing.config);
				if (before.host !== merged.host || before.port !== merged.port) {
					await restic.forgetHostKey(existing.config).catch(() => null);
				}
			}
			patch.config = merged;
		}
		await backupTargetModel.query().where("id", id).patch(patch);
		await internalAuditLog.add(access, {
			action: "updated",
			object_type: "backup-target",
			object_id: existing.id,
			meta: { name: patch.name ?? existing.name, type: existing.type },
		});
		return maskTarget(await backupTargetModel.query().findById(id));
	},

	/** The backup server's SSH host key changed on purpose: trust the one it presents next. */
	forgetHostKey: async (access, id) => {
		await access.can("settings:update");
		const target = await internalBackup.getTargetRaw(id);
		if (!target) throw new errs.ItemNotFoundError(id);
		if (target.type !== "ssh") throw new errs.ValidationError("Only SSH targets have a host key");
		const forgotten = await restic.forgetHostKey(target.config);
		await internalAuditLog.add(access, {
			action: "updated",
			object_type: "backup-target",
			object_id: target.id,
			meta: { name: target.name, host_key_forgotten: true },
		});
		return { ok: true, forgotten };
	},

	deleteTarget: async (access, id) => {
		await internalSyncGuard.assertNotManaged("backup-targets", id);
		await access.can("settings:update");
		const row = await backupTargetModel.query().where("is_deleted", 0).andWhere("id", id).first();
		await backupTargetModel.query().where("id", id).patch({ is_deleted: 1 });
		await internalAuditLog.add(access, {
			action: "deleted",
			object_type: "backup-target",
			object_id: id,
			meta: { name: row?.name, type: row?.type },
		});
		return true;
	},

	/** Text file with everything needed to read this target's backups by hand. */
	recoveryKit: async (access, id) => {
		await access.can("settings:update");
		const target = await internalBackup.getTargetRaw(id);
		if (!target) throw new errs.ItemNotFoundError(id);
		await internalAuditLog.add(access, {
			action: "downloaded-recovery-kit",
			object_type: "backup-target",
			object_id: target.id,
			meta: { name: target.name },
		});
		return {
			filename: `comphost-recovery-kit-${target.name.replace(/[^a-zA-Z0-9_-]+/g, "_")}.txt`,
			text: restic.recoveryKit(target),
		};
	},

	/** Prune and sample-check a target's repository now. */
	checkTarget: async (access, id) => {
		await access.can("settings:update");
		const target = await internalBackup.getTargetRaw(id);
		if (!target) throw new errs.ItemNotFoundError(id);
		if (!(await restic.exists(target))) {
			return { ok: false, output: "No backup repository yet — test the target, or run a backup, to create it." };
		}
		const result = await internalSnapshot.maintain(target);
		await backupTargetModel
			.query()
			.where("id", target.id)
			.patch({ meta: { ...(target.meta || {}), last_maintained: Date.now(), last_check_ok: result.ok } });
		return result;
	},

	/** Fetch a target incl. secrets (internal use). */
	getTargetRaw: (id) => backupTargetModel.query().where("is_deleted", 0).andWhere("id", id).first(),

	// --- Scheduling -------------------------------------------------------------

	/** Run every due policy, one at a time, then weekly repository upkeep. */
	runScheduled: async () => {
		if (running) return;
		running = true;
		try {
			for (const policy of await internalSnapshot.duePolicies()) {
				const stack = await internalSnapshot.stackRow(policy.stack_id);
				const target = await internalBackup.getTargetRaw(policy.target_id);
				if (!stack || !target) continue;
				logger.info(`Scheduled backup of ${stack.name} to ${target.name}`);
				try {
					const run = await internalSnapshot.runBackup(stack, target, { policy });
					if (policy.test_restore && run?.run_time) {
						const result = await internalRestore.test(stack, target, run.run_time);
						if (!result.ok) {
							logger.warn(`Test restore of ${stack.name} from ${target.name} failed: ${result.error}`);
							internalSnapshot.reportBackup(stack, target, `Test restore failed: ${result.error}`);
							if (policy.notify)
								await internalSnapshot.notifyFailure(
									stack,
									target,
									`Test restore failed: ${result.error}`,
								);
						}
					}
				} catch (err) {
					logger.error(`Scheduled backup of ${stack.name} to ${target.name} failed: ${err.message}`);
				}
			}
			for (const target of await backupTargetModel.query().where("is_deleted", 0)) {
				if (Date.now() - (target.meta?.last_maintained || 0) < MAINTAIN_EVERY_MS) continue;
				if (!(await restic.exists(target).catch(() => false))) continue;
				try {
					const result = await internalSnapshot.maintain(target);
					await backupTargetModel
						.query()
						.where("id", target.id)
						.patch({
							meta: { ...(target.meta || {}), last_maintained: Date.now(), last_check_ok: result.ok },
						});
					if (!result.ok) logger.warn(`Repository check of ${target.name} reported problems`);
				} catch (err) {
					logger.warn(`Maintenance of ${target.name} failed: ${err.message}`);
				}
			}
		} finally {
			running = false;
		}
	},

	/**
	 * Start the scheduler. Ticks every minute so cron expressions fire close to
	 * their intended time.
	 */
	initTimer: () => {
		setInterval(() => {
			internalBackup.runScheduled().catch((err) => logger.error(`Backup scheduler error: ${err.message}`));
		}, 60 * 1000);
		logger.info("Backup scheduler started (1m tick, per-stack policies)");
	},
};

export default internalBackup;
