// The fleet view: this instance and every paired one on one page.
//
// Each instance answers GET /api/peer/fleet/summary for its peers (and the
// admin UI asks its own instance the same question): host health, stacks with
// their status, problems worth a look. Actions on a peer's stacks go through
// the peer API and run there with internal (admin) access, audited there as
// done by the peer on behalf of the admin who clicked.
//
// "Open" signs the admin in on the other instance with a one-time ticket: the
// peer mints it (60 seconds, single use, kept in memory) for the local admin
// with the same email, else the admin who made the pairing.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import Access from "../lib/access.js";
import orchestrator from "../lib/compose/orchestrator.js";
import errs from "../lib/error.js";
import { report } from "../lib/events.js";
import { FILE_ROUTES } from "../lib/stack-files.js";
import { global as logger } from "../logger.js";
import certificateModel from "../models/certificate.js";
import peerModel from "../models/peer.js";
import userModel from "../models/user.js";
import pjson from "../package.json" with { type: "json" };
import internalAuditLog from "./audit-log.js";
import internalBackup from "./backup.js";
import internalDrift from "./drift.js";
import internalPeer, { cleanPeerName } from "./peer.js";
import internalSnapshot from "./snapshot.js";
import internalStack from "./stack.js";
import internalVolumes from "./volumes.js";

const PEER_TIMEOUT_MS = 8000;
const TICKET_MS = 60 * 1000;
const ACTIONS = ["deploy", "restart", "stop", "down", "update", "check-updates"];

/** hash → { userId, expires } */
const tickets = new Map();

const internalAccess = async () => {
	const access = new Access(null);
	await access.load(true);
	return access;
};

/**
 * The same for a call another server makes here for its admin: what it does is
 * in the audit log as that server's, with the admin's address.
 */
