import * as api from "./base";

export interface CloudflareConfig {
	configured: boolean;
	email: string;
	proxied: boolean;
	publicIp: string;
}

/** GET /api/comphost/cloudflare — masked config (no token). */
export async function getCloudflare(): Promise<CloudflareConfig> {
	return await api.get({ url: "/comphost/cloudflare" });
}

/** POST /api/comphost/cloudflare — set token / options. Empty apiToken keeps existing. */
export async function setCloudflare(input: {
	apiToken?: string;
	email?: string;
	proxied?: boolean;
	publicIp?: string;
}): Promise<CloudflareConfig> {
	return await api.post({ url: "/comphost/cloudflare", data: input });
}

/** Download the config backup zip. */
export async function downloadConfigBackup(): Promise<void> {
	await api.download({ url: "/comphost/backup/config" }, "comphost-config-backup.zip");
}

export interface BackupTarget {
	id: number;
	name: string;
	type: "s3" | "ssh";
	config: Record<string, any>;
	enabled: boolean;
	/** last_maintained / last_check_ok from the weekly repository upkeep */
	meta?: Record<string, any>;
}

export async function getBackupTargets(): Promise<BackupTarget[]> {
	return await api.get({ url: "/comphost/backup/targets" });
}

export async function createBackupTarget(data: Partial<BackupTarget>): Promise<BackupTarget> {
	return await api.post({ url: "/comphost/backup/targets", data });
}

export async function updateBackupTarget(id: number, data: Partial<BackupTarget>): Promise<BackupTarget> {
	return await api.put({ url: `/comphost/backup/targets/${id}`, data });
}

export async function deleteBackupTarget(id: number): Promise<boolean> {
	return await api.del({ url: `/comphost/backup/targets/${id}` });
}

export interface RegistryCredential {
	id: number;
	name: string;
	registry: string;
	username: string;
	secret: string;
}

export async function getRegistries(): Promise<RegistryCredential[]> {
	return await api.get({ url: "/comphost/registries" });
}

/** Create (and validate via `docker login`) a private-registry credential. */
export async function createRegistry(data: {
	name: string;
	registry: string;
	username: string;
	secret: string;
}): Promise<RegistryCredential> {
	return await api.post({ url: "/comphost/registries", data });
}

export async function deleteRegistry(id: number): Promise<boolean> {
	return await api.del({ url: `/comphost/registries/${id}` });
}

/** Prune and sample-check a target's backup repository. */
export async function checkBackupTarget(id: number): Promise<{ ok: boolean; output: string }> {
	return await api.post({ url: `/comphost/backup/targets/${id}/check` });
}

/** Download the text file needed to read a target's backups without CompHost. */
export async function downloadRecoveryKit(id: number, name: string): Promise<void> {
	await api.download({ url: `/comphost/backup/targets/${id}/recovery-kit` }, `comphost-recovery-kit-${name}.txt`);
}

/** An SSH target's server got a new host key on purpose: trust the one it presents next. */
export async function forgetBackupHostKey(id: number): Promise<{ ok: boolean; forgotten: boolean }> {
	return await api.post({ url: `/comphost/backup/targets/${id}/forget-host-key` });
}

/** Verify a backup target actually works. */
export async function testBackupTarget(id: number): Promise<{ ok: boolean; message: string }> {
	return await api.post({ url: `/comphost/backup/targets/${id}/test` });
}

export interface ServiceUpdate {
	service: string;
	image: string | null;
	local?: string | null;
	remote?: string | null;
	updateAvailable: boolean;
	error?: string;
}

/** Per-service image update check for a stack. */
export async function getStackUpdates(stackId: number): Promise<{ updates: ServiceUpdate[]; updateCount: number }> {
	return await api.get({ url: `/stacks/${stackId}/updates` });
}

export interface DiscoveredStack {
	name: string;
	status: string;
	composeDir: string;
	composeFile: string;
	inStacksDir: boolean;
	readable: boolean;
}

