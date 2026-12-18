import * as api from "./base";

/** Single sign-on settings. The client secret is never sent back, only secretSet. */
export interface OidcConfig {
	enabled: boolean;
	issuer: string;
	clientId: string;
	secretSet: boolean;
	label: string;
	scopes: string;
	baseUrl: string;
	acceptUnverified: boolean;
	redirectUri: string;
}

export async function getOidcConfig(): Promise<OidcConfig> {
	return await api.get({ url: "/oidc/config" });
}

/** An empty clientSecret keeps the saved one; null removes it. */
export async function setOidcConfig(
	input: Partial<Omit<OidcConfig, "secretSet" | "redirectUri">> & { clientSecret?: string | null },
): Promise<OidcConfig> {
	return await api.post({ url: "/oidc/config", data: input });
}
