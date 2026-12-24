export interface AppVersion {
	major: number;
	minor: number;
	revision: number;
}

export interface UserPermissions {
	id?: number;
	createdOn?: string;
	modifiedOn?: string;
	userId?: number;
	visibility: string;
	proxyHosts: string;
	redirectionHosts: string;
	deadHosts: string;
	streams: string;
	accessLists: string;
	certificates: string;
	stacks: string;
	/** How many stacks the user may own; null = no limit */
	stackQuota?: number | null;
	/** May open a shell in a stack's containers */
	stackConsole?: boolean;
	/** May publish a stack on a domain or port */
	stackExpose?: boolean;
	/** Trusted with the host: their compose files aren't checked by the compose policy */
	stackTrusted?: boolean;
	/** Host ports they may publish ("20000-20099, 25565"); empty: none */
	stackPorts?: string;
	/** May build images */
	stackBuild?: boolean;
	/** Registries images may come from; empty: any */
	stackRegistries?: string;
	stackMaxMemoryMb?: number | null;
	stackMaxCpus?: number | null;
	stackMaxContainers?: number | null;
}

export type StackRole = "viewer" | "operator" | "editor" | "owner";

/** What the current user may do with one stack (from their role and rights). */
export interface StackAccess {
	role: StackRole;
	operate: boolean;
	edit: boolean;
	console: boolean;
	expose: boolean;
	delete: boolean;
	manageAccess: boolean;
}

export interface StackExposure {
	type: "proxy" | "stream";
	id: number;
	service: string | null;
	domains?: string[];
	incomingPort?: number;
	target: string;
	ssl?: boolean;
	protocols?: string[];
}

export interface Stack {
	id: number;
	createdOn: string;
	modifiedOn: string;
	ownerUserId: number;
	name: string;
	composeFileName: string;
	/** Status code: 0 unknown, 1 draft, 2 created, 3 running, 4 exited, 5 partial */
	status: number;
	/** Raw aggregate from `docker compose ls`, e.g. "exited(1), running(2)". */
	statusText?: string | null;
	/** Services excluded from the status calculation (one-shot containers). */
	ignoreServices?: string[];
	meta: Record<string, any>;
	/** Present on single-stack GET; the compose YAML read from disk */
	composeContent?: string;
	/** Fingerprint of the compose file, for editors: to notice when it changed meanwhile. */
	composeVersion?: string;
	/** Domains/ports this stack is published as (proxy + stream hosts). */
	exposures?: StackExposure[];
	/** Cached count from the last image-update check (null = never checked). */
	updateCount?: number | null;
	updateCheckedOn?: string | null;
	/** Drift findings that need a person (list only) */
	driftCount?: number;
	/** On create: required variables still without a value in .env */
	missingRequired?: string[];
	/** "failed" when an enabled backup policy's last run failed (list only) */
	backupStatus?: string | null;
	/** The current user's role and abilities on this stack */
	access?: StackAccess | null;
	// Expansions:
	owner?: User;
}

export interface User {
	id: number;
	createdOn: string;
	modifiedOn: string;
	isDisabled: boolean;
	email: string;
	name: string;
	nickname: string;
	avatar: string;
	roles: string[];
	permissions?: UserPermissions;
}

export interface AuditLog {
	id: number;
	createdOn: string;
	modifiedOn: string;
	userId: number;
	objectType: string;
	objectId: number;
	action: string;
	meta: Record<string, any>;
	// Expansions:
	user?: User;
}

export interface AccessList {
	id?: number;
	createdOn?: string;
	modifiedOn?: string;
	ownerUserId: number;
	name: string;
	meta: Record<string, any>;
	satisfyAny: boolean;
	passAuth: boolean;
	proxyHostCount?: number;
	// Expansions:
	owner?: User;
	items?: AccessListItem[];
	clients?: AccessListClient[];
}

export interface AccessListItem {
	id?: number;
	createdOn?: string;
	modifiedOn?: string;
	accessListId?: number;
	username: string;
	password: string;
	meta?: Record<string, any>;
	hint?: string;
}

export type AccessListClient = {
	id?: number;
	createdOn?: string;
	modifiedOn?: string;
	accessListId?: number;
	address: string;
	directive: "allow" | "deny";
	meta?: Record<string, any>;
};

export interface Certificate {
	id: number;
	createdOn: string;
	modifiedOn: string;
	ownerUserId: number;
	provider: string;
	niceName: string;
	domainNames: string[];
	expiresOn: string;
	meta: Record<string, any>;
	owner?: User;
	proxyHosts?: ProxyHost[];
	deadHosts?: DeadHost[];
	redirectionHosts?: RedirectionHost[];
}

export interface ProxyLocation {
	path: string;
	advancedConfig: string;
	forwardScheme: string;
	forwardHost: string;
	forwardPort: number;
}

export interface ProxyHost {
	id: number;
	createdOn: string;
	modifiedOn: string;
	ownerUserId: number;
	domainNames: string[];
	forwardScheme: string;
	forwardHost: string;
	forwardPort: number;
	accessListId: number;
	certificateId: number;
	sslForced: boolean;
	cachingEnabled: boolean;
	blockExploits: boolean;
	advancedConfig: string;
	meta: Record<string, any>;
	allowWebsocketUpgrade: boolean;
	http2Support: boolean;
	enabled: boolean;
	locations?: ProxyLocation[];
	hstsEnabled: boolean;
	hstsSubdomains: boolean;
	trustForwardedProto: boolean;
	// Expansions:
	owner?: User;
	accessList?: AccessList;
	certificate?: Certificate;
}

export interface DeadHost {
	id: number;
	createdOn: string;
	modifiedOn: string;
	ownerUserId: number;
	domainNames: string[];
	certificateId: number;
	sslForced: boolean;
	advancedConfig: string;
	meta: Record<string, any>;
	http2Support: boolean;
	enabled: boolean;
	hstsEnabled: boolean;
	hstsSubdomains: boolean;
	// Expansions:
	owner?: User;
	certificate?: Certificate;
}

export interface RedirectionHost {
	id: number;
	createdOn: string;
	modifiedOn: string;
	ownerUserId: number;
	domainNames: string[];
	forwardDomainName: string;
	preservePath: boolean;
	certificateId: number;
	sslForced: boolean;
	blockExploits: boolean;
	advancedConfig: string;
	meta: Record<string, any>;
	http2Support: boolean;
	forwardScheme: string;
	forwardHttpCode: number;
	enabled: boolean;
	hstsEnabled: boolean;
	hstsSubdomains: boolean;
	// Expansions:
	owner?: User;
	certificate?: Certificate;
}

export interface Stream {
	id: number;
	createdOn: string;
	modifiedOn: string;
	ownerUserId: number;
	incomingPort: number;
	forwardingHost: string;
	forwardingPort: number;
	tcpForwarding: boolean;
	udpForwarding: boolean;
	meta: Record<string, any>;
	enabled: boolean;
	certificateId: number;
	// Expansions:
	owner?: User;
	certificate?: Certificate;
}

export interface Setting {
	id: string;
	name?: string;
	description?: string;
	value: string;
	meta?: Record<string, any>;
}

export interface DNSProvider {
	id: string;
	name: string;
	credentials: string;
}