/** Compose projects on this host that CompHost doesn't manage yet. */
export async function discoverStacks(): Promise<DiscoveredStack[]> {
	return await api.get({ url: "/stacks/discover" });
}

/** Adopt an existing compose project in place (no files are moved). */
export async function adoptStack(name: string, composeDir?: string): Promise<unknown> {
	return await api.post({ url: "/stacks/adopt", data: { name, composeDir } });
}

export interface BrowseEntry {
	name: string;
	path: string;
	/** Basename of the compose file found here, or "" if none. */
	composeFile: string;
	/** Already registered as a CompHost stack. */
	managed: boolean;
}

export interface BrowseResult {
	path: string;
	/** null at the filesystem root. */
	parent: string | null;
	stacksDir: string;
	composeFile: string;
	managed: boolean;
	entries: BrowseEntry[];
	truncated: boolean;
}

/**
 * List directories CompHost can see, for locating a compose project that isn't
 * running (and so never shows up in discovery). Defaults to the stacks dir.
 */
export async function browseStackDirs(path?: string): Promise<BrowseResult> {
	return await api.get({ url: "/stacks/browse", params: path ? { path } : undefined });
}

export interface StackEnvVariable {
	name: string;
	value: string;
	/** Referenced by the compose file (as opposed to only present in .env). */
	usedInCompose: boolean;
	defaultValue: string;
	/** Compose wants it but .env doesn't define it. */
	missing: boolean;
	/** ${VAR:?…} / ${VAR?…}: deploy fails while it's missing. */
	required: boolean;
	/** Set in .env (possibly to nothing), as opposed to only used by the compose file. */
	inFile: boolean;
	/** The comment lines right above it, as they are in the file. */
	comment: string;
	/** Earlier comments, set off from it by a blank line: a heading, usually. */
	section: string;
	/** The comment behind the value. */
	inlineComment: string;
}

/** A stack's address: on this server, or through it on a paired one. */
const stackUrl = (stackId: number, peerId: number) =>
	peerId ? `/fleet/${peerId}/stacks/${stackId}` : `/stacks/${stackId}`;

/** A stack's .env: variables in file order, then those only the compose file uses. */
export interface StackEnv {
	/** The stack's name. */
	name: string;
	/** The paired server it's on; absent for this one. */
	server?: string;
	content: string;
	/** Fingerprint of the content, to notice when the file changed meanwhile. */
	version: string;
	variables: StackEnvVariable[];
	/** Comments after the last variable. */
	trailingComment: string;
}

/** Which variables a compose file uses, checked against a .env — nothing is saved. */
export async function checkStackEnv(
	composeContent: string,
	envContent: string,
): Promise<{ variables: StackEnvVariable[]; missingRequired: string[] }> {
	return await api.post({ url: "/stacks/env-check", data: { composeContent, envContent } });
}

export async function getStackEnv(stackId: number, peerId = 0): Promise<StackEnv> {
	return await api.get({ url: `${stackUrl(stackId, peerId)}/env` });
}

/** The whole file, then named values set in it. Without content, the file as it is on the server. */
export interface StackEnvEdit {
	content?: string;
	variables?: Array<{ name: string; value: string }>;
}

/** The .env as it would be after an edit. Nothing is saved. */
export async function previewStackEnv(stackId: number, data: StackEnvEdit, peerId = 0): Promise<StackEnv> {
	return await api.post({ url: `${stackUrl(stackId, peerId)}/env/preview`, data });
}

/** Save an edit; refused when `previous` is given and the file on the server isn't that version any more. */
export async function setStackEnv(
	stackId: number,
	data: StackEnvEdit & { previous?: string },
	peerId = 0,
): Promise<StackEnv> {
	return await api.put({ url: `${stackUrl(stackId, peerId)}/env`, data });
}

