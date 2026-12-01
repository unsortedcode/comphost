// Moving and copying stacks between paired instances.
//
// The sending side backs the stack up into a restic repository the receiving
// side keeps for it (routes/peer-repo.js), then asks the receiver to restore
// that run as a new stack (the same engine as "Restore from backup"). A move
// first takes a warm-up run while the stack keeps working, then stops what
// isn't a database, takes the final run with the databases dumped, and leaves
// the original stopped and marked as moved until it's deleted — "Start here
// again" brings it back (and stops the copy on the other side).
//
// The receiver restores in a background job the sender polls: a large stack
// takes longer than an HTTP request should stay open.
import { randomBytes } from "node:crypto";
import Access from "../lib/access.js";
import { clearBusy, isBusy, markBusy } from "../lib/compose/busy.js";
import { composeStackNameRegex } from "../lib/compose/constants.js";
import orchestrator from "../lib/compose/orchestrator.js";
import errs from "../lib/error.js";
import { global as logger } from "../logger.js";
import peerModel from "../models/peer.js";
import proxyHostModel from "../models/proxy_host.js";
import stackModel from "../models/stack.js";
import streamModel from "../models/stream.js";
import userModel from "../models/user.js";
import { repoDirOf } from "../routes/peer-repo.js";
import internalAuditLog from "./audit-log.js";
import internalPeer from "./peer.js";
import internalRestore from "./restore.js";
import internalSnapshot from "./snapshot.js";
import internalStack from "./stack.js";
import internalStackAccess from "./stack-access.js";

const POLL_MS = 2000;
const JOB_TTL_MS = 6 * 3600 * 1000;

/** Receiving side: restores in progress, by id. */
const jobs = new Map();

const composeIn = (dir, ...args) =>
	orchestrator.run(orchestrator.getComposeOptions(dir, orchestrator.getStacksDir(), ...args), { cwd: dir });

/** The repository on the peer this instance writes to, as a restic target. */
const repoTargetFor = async (peer) => {
	let password = peer.meta?.repo_password;
	if (!password) {
		password = randomBytes(24).toString("base64url");
		await peerModel
			.query()
			.patch({ meta: { ...(peer.meta || {}), repo_password: password } })
			.where("id", peer.id);
		peer.meta = { ...(peer.meta || {}), repo_password: password };
	}
	return {
		id: 0,
		name: `${peer.name} (paired)`,
		type: "rest",
		config: {
			url: `${peer.url}/api/peer/repo/`,
			username: String(peer.remote_id),
			password: peer.their_key,
			ca_pem: peer.cert_fingerprint ? await internalPeer.certificatePem(peer) : "",
			restic_password: password,
		},
	};
};

/** What the receiver needs to know to spot clashes before anything moves. */
const describe = async (stack) => {
	const dir = internalStack.pathOf(stack);
	const cfg = await orchestrator.composeConfig(dir);
	if (!cfg) throw new errs.ValidationError(`Couldn't read the compose file of ${stack.name}`);
	const exposures = await internalStack.listExposures(stack.id);
	return {
		domains: exposures.filter((e) => e.type === "proxy").flatMap((e) => e.domains || []),
		stream_ports: exposures.filter((e) => e.type === "stream").map((e) => e.incomingPort),
		published_ports: Object.values(cfg.services || {}).flatMap((s) =>
			(s.ports || []).filter((p) => p.published).map((p) => `${p.published}/${p.protocol || "tcp"}`),
		),
		container_names: Object.values(cfg.services || {})
			.map((s) => s.container_name)
			.filter(Boolean),
		project: cfg.name,
	};
};

