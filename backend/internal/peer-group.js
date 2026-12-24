// Groups of paired servers. One server (the master) introduces its members to
// each other, so every member is paired with every other one directly, and
// sets what members may do on each other. Members stay paired, and keep seeing
// and running each other, when the master is gone.
//
// Consent: a member is only managed this way after its own admin gave the
// master the "group" scope; it can take that back any time, keeping the
// pairings it has.
import errs from "../lib/error.js";
import { global as logger } from "../logger.js";
import peerModel from "../models/peer.js";
import internalAuditLog from "./audit-log.js";
import internalComphostSetting from "./comphost-setting.js";
import internalPeer, { cleanScopes, normaliseUrl, PERSONAL_SCOPES } from "./peer.js";

const SETTING_KEY = "peer_group";
/** What members may do on each other unless the master says otherwise. */
const DEFAULT_MEMBER_SCOPES = ["fleet.view", "fleet.manage", "login"];

const settingsOf = async () => {
	const s = (await internalComphostSetting.getRaw(SETTING_KEY)) || {};
	return { member_scopes: Array.isArray(s.member_scopes) ? cleanScopes(s.member_scopes) : DEFAULT_MEMBER_SCOPES };
};

const internalPeerGroup = {
	// --- on the master ------------------------------------------------------------

	/** The group as this server (its master) has it. */
	get: async (access) => {
		await access.can("settings:list");
		const members = await peerModel.query().where("status", "paired").andWhere("group_member", 1).orderBy("name");
		return {
			...(await settingsOf()),
			members: members.map((m) => ({ id: m.id, name: m.name, url: m.url })),
		};
	},

	/** What members may do on each other (applied with connect). */
	setMemberScopes: async (access, scopes) => {
		await access.can("settings:update");
		const next = cleanScopes(scopes).filter((s) => !PERSONAL_SCOPES.includes(s));
		await internalComphostSetting.setRaw(SETTING_KEY, { member_scopes: next });
		return settingsOf();
	},

	/** Add a paired server to the group, or take it out. Adding needs its "group" consent. */
	setMember: async (access, peerId, member) => {
		await access.can("settings:update");
		const peer = await internalPeer.getRaw(access, peerId);
		if (member) {
			// Ask now rather than trust an old answer.
			await internalPeer.test(access, peer.id).catch(() => null);
			const fresh = await peerModel.query().findById(peer.id);
			if (!(fresh.meta?.granted || []).includes("group")) {
				throw new errs.ValidationError(
					`${peer.name} hasn't allowed this server to manage its group membership; its admin can allow "group" in its Paired instances`,
				);
			}
		}
		await peerModel
			.query()
			.patch({ group_member: member ? 1 : 0 })
			.where("id", peer.id);
		await internalAuditLog.add(access, {
			action: "updated",
			object_type: "peer",
			object_id: peer.id,
			meta: { name: peer.name, group_member: !!member },
		});
		return { member: !!member };
	},

	/**
	 * Pair every member with every other one (through codes this server asks
	 * for and hands over, vouching for their certificates), and give each
	 * pairing it made the member scopes. Pairings members made on their own
	 * are left alone.
	 */
	connect: async (access) => {
		await access.can("settings:update");
		const { member_scopes: scopes } = await settingsOf();
		const members = await peerModel.query().where("status", "paired").andWhere("group_member", 1).orderBy("name");
		const results = [];
		const known = new Map();
		for (const m of members) {
			try {
				const list = await internalPeer.callOk(m, "GET", "/api/peer/group/peers", undefined, m.name, {
					timeoutMs: 15 * 1000,
				});
				known.set(
					m.id,
					new Map(
						(Array.isArray(list) ? list : []).map((p) => [normaliseUrl(p.url), !!p.introduced_by_master]),
					),
				);
			} catch (err) {
				results.push({ a: m.name, b: null, result: "failed", error: err.message });
			}
		}
		for (let i = 0; i < members.length; i++) {
			for (let j = i + 1; j < members.length; j++) {
				const a = members[i];
				const b = members[j];
				if (!known.has(a.id) || !known.has(b.id)) continue;
				const entry = { a: a.name, b: b.name };
				try {
					const aKnowsB = known.get(a.id).get(normaliseUrl(b.url));
					if (aKnowsB !== undefined) {
						if (!aKnowsB) {
							results.push({ ...entry, result: "paired-already" });
							continue;
						}
						// Paired through this group: bring the scopes up to date both ways.
						await internalPeer.callOk(a, "POST", "/api/peer/group/scopes", { url: b.url, scopes }, a.name);
						await internalPeer.callOk(b, "POST", "/api/peer/group/scopes", { url: a.url, scopes }, b.name);
						results.push({ ...entry, result: "updated" });
						continue;
					}
					// a makes a code for b, vouching for b's certificate if this server pinned it…
					const invite = await internalPeer.callOk(
						a,
						"POST",
						"/api/peer/group/invite",
						{ self_url: a.url, for_url: b.url, scopes, expect_fingerprint: b.cert_fingerprint || "" },
						a.name,
					);
					// …and b uses it, expecting a's certificate the same way.
					await internalPeer.callOk(
						b,
						"POST",
						"/api/peer/group/join",
						{ code: invite.code, self_url: b.url, scopes, expect_fingerprint: a.cert_fingerprint || "" },
						b.name,
						{ timeoutMs: 60 * 1000 },
					);
					results.push({ ...entry, result: "paired" });
				} catch (err) {
					results.push({ ...entry, result: "failed", error: err.message });
				}
			}
		}
		await internalAuditLog.add(access, {
			action: "updated",
			object_type: "peer",
			object_id: 0,
			meta: {
				group: "connect",
				members: members.map((m) => m.name),
				results: results.map((r) => `${r.a}${r.b ? `↔${r.b}` : ""}: ${r.result}`),
			},
		});
		return { scopes, results };
	},

	// --- on a member, called by its master -------------------------------------------

	/** The servers this one is paired with, and which of those pairings the master made. */
	memberPeers: async (master) => {
		const rows = await peerModel.query().where("status", "paired").whereNot("id", master.id);
		return rows.map((r) => ({ url: r.url, introduced_by_master: r.meta?.introduced_by === master.id }));
	},

	/** A pairing code for another member of the master's group. */
	memberInvite: async (master, { self_url, for_url, scopes, expect_fingerprint }) => {
		const other = normaliseUrl(for_url);
		if (await peerModel.query().where("url", other).andWhere("status", "paired").first()) {
			throw new errs.ValidationError(`Already paired with ${other}`);
		}
		const invite = await internalPeer.newInvite({
			url: self_url,
			scopes: cleanScopes(scopes).filter((s) => !PERSONAL_SCOPES.includes(s)),
			createdBy: master.created_by,
			expectFingerprint: expect_fingerprint || "",
			note: `group:${master.id}`,
		});
		logger.info(`Group: ${master.name} asked for a pairing code for ${other}`);
		return { code: invite.code };
	},

	/** Use another member's code, as the master asked. */
	memberJoin: async (master, { code, self_url, scopes, expect_fingerprint }) => {
		const paired = await internalPeer.pairWithCode({
			code,
			url: self_url,
			scopes: cleanScopes(scopes).filter((s) => !PERSONAL_SCOPES.includes(s)),
			createdBy: master.created_by,
			pin: expect_fingerprint || "",
			meta: { introduced_by: master.id },
		});
		await internalAuditLog.add(internalPeer.systemAccess(master.created_by), {
			action: "paired",
			object_type: "peer",
			object_id: paired.id,
			meta: { name: paired.name, url: paired.url, by: `group of ${master.name}`, scopes: paired.scopes },
		});
		return { ok: true, name: paired.name };
	},

	/** Set what another member may do here — only on pairings this master made. */
	memberScopes: async (master, { url, scopes }) => {
		const row = await peerModel.query().where("url", normaliseUrl(url)).andWhere("status", "paired").first();
		if (!row) throw new errs.ItemNotFoundError(url);
		if (row.meta?.introduced_by !== master.id) {
			throw new errs.ValidationError(`The pairing with ${row.name} wasn't made by ${master.name}'s group`);
		}
		// What this server's admin gave that member personally stays.
		const wanted = cleanScopes(scopes).filter((s) => !PERSONAL_SCOPES.includes(s));
		const own = (row.scopes || []).filter((s) => PERSONAL_SCOPES.includes(s));
		const next = cleanScopes([...wanted, ...own]);
		await peerModel.query().patch({ scopes: next }).where("id", row.id);
		await internalPeer
			.call(row, "POST", "/api/peer/grants", { scopes: next }, { timeoutMs: 10 * 1000 })
			.catch(() => null);
		return { scopes: next };
	},
};

export default internalPeerGroup;