/** Expose a service as a TCP/UDP stream host. */
export async function exposeStackStream(
	stackId: number,
	input: { service: string; port: number; incomingPort: number; tcp?: boolean; udp?: boolean },
): Promise<unknown> {
	return await api.post({ url: `/stacks/${stackId}/expose-stream`, data: input });
}

/**
 * Services excluded from a stack's status — one-shot init/migration containers
 * that exit 0 by design and would otherwise leave the stack reading Partial.
 */
export async function setStackIgnoredServices(stackId: number, services: string[]): Promise<unknown> {
	return await api.put({ url: `/stacks/${stackId}/ignored-services`, data: { services } });
}

export interface CloudflareDomainCheck {
	domain: string;
	zone: string | null;
	/** Falls inside a zone this token can see. */
	inZone: boolean;
	exists: boolean;
	type: string | null;
	content: string | null;
	proxied: boolean | null;
	/** An A record already pointing at this server. */
	pointsHere: boolean;
	error?: string;
}

/** Read-only: what Cloudflare currently holds for these domains. */
export async function checkCloudflareDomains(
	domains: string[],
): Promise<{ configured: boolean; serverIp: string | null; domains: CloudflareDomainCheck[] }> {
	return await api.post({ url: "/comphost/cloudflare/check", data: { domains } });
}

/**
 * Mint a single-use ticket for the terminal WebSocket. A browser socket can't
 * send an Authorization header, and a session JWT in the URL would be recorded
 * in access logs and browser history — so the ticket goes there instead.
 */
export async function createTerminalTicket(
	stackId: number,
	service: string,
	shell?: string,
): Promise<{ ticket: string; expiresIn: number }> {
	return await api.post({ url: `/stacks/${stackId}/terminal-ticket`, data: { service, shell } });
}

// --- SMTP relay ---------------------------------------------------------------

export type SmtpSecurity = "none" | "starttls" | "tls";

export interface SmtpUpstream {
	id: number;
	name: string;
	host: string;
	port: number;
	security: SmtpSecurity;
	username: string;
	/** The password is never returned; this says whether one is stored. */
	hasPassword: boolean;
}

export interface SmtpRoute {
	id: number;
	/** An address, "@domain" or "*" */
	match: string;
	upstreamId: number;
	/** When set, the sender is rewritten to this address */
	rewriteFrom: string;
	keepReplyTo: boolean;
}

export interface SmtpRelayConfig {
	enabled: boolean;
	maxSizeMb: number;
	/** Sender for CompHost's own notices (backup failures); needs a route */
	systemFrom: string;
	/** Containers outside managed stacks may send too */
	allowOtherContainers: boolean;
	/** Stacks allowed to send, with the senders they're limited to (none: any) */
	stacks: { stackId: number; name: string; senders: string[] }[];
	status: {
		listening: boolean;
		subnet: string | null;
		/** Whether this container answers to "smtp" on the comphost network */
		alias: "ok" | "added" | "conflict" | "unknown";
		error: string | null;
	};
	upstreams: SmtpUpstream[];
	routes: SmtpRoute[];
	recent: {
		at: string;
		from: string;
		to: number;
		ok: boolean;
		upstream?: string;
		route?: string;
		error?: string;
		test?: boolean;
		/** The stack (or container) that sent it */
		stack?: string | null;
	}[];
}

export async function getSmtpRelay(): Promise<SmtpRelayConfig> {
	return await api.get({ url: "/comphost/smtp" });
}

export async function setSmtpRelay(data: {
	enabled?: boolean;
	maxSizeMb?: number;
	systemFrom?: string;
	allowOtherContainers?: boolean;
}): Promise<SmtpRelayConfig> {
	return await api.post({ url: "/comphost/smtp", data });
}

export interface StackMailRelay {
	/** The relay itself is on */
	relayEnabled: boolean;
	/** This stack may send */
	enabled: boolean;
	/** Only these senders ("a@b.c", "@b.c"); none: any sender with a route */
	senders: string[];
}

