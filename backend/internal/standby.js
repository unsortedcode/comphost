// Warm standby: a paired server keeps an up-to-date copy of a stack, ready to
// take over by hand.
//
// The primary sends a run of the stack to the standby's transfer repository
// every few minutes (the same deduplicated repository a move uses, so only
// changes travel) and tells the standby about it; the standby records it and
// pulls the images ahead of time. The standby watches the primary: when it
// can't be reached, or the stack isn't running there, for a few minutes, the
// admins get an email (and a reminder every few hours), and the copy can be
// started with one confirmed click — failover is never automatic, so a broken
// link between the two servers can't start a second live copy. Once failed
// over, the primary stops its own copy as soon as it hears about it.
import Access from "../lib/access.js";
import { composeStackNameRegex } from "../lib/compose/constants.js";
import orchestrator from "../lib/compose/orchestrator.js";
import errs from "../lib/error.js";
import { global as logger } from "../logger.js";
import peerModel from "../models/peer.js";
import stackModel from "../models/stack.js";
import standbyModel from "../models/stack_standby.js";
import standbyCopyModel from "../models/standby_copy.js";
import userModel from "../models/user.js";
import { repoDirOf } from "../routes/peer-repo.js";
import internalAuditLog from "./audit-log.js";
import internalFleet from "./fleet.js";
import internalPeer, { hasScope } from "./peer.js";
import internalRestore from "./restore.js";
import internalSettingsSync from "./settings-sync.js";
import internalSnapshot from "./snapshot.js";
import internalStack from "./stack.js";
import internalStackAccess from "./stack-access.js";
import internalStackMove from "./stack-move.js";

/** Minutes the primary may be unreachable (or the stack down) before mail. */
const GRACE_MINUTES = Number(process.env.COMPHOST_STANDBY_GRACE_MINUTES) || 5;
const REMIND_MS = 6 * 3600 * 1000;
const TICK_MS = 60 * 1000;

let timer = null;
let monitoring = false;
/** Peers a standby refresh is running for right now. */
const refreshing = new Set();
/** Primary-side syncs in progress, by standby id. */
const syncing = new Set();

const stamp = (d = new Date()) => {
	const p = (n) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};
const timeOf = (s) => (s ? new Date(String(s).replace(" ", "T")).getTime() : 0);

const internalAccess = async () => {
	const access = new Access(null);
	await access.load(true);
	return access;
};

const composeIn = (dir, ...args) =>
	orchestrator.run(orchestrator.getComposeOptions(dir, orchestrator.getStacksDir(), ...args), { cwd: dir });

/** Images a run's stack uses, from its compose file as it is here. */
const imagesOf = async (stack) => {
	const cfg = await orchestrator.composeConfig(internalStack.pathOf(stack)).catch(() => null);
	return [
		...new Set(
			Object.values(cfg?.services || {})
				.map((s) => s.image)
				.filter(Boolean),
		),
	];
};

const pullImages = async (images) => {
	for (const image of images || []) {
		const have = await orchestrator.run(["image", "inspect", image]);
		if (have.exitCode === 0) continue;
		const r = await orchestrator.run(["pull", image]);
		if (r.exitCode !== 0)
			logger.warn(`Standby: couldn't pull ${image}: ${(r.stderr || "").trim().split("\n").pop()}`);
	}
};

