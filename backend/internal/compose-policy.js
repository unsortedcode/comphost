// Compose policy for people who aren't trusted with the host.
//
// Whoever can save a compose file (or the .env it reads) can start a container
// that mounts /, the Docker socket, or runs privileged. For everyone but admins
// and users an admin marked trusted, every compose file they save or deploy is
// checked here, on what compose itself resolves, and anything that would reach
// outside the stack is refused with the rule it broke.
//
// Resolution runs `docker compose config` in a throwaway container that sees
// only the stack's folder (and the shared global.env): no network, no host
// files, a clean environment. Includes, extends and env files outside the
// folder simply don't exist there, and `${VAR}` can't read CompHost's own
// environment. Paths are then checked on this side, symlinks resolved.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { envNames } from "../lib/compose/env-file.js";
import orchestrator from "../lib/compose/orchestrator.js";
import errs from "../lib/error.js";
import { isAdminAccess } from "../lib/nginx-input.js";
import { global as logger } from "../logger.js";
import stackModel from "../models/stack.js";
import streamModel from "../models/stream.js";
import userPermissionModel from "../models/user_permission.js";
import internalAuditLog from "./audit-log.js";

const COMPHOST_NETWORK = process.env.COMPHOST_NETWORK || "comphost";
const CAP_ALLOW = new Set(["NET_BIND_SERVICE", "CHOWN", "SETUID", "SETGID", "DAC_OVERRIDE", "FOWNER", "KILL"]);
const SYSCTL_ALLOW = new Set(["net.ipv4.ip_unprivileged_port_start", "net.core.somaxconn"]);
/** CompHost's own ports: proxy, admin, mail relay. */
const RESERVED_PORTS = [80, 81, 443, 25, 587];
const RESERVED_NAMES = new Set(["smtp", "comphost"]);
/** Sockets that hand over a container runtime, wherever they're mounted from. */
const SOCKET =
	/(^|\/)(docker|containerd|podman|crio|cri-dockerd)\.sock$|^\/(var\/)?run\/(docker|containerd|podman|crio)(\/|$)/;
/** .env keys compose itself obeys: which files to load, which daemon to talk to. */
const ENV_KEYS_REFUSED =
	/^(COMPOSE_[A-Z0-9_]+|DOCKER_HOST|DOCKER_CONTEXT|DOCKER_CONFIG|DOCKER_CERT_PATH|DOCKER_TLS_VERIFY)$/;
/** Files compose loads on its own from a stack folder. */
const COMPOSE_FILES = [
	"compose.yaml",
	"compose.yml",
	"docker-compose.yaml",
	"docker-compose.yml",
	"compose.override.yaml",
	"compose.override.yml",
	"docker-compose.override.yaml",
	"docker-compose.override.yml",
];
const RESOLVE_TIMEOUT_MS = 60 * 1000;

export const RULES = {
	resolve: "compose can't resolve the file (or it reaches for something outside the stack folder)",
	"project-name": "a project name other than the stack's own",
	"env-compose": ".env settings that change which files compose loads or which Docker it talks to",
	privileged: "privileged containers",
	"cap-add": "capabilities beyond the usual few",
	"security-opt": "security options that loosen confinement",
	devices: "host devices and GPUs",
	namespaces: "the host's network, process, IPC or user namespaces, or another container's",
	runtime: "another container runtime or cgroup parent",
	sysctls: "kernel settings",
	"bind-outside": "files and folders outside the stack folder",
	"docker-socket": "the Docker (or another runtime's) socket",
	"volume-type": "mount types other than bind, volume and tmpfs",
	"volume-driver": "volume drivers or options that reach the host's disk",
	"external-volume": "volumes of other stacks",
	"volumes-from": "volumes of containers outside the stack",
	"secret-env": "secrets and configs read from CompHost's environment",
	ports: "published ports outside the range an admin granted",
	"ports-taken": "ports CompHost or another stack already uses",
	"networks-external": "networks other than comphost",
	"network-driver": "network drivers or options other than the default bridge",
	"comphost-alias": "names on the comphost network that are reserved or taken",
	build: "building images",
	"image-registry": "images from registries an admin didn't allow",
	"labels-comphost": "comphost.* labels",
	limits: "services without memory and CPU limits, or over the limits an admin set",
};

