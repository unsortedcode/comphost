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

/** On the wire modes and mounts are lists: the client rewrites object keys, and these are names. */
type PolicyOnWire = Omit<BackupPolicy, "modes" | "mounts"> & {
	modeList: [string, BackupMode][];
	mountList: [string, boolean][];
};

const fromWire = ({ modeList, mountList, ...policy }: PolicyOnWire): BackupPolicy => ({
	...policy,
	modes: Object.fromEntries(modeList),
	mounts: Object.fromEntries(mountList),
});

export async function getBackupPolicies(stackId: number): Promise<BackupPolicy[]> {
	const policies: PolicyOnWire[] = await api.get({ url: `/stacks/${stackId}/backup/policies` });
	return policies.map(fromWire);
}

export async function saveBackupPolicy(stackId: number, policy: BackupPolicy): Promise<BackupPolicy> {
	const data = {
		targetId: policy.targetId,
		enabled: policy.enabled,
		scheduleCron: policy.scheduleCron,
		keepLast: policy.keepLast,
		keepDaily: policy.keepDaily,
		keepWeekly: policy.keepWeekly,
		keepMonthly: policy.keepMonthly,
		modeList: Object.entries(policy.modes),
		mountList: Object.entries(policy.mounts),
		notify: policy.notify,
		testRestore: policy.testRestore,
	};
	return fromWire(await api.put({ url: `/stacks/${stackId}/backup/policies`, data }));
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

/** What a saved run holds, for the restore dialog. */
export interface RestorePreview {
	parts: string[];
	manifest: {
		comphostVersion?: string;
		stack: { name: string; project: string };
		services: { name: string; engine: string | null; mode: BackupMode }[];
		exposures?: {
			proxyHosts?: { domainNames: string[]; meta?: { comphostService?: string } }[];
			streams?: { incomingPort: number; meta?: { comphostService?: string } }[];
		};
	};
}

/** Stacks with saved runs in a target (they may come from another machine). */
export interface RestoreSource {
	stack: string;
	runs: { time: string; host: string }[];
}

export async function getRestorePreview(stackId: number, targetId: number, runTime: string): Promise<RestorePreview> {
	return await api.get({ url: `/stacks/${stackId}/backup/preview`, params: { targetId, runTime } });
}

/** Put the stack back to a saved run; `parts` limits it to some of them. */
export async function restoreStackInPlace(
	stackId: number,
	targetId: number,
	runTime: string,
	parts: string[] | null,
	onProgress: (line: string) => void,
): Promise<{ ok: boolean }> {
	return await streamPost(
		`/api/stacks/${stackId}/backup/restore`,
		{ target_id: targetId, run_time: runTime, ...(parts ? { parts } : {}) },
		onProgress,
	);
}

export async function getRestoreSources(targetId: number): Promise<RestoreSource[]> {
	return await api.get({ url: "/stacks/restore-sources", params: { targetId } });
}

/** A saved run as a new stack. */
export async function restoreStackAsNew(
	data: {
		targetId: number;
		sourceStack: string;
		runTime: string;
		name: string;
		exposures: boolean;
		cloudflare: boolean;
	},
	onProgress: (line: string) => void,
): Promise<{ id: number; warnings: string[] }> {
	return await streamPost(
		"/api/stacks/restore",
		{
			target_id: data.targetId,
			source_stack: data.sourceStack,
			run_time: data.runTime,
			name: data.name,
			exposures: data.exposures,
			cloudflare: data.cloudflare,
		},
		onProgress,
	);
}
