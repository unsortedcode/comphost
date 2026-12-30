import * as api from "./base";

/** How a destination asks who's sending. */
export const OTLP_AUTHS = ["none", "basic", "bearer"] as const;
export type OtlpAuth = (typeof OTLP_AUTHS)[number];

export interface OtlpDestinationInput {
	name: string;
	/** Without the /v1/metrics that's added when sending. */
	url: string;
	auth: OtlpAuth;
	username: string;
	/** The password or token. Left out or empty, the stored one stays. */
	secret?: string;
	/** Extra headers, one "Name: value" per line. Values come back masked; sent back like that, they stay. */
	headers: string;
	sendHost: boolean;
	sendStacks: boolean;
	enabled: boolean;
}

/** Where metrics are pushed. */
export interface OtlpDestination extends Omit<OtlpDestinationInput, "secret"> {
	id: number;
	hasSecret: boolean;
	status: {
		lastOk: string | null;
		/** How many values the last push had. */
		values: number | null;
		/** Why it fails, or what it refused of an accepted push. */
		error: string | null;
		failing: boolean;
		/** Pushes kept until it can be reached again. */
		waiting: number;
	};
}

export interface Observability {
	destinations: OtlpDestination[];
	/** Stacks whose metrics aren't sent. */
	leftOut: { id: number; name: string }[];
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

/** Sends the figures of right now. */
export async function testOtlpDestination(id: number): Promise<{ ok: boolean; error: string | null; values: number }> {
	return await api.post({ url: `/observability/destinations/${id}/test` });
}

/** Leave out exactly these stacks. */
export async function setStacksLeftOut(stacks: number[]): Promise<Observability> {
	return await api.put({ url: "/observability/left-out", data: { stacks } });
}

export interface StackTelemetry {
	/** Its metrics are sent, if there is somewhere to send them. */
	enabled: boolean;
	/** How many destinations get stacks' metrics. */
	destinations: number;
}

export async function getStackTelemetry(stackId: number): Promise<StackTelemetry> {
	return await api.get({ url: `/stacks/${stackId}/telemetry` });
}

export async function setStackTelemetry(stackId: number, enabled: boolean): Promise<StackTelemetry> {
	return await api.put({ url: `/stacks/${stackId}/telemetry`, data: { enabled } });
}