// --- who is checked -----------------------------------------------------------

const parseRanges = (text) =>
	String(text || "")
		.split(/[\s,]+/)
		.filter(Boolean)
		.map((part) => {
			const [a, b] = part.split("-").map((n) => Number.parseInt(n, 10));
			return Number.isInteger(a) ? [a, Number.isInteger(b) ? b : a] : null;
		})
		.filter((r) => r && r[0] >= 1 && r[1] <= 65535 && r[0] <= r[1]);

const listOf = (text) =>
	String(text || "")
		.split(/[\s,]+/)
		.map((x) => x.trim().toLowerCase())
		.filter(Boolean);

/**
 * The policy that applies to the caller, or null when they're trusted (admins,
 * CompHost itself, users an admin marked trusted).
 */
const policyFor = async (access) => {
	if (await isAdminAccess(access)) return null;
	const userId = access.token.getUserId(0);
	const p = await userPermissionModel.query().where("user_id", userId).first();
	if (p?.stack_trusted) return null;
	const num = (v) => (v === null || v === undefined || v === "" ? null : Number(v));
	return {
		userId,
		ports: parseRanges(p?.stack_ports),
		build: !!p?.stack_build,
		registries: listOf(p?.stack_registries),
		maxMemoryMb: num(p?.stack_max_memory_mb),
		maxCpus: num(p?.stack_max_cpus),
		maxContainers: num(p?.stack_max_containers),
	};
};

// --- paths --------------------------------------------------------------------

/** The real path of p, or of its nearest existing parent with the rest appended (compose creates missing bind sources). */
const realish = (p) => {
	let cur = path.resolve(p);
	const rest = [];
	for (;;) {
		try {
			return path.join(fs.realpathSync(cur), ...[...rest].reverse());
		} catch {
			const parent = path.dirname(cur);
			if (parent === cur) return path.resolve(p);
			rest.push(path.basename(cur));
			cur = parent;
		}
	}
};

const inside = (dir, p) => {
	const d = realish(dir);
	const r = realish(p);
	return r === d || r.startsWith(d.endsWith("/") ? d : `${d}/`);
};

/** What compose reads for a stack folder, as one fingerprint: a change anywhere is a change. */
export const fingerprintOf = (dir) => {
	const h = createHash("sha256");
	for (const f of [
		...COMPOSE_FILES.map((n) => path.join(dir, n)),
		path.join(dir, ".env"),
		path.join(dir, "..", "global.env"),
	]) {
		if (!fs.existsSync(f)) continue;
		h.update(`${path.basename(f)}\0`);
		h.update(fs.readFileSync(f));
		h.update("\0");
	}
	return h.digest("hex");
};

// --- resolving ----------------------------------------------------------------

/**
 * `docker compose config` for a stack folder, in a sandbox that sees nothing
 * else. `composeFile`/`envFile` point at the files to check (candidates for a
 * save); without them compose finds its files the way a deploy does.
 */
