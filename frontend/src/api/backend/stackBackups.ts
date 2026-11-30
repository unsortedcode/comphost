import * as api from "./base";
import { streamPost } from "./streamPost";

export type BackupMode = "dump" | "live" | "stop" | "skip";

export interface BackupTargetChoice {
	id: number;
	name: string;
	type: string;
}

export interface BackupPlan {
	project: string;
	services: {
		name: string;
		image: string;
		/** postgres | mysql | mongo | redis | null */
		engine: string | null;
		/** what CompHost would pick on its own */
		detected: BackupMode;
		/** set by the compose label comphost.backup.mode */
		label: string | null;
		mode: BackupMode;
		running: boolean;
	}[];
	mounts: {
		key: string;
		kind: "volume" | "bind";
		source: string;
		services: string[];
		included: boolean;
		reason: string;
	}[];
}

export interface BackupPolicy {
	id?: number;
	targetId: number;
	enabled: boolean;
	scheduleCron: string;
	keepLast: number;
	keepDaily: number;
	keepWeekly: number;
	keepMonthly: number;
	modes: Record<string, BackupMode>;
	/** key → false to leave a volume or folder out */
	mounts: Record<string, boolean>;
	notify: boolean;
	testRestore: boolean;
	lastRun?: string | null;
	lastStatus?: string;
}

export interface BackupRun {
	id: number;
	createdOn: string;
	finishedOn: string | null;
	kind: "backup" | "restore" | "test-restore";
	status: "running" | "ok" | "failed";
	targetId: number;
	policyId: number;
	bytesAdded: number;
	runTime: string;
	error: string | null;
}

/** A saved run in a target: several restic snapshots taken at one time. */
export interface BackupSnapshotRun {
	time: string;
	parts: { part: string; id: string; shortId: string; bytes: number | null }[];
}

export async function getBackupTargetChoices(): Promise<BackupTargetChoice[]> {
	return await api.get({ url: "/stacks/backup-targets" });
}

export async function getBackupPlan(stackId: number, targetId: number): Promise<BackupPlan> {
	return await api.get({ url: `/stacks/${stackId}/backup/plan`, params: { targetId } });
}

export async function getBackupPolicies(stackId: number): Promise<BackupPolicy[]> {
	return await api.get({ url: `/stacks/${stackId}/backup/policies` });
}

export async function saveBackupPolicy(stackId: number, policy: BackupPolicy): Promise<BackupPolicy> {
	const { id, lastRun, lastStatus, ...data } = policy;
	return await api.put({ url: `/stacks/${stackId}/backup/policies`, data });
}

export async function deleteBackupPolicy(stackId: number, policyId: number): Promise<boolean> {
	return await api.del({ url: `/stacks/${stackId}/backup/policies/${policyId}` });
}

export async function getBackupRuns(stackId: number): Promise<BackupRun[]> {
	return await api.get({ url: `/stacks/${stackId}/backup/runs` });
}

export async function getBackupSnapshots(stackId: number, targetId: number): Promise<BackupSnapshotRun[]> {
	return await api.get({ url: `/stacks/${stackId}/backup/snapshots`, params: { targetId } });
}

/** Back up now; progress lines arrive through onProgress. */
export async function runStackBackup(
	stackId: number,
	targetId: number,
	onProgress: (line: string) => void,
): Promise<{ id: number; bytes_added: number }> {
	return await streamPost(`/api/stacks/${stackId}/backup/run`, { target_id: targetId }, onProgress);
}