export async function getStackMailRelay(stackId: number): Promise<StackMailRelay> {
	return await api.get({ url: `/stacks/${stackId}/mail-relay` });
}

/** Admins: let a stack send through the relay, optionally only as some senders. */
export async function setStackMailRelay(
	stackId: number,
	data: { enabled: boolean; senders: string[] },
): Promise<StackMailRelay> {
	return await api.put({ url: `/stacks/${stackId}/mail-relay`, data });
}

/** Create (no id) or update an upstream; an empty password keeps the stored one. */
export async function saveSmtpUpstream(
	data: Omit<SmtpUpstream, "id" | "hasPassword"> & { id?: number; password?: string },
): Promise<SmtpRelayConfig> {
	const { id, ...body } = data;
	return id
		? await api.put({ url: `/comphost/smtp/upstreams/${id}`, data: body })
		: await api.post({ url: "/comphost/smtp/upstreams", data: body });
}

export async function deleteSmtpUpstream(id: number): Promise<SmtpRelayConfig> {
	return await api.del({ url: `/comphost/smtp/upstreams/${id}` });
}

export async function testSmtpUpstream(id: number): Promise<{ ok: boolean; error?: string }> {
	return await api.post({ url: `/comphost/smtp/upstreams/${id}/test` });
}

export async function saveSmtpRoute(data: Omit<SmtpRoute, "id"> & { id?: number }): Promise<SmtpRelayConfig> {
	const { id, ...body } = data;
	return id
		? await api.put({ url: `/comphost/smtp/routes/${id}`, data: body })
		: await api.post({ url: "/comphost/smtp/routes", data: body });
}

export async function deleteSmtpRoute(id: number): Promise<SmtpRelayConfig> {
	return await api.del({ url: `/comphost/smtp/routes/${id}` });
}

export async function sendSmtpTest(data: { from: string; to: string }): Promise<{
	ok: boolean;
	error?: string;
	upstream?: string;
	route?: string;
	from?: string;
}> {
	return await api.post({ url: "/comphost/smtp/test", data });
}

/** A new SSH key pair for a stack's .env, made by ssh-keygen on the server; nothing is kept there. */
export async function generateStackSshKey(
	stackId: number,
	type: "ed25519" | "rsa",
	peerId = 0,
): Promise<{ privateKey: string; publicKey: string; type: string }> {
	return await api.post({ url: `${stackUrl(stackId, peerId)}/env/ssh-keygen`, data: { type } });
}

/** The compose policy and a stack: does it apply to me; is the stack exempt. */
export async function getStackPolicy(stackId: number): Promise<{ applies: boolean; exempt: boolean }> {
	return await api.get({ url: `/stacks/${stackId}/policy` });
}

/** Admins: exempt a stack from the compose policy, or not. */
export async function setStackPolicyExempt(stackId: number, exempt: boolean): Promise<{ exempt: boolean }> {
	return await api.put({ url: `/stacks/${stackId}/policy`, data: { exempt } });
}

export interface SecretKeyStatus {
	/** where the key for stored secrets comes from */
	source: "env" | "file";
	/** the key in use doesn't open what's stored */
	mismatch: boolean;
	file: string;
	fileExists: boolean;
	/** secrets that couldn't be opened since the start */
	unreadable: number;
	/** COMPHOST_SECRET_KEY holds the same key as the file, so the file can go */
	envMatchesFile: boolean;
}

export async function getSecretKeyStatus(): Promise<SecretKeyStatus> {
	return await api.get({ url: "/comphost/secret-key" });
}

/** The key file's content as a line for .env (asks for the admin's password again). */
export async function revealSecretKey(password: string): Promise<{ key: string; line: string }> {
	return await api.post({ url: "/comphost/secret-key/reveal", data: { password } });
}

export async function removeSecretKeyFile(): Promise<SecretKeyStatus> {
	return await api.del({ url: "/comphost/secret-key/file" });
}