const accessFor = async (peer, email) => {
	const access = await internalAccess();
	const who = typeof email === "string" && /^[^\s<>"]{3,254}$/.test(email) ? email : null;
	access.onBehalfOf = { user_id: peer.created_by || 1, meta: { via: peer.name, for: who } };
	return access;
};

/** What an editor of a stack's files can do, by name: (access, stack id, data) → answer. */
const FILES = {
	compose: async (access, id) => {
		const row = await internalStack.get(access, { id });
		const env = await internalStack.getEnv(access, id);
		return {
			name: row.name,
			compose_file_name: row.compose_file_name,
			content: row.compose_content,
			version: row.compose_version,
			// Also says that this server takes a .env along with the compose file.
			env: { content: env.content, version: env.version },
		};
	},
	"save-compose": async (access, id, data) => {
		const saved = await internalStack.update(access, {
			id,
			compose_content: data.content,
			previous: data.previous,
			env_content: data.env_content,
			env_previous: data.env_previous,
		});
		return { ...(await FILES.compose(access, id)), missing_required: saved.missing_required };
	},
	env: (access, id) => internalStack.getEnv(access, id),
	"preview-env": (access, id, data) => internalStack.previewEnv(access, id, data),
	"save-env": (access, id, data) => internalStack.setEnv(access, id, data),
	"ssh-key": async (access, id, data) => {
		const row = await internalStack.get(access, { id });
		const type = data.type === "rsa" ? "rsa" : "ed25519";
		const key = await internalBackup.generateSshKey(`${row.name}@comphost`, type);
		return { private_key: key.privateKey, public_key: key.publicKey, type };
	},
};

const sha256 = (s) => createHash("sha256").update(String(s)).digest("hex");

/** Extra sections other phases add to the summary (e.g. standby copies). */
const extras = [];

const internalFleet = {
	ACTIONS,

	/** Let another module add to every summary: fn() → object merged in. */
	addSummarySection: (fn) => extras.push(fn),

	/** This host's load, memory, disk and Docker, as the fleet view and the API show them. */
	host: async () => {
		const docker = await orchestrator
			.run(["info", "--format", "json"])
			.then((r) => (r.exitCode === 0 ? JSON.parse(r.stdout) : null))
			.catch(() => null);
		let disk = null;
		try {
			const st = fs.statfsSync("/data");
			disk = { total: st.blocks * st.bsize, free: st.bavail * st.bsize };
		} catch {
			disk = null;
		}
		return {
			load: os.loadavg(),
			cpus: os.cpus().length,
			memory: { total: os.totalmem(), free: os.freemem() },
			uptime: os.uptime(),
			disk,
			docker: docker
				? {
						version: docker.ServerVersion,
						containers: docker.Containers,
						running: docker.ContainersRunning,
						stopped: docker.ContainersStopped,
						root: docker.DockerRootDir,
					}
				: null,
		};
	},

	/** This instance, as the fleet view shows it. */
	summary: async () => {
		const access = await internalAccess();
		const [stacks, backups, host, certs] = await Promise.all([
			internalStack.getAll(access, ["owner"], null),
			internalSnapshot.statusByStack(),
			internalFleet.host(),
			certificateModel.query().where("is_deleted", 0).whereNotNull("expires_on"),
		]);
		const soon = Date.now() + 14 * 24 * 3600 * 1000;
		const expiring = certs
			.filter((c) => new Date(String(c.expires_on).replace(" ", "T")).getTime() < soon)
			.map((c) => ({
				id: c.id,
				name: c.nice_name || (c.domain_names || []).join(", "),
				expires_on: c.expires_on,
				provider: c.provider,
			}));
		const volumes = internalVolumes.cachedTotals();
		const out = {
			name: (await internalPeer.selfName()) || os.hostname(),
			version: pjson.version,
			host,
			stacks: stacks.map((s) => ({
				id: s.id,
				name: s.name,
				status: s.status,
				status_text: s.status_text || null,
				update_count: s.update_count ?? null,
				drift_count: internalDrift.openCount(s.id),
				backup_status: backups[s.id] || null,
				moved_to: s.meta?.moved_to || null,
				owner: s.owner?.email || null,
			})),
			certificates_expiring: expiring,
			volumes,
		};
		for (const fn of extras) {
			try {
				Object.assign(out, await fn());
			} catch (err) {
				logger.warn(`Fleet summary section failed: ${err.message}`);
			}
		}
		return out;
	},

	/** Run an action on one of this instance's stacks, for a peer (or locally). */
	stackAction: async ({ id, action, by, email }) => {
		if (!ACTIONS.includes(action)) throw new errs.ValidationError(`Unknown action ${action}`);
		const access = await internalAccess();
		const lines = [];
		const onData = (d) => {
			lines.push(...String(d).split("\n"));
			if (lines.length > 400) lines.splice(0, lines.length - 400);
		};
		let result;
		if (action === "check-updates") result = await internalStack.checkUpdates(access, id);
		else if (action === "deploy") result = await internalStack.deploy(access, { id }, onData);
		else if (action === "restart") result = await internalStack.restart(access, { id }, onData);
		else if (action === "stop") result = await internalStack.stop(access, { id }, onData);
		else if (action === "down") result = await internalStack.down(access, { id }, onData);
		else result = await internalStack.updateStack(access, { id }, onData);
		const stack = await internalStack.get(access, { id }).catch(() => null);
		await internalAuditLog.add(access, {
			user_id: by?.created_by || 1,
			action: `fleet-${action}`,
			object_type: "stack",
			object_id: id,
			meta: { name: stack?.name, via: by?.name || "fleet", for: email || null },
		});
		return {
			ok: result?.exitCode === undefined || result.exitCode === 0,
			exit_code: result?.exitCode ?? null,
			output: lines.join("\n").trim().split("\n").slice(-200).join("\n"),
			update_count: result?.update_count ?? result?.updateCount ?? null,
		};
	},

	/** The last lines of a stack's logs. */
	stackLogs: async (id, tail = 200) => {
		const access = await internalAccess();
		const stack = await internalStack.get(access, { id });
		if (!stack?.id) throw new errs.ItemNotFoundError(id);
		const dir = internalStack.pathOf(stack);
		const n = Math.min(Math.max(Number(tail) || 200, 10), 2000);
		const r = await orchestrator.run(
			orchestrator.getComposeOptions(dir, orchestrator.getStacksDir(), "logs", "--no-color", "--tail", String(n)),
			{ cwd: dir },
		);
		return { name: stack.name, logs: `${r.stdout}${r.stderr}`.trim() };
	},

	/** Read or change a stack's compose file or .env here, for a paired server's admin. */
	peerFile: async (peer, op, id, { email, ...data } = {}) => FILES[op](await accessFor(peer, email), id, data),

	/** A one-time sign-in for the admin with `email` here (else who paired). */
	createTicket: async (peer, email) => {
		const admins = await userModel.query().where("is_deleted", 0).andWhere("is_disabled", 0);
		const isAdmin = (u) => (u.roles || []).includes("admin");
		const user =
			admins.find((u) => isAdmin(u) && u.email.toLowerCase() === String(email || "").toLowerCase()) ||
			admins.find((u) => isAdmin(u) && u.id === peer.created_by) ||
			admins.find(isAdmin);
		if (!user) throw new errs.ValidationError("There is no admin here to sign in as");
		for (const [k, t] of tickets) if (t.expires < Date.now()) tickets.delete(k);
		const ticket = randomBytes(32).toString("base64url");
		tickets.set(sha256(ticket), { userId: user.id, expires: Date.now() + TICKET_MS, peer: peer.name, email });
		return { ticket, as: user.email };
	},

	/** Redeem a ticket (once): the user to sign in, or null. */
	redeemTicket: async (ticket) => {
		const key = sha256(ticket || "");
		const t = tickets.get(key);
		tickets.delete(key);
		if (!t || t.expires < Date.now()) return null;
		const user = await userModel.query().findById(t.userId);
		if (!user || user.is_deleted || user.is_disabled) return null;
		await internalAuditLog.add(await internalAccess(), {
			user_id: user.id,
			action: "signed-in-from-fleet",
			object_type: "user",
			object_id: user.id,
			meta: { name: user.email, via: t.peer, for: t.email || null },
		});
		report("login.succeeded", {
			message: `${user.email} signed in from the fleet view of ${t.peer}`,
			data: { account: user.email, ip: null, method: "fleet" },
		});
		return user;
	},

	// --- admin side: the whole fleet ------------------------------------------

	/** This instance and every paired one, each with its summary or its error. */
	all: async (access) => {
		await access.can("settings:update");
		const peers = await peerModel.query().where("status", "paired").orderBy("name");
		const self = await internalFleet.selfRow();
		return [self, ...(await Promise.all(peers.map(internalFleet.peerRow)))];
	},

	/** One of them (peer 0 is this one), to show what an action there changed. */
	one: async (access, peerId) => {
		await access.can("settings:update");
		if (!peerId) return internalFleet.selfRow();
		return internalFleet.peerRow(await internalPeer.getRaw(access, peerId));
	},

	selfRow: async () => ({ peer_id: 0, url: null, self: true, ok: true, ...(await internalFleet.summary()) }),

	peerRow: async (p) => {
		// What this server may do there, asked fresh alongside the summary
		// (hello needs no permission), so the page offers only what will
		// work. A server from before 0.24 doesn't say: null, all offered.
		const opts = { timeoutMs: PEER_TIMEOUT_MS };
		const [hello, summary] = await Promise.all([
			internalPeer.callOk(p, "GET", "/api/peer/hello", undefined, p.name, opts).catch(() => null),
			internalPeer.callOk(p, "GET", "/api/peer/fleet/summary", undefined, p.name, opts).then(
				(s) => ({ s }),
				(err) => ({ err }),
			),
		]);
		const fresh = Array.isArray(hello?.scopes) ? hello.scopes : null;
		if (fresh && JSON.stringify(fresh) !== JSON.stringify(p.meta?.granted ?? null)) {
			await peerModel
				.query()
				.patch({ meta: { ...(p.meta || {}), granted: fresh } })
				.where("id", p.id)
				.catch(() => null);
		}
		const granted = fresh ?? p.meta?.granted ?? null;
		// The name its admin gave it there, as a connection test takes it: a
		// server named after pairing would otherwise keep showing its address.
		const name = hello?.name ? cleanPeerName(hello.name) : p.name;
		if (name !== p.name) {
			await peerModel
				.query()
				.patch({ name })
				.where("id", p.id)
				.catch(() => null);
		}
		const base = { peer_id: p.id, url: p.url, role: p.role || "independent", granted, name };
		if (summary.err) {
			const error =
				granted && !granted.includes("fleet.view")
					? `${name} doesn't share its status with this server`
					: summary.err.message;
			return { ...base, ok: false, error };
		}
		const s = summary.s;
		// Our own fields last: a peer's summary can't pass itself off as
		// this server (peer_id 0, self) or as another peer.
		return { ...(s && typeof s === "object" ? s : {}), ...base, ok: true, self: false };
	},

	/** An action on a stack here (peer 0) or on a peer. */
	action: async (access, peerId, stackId, action) => {
		await access.can("settings:update");
		const email = (await userModel.query().findById(access.token.getUserId(0)))?.email || null;
		if (!peerId) return internalFleet.stackAction({ id: stackId, action, by: null, email });
		const peer = await internalPeer.getRaw(access, peerId);
		return internalPeer.callOk(peer, "POST", `/api/peer/fleet/stacks/${stackId}/${action}`, { email }, peer.name, {
			timeoutMs: 15 * 60 * 1000,
		});
	},

	logs: async (access, peerId, stackId, tail) => {
		await access.can("settings:update");
		if (!peerId) return internalFleet.stackLogs(stackId, tail);
		const peer = await internalPeer.getRaw(access, peerId);
		return internalPeer.callOk(
			peer,
			"GET",
			`/api/peer/fleet/stacks/${stackId}/logs?tail=${Number(tail) || 200}`,
			undefined,
			peer.name,
		);
	},

	/**
	 * Read or change a stack's compose file or .env, here (peer 0) or on a
	 * peer. It checks what's saved like its own (version, compose validation),
	 * and needs its admin's go-ahead: "fleet.edit".
	 */
	file: async (access, peerId, stackId, op, data = {}) => {
		await access.can("settings:update");
		if (!peerId) return FILES[op](access, stackId, data);
		const peer = await internalPeer.getRaw(access, peerId);
		const { method, path, body } = FILE_ROUTES.find((r) => r.op === op);
		const email = (await userModel.query().findById(access.token.getUserId(0)))?.email || null;
		const answer = await internalPeer.callOk(
			peer,
			method.toUpperCase(),
			`/api/peer/fleet/stacks/${stackId}/${path}`,
			body ? { ...data, email } : undefined,
			peer.name,
			{ timeoutMs: 60 * 1000 },
		);
		if (method === "put") {
			await internalAuditLog.add(access, {
				action: op === "save-env" ? "edited-peer-env" : "edited-peer-compose",
				object_type: "peer",
				object_id: peer.id,
				meta: {
					name: peer.name,
					stack: answer.name,
					stack_id: stackId,
					...(data.env_content === undefined ? {} : { env: true }),
				},
			});
		}
		return { ...answer, server: peer.name };
	},

	/** A sign-in link for a peer's admin page. */
	open: async (access, peerId, path = "/") => {
		await access.can("settings:update");
		const peer = await internalPeer.getRaw(access, peerId);
		const email = (await userModel.query().findById(access.token.getUserId(0)))?.email || null;
		const r = await internalPeer.callOk(peer, "POST", "/api/peer/fleet/login-ticket", { email }, peer.name);
		await internalAuditLog.add(access, {
			action: "opened-peer",
			object_type: "peer",
			object_id: peer.id,
			meta: { name: peer.name, as: r.as },
		});
		const to = String(path || "/").startsWith("/") ? path : "/";
		return {
			url: `${peer.url}/api/tokens/ticket?t=${encodeURIComponent(r.ticket)}&to=${encodeURIComponent(to)}`,
			as: r.as,
		};
	},
};

export default internalFleet;
