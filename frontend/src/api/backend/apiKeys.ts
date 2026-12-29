import * as api from "./base";

/** A key for /api/v1. The key itself is only in the answer to createApiKey. */
export interface ApiKey {
	id: number;
	name: string;
	prefix: string;
	level: "read" | "operate";
	/** May manage webhooks on /api/v1/webhooks, those it made itself. */
	webhooks: boolean;
	/** null: every stack */
	stacks: number[] | null;
	createdOn: string;
	createdBy: number;
	/** The admin who made it. */
	owner: string | null;
	/** Why it is off: its admin was deleted, disabled, or is no longer an admin. */
	ownerProblem: "deleted" | "disabled" | "not-admin" | null;
	expiresOn: string | null;
	lastUsedOn: string | null;
	lastUsedIp: string | null;
	expired: boolean;
	key?: string;
}

export async function getApiKeys(): Promise<ApiKey[]> {
	return await api.get({ url: "/api-keys" });
}

export async function createApiKey(input: {
	name: string;
	level: "read" | "operate";
	webhooks: boolean;
	stacks: number[] | null;
	expiresDays: number | null;
}): Promise<ApiKey & { key: string }> {
	return await api.post({ url: "/api-keys", data: input });
}

export async function revokeApiKey(id: number): Promise<boolean> {
	return await api.del({ url: `/api-keys/${id}` });
}
