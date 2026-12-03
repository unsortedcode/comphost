import * as api from "./base";
import type { StackRole } from "./models";

export interface StackPerson {
	id: number;
	name: string;
	email: string;
}

export interface StackGrants {
	owner: StackPerson | null;
	grants: { user: StackPerson; role: StackRole }[];
}

/** Who has access to a stack (owner role). */
export async function getStackGrants(stackId: number): Promise<StackGrants> {
	return await api.get({ url: `/stacks/${stackId}/access` });
}

/** Users the owner can give access to; `stacks` is their Stacks permission. */
export async function getStackGrantCandidates(
	stackId: number,
	email?: string,
): Promise<(StackPerson & { stacks: "hidden" | "view" | "manage" })[]> {
	return await api.get({ url: `/stacks/${stackId}/access/candidates`, params: email ? { email } : undefined });
}

export async function setStackGrant(stackId: number, userId: number, role: StackRole): Promise<StackGrants> {
	return await api.put({ url: `/stacks/${stackId}/access/${userId}`, data: { role } });
}

export async function removeStackGrant(stackId: number, userId: number): Promise<StackGrants> {
	return await api.del({ url: `/stacks/${stackId}/access/${userId}` });
}
