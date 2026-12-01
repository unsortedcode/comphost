import * as api from "./base";

export interface VolumeUser {
	name: string;
	state: string;
	service: string | null;
	stackId: number | null;
	stackName: string | null;
	target: string;
	rw: boolean;
}

export interface VolumeRow {
	kind: "volume" | "bind";
	/** volume name, or the folder's path on the host */
	name: string;
	/** bytes; null while a folder is still being measured */
	size: number | null;
	measuring?: boolean;
	driver: string | null;
	stackId: number | null;
	stackName: string | null;
	managed: boolean;
	composeVolume: string | null;
	containers: VolumeUser[];
	orphan: boolean;
	anonymous: boolean;
	backedUp: boolean;
}

export interface VolumeOverview {
	at: string;
	rows: VolumeRow[];
	/** null for users who only see some stacks */
	totals: {
		volumes: number;
		orphaned: number;
		orphanedCount: number;
		binds: number;
		images: number;
		buildCache: number;
		disk: { dockerRoot: string | null; total: number; free: number } | null;
	} | null;
	measuring: boolean;
}

export async function getVolumes(refresh = false): Promise<VolumeOverview> {
	return await api.get({ url: "/volumes", params: refresh ? { refresh: 1 } : undefined });
}

export async function deleteOrphanVolume(name: string): Promise<{ ok: boolean }> {
	return await api.del({ url: `/volumes/${encodeURIComponent(name)}` });
}
