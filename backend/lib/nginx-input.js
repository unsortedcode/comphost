// Values that end up inside generated nginx config must not be able to add
// directives of their own. The API schemas check most of them, but internal
// callers (publishing a stack, restores, settings copied from a paired server)
// don't go through those schemas — so the host modules check here, whoever calls.
//
// Custom nginx config ("Advanced") is nginx config by definition, and nginx can
// reach the Docker socket and CompHost's data: only admins may set or change it.
import deadHostModel from "../models/dead_host.js";
import proxyHostModel from "../models/proxy_host.js";
import redirectionHostModel from "../models/redirection_host.js";
import errs from "./error.js";

/** A single nginx token: no whitespace, and nothing that ends or opens a directive. */
const TOKEN = /^[^\s;{}"'#\\$`]+$/;
/** A location path may carry a modifier (`= /x`, `~ \.php$`), so spaces are fine. */
const LOCATION = /^[^;{}"'#\r\n`]+$/;

const fail = (what, value) => {
	throw new errs.ValidationError(
		`${what} contains characters that aren't allowed: ${JSON.stringify(String(value)).slice(0, 80)}`,
	);
};

const token = (what, value, { optional = false } = {}) => {
	if (value === undefined || value === null || value === "") {
		if (optional) return;
		throw new errs.ValidationError(`${what} is required`);
	}
	if (String(value).length > 2048 || !TOKEN.test(String(value))) fail(what, value);
};

/** nginx takes `unix:/path` where a host name goes, whatever its case. */
const isSocket = (value) => /^\s*unix:/i.test(String(value ?? ""));

/** Does a proxy host send any of its traffic to a unix socket on this server? */
export const socketTargetsOf = (host) =>
	[host?.forward_host, ...(host?.locations || []).map((l) => l?.forward_host)].filter(isSocket).map(String);

/**
 * A host forwards to a machine, never to a socket: Docker's is within nginx's
 * reach, and whoever can talk to that owns the server. Not for admins either —
 * they have the custom nginx configuration if they really mean it.
 */
export const refuseSocketTargets = (host) => {
	if (socketTargetsOf(host).length) {
		throw new errs.ValidationError("Forward host must be a host name or an IP address, not a unix socket");
	}
};

const port = (what, value) => {
	if (value === undefined || value === null) return;
	const n = Number(value);
	if (!Number.isInteger(n) || n < 1 || n > 65535) throw new errs.ValidationError(`${what} must be a port number`);
};

const scheme = (value) => {
	if (value === undefined || value === null || value === "" || value === "$scheme") return;
	if (!["http", "https", "auto"].includes(String(value)))
		throw new errs.ValidationError("Scheme must be http or https");
};

const domains = (list) => {
	if (list === undefined) return;
	if (!Array.isArray(list)) throw new errs.ValidationError("Domain names must be a list");
	for (const d of list) token("Domain name", d);
};

/** Is the caller an admin? (Internal access counts as admin.) */
export const isAdminAccess = async (access) =>
	access.can("settings:list").then(
		() => true,
		() => false,
	);

const MODELS = { proxy: proxyHostModel, redirection: redirectionHostModel, dead: deadHostModel };

/**
 * Check a host's fields before it's created or updated.
 * @param {Access} access
 * @param {"proxy"|"redirection"|"dead"|"stream"} kind
 * @param {Object} data     the create/update payload
 */
export const checkHostInput = async (access, kind, data) => {
	const d = data || {};
	if (kind === "stream") {
		refuseSocketTargets({ forward_host: d.forwarding_host });
		token("Forward host", d.forwarding_host, { optional: d.forwarding_host === undefined });
		port("Forward port", d.forwarding_port);
		port("Incoming port", d.incoming_port);
		return;
	}
	domains(d.domain_names);
	if (kind === "proxy") {
		refuseSocketTargets(d);
		token("Forward host", d.forward_host, { optional: d.forward_host === undefined });
		port("Forward port", d.forward_port);
		scheme(d.forward_scheme);
		for (const l of d.locations || []) {
			if (!l.path || !LOCATION.test(String(l.path)) || String(l.path).length > 512) fail("Location path", l.path);
			token("Location forward host", l.forward_host);
			port("Location forward port", l.forward_port);
			scheme(l.forward_scheme);
			if (l.forward_path !== undefined && l.forward_path !== "" && !TOKEN.test(String(l.forward_path))) {
				fail("Location forward path", l.forward_path);
			}
		}
	}
	if (kind === "redirection") {
		token("Forward domain", d.forward_domain_name, { optional: d.forward_domain_name === undefined });
		scheme(d.forward_scheme);
	}

	// Custom nginx config: admins only. A non-admin may save a host whose custom
	// config an admin wrote, as long as it stays exactly as it is.
	const wantsAdvanced =
		(d.advanced_config !== undefined && String(d.advanced_config).trim() !== "") ||
		(d.locations || []).some((l) => l.advanced_config && String(l.advanced_config).trim() !== "");
	if (!wantsAdvanced || (await isAdminAccess(access))) return;
	const existing = d.id ? await MODELS[kind].query().findById(d.id) : null;
	const same = (a, b) => String(a || "").trim() === String(b || "").trim();
	const advancedSame = d.advanced_config === undefined || same(d.advanced_config, existing?.advanced_config);
	const existingLocations = existing?.locations || [];
	const locationsSame = (d.locations || []).every(
		(l) =>
			!l.advanced_config ||
			existingLocations.some((e) => e.path === l.path && same(e.advanced_config, l.advanced_config)),
	);
	if (!existing || !advancedSame || !locationsSame) {
		throw new errs.ValidationError("Custom nginx configuration can only be set by an admin");
	}
};

/** A redirect target for the default site (a URL, no nginx syntax). */
export const checkRedirectTarget = (value) => token("Redirect address", value);