const resolveModel = async (dir, { composeFile, envFile } = {}) => {
	const image = orchestrator.selfImage();
	const globalEnv = path.join(orchestrator.getStacksDir(), "global.env");
	const envFiles = [];
	if (fs.existsSync(globalEnv)) envFiles.push(globalEnv);
	if (envFile) envFiles.push(envFile);
	else if (envFiles.length && fs.existsSync(path.join(dir, ".env"))) envFiles.push(path.join(dir, ".env"));
	const args = [
		"run",
		"--rm",
		"--network",
		"none",
		"--read-only",
		"--cap-drop",
		"ALL",
		"--security-opt",
		"no-new-privileges",
		// As CompHost's own user: the stack's files are private to it, and
		// without capabilities even root couldn't read them.
		"--user",
		`${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
		"-e",
		"HOME=/nonexistent",
		"-v",
		`${dir}:${dir}:ro`,
		...(fs.existsSync(globalEnv) ? ["-v", `${globalEnv}:${globalEnv}:ro`] : []),
		"-w",
		dir,
		"--entrypoint",
		"docker",
		image,
		"compose",
		...envFiles.flatMap((f) => ["--env-file", f]),
		...(composeFile ? ["-f", composeFile] : []),
		"--profile",
		"*",
		"config",
		"--format",
		"json",
	];
	const res = await Promise.race([
		orchestrator.run(args),
		new Promise((resolve) =>
			setTimeout(() => resolve({ exitCode: -1, stdout: "", stderr: "timed out" }), RESOLVE_TIMEOUT_MS),
		),
	]);
	if (res.exitCode !== 0) {
		const why = (res.stderr || res.stdout || "").trim().split(/\r?\n/).pop() || "unknown error";
		return { error: why.replaceAll(dir, ".") };
	}
	try {
		return { model: JSON.parse(res.stdout) };
	} catch {
		return { error: "compose printed something that isn't JSON" };
	}
};

// --- facts about the server ---------------------------------------------------

/** Host ports and comphost-network names other stacks and CompHost already use. */
const liveFacts = async (project) => {
	const ports = new Set(RESERVED_PORTS.map((p) => `${p}/tcp`));
	for (const p of RESERVED_PORTS) ports.add(`${p}/udp`);
	for (const s of await streamModel.query().where("is_deleted", 0)) {
		if (s.tcp_forwarding) ports.add(`${s.incoming_port}/tcp`);
		if (s.udp_forwarding) ports.add(`${s.incoming_port}/udp`);
	}
	const names = new Set(RESERVED_NAMES);
	for (const c of await orchestrator.composeContainers().catch(() => [])) {
		if (c.project === project) continue;
		for (const p of c.published || []) ports.add(p);
		const net = c.networks?.[COMPHOST_NETWORK];
		if (net) {
			names.add(c.name.toLowerCase());
			for (const a of net.aliases || []) names.add(String(a).toLowerCase());
		}
	}
	// Containers that aren't compose projects (CompHost itself, helpers).
	const inspect = await orchestrator
		.run(["network", "inspect", COMPHOST_NETWORK, "--format", "{{range .Containers}}{{.Name}}\n{{end}}"])
		.catch(() => ({ stdout: "" }));
	for (const n of inspect.stdout.split("\n").map((x) => x.trim().toLowerCase())) {
		if (n && !n.startsWith(`${project}-`) && !n.startsWith(`${project}_`)) names.add(n);
	}
	return { ports, names };
};

// --- rules --------------------------------------------------------------------

const registryOf = (image) => {
	const ref = String(image || "").split("@")[0];
	const first = ref.split("/")[0];
	return ref.includes("/") && (first.includes(".") || first.includes(":") || first === "localhost")
		? first.toLowerCase()
		: "docker.io";
};

const bytesOf = (v) => {
	const n = Number(v);
	return Number.isFinite(n) && n > 0 ? n : null;
};

const isRemote = (ctx) => /^[a-z][a-z0-9+.-]*:\/\//i.test(ctx) || /^git@/.test(ctx) || /^github\.com\//.test(ctx);

/** Memory (MB), CPUs and containers a resolved model asks for; null where a service leaves them open. */
export const usageOf = (model) => {
	let memoryMb = 0;
	let cpus = 0;
	let containers = 0;
	let open = false;
	for (const s of Object.values(model?.services || {})) {
		const replicas = Number(s.deploy?.replicas ?? s.scale ?? 1) || 1;
		const mem = bytesOf(s.mem_limit) ?? bytesOf(s.deploy?.resources?.limits?.memory);
		const cpu = Number(s.cpus || s.deploy?.resources?.limits?.cpus || 0) || null;
		if (!mem || !cpu) open = true;
		memoryMb += ((mem || 0) / 1048576) * replicas;
		cpus += (cpu || 0) * replicas;
		containers += replicas;
	}
	return { memoryMb: Math.round(memoryMb), cpus: Math.round(cpus * 100) / 100, containers, open };
};

/**
 * Every rule the resolved model breaks.
 * @returns {{rule: string, where: string, message: string}[]}
 */
const evaluate = (model, { dir, project, policy, live, others }) => {
	const out = [];
	const add = (rule, where, message) => out.push({ rule, where, message });
	const services = model.services || {};
	const topVolumes = model.volumes || {};
	const topNetworks = model.networks || {};

	if (model.name && model.name !== project) {
		add("project-name", "name", `names the project "${model.name}"; it has to stay "${project}"`);
	}

	for (const [name, s] of Object.entries(services)) {
		const at = `services.${name}`;
		if (s.privileged) add("privileged", `${at}.privileged`, "runs privileged");
		for (const hook of [...(s.post_start || []), ...(s.pre_stop || [])]) {
			if (hook?.privileged) add("privileged", `${at}`, "has a privileged lifecycle hook");
		}
		for (const cap of s.cap_add || []) {
			const c = String(cap).toUpperCase().replace(/^CAP_/, "");
			if (!CAP_ALLOW.has(c)) add("cap-add", `${at}.cap_add`, `adds ${c}`);
		}
		for (const opt of s.security_opt || []) {
			if (!/^no-new-privileges([:=]true)?$/i.test(String(opt)))
				add("security-opt", `${at}.security_opt`, `sets ${opt}`);
		}
		if (s.devices?.length || s.device_cgroup_rules?.length || s.gpus?.length) {
			add("devices", `${at}.devices`, "uses host devices");
		}
		if (s.deploy?.resources?.reservations?.devices?.length)
			add("devices", `${at}.deploy`, "reserves host devices (GPUs)");
		const nm = String(s.network_mode || "");
		if (nm === "host" || nm.startsWith("container:"))
			add("namespaces", `${at}.network_mode`, `uses network_mode ${nm}`);
		if (nm.startsWith("service:") && !services[nm.slice(8)])
			add("namespaces", `${at}.network_mode`, `joins ${nm}, not in this stack`);
		for (const key of ["pid", "ipc", "uts", "userns_mode", "cgroup"]) {
			const v = String(s[key] || "");
			if (v === "host" || v.startsWith("container:")) add("namespaces", `${at}.${key}`, `uses ${key} ${v}`);
		}
		if (s.runtime) add("runtime", `${at}.runtime`, `uses the ${s.runtime} runtime`);
		if (s.cgroup_parent) add("runtime", `${at}.cgroup_parent`, `sets cgroup_parent ${s.cgroup_parent}`);
		for (const k of Object.keys(s.sysctls || {})) {
			if (!SYSCTL_ALLOW.has(k)) add("sysctls", `${at}.sysctls`, `sets ${k}`);
		}

		(s.volumes || []).forEach((v, i) => {
			const where = `${at}.volumes[${i}]`;
			if (v.type === "bind") {
				const src = String(v.source || "");
				const real = realish(src);
				if (SOCKET.test(src) || SOCKET.test(real)) add("docker-socket", where, `mounts ${src}`);
				else if (!inside(dir, src)) add("bind-outside", where, `mounts ${real}, outside the stack folder`);
			} else if (v.type !== "volume" && v.type !== "tmpfs") {
				add("volume-type", where, `uses a ${v.type} mount`);
			}
		});
		for (const vf of s.volumes_from || []) {
			if (String(vf).startsWith("container:"))
				add("volumes-from", `${at}.volumes_from`, `takes volumes from ${vf}`);
		}

		(s.ports || []).forEach((p, i) => {
			const where = `${at}.ports[${i}]`;
			const proto = p.protocol || "tcp";
			const published = Number.parseInt(p.published, 10);
			if (!Number.isInteger(published)) {
				add("ports", where, `publishes container port ${p.target} on a random host port`);
				return;
			}
			if (!policy.ports.some(([a, b]) => published >= a && published <= b)) {
				add(
					"ports",
					where,
					policy.ports.length
						? `publishes port ${published}, outside ${policy.ports.map(([a, b]) => (a === b ? a : `${a}-${b}`)).join(", ")}`
						: `publishes port ${published}; publish through Expose instead, or ask an admin for a port range`,
				);
			} else if (live.ports.has(`${published}/${proto}`)) {
				add("ports-taken", where, `port ${published}/${proto} is already in use`);
			}
		});

		for (const [net, cfg] of Object.entries(s.networks || {})) {
			const top = topNetworks[net] || {};
			const realName = top.name || net;
			if (top.external && realName !== COMPHOST_NETWORK) {
				add("networks-external", `${at}.networks.${net}`, `joins the network ${realName}`);
			}
			if (realName === COMPHOST_NETWORK) {
				for (const n of [name, ...(cfg?.aliases || []), ...(s.container_name ? [s.container_name] : [])]) {
					const lower = String(n).toLowerCase();
					if (live.names.has(lower)) {
						add(
							"comphost-alias",
							`${at}.networks.${net}`,
							`would answer to "${n}" on ${COMPHOST_NETWORK}, which is reserved or taken`,
						);
					}
				}
			}
		}

		if (s.build) {
			if (!policy.build) {
				add("build", `${at}.build`, "builds an image");
			} else {
				const ctx = String(s.build.context || ".");
				if (isRemote(ctx)) add("build", `${at}.build.context`, `builds from ${ctx}`);
				else if (!inside(dir, ctx))
					add("bind-outside", `${at}.build.context`, `builds from ${realish(ctx)}, outside the stack folder`);
				for (const [k, c] of Object.entries(s.build.additional_contexts || {})) {
					const v = String(c);
					if (v.startsWith("service:") || v.startsWith("docker-image://")) continue;
					if (isRemote(v) || !inside(dir, v))
						add("bind-outside", `${at}.build.additional_contexts.${k}`, `uses ${v}`);
				}
				if (s.build.ssh?.length) add("build", `${at}.build.ssh`, "forwards SSH into the build");
				if (s.build.network === "host") add("namespaces", `${at}.build.network`, "builds on the host network");
				if (s.build.privileged || s.build.entitlements?.length)
					add("privileged", `${at}.build`, "builds privileged");
			}
		}

		if (policy.registries.length && s.image) {
			const reg = registryOf(s.image);
			if (!policy.registries.includes(reg)) add("image-registry", `${at}.image`, `pulls from ${reg}`);
		}

		for (const label of Object.keys(s.labels || {})) {
			if (label.toLowerCase().startsWith("comphost.")) add("labels-comphost", `${at}.labels`, `sets ${label}`);
		}
	}

	for (const [name, v] of Object.entries(topVolumes)) {
		const where = `volumes.${name}`;
		if (v.external) {
			if (!String(v.name || name).startsWith(`${project}_`))
				add("external-volume", where, `uses the volume ${v.name || name}`);
			continue;
		}
		if (v.driver && v.driver !== "local") add("volume-driver", where, `uses the ${v.driver} driver`);
		const opts = v.driver_opts || {};
		if (opts.device || /\bbind\b/.test(String(opts.o || "")))
			add("volume-driver", where, `binds ${opts.device || "a host path"}`);
	}

	for (const [name, n] of Object.entries(topNetworks)) {
		if (n.external) continue;
		if (n.driver && n.driver !== "bridge") add("network-driver", `networks.${name}`, `uses the ${n.driver} driver`);
		if (Object.keys(n.driver_opts || {}).length) add("network-driver", `networks.${name}`, "sets driver options");
	}

	for (const kind of ["secrets", "configs"]) {
		for (const [name, x] of Object.entries(model[kind] || {})) {
			const where = `${kind}.${name}`;
			if (x.environment) add("secret-env", where, `reads ${x.environment} from CompHost's environment`);
			if (x.file && !inside(dir, x.file))
				add("bind-outside", where, `reads ${realish(x.file)}, outside the stack folder`);
			if (x.external) add("secret-env", where, "is external");
		}
	}

	// Limits, when an admin set any.
	if (policy.maxMemoryMb !== null || policy.maxCpus !== null || policy.maxContainers !== null) {
		const use = usageOf(model);
		if ((policy.maxMemoryMb !== null || policy.maxCpus !== null) && use.open) {
			add("limits", "services", "every service needs a memory and a CPU limit (mem_limit and cpus)");
		}
		const total = {
			memoryMb: use.memoryMb + others.memoryMb,
			cpus: use.cpus + others.cpus,
			containers: use.containers + others.containers,
		};
		if (policy.maxMemoryMb !== null && total.memoryMb > policy.maxMemoryMb) {
			add(
				"limits",
				"services",
				`would bring your stacks to ${total.memoryMb} MB of memory; the limit is ${policy.maxMemoryMb} MB`,
			);
		}
		if (policy.maxCpus !== null && total.cpus > policy.maxCpus) {
			add("limits", "services", `would bring your stacks to ${total.cpus} CPUs; the limit is ${policy.maxCpus}`);
		}
		if (policy.maxContainers !== null && total.containers > policy.maxContainers) {
			add(
				"limits",
				"services",
				`would bring your stacks to ${total.containers} containers; the limit is ${policy.maxContainers}`,
			);
		}
	}
	return out;
};

