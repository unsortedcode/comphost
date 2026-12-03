import * as api from "./base";
import type { TokenResponse, TwoFactorChallengeResponse } from "./responseTypes";

export type LoginResponse = TokenResponse | TwoFactorChallengeResponse;

export function isTwoFactorChallenge(response: LoginResponse): response is TwoFactorChallengeResponse {
	return "requires2fa" in response && response.requires2fa === true;
}

export async function getToken(identity: string, secret: string): Promise<LoginResponse> {
	return await api.post({
		url: "/tokens",
		data: { identity, secret },
	});
}

/** What the browser needs to sign in with a passkey (after the password step). */
export async function getPasskeyLoginOptions(challengeToken: string): Promise<any> {
	return await api.post({ url: "/tokens/2fa/passkey/options", data: { challengeToken } });
}

/** Sign in with the passkey's answer. */
export async function verifyPasskeyLogin(challengeToken: string, response: unknown): Promise<TokenResponse> {
	// As a string: the client would rewrite the WebAuthn keys (clientDataJSON…) otherwise.
	return await api.post({ url: "/tokens/2fa/passkey", data: { challengeToken, response: JSON.stringify(response) } });
}

export async function verify2FA(challengeToken: string, code: string): Promise<TokenResponse> {
	return await api.post({
		url: "/tokens/2fa",
		data: { challengeToken, code },
	});
}
