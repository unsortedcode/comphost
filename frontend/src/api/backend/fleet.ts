import * as api from "./base";
import type { StandbyCopy } from "./standby";

export interface FleetStack {
	id: number;
	name: string;
	status: number;
	statusText: string | null;
	updateCount: number | null;
	driftCount: number;
	backupStatus: string | null;
	movedTo: { peerName: string; name: string } | null;
	owner: string | null;
}

export interface FleetInstance {
	/** 0 for this instance */
	peerId: number;
	self?: boolean;
	url: string | null;
	role?: "independent" | "master" | "follower";
	/**
	 * What that server lets this one do there (fleet.view, fleet.manage, login,
	 * …). Absent for this server, null for one too old to say: everything.
	 */
	granted?: string[] | null;
	ok: boolean;
	error?: string;
	name: string;
	version?: string;
	host?: {
		load: number[];
		cpus: number;
		memory: { total: number; free: number };
		uptime: number;
		disk: { total: number; free: number } | null;
		docker: { version: string; containers: number; running: number; stopped: number; root: string } | null;
	};
	stacks?: FleetStack[];
	certificatesExpiring?: { id: number; name: string; expiresOn: string; provider: string }[];
	volumes?: { volumes: number; orphaned: number; orphanedCount: number; binds: number } | null;
	/** standby copies this server keeps for others */
	standby?: { copies: StandbyCopy[] };
}

export type FleetAction = "deploy" | "restart" | "stop" | "down" | "update" | "check-updates";

export async function getFleet(): Promise<FleetInstance[]> {
	return await api.get({ url: "/fleet" });
}

export async function fleetStackAction(
	peerId: number,
	stackId: number,
	action: FleetAction,
): Promise<{ ok: boolean; exitCode: number | null; output: string }> {
	return await api.post({ url: `/fleet/${peerId}/stacks/${stackId}/${action}` });
}

export async function fleetStackLogs(
	peerId: number,
	stackId: number,
	tail = 300,
): Promise<{ name: string; logs: string }> {
	return await api.get({ url: `/fleet/${peerId}/stacks/${stackId}/logs`, params: { tail } });
}

/** A one-time sign-in link for a paired instance's admin page. */
export async function openPeer(peerId: number, path = "/"): Promise<{ url: string; as: string }> {
	return await api.post({ url: `/fleet/${peerId}/open`, data: { path } });
}
