import * as api from "./base";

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
	meta: {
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

export async function setInstanceName(name: string): Promise<{ name: string }> {
	return await api.put({ url: "/peers/self", data: { name } });
}

export async function createPairingCode(url: string): Promise<{ code: string; expiresOn: string; minutes: number }> {
	return await api.post({ url: "/peers/invite", data: { url } });
}

export async function pairWith(code: string, url: string, untrustedCert: boolean): Promise<Peer> {
	return await api.post({ url: "/peers/pair", data: { code, url, untrustedCert } });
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