const internalStackMove = {
	/** The repository on a peer this instance writes to (moves, copies, standby). */
	repoTargetFor,

	// --- sending side ---------------------------------------------------------

	/** Peers a stack can go to (admin + owner of the stack). */
	targets: async (access, stackId) => {
		await access.can("settings:update");
		await internalStackAccess.require(access, stackId, "owner");
		const rows = await peerModel.query().where("status", "paired").orderBy("name");
		return rows.map((p) => ({ id: p.id, name: p.name, url: p.url }));
	},

	/** Ask the peer whether the stack would fit there under `name`. */
	check: async (access, stackId, peerId, name) => {
		await access.can("settings:update");
		const stack = await internalStackAccess.require(access, stackId, "owner");
		const peer = await internalPeer.getRaw(access, peerId);
		return internalPeer.callOk(
			peer,
			"POST",
			"/api/peer/stacks/check",
			{ name: name || stack.name, ...(await describe(stack)) },
			`${peer.name} couldn't check`,
		);
	},

	/**
	 * Move (stop here, run there) or copy (keep running here) a stack to a peer.
	 * @param {Object}   o  { peerId, mode: "move" | "copy", name, exposures, cloudflare, warmup }
	 */
	transfer: async (access, stackId, o, onProgress) => {
		await access.can("settings:update");
		const stack = await internalStackAccess.require(access, stackId, "owner");
		const peer = await internalPeer.getRaw(access, o.peerId);
		const move = o.mode === "move";
		const name = o.name || stack.name;
		if (!composeStackNameRegex.test(name)) {
			throw new errs.ValidationError(
				"Stack name may only contain lowercase letters, numbers, hyphens and underscores",
			);
		}
		if (stack.meta?.moved_to)
			throw new errs.ValidationError(`${stack.name} was already moved to ${stack.meta.moved_to.peer_name}`);
		if (isBusy(stack.id)) throw new errs.ValidationError(`${stack.name} is busy; try again shortly`);
		const note = (m) => onProgress?.(m);

		note(`Checking ${peer.name} has room for ${name}`);
		const check = await internalPeer.callOk(
			peer,
			"POST",
			"/api/peer/stacks/check",
			{ name, ...(await describe(stack)) },
			`${peer.name} couldn't check`,
		);
		if (check.problems?.length) throw new errs.ValidationError(`${peer.name}: ${check.problems.join("; ")}`);
		for (const w of check.warnings || []) note(`Note: ${w}`);

		const target = await repoTargetFor(peer);
		const sub = (m) => note(`  ${m}`);
		const dir = internalStack.pathOf(stack);
		let stoppedHere = false;
		let run;
		try {
			if (move && o.warmup !== false) {
				note("Warm-up copy while the stack keeps running");
				await internalSnapshot.runBackup(stack, target, { onProgress: sub });
			}
			if (move) {
				// Everything but the databases stops now; they're dumped, then stop too.
				const plan = await internalSnapshot.planFor(stack);
				const apps = plan.services
					.filter((s) => s.running && s.mode !== "dump" && s.mode !== "skip")
					.map((s) => s.name);
				if (apps.length) {
					note(`Stopping ${apps.join(", ")}`);
					await composeIn(dir, "stop", ...apps);
				}
				stoppedHere = true;
				note("Final copy");
				run = await internalSnapshot.runBackup(stack, target, {
					onProgress: sub,
					stopAll: true,
					keepStopped: true,
				});
				note("Stopping the rest of the stack here");
				await composeIn(dir, "stop");
			} else {
				note("Copying the stack");
				run = await internalSnapshot.runBackup(stack, target, { onProgress: sub });
			}

			const owner = await userModel.query().findById(stack.owner_user_id);
			note(`Restoring on ${peer.name} as ${name}`);
			const started = await internalPeer.callOk(
				peer,
				"POST",
				"/api/peer/stacks/receive",
				{
					source_stack: stack.name,
					run_time: run.run_time,
					name,
					exposures: !!o.exposures,
					cloudflare: !!o.cloudflare,
					repo_password: target.config.restic_password,
					owner_email: owner?.email || "",
					mode: move ? "move" : "copy",
				},
				`${peer.name} refused`,
			);
			let seen = 0;
			let job;
			for (;;) {
				await new Promise((r) => setTimeout(r, POLL_MS));
				job = await internalPeer.callOk(
					peer,
					"GET",
					`/api/peer/stacks/jobs/${started.job}`,
					undefined,
					peer.name,
				);
				for (const line of job.log.slice(seen)) note(`  ${line}`);
				seen = job.log.length;
				if (job.status !== "running") break;
			}
			if (job.status !== "ok") throw new errs.ValidationError(`${peer.name}: ${job.error}`);
			for (const w of job.result?.warnings || []) note(`Note: ${w}`);

			if (move) {
				await stackModel
					.query()
					.patch({
						meta: {
							...(stack.meta || {}),
							moved_to: {
								peer_id: peer.id,
								peer_name: peer.name,
								name,
								at: run.run_time,
								remote_id: job.result?.id,
							},
						},
					})
					.where("id", stack.id);
			}
			await internalAuditLog.add(access, {
				action: move ? "moved" : "copied",
				object_type: "stack",
				object_id: stack.id,
				meta: { name: stack.name, to: peer.name, as: name },
			});
			note(move ? `Moved. ${stack.name} stays stopped here until you delete it.` : "Copied.");
			return { ok: true, remote_id: job.result?.id, url: `${peer.url}/stacks/${job.result?.id}` };
		} catch (err) {
			if (stoppedHere) {
				note(`Failed (${err.message}); starting ${stack.name} here again`);
				markBusy(stack.id);
				try {
					await composeIn(dir, "up", "-d");
				} finally {
					clearBusy(stack.id);
				}
			}
			throw err;
		}
	},

	/**
	 * Undo a move: ask the peer to stop its copy, start the stack here again.
	 * The peer's copy stays (stopped) for its admin to delete.
	 */
	startHereAgain: async (access, stackId) => {
		await access.can("settings:update");
		const stack = await internalStackAccess.require(access, stackId, "owner");
		const moved = stack.meta?.moved_to;
		if (!moved) throw new errs.ValidationError(`${stack.name} wasn't moved`);
		let stoppedThere = false;
		const peer = await peerModel.query().findById(moved.peer_id);
		if (peer?.status === "paired") {
			try {
				await internalPeer.callOk(peer, "POST", "/api/peer/stacks/stop", { name: moved.name }, peer.name);
				stoppedThere = true;
			} catch (err) {
				logger.warn(`Couldn't stop ${moved.name} on ${peer.name}: ${err.message}`);
			}
		}
		const { moved_to, ...meta } = stack.meta || {};
		await stackModel.query().patch({ meta }).where("id", stack.id);
		const dir = internalStack.pathOf(stack);
		markBusy(stack.id);
		let res;
		try {
			res = await composeIn(dir, "up", "-d");
		} finally {
			clearBusy(stack.id);
		}
		await internalStack.reattachExposures(stack).catch(() => null);
		await internalAuditLog.add(access, {
			action: "moved-back",
			object_type: "stack",
			object_id: stack.id,
			meta: { name: stack.name, from: moved.peer_name, stopped_there: stoppedThere },
		});
		if (res.exitCode !== 0)
			throw new errs.ValidationError(`Starting ${stack.name}: ${res.stderr.trim().split("\n").pop()}`);
		return { ok: true, stopped_there: stoppedThere };
	},

	// --- receiving side (called by a peer) ------------------------------------

	/** Would a stack called `name` with these domains and ports fit here? */
	receiveCheck: async (_peer, d) => {
		const problems = [];
		const warnings = [];
		const name = String(d.name || "");
		if (!composeStackNameRegex.test(name)) problems.push(`"${name}" isn't a valid stack name`);
		if (await stackModel.query().where("is_deleted", 0).andWhere("name", name).first()) {
			problems.push(`a stack named "${name}" already exists`);
		}
		for (const domain of d.domains || []) {
			const used = await proxyHostModel
				.query()
				.where("is_deleted", 0)
				.whereRaw("domain_names LIKE ?", [`%"${domain}"%`])
				.first();
			if (used) warnings.push(`${domain} is already served here; it won't be published again`);
		}
		for (const port of d.stream_ports || []) {
			if (await streamModel.query().where("is_deleted", 0).andWhere("incoming_port", port).first()) {
				warnings.push(`port ${port} is already forwarded here; it won't be published again`);
			}
		}
		const ps = await orchestrator.run(["ps", "-a", "--format", "{{.Names}}\t{{.Ports}}"]);
		for (const n of d.container_names || []) {
			if (ps.stdout.split("\n").some((l) => l.split("\t")[0] === n))
				problems.push(`a container named ${n} exists`);
		}
		for (const p of d.published_ports || []) {
			const [port, proto] = String(p).split("/");
			if (new RegExp(`:${port}->[0-9]+/${proto}`).test(ps.stdout)) problems.push(`port ${p} is in use`);
		}
		return { problems, warnings };
	},

	/** Start restoring a sent run as a new stack; returns a job to poll. */
	receive: async (peer, d) => {
		const id = randomBytes(8).toString("hex");
		const job = {
			id,
			peer_id: peer.id,
			status: "running",
			log: [],
			error: null,
			result: null,
			started: Date.now(),
		};
		jobs.set(id, job);
		for (const [k, j] of jobs) if (Date.now() - j.started > JOB_TTL_MS) jobs.delete(k);

		const access = new Access(null);
		await access.load(true);
		const owner = d.owner_email
			? await userModel
					.query()
					.where("is_deleted", 0)
					.whereRaw("lower(email) = ?", [String(d.owner_email).toLowerCase()])
					.first()
			: null;
		const target = {
			id: 0,
			name: `${peer.name} (paired)`,
			type: "local",
			config: { path: repoDirOf(peer.id), restic_password: d.repo_password },
		};
		internalRestore
			.asNew(
				access,
				{
					target,
					sourceStack: d.source_stack,
					runTime: d.run_time,
					name: d.name,
					exposures: !!d.exposures,
					cloudflare: !!d.cloudflare,
					ownerUserId: owner?.id || peer.created_by || 1,
					meta: {
						received_from: { peer_id: peer.id, peer_name: peer.name, stack: d.source_stack, mode: d.mode },
					},
				},
				(m) => job.log.push(m),
			)
			.then(async (result) => {
				job.result = result;
				job.status = "ok";
				await internalAuditLog.add(access, {
					user_id: peer.created_by || 1,
					action: d.mode === "move" ? "received-move" : "received-copy",
					object_type: "stack",
					object_id: result.id,
					meta: { name: d.name, from: peer.name, stack: d.source_stack },
				});
			})
			.catch((err) => {
				job.error = err.message;
				job.status = "failed";
				logger.warn(`Receiving ${d.source_stack} from ${peer.name} failed: ${err.message}`);
			});
		return { job: id };
	},

	job: (peer, id) => {
		const job = jobs.get(id);
		if (!job || job.peer_id !== peer.id) throw new errs.ItemNotFoundError(id);
		const { peer_id, started, ...out } = job;
		return out;
	},

	/** The sender moved a stack back: stop the copy it sent here. */
	stopReceived: async (peer, name) => {
		const stack = await stackModel.query().where("is_deleted", 0).andWhere("name", name).first();
		if (!stack || stack.meta?.received_from?.peer_id !== peer.id) throw new errs.ItemNotFoundError(name);
		const dir = internalStack.pathOf(stack);
		markBusy(stack.id);
		try {
			await composeIn(dir, "stop");
		} finally {
			clearBusy(stack.id);
		}
		await stackModel
			.query()
			.patch({ meta: { ...(stack.meta || {}), moved_back: { at: new Date().toISOString() } } })
			.where("id", stack.id);
		return { ok: true };
	},
};

export default internalStackMove;