/**
 * .env settings compose itself would obey: every name it reads from the file
 * (also NAME: value, and one behind a quoted value on the same line), and any
 * line that starts like one, whatever is around it.
 */
const envViolations = (content) => {
	const lines = String(content || "")
		.split(/\r?\n/)
		.map((l) =>
			l
				.replace(/^\s*export\s+/, "")
				.split(/[=:]/)[0]
				.trim(),
		);
	return [...new Set([...envNames(content), ...lines])]
		.filter((k) => ENV_KEYS_REFUSED.test(k))
		.map((k) => ({ rule: "env-compose", where: ".env", message: `sets ${k}` }));
};

// --- the checks -----------------------------------------------------------------

/** What the user's other stacks already take (from their last check, or resolved now). */
const otherUsage = async (policy, stackId) => {
	const total = { memoryMb: 0, cpus: 0, containers: 0 };
	if (policy.maxMemoryMb === null && policy.maxCpus === null && policy.maxContainers === null) return total;
	const stacks = await stackModel.query().where("is_deleted", 0).andWhere("owner_user_id", policy.userId);
	for (const st of stacks) {
		if (st.id === stackId) continue;
		let use = st.meta?.policy_usage;
		if (!use) {
			const dir = st.compose_dir || orchestrator.getStackPath(st.name);
			const r = fs.existsSync(dir) ? await resolveModel(dir) : {};
			use = r.model ? usageOf(r.model) : { memoryMb: 0, cpus: 0, containers: 0 };
		}
		total.memoryMb += use.memoryMb || 0;
		total.cpus += use.cpus || 0;
		total.containers += use.containers || 0;
	}
	return total;
};

