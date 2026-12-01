import * as api from "./base";
import { streamPost } from "./streamPost";

/** A stack's standby on a paired server (primary side). */
export interface StackStandby {
	id: number;
	stackId: number;
	peerId: number;
	peerName: string | null;
	intervalMinutes: number;
	enabled: number | boolean;
	exposures: number | boolean;
	cloudflare: number | boolean;
	lastSync: string | null;
	lastStatus: string;
	error: string | null;
}

/** A copy another server keeps here (standby side). */
export interface StandbyCopy {
	id: number;
	peerId: number;
	peerName: string | null;
	sourceStack: string;
	name: string;
	lastRunTime: string;
	lastUpdate: string | null;
	primaryLastOk: string | null;
	state: "watching" | "alerted" | "failed_over";
	intervalMinutes: number | null;
	exposures: boolean;
	cloudflare: boolean;
	meta: { stackId?: number; failedOverAt?: string };
}

export async function getStackStandby(stackId: number): Promise<StackStandby | null> {
	return await api.get({ url: `/standby/stack/${stackId}` });
}

export async function saveStackStandby(
	stackId: number,
	data: { peerId: number; intervalMinutes: number; enabled: boolean; exposures: boolean; cloudflare: boolean },
): Promise<StackStandby> {
	return await api.put({ url: `/standby/stack/${stackId}`, data });
}

export async function removeStackStandby(stackId: number): Promise<{ ok: boolean }> {
	return await api.del({ url: `/standby/stack/${stackId}` });
}

export async function syncStackStandby(
	stackId: number,
	onProgress: (line: string) => void,
): Promise<{ ok: boolean; run_time: string; bytes_added: number }> {
	return await streamPost(`/api/standby/stack/${stackId}/sync`, {}, onProgress);
}

export async function getStandbyCopies(): Promise<StandbyCopy[]> {
	return await api.get({ url: "/standby/copies" });
}

/** Start a standby copy here. */
export async function failoverStandby(
	copyId: number,
	name: string,
	onProgress: (line: string) => void,
): Promise<{ id: number; warnings: string[]; told: boolean }> {
	return await streamPost(`/api/standby/copies/${copyId}/failover`, { name }, onProgress);
}

export async function removeStandbyCopy(copyId: number): Promise<{ ok: boolean }> {
	return await api.del({ url: `/standby/copies/${copyId}` });
}
