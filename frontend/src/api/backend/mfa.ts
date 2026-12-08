import { startRegistration } from "@simplewebauthn/browser";
import * as api from "./base";

/** A user's second factors, and the rules that apply to them. */
export interface MfaStatus {
	/** an authenticator app is set up */
	totp: boolean;
	/** how many passkeys */
	passkeys: number;
	/** an admin without a second factor: nothing else works until one is set up */
	required: boolean;
	/** admins must have a second factor on this server */
	adminsRequired: boolean;
	/** COMPHOST_DISABLE_2FA: nobody is asked for one */
	disabled: boolean;
}

export interface Passkey {
	id: number;
	name: string;
	/** the domain it works on */
	rpId: string;
	createdOn: string;
	lastUsedOn: string | null;
}

export async function getMfaStatus(userId: number | "me"): Promise<MfaStatus> {
	return await api.get({ url: `/users/${userId}/mfa` });
}

export async function getPasskeys(userId: number | "me"): Promise<Passkey[]> {
	return await api.get({ url: `/users/${userId}/passkeys` });
}

/**
 * Make a passkey for the signed-in user on this domain: the browser asks the
 * authenticator (phone, security key, password manager), the server keeps
 * its public key.
 */
export async function addPasskey(name: string): Promise<Passkey> {
	const optionsJSON = await api.post({ url: "/users/me/passkeys/options" });
	const answer = await startRegistration({ optionsJSON });
	// As a string: the client would rewrite the WebAuthn keys otherwise.
	return await api.post({ url: "/users/me/passkeys", data: { name, response: JSON.stringify(answer) } });
}

/** Admins: remove another user's authenticator app and passkeys, and end their sessions. */
export async function resetUserTwoFactor(
	userId: number,
): Promise<{ ok: boolean; removedTotp: boolean; removedPasskeys: number }> {
	return await api.post({ url: `/users/${userId}/2fa/reset` });
}

export async function removePasskey(userId: number | "me", id: number): Promise<{ ok: boolean }> {
	return await api.del({ url: `/users/${userId}/passkeys/${id}` });
}
