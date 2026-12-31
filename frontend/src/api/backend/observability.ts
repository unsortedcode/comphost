import * as api from "./base";

/** How a destination asks who's sending. */
export const OTLP_AUTHS = ["none", "basic", "bearer"] as const;
export type OtlpAuth = (typeof OTLP_AUTHS)[number];

export interface OtlpDestinationInput {
	name: string;
	/** Without the /v1/metrics or /v1/logs that's added when sending. */
	url: string;
	auth: OtlpAuth;
	username: string;
	/** The password or token. Left out or empty, the stored one stays. */
	secret?: string;
	/** Extra headers, one "Name: value" per line. Values come back masked; sent back like that, they stay. */
	headers: string;
	sendHost: boolean;
	sendStacks: boolean;
	sendLogs: boolean;
	enabled: boolean;
}

/** How one kind of data gets there. */
interface OtlpStatus {
	lastOk: string | null;
	/** Why it fails, or what was refused of an accepted request. */
	error: string | null;
	failing: boolean;
}

/** Where metrics and logs are pushed. */
export interface OtlpDestination extends Omit<OtlpDestinationInput, "secret"> {
	id: number;
	hasSecret: boolean;
	/** Null for what isn't sent there. */
	status: {
		/** `waiting`: pushes kept until it can be reached again. */
		metrics: (OtlpStatus & { values: number | null; waiting: number }) | null;
		/** `waitingSince`: lines from then on are sent once it takes them again. */
		logs: (OtlpStatus & { waitingSince: string | null }) | null;
	};
}

/** What a stack sends: metrics and logs, metrics only, or nothing. */
export const STACK_SENDS = ["all", "metrics", "off"] as const;
export type StackSends = (typeof STACK_SENDS)[number];

export interface ObservedStack {
	id: number;
	name: string;
	sends: StackSends;
	/** A destination's address leads to it. Then it doesn't send its own logs unless that's chosen. */
	receivesLogs: boolean;
}

export interface Observability {
	destinations: OtlpDestination[];
	stacks: ObservedStack[];
}

export async function getObservability(): Promise<Observability> {
	return await api.get({ url: "/observability" });
}

export async function createOtlpDestination(input: OtlpDestinationInput): Promise<OtlpDestination> {
	return await api.post({ url: "/observability/destinations", data: input });
}

export async function updateOtlpDestination(
	id: number,
	input: Partial<OtlpDestinationInput>,
): Promise<OtlpDestination> {
	return await api.put({ url: `/observability/destinations/${id}`, data: input });
}

export async function deleteOtlpDestination(id: number): Promise<boolean> {
	return await api.del({ url: `/observability/destinations/${id}` });
}

/** How sending right now went; null for what isn't sent there. */
export interface OtlpTest {
	metrics: { ok: boolean; error: string | null; values: number } | null;
	logs: { ok: boolean; error: string | null } | null;
}

/** Sends the figures of right now, and a line of log. */
export async function testOtlpDestination(id: number): Promise<OtlpTest> {
	return await api.post({ url: `/observability/destinations/${id}/test` });
}

/** What these stacks send; the others stay as they are. */
export async function setStackSends(stacks: { id: number; sends: StackSends }[]): Promise<Observability> {
	return await api.put({ url: "/observability/stacks", data: { stacks } });
}

export interface StackTelemetry {
	sends: StackSends;
	receivesLogs: boolean;
	/** How many destinations take stacks' metrics, and their logs. */
	metrics: number;
	logs: number;
}

export async function getStackTelemetry(stackId: number): Promise<StackTelemetry> {
	return await api.get({ url: `/stacks/${stackId}/telemetry` });
}

export async function setStackTelemetry(stackId: number, sends: StackSends): Promise<StackTelemetry> {
	return await api.put({ url: `/stacks/${stackId}/telemetry`, data: { sends } });
}