const internalStandby = {
	// --- primary side -------------------------------------------------------------

	/** The standby set up for a stack (owner of the stack, admin). */
	get: async (access, stackId) => {
		await access.can("settings:update");
		await internalStackAccess.require(access, stackId, "owner");
		const row = await standbyModel.query().where("stack_id", stackId).first();
		const peer = row ? await peerModel.query().findById(row.peer_id) : null;
		return row ? { ...row, peer_name: peer?.name || null } : null;
	},

	save: async (access, stackId, data) => {
		await access.can("settings:update");
		const stack = await internalStackAccess.require(access, stackId, "owner");
		const peer = await internalPeer.getRaw(access, data.peer_id);
		const values = {
			peer_id: peer.id,
			interval_minutes: Math.min(Math.max(Number(data.interval_minutes) || 15, 1), 24 * 60),
			enabled: data.enabled === false ? 0 : 1,
			exposures: data.exposures === false ? 0 : 1,
			cloudflare: data.cloudflare ? 1 : 0,
		};
		const existing = await standbyModel.query().where("stack_id", stack.id).first();
		const row = existing
			? await standbyModel.query().patchAndFetchById(existing.id, values)
			: await standbyModel.query().insertAndFetch({ stack_id: stack.id, ...values, last_status: "" });
		await internalAuditLog.add(access, {
			action: existing ? "standby-updated" : "standby-created",
			object_type: "stack",
			object_id: stack.id,
			meta: { name: stack.name, peer: peer.name, every: values.interval_minutes },
		});
		return row;
	},

	remove: async (access, stackId) => {
		await access.can("settings:update");
		const stack = await internalStackAccess.require(access, stackId, "owner");
		const row = await standbyModel.query().where("stack_id", stack.id).first();
		if (!row) return { ok: true };
		await standbyModel.query().deleteById(row.id);
		const peer = await peerModel.query().findById(row.peer_id);
		if (peer?.status === "paired") {
			await internalPeer
				.call(peer, "POST", "/api/peer/standby/forget", { source_stack: stack.name })
				.catch(() => null);
		}
		await internalAuditLog.add(access, {
			action: "standby-removed",
			object_type: "stack",
			object_id: stack.id,
			meta: { name: stack.name, peer: peer?.name },
		});
		return { ok: true };
	},

	/** Send a fresh run to the standby now (or when due). */
	sync: async (row, onProgress) => {
		if (syncing.has(row.id)) throw new errs.ValidationError("A refresh of this standby is already running");
		syncing.add(row.id);
		try {
			const stack = await stackModel.query().where("is_deleted", 0).andWhere("id", row.stack_id).first();
			const peer = await peerModel.query().findById(row.peer_id);
			if (!stack || !peer || peer.status !== "paired")
				throw new errs.ValidationError("The stack or the paired server is gone");
			if (stack.meta?.failed_over_to)
				throw new errs.ValidationError(`${stack.name} failed over to ${stack.meta.failed_over_to.peer_name}`);
			const target = await internalStackMove.repoTargetFor(peer);
			const run = await internalSnapshot.runBackup(stack, target, { onProgress });
			const owner = await userModel.query().findById(stack.owner_user_id);
			const answer = await internalPeer.callOk(
				peer,
				"POST",
				"/api/peer/standby/update",
				{
					source_stack: stack.name,
					run_time: run.run_time,
					repo_password: target.config.restic_password,
					interval_minutes: row.interval_minutes,
					exposures: !!row.exposures,
					cloudflare: !!row.cloudflare,
					images: await imagesOf(stack),
					owner_email: owner?.email || "",
				},
				`${peer.name} refused`,
			);
			if (answer.failed_over) {
				await internalStandby.stopAfterFailover(stack, peer);
				throw new errs.ValidationError(`${peer.name} has taken over ${stack.name}; it was stopped here`);
			}
			await standbyModel
				.query()
				.patchAndFetchById(row.id, { last_sync: stamp(), last_status: "ok", error: null });
			return { ok: true, run_time: run.run_time, bytes_added: run.bytes_added };
		} catch (err) {
			await standbyModel
				.query()
				.patchAndFetchById(row.id, { last_sync: stamp(), last_status: "failed", error: err.message })
				.catch(() => null);
			throw err;
		} finally {
			syncing.delete(row.id);
		}
	},

	syncNow: async (access, stackId, onProgress) => {
		await access.can("settings:update");
		const stack = await internalStackAccess.require(access, stackId, "owner");
		const row = await standbyModel.query().where("stack_id", stack.id).first();
		if (!row) throw new errs.ValidationError(`${stack.name} has no standby`);
		return internalStandby.sync(row, onProgress);
	},

	/** The standby took over: stop the stack here and say so on it. */
	stopAfterFailover: async (stack, peer) => {
		if (stack.meta?.failed_over_to) return;
		const dir = internalStack.pathOf(stack);
		await composeIn(dir, "stop").catch(() => null);
		await stackModel
			.query()
			.patch({
				meta: {
					...(stack.meta || {}),
					failed_over_to: { peer_id: peer.id, peer_name: peer.name, at: stamp() },
				},
			})
			.where("id", stack.id);
		await standbyModel.query().patch({ enabled: 0 }).where("stack_id", stack.id);
		await internalAuditLog.add(await internalAccess(), {
			user_id: peer.created_by || 1,
			action: "failed-over",
			object_type: "stack",
			object_id: stack.id,
			meta: { name: stack.name, to: peer.name },
		});
		await internalSettingsSync.notifyAdmins(
			`${stack.name} now runs on ${peer.name}`,
			`${peer.name} has taken over ${stack.name} (failover). It was stopped on this server so only one copy runs.\n\nTo bring it back here, move it back from ${peer.name}.`,
		);
	},

	// --- standby side -------------------------------------------------------------

	/** The primary sent a fresh run. */
	receiveUpdate: async (peer, d) => {
		let copy = await standbyCopyModel
			.query()
			.where("peer_id", peer.id)
			.andWhere("source_stack", d.source_stack)
			.first();
		if (copy?.state === "failed_over") return { failed_over: true };
		const options = {
			repo_password: d.repo_password,
			interval_minutes: Number(d.interval_minutes) || 15,
			exposures: !!d.exposures,
			cloudflare: !!d.cloudflare,
			owner_email: d.owner_email || "",
			images: d.images || [],
		};
		if (copy) {
			copy = await standbyCopyModel.query().patchAndFetchById(copy.id, {
				last_run_time: d.run_time,
				last_update: stamp(),
				primary_last_ok: stamp(),
				options,
			});
		} else {
			copy = await standbyCopyModel.query().insertAndFetch({
				peer_id: peer.id,
				source_stack: d.source_stack,
				name: d.source_stack,
				last_run_time: d.run_time,
				last_update: stamp(),
				primary_last_ok: stamp(),
				state: "watching",
				options,
				meta: {},
			});
			logger.info(`Now keeping a standby of ${d.source_stack} for ${peer.name}`);
		}
		pullImages(options.images).catch(() => null);
		return { ok: true };
	},

	/** The primary stopped keeping a standby here. */
	forget: async (peer, sourceStack) => {
		if (!composeStackNameRegex.test(sourceStack)) throw new errs.ValidationError("Not a stack name");
		await standbyCopyModel.query().delete().where("peer_id", peer.id).andWhere("source_stack", sourceStack);
		return { ok: true };
	},

	/** Copies kept here (admin). */
	copies: async (access) => {
		await access.can("settings:update");
		return internalStandby.copyList();
	},

	copyList: async () => {
		const rows = await standbyCopyModel.query().orderBy("source_stack");
		const peers = await peerModel.query();
		return rows.map(({ options, ...r }) => ({
			...r,
			peer_name: peers.find((p) => p.id === r.peer_id)?.name || null,
			interval_minutes: options?.interval_minutes || null,
			exposures: !!options?.exposures,
			cloudflare: !!options?.cloudflare,
		}));
	},

	/** Look at every copy's primary; mail when one goes down, stays down or comes back. */
	monitor: async () => {
		const copies = await standbyCopyModel.query().whereIn("state", ["watching", "alerted"]);
		const now = Date.now();
		// Each copy on its own: one primary that's slow to answer doesn't hold up
		// noticing that another one is down.
		const checkCopy = async (c) => {
			const peer = await peerModel.query().findById(c.peer_id);
			if (!peer || peer.status !== "paired") return;
			let healthy = false;
			let why = "";
			try {
				const s = await internalPeer.callOk(
					peer,
					"GET",
					`/api/peer/standby/status?stack=${encodeURIComponent(c.source_stack)}`,
					undefined,
					peer.name,
					{ timeoutMs: 15 * 1000 },
				);
				healthy = !!s.running;
				if (!healthy)
					why = s.exists
						? `${c.source_stack} isn't running on ${peer.name}`
						: `${c.source_stack} is gone from ${peer.name}`;
			} catch (err) {
				why = `${peer.name} can't be reached (${err.message})`;
			}
			const meta = { ...(c.meta || {}) };
			if (healthy) {
				const patch = { primary_last_ok: stamp() };
				if (c.state === "alerted") {
					patch.state = "watching";
					meta.alerted_at = null;
					patch.meta = meta;
					await internalSettingsSync.notifyAdmins(
						`${c.source_stack} is back on ${peer.name}`,
						`${c.source_stack} runs on ${peer.name} again. The standby copy here stays ready.`,
					);
				}
				// A standby nobody refreshes is no standby.
				const staleAfter = ((c.options?.interval_minutes || 15) * 3 + 5) * 60 * 1000;
				if (timeOf(c.last_update) && now - timeOf(c.last_update) > staleAfter && !meta.stale_alerted) {
					meta.stale_alerted = true;
					patch.meta = meta;
					await internalSettingsSync.notifyAdmins(
						`Standby of ${c.source_stack} is out of date`,
						`${peer.name} hasn't refreshed the standby copy of ${c.source_stack} since ${c.last_update}. Failing over now would lose what changed since then.`,
					);
				} else if (meta.stale_alerted && timeOf(c.last_update) && now - timeOf(c.last_update) <= staleAfter) {
					meta.stale_alerted = false;
					patch.meta = meta;
				}
				await standbyCopyModel.query().patch(patch).where("id", c.id);
				return;
			}
			const downFor = now - (timeOf(c.primary_last_ok) || timeOf(c.created_on));
			if (downFor < GRACE_MINUTES * 60 * 1000) return;
			const remind = c.state === "alerted" && now - (meta.alerted_at || 0) > REMIND_MS;
			if (c.state === "watching" || remind) {
				meta.alerted_at = now;
				await standbyCopyModel.query().patch({ state: "alerted", meta }).where("id", c.id);
				await internalSettingsSync.notifyAdmins(
					`${c.source_stack}: ${peer.name} needs attention`,
					`${why} — for ${Math.round(downFor / 60000)} minutes.\n\nThis server keeps a standby copy of ${c.source_stack}, last refreshed ${c.last_update} (run ${c.last_run_time}). To start it here, open the Fleet page on this server and choose Fail over. Changes made on ${peer.name} since that refresh aren't in the copy.\n\nNothing is started automatically.`,
				);
				logger.warn(`Standby alert: ${why}`);
			}
		};
		await Promise.allSettled(
			copies.map((c) =>
				checkCopy(c).catch((err) => logger.warn(`Standby check of ${c.source_stack}: ${err.message}`)),
			),
		);
	},

	/**
	 * Start the copy here (admin, confirmed in the UI). `name` defaults to the
	 * stack's own name.
	 */
	failover: async (access, copyId, name, onProgress) => {
		await access.can("settings:update");
		const copy = await standbyCopyModel.query().findById(copyId);
		if (!copy) throw new errs.ItemNotFoundError(copyId);
		if (copy.state === "failed_over") throw new errs.ValidationError(`${copy.source_stack} already failed over`);
		const peer = await peerModel.query().findById(copy.peer_id);
		const owner = copy.options?.owner_email
			? await userModel
					.query()
					.where("is_deleted", 0)
					.whereRaw("lower(email) = ?", [copy.options.owner_email.toLowerCase()])
					.first()
			: null;
		const target = {
			id: 0,
			name: `${peer?.name || "primary"} (standby)`,
			type: "local",
			config: { path: repoDirOf(copy.peer_id), restic_password: copy.options?.repo_password },
		};
		const result = await internalRestore.asNew(
			access,
			{
				target,
				sourceStack: copy.source_stack,
				runTime: copy.last_run_time,
				name: name || copy.name,
				exposures: !!copy.options?.exposures,
				cloudflare: !!copy.options?.cloudflare,
				ownerUserId: owner?.id,
				meta: { failed_over_from: { peer_id: copy.peer_id, peer_name: peer?.name, stack: copy.source_stack } },
			},
			onProgress,
		);
		await standbyCopyModel
			.query()
			.patch({
				state: "failed_over",
				meta: { ...(copy.meta || {}), failed_over_at: stamp(), stack_id: result.id },
			})
			.where("id", copy.id);
		await internalAuditLog.add(access, {
			action: "took-over",
			object_type: "stack",
			object_id: result.id,
			meta: { name: name || copy.name, from: peer?.name, run: copy.last_run_time },
		});
		// Tell the primary now if it can hear us; otherwise its next refresh learns it.
		let told = false;
		if (peer?.status === "paired") {
			try {
				await internalPeer.callOk(
					peer,
					"POST",
					"/api/peer/standby/failed-over",
					{ source_stack: copy.source_stack },
					peer.name,
					{
						timeoutMs: 15 * 1000,
					},
				);
				told = true;
			} catch {
				told = false;
			}
		}
		onProgress?.(
			told
				? `${peer.name} was told and stopped its copy`
				: `${peer?.name || "The primary"} couldn't be told; it stops its copy when it next checks in`,
		);
		await internalSettingsSync.notifyAdmins(
			`${copy.source_stack} failed over to this server`,
			`${copy.source_stack} was started here from the standby copy (run ${copy.last_run_time}).${told ? "" : ` ${peer?.name || "The primary"} couldn't be reached; it stops its own copy when it's back.`}`,
		);
		return { ...result, told };
	},

	removeCopy: async (access, copyId) => {
		await access.can("settings:update");
		await standbyCopyModel.query().deleteById(copyId);
		return { ok: true };
	},

	// --- called by the standby, on the primary ------------------------------------

	/** Is the stack running here? */
	status: async (name, peer) => {
		// Only for a server this one keeps a standby on, or that may see its stacks.
		if (peer && !hasScope(peer, "fleet.view")) {
			const keeps = await standbyModel.query().where("peer_id", peer.id).first();
			if (!keeps) throw new errs.ValidationError("This server keeps no standby there");
		}
		const stack = await stackModel.query().where("is_deleted", 0).andWhere("name", name).first();
		if (!stack) return { exists: false, running: false };
		const containers = (await internalStack.liveContainers()).filter((c) => c.stack_id === stack.id);
		return {
			exists: true,
			running: containers.some((c) => c.state === "running") && !stack.meta?.failed_over_to,
		};
	},

	failedOver: async (peer, name) => {
		if (!composeStackNameRegex.test(name)) throw new errs.ValidationError("Not a stack name");
		const stack = await stackModel.query().where("is_deleted", 0).andWhere("name", name).first();
		if (!stack) throw new errs.ItemNotFoundError(name);
		// Only the server this stack keeps its standby on can say it took over;
		// any other paired server could otherwise stop our stacks.
		const standby = await standbyModel.query().where("stack_id", stack.id).andWhere("peer_id", peer.id).first();
		if (!standby) throw new errs.ValidationError(`${name} keeps no standby on ${peer.name}`);
		await internalStandby.stopAfterFailover(stack, peer);
		return { ok: true };
	},

	// --- timer --------------------------------------------------------------------

	tick: async () => {
		// Watching primaries never waits behind a refresh: a big backup to a slow
		// server can take longer than the grace period.
		if (!monitoring) {
			monitoring = true;
			internalStandby
				.monitor()
				.catch((err) => logger.warn(`Standby monitor: ${err.message}`))
				.finally(() => {
					monitoring = false;
				});
		}
		// Refreshes: one at a time per peer, peers side by side.
		const due = (await standbyModel.query().where("enabled", 1)).filter(
			(row) => Date.now() - timeOf(row.last_sync) >= row.interval_minutes * 60 * 1000,
		);
		const byPeer = new Map();
		for (const row of due) byPeer.set(row.peer_id, [...(byPeer.get(row.peer_id) || []), row]);
		for (const [peerId, rows] of byPeer) {
			if (refreshing.has(peerId)) continue;
			refreshing.add(peerId);
			(async () => {
				for (const row of rows) {
					await internalStandby
						.sync(row)
						.catch((err) => logger.warn(`Standby refresh failed: ${err.message}`));
				}
			})().finally(() => refreshing.delete(peerId));
		}
	},

	initTimer: () => {
		if (timer) return;
		timer = setInterval(() => {
			internalStandby.tick().catch((err) => logger.error(`Standby: ${err.message}`));
		}, TICK_MS);
		logger.info("Standby started (refreshes copies elsewhere, watches primaries of copies here)");
	},
};

// The fleet view shows the copies kept here.
internalFleet.addSummarySection(async () => ({ standby: { copies: await internalStandby.copyList() } }));

export default internalStandby;
