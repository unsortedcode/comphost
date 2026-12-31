import * as api from "./base";

/** What a paired server may do on another; each side's admin chooses for the other. */
export const PEER_SCOPES = [
	"fleet.view",
	"fleet.manage",
	"fleet.edit",
	"login",
	"stacks.receive",
	"standby",
	"settings.read",
	"settings.write",
	"sync",
	"group",
] as const;
export type PeerScope = (typeof PEER_SCOPES)[number];

export interface Peer {
	id: number;
	createdOn: string;
	name: string;
	url: string;
	status: "paired" | "pending";
	lastSeen: string | null;
	/** its certificate isn't publicly trusted; the one seen at pairing is pinned */
	pinned: boolean;
	/** master: this server keeps that one's settings in sync; follower: the other way round */
	role: "independent" | "master" | "follower";
	syncCategories: string[];
	/** what it may do here */
	scopes: PeerScope[];
	/** what this server may do there, as it last said; null: not asked yet */
	granted: PeerScope[] | null;
	/** in this server's group (as its master) */
	groupMember: boolean;
	meta: {
		/** the group master (its pairing id here) that introduced it */
		introducedBy?: number;
		version?: string | null;
		selfUrl?: string;
		sync?: { at: string; ok: boolean; changed?: number; error?: string; failed?: string[]; skipped?: string[] };
	};
}

export interface PeerList {
	self: string;
	peers: Peer[];
}

export interface TransferCategory {
	key: string;
	/** what's in it, for the checklist */
	help: string;
}

export type TransferStatus = "new" | "same" | "differs";
export type TransferChoice = "replace" | "skip" | "rename";

export interface TransferPreview {
	categories: {
		key: string;
		/** "keep both" is possible: the copy is created under another name */
		rename: boolean;
		items: { key: string; name: string; status: TransferStatus; detail?: string }[];
	}[];
	notes: string[];
}

export interface TransferResult {
	applied: { category: string; key: string; name: string; action: string; note?: string }[];
	/** users created by the import, with the password they were given */
	users: { email: string; password: string }[];
}

export async function getPeers(): Promise<PeerList> {
	return await api.get({ url: "/peers" });
}

/** The same, once each of them was asked for its name, version and permissions. */
export async function refreshPeers(): Promise<PeerList> {
	return await api.post({ url: "/peers/refresh" });
}

export async function setInstanceName(name: string): Promise<{ name: string }> {
	return await api.put({ url: "/peers/self", data: { name } });
}

/** `scopes`: what the server that uses the code may do here. */
export async function createPairingCode(
	url: string,
	scopes: PeerScope[],
): Promise<{ code: string; expiresOn: string; minutes: number }> {
	return await api.post({ url: "/peers/invite", data: { url, scopes } });
}

/** `scopes`: what the server that made the code may do here. */
export async function pairWith(code: string, url: string, untrustedCert: boolean, scopes: PeerScope[]): Promise<Peer> {
	return await api.post({ url: "/peers/pair", data: { code, url, untrustedCert, scopes } });
}

/** What a paired server may do here. */
export async function setPeerScopes(id: number, scopes: PeerScope[]): Promise<{ scopes: PeerScope[]; told: boolean }> {
	return await api.put({ url: `/peers/${id}/scopes`, data: { scopes } });
}

export interface PeerGroup {
	/** what members may do on each other */
	memberScopes: PeerScope[];
	members: { id: number; name: string; url: string }[];
}

export async function getPeerGroup(): Promise<PeerGroup> {
	return await api.get({ url: "/peers/group" });
}

export async function setPeerGroupScopes(memberScopes: PeerScope[]): Promise<PeerGroup> {
	return await api.put({ url: "/peers/group", data: { memberScopes } });
}

export async function setPeerGroupMember(id: number, member: boolean): Promise<{ member: boolean }> {
	return await api.put({ url: `/peers/${id}/group`, data: { member } });
}

/** Pair every member with every other one, with the member scopes. */
export async function connectPeerGroup(): Promise<{
	scopes: PeerScope[];
	results: {
		a: string;
		b: string | null;
		result: "paired" | "updated" | "paired-already" | "failed";
		error?: string;
	}[];
}> {
	return await api.post({ url: "/peers/group/connect" });
}

export async function unpair(id: number): Promise<{ ok: boolean; told: boolean }> {
	return await api.del({ url: `/peers/${id}` });
}

export async function testPeer(id: number): Promise<{ ok: boolean; name: string; version: string; ms: number }> {
	return await api.post({ url: `/peers/${id}/test` });
}

export async function getTransferCategories(): Promise<TransferCategory[]> {
	return await api.get({ url: "/peers/categories" });
}

/** Copy settings to ("send") or from ("fetch") a peer: preview first, then apply. */
export async function transferSettings<S extends "preview" | "apply">(
	id: number,
	direction: "send" | "fetch",
	step: S,
	categories: string[],
	choices: Record<string, TransferChoice> = {},
): Promise<S extends "preview" ? TransferPreview : TransferResult> {
	return await api.post({
		url: `/peers/${id}/settings/${direction}/${step}`,
		// A list, not an object: the client rewrites object keys to snake_case.
		data: { categories, choices: Object.entries(choices).map(([key, choice]) => ({ key, choice })) },
	});
}

/** Keep a paired server's settings in sync from here ("master"), or stop ("independent"). */
export async function setPeerSync(
	id: number,
	role: "master" | "independent",
	categories: string[] = [],
): Promise<{ ok: boolean; changed?: number; error?: string }> {
	return await api.put({ url: `/peers/${id}/sync`, data: { role, categories } });
}

export async function syncPeerNow(
	id: number,
): Promise<{ ok: boolean; changed?: number; error?: string; failed?: string[] }> {
	return await api.post({ url: `/peers/${id}/sync/now` });
}

/** On a follower: stop following that master; what it synced stays here as local settings. */
export async function stopFollowing(id: number): Promise<{ ok: boolean; told: boolean }> {
	return await api.post({ url: `/peers/${id}/sync/stop` });
}

/** { category: { "<local id or key>": "<master name>" } }, keys camelized by the client. */
export async function getManagedSettings(): Promise<Record<string, Record<string, string>>> {
	return await api.get({ url: "/peers/managed" });
}
