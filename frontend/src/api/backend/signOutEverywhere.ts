import * as api from "./base";

/**
 * End every session of a user: all tokens issued until now stop working. For
 * your own account ("me") that includes this browser.
 */
export async function signOutEverywhere(id: number | "me"): Promise<{ ok: boolean; self: boolean }> {
	return await api.post({ url: `/users/${id}/sign-out-everywhere` });
}
