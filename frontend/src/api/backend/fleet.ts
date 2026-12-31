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
	/** Where its metrics should go but haven't arrived for a while */
	observability?: { failing: { name: string; error: string | null; kind?: "metrics" | "logs" }[] };
}

export type FleetAction = "deploy" | "restart" | "stop" | "down" | "update" | "check-updates";

export async function getFleet(): Promise<FleetInstance[]> {
	return await api.get({ url: "/fleet" });
}

/** One server (0 for this one), without waiting for the others. */
export async function getFleetInstance(peerId: number): Promise<FleetInstance> {
	return await api.get({ url: `/fleet/${peerId}` });
}

export async function fleetStackAction(
	peerId: number,
	stackId: number,
	action: FleetAction,
): Promise<{ ok: boolean; exitCode: number | null; output: string; updateCount: number | null }> {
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

/** A compose file on a paired server. */
export interface FleetCompose {
	/** The stack's name. */
	name: string;
	server: string;
	composeFileName: string;
	content: string;
	/** Fingerprint of the content, to notice when the file changed meanwhile. */
	version: string;
	/** Its .env; absent from a server too old to save both together. */
	env?: { content: string; version: string };
	/** After saving: variables compose needs and .env doesn't set. */
	missingRequired?: string[];
}

export async function getFleetCompose(peerId: number, stackId: number): Promise<FleetCompose> {
	return await api.get({ url: `/fleet/${peerId}/stacks/${stackId}/compose` });
}

/** Refused when a file there isn't its `previous` any more, or compose doesn't take them. */
export async function setFleetCompose(
	peerId: number,
	stackId: number,
	data: { content: string; previous: string; envContent?: string; envPrevious?: string },
): Promise<FleetCompose> {
	return await api.put({ url: `/fleet/${peerId}/stacks/${stackId}/compose`, data });
}
