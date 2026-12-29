import * as api from "./base";

/** Events about the server, and events about stacks. */
export const SERVER_EVENTS = ["login.failed", "login.succeeded", "storage.low", "certificate.expiring"] as const;
export const STACK_EVENTS = [
	"stack.update-available",
	"stack.down",
	"stack.recovered",
	"stack.action",
	"stack.drift",
	"stack.backup-failed",
	"stack.backup-succeeded",
] as const;
export type WebhookEvent = (typeof SERVER_EVENTS)[number] | (typeof STACK_EVENTS)[number];

export type WebhookStatus = "pending" | "ok" | "failed";

export interface WebhookInput {
	name: string;
	url: string;
	events: WebhookEvent[];
	/** null: every stack */
	stacks: number[] | null;
	/** storage.low: warn when less than this share of a disk is free. */
	storagePercent: number;
	enabled: boolean;
}

/** Where events are sent. The signing secret is only in the answers that make one. */
export interface Webhook extends WebhookInput {
	id: number;
	owner: string | null;
	/** Name of the API key that made it ("" once that is gone), or null. */
	apiKey: string | null;
	/** Why it's off, though enabled. */
	problem: "deleted" | "disabled" | "not-admin" | "key-revoked" | "key-expired" | null;
	lastDelivery: { status: WebhookStatus; createdOn: string; statusCode: number | null; error: string | null } | null;
}

export interface WebhookDelivery {
	id: number;
	messageId: string;
	event: WebhookEvent | "webhook.test";
	createdOn: string;
	status: WebhookStatus;
	attempts: number;
	statusCode: number | null;
	error: string | null;
	nextAttempt: string | null;
	/** The JSON as it was sent. */
	body: string;
}

export async function getWebhooks(): Promise<Webhook[]> {
	return await api.get({ url: "/webhooks" });
}

export async function createWebhook(input: WebhookInput): Promise<Webhook & { secret: string }> {
	return await api.post({ url: "/webhooks", data: input });
}

export async function updateWebhook(id: number, input: Partial<WebhookInput>): Promise<Webhook> {
	return await api.put({ url: `/webhooks/${id}`, data: input });
}

export async function deleteWebhook(id: number): Promise<boolean> {
	return await api.del({ url: `/webhooks/${id}` });
}

export async function testWebhook(id: number): Promise<WebhookDelivery> {
	return await api.post({ url: `/webhooks/${id}/test` });
}

export async function renewWebhookSecret(id: number): Promise<{ secret: string }> {
	return await api.post({ url: `/webhooks/${id}/secret` });
}

export async function getWebhookDeliveries(id: number): Promise<WebhookDelivery[]> {
	return await api.get({ url: `/webhooks/${id}/deliveries` });
}

export async function resendWebhookDelivery(id: number, deliveryId: number): Promise<WebhookDelivery> {
	return await api.post({ url: `/webhooks/${id}/deliveries/${deliveryId}/resend` });
}