const refuse = async (access, stack, violations, action) => {
	await internalAuditLog
		.add(access, {
			action: "refused",
			object_type: "stack",
			object_id: stack.id || 0,
			meta: { name: stack.name, policy: action, rules: [...new Set(violations.map((v) => v.rule))] },
		})
		.catch(() => null);
	const lines = violations.slice(0, 25).map((v) => `${v.where} ${v.message} (${v.rule})`);
	const more = violations.length > 25 ? `\n… and ${violations.length - 25} more` : "";
	throw new errs.ValidationError(`Refused by policy:\n${lines.join("\n")}${more}`);
};

const internalComposePolicy = {
	RULES,

	/** Is the caller held to the policy? (For the UI: what to explain.) */
	appliesTo: async (access) => !!(await policyFor(access)),

	/**
	 * Before saving a compose file or .env: the new content (and the other
	 * file as it is) must pass. Throws with every violation.
	 * @param {Access} access
	 * @param {Object} stack   { id?, name, meta? }
	 * @param {string} dir     the stack's folder
	 * @param {Object} next    { compose?, env? } — what's about to be written
	 */
	assertSave: async (access, stack, dir, next) => {
		const policy = await policyFor(access);
		if (!policy) return { trusted: true };
		if (stack.meta?.policy_exempt) {
			throw new errs.ValidationError(
				"An admin exempted this stack from the compose policy, so only admins and trusted users can change its compose file or .env",
			);
		}
		const created = !fs.existsSync(dir);
		fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
		const tag = randomBytes(6).toString("hex");
		const composeTmp = path.join(dir, `.comphost-policy-${tag}.yaml`);
		const envTmp = path.join(dir, `.comphost-policy-${tag}.env`);
		try {
			// A new compose file is checked under a temporary name; for an .env
			// change compose finds its file the way a deploy would.
			const hasCompose = next.compose !== undefined || !!orchestrator.findComposeFile(dir);
			const composeFile = next.compose !== undefined ? composeTmp : undefined;
			if (next.compose !== undefined) fs.writeFileSync(composeTmp, next.compose, { mode: 0o600 });
			const envContent =
				next.env !== undefined
					? next.env
					: fs.existsSync(path.join(dir, ".env"))
						? fs.readFileSync(path.join(dir, ".env"), "utf8")
						: "";
			fs.writeFileSync(envTmp, envContent, { mode: 0o600 });
			const violations = envViolations(envContent);
			if (!hasCompose) {
				// Only the .env changes and there's no compose file yet: nothing more to check.
				if (violations.length) await refuse(access, stack, violations, "save");
				return { trusted: false };
			}
			const r = await resolveModel(dir, { composeFile, envFile: envTmp });
			if (r.error) violations.push({ rule: "resolve", where: "compose", message: r.error });
			else {
				const live = await liveFacts(stack.name);
				const others = await otherUsage(policy, stack.id);
				violations.push(...evaluate(r.model, { dir, project: stack.name, policy, live, others }));
			}
			if (violations.length) await refuse(access, stack, violations, "save");
			return { trusted: false, usage: r.model ? usageOf(r.model) : null };
		} catch (err) {
			if (created) fs.rmSync(dir, { recursive: true, force: true });
			throw err;
		} finally {
			fs.rmSync(composeTmp, { force: true });
			fs.rmSync(envTmp, { force: true });
		}
	},

	/**
	 * Before deploying or updating: the files as they are on disk must pass,
	 * unless a trusted user accepted exactly these files, or an admin exempted
	 * the stack.
	 */
	assertDeploy: async (access, stack, dir) => {
		const policy = await policyFor(access);
		if (!policy) return;
		if (stack.meta?.policy_exempt) return;
		if (stack.meta?.policy_fingerprint && stack.meta.policy_fingerprint === fingerprintOf(dir)) return;
		const env = fs.existsSync(path.join(dir, ".env")) ? fs.readFileSync(path.join(dir, ".env"), "utf8") : "";
		const violations = envViolations(env);
		const r = await resolveModel(dir);
		if (r.error) violations.push({ rule: "resolve", where: "compose", message: r.error });
		else {
			const live = await liveFacts(stack.name);
			const others = await otherUsage(policy, stack.id);
			violations.push(...evaluate(r.model, { dir, project: stack.name, policy, live, others }));
		}
		if (violations.length) await refuse(access, stack, violations, "deploy");
	},

	/**
	 * After a save or deploy: remember the files a trusted user accepted (so
	 * restricted operators may redeploy them), or what a restricted user's
	 * stack takes (for limits on their other stacks).
	 */
	remember: async (access, stack, dir, usage) => {
		const trusted = !(await policyFor(access));
		const fresh = await stackModel.query().findById(stack.id);
		if (!fresh) return;
		const meta = { ...(fresh.meta || {}) };
		// A restricted user's change makes the files differ anyway; a restricted
		// redeploy of accepted files keeps them accepted.
		if (trusted) meta.policy_fingerprint = fingerprintOf(dir);
		if (usage) meta.policy_usage = usage;
		await stackModel
			.query()
			.patch({ meta })
			.where("id", stack.id)
			.catch((err) => logger.warn(`Compose policy: couldn't note ${stack.name}: ${err.message}`));
	},

	/** Admins: exempt a stack (e.g. a monitoring agent that needs the socket), or not. */
	setExempt: async (access, stackId, exempt) => {
		await access.can("settings:update");
		const stack = await stackModel.query().where("is_deleted", 0).andWhere("id", stackId).first();
		if (!stack) throw new errs.ItemNotFoundError(stackId);
		await stackModel
			.query()
			.patch({ meta: { ...(stack.meta || {}), policy_exempt: !!exempt } })
			.where("id", stack.id);
		await internalAuditLog.add(access, {
			action: "updated",
			object_type: "stack",
			object_id: stack.id,
			meta: { name: stack.name, policy_exempt: !!exempt },
		});
		return { exempt: !!exempt };
	},

	// For the fixture tests.
	_evaluate: evaluate,
	_resolveModel: resolveModel,
	_envViolations: envViolations,
};

export default internalComposePolicy;
