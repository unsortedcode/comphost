import type { AppVersion, User } from "./models";

export interface HealthResponse {
	status: string;
	version: AppVersion;
	setup: boolean;
	/** the server's name (Settings → General); empty when not set */
	name?: string;
	/** the sign-in page's SSO button, when single sign-on is set up */
	sso?: { label: string; start: string } | null;
}

export interface TokenResponse {
	expires: number;
	token: string;
}

export interface ValidatedCertificateResponse {
	certificate: Record<string, any>;
	certificateKey: boolean;
}

export interface LoginAsTokenResponse extends TokenResponse {
	user: User;
}

export interface VersionCheckResponse {
	current: string | null;
	latest: string | null;
	updateAvailable: boolean;
}

export interface TwoFactorChallengeResponse {
	requires2fa: boolean;
	challengeToken: string;
	/** what this user can answer with, in the order to offer them */
	methods?: ("passkey" | "totp")[];
}

export interface TwoFactorStatusResponse {
	enabled: boolean;
	backupCodesRemaining: number;
}

export interface TwoFactorSetupResponse {
	secret: string;
	otpauthUrl: string;
}

export interface TwoFactorEnableResponse {
	backupCodes: string[];
}
