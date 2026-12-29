// Docker Compose orchestration layer.
// Ported (logic) from Dockge (louislam/dockge) backend/stack.ts — MIT licensed —
// but decoupled from socket.io / node-pty. Everything here shells out to the
// `docker compose` CLI via child_process, matching what a user would type.
//
// Two execution styles:
//   - runJson():  one-shot reads (ls/ps), returns parsed JSON.
//   - run():      lifecycle commands (up/down/pull/...), captures output and
//                 resolves {exitCode, stdout, stderr}. Non-zero exit does NOT
//                 throw — a failed `compose up` is a normal signal we surface to
//                 the caller. An optional onData(chunk) callback streams output
//                 live (the seam the future SSE/WebSocket layer plugs into).

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import errs from "../error.js";
import { acceptedComposeFileNames } from "./constants.js";
import { parseImage, remoteDigest } from "./registry-digest.js";

/**
 * Resolve the stacks directory. Mirrors Dockge's DOCKGE_STACKS_DIR.
 * Docker-socket path identity requires this to
 * be identical on host and inside the container.
 * @returns {string}
 */
export const getStacksDir = () => {
	if (process.env.COMPHOST_STACKS_DIR) {
		return process.env.COMPHOST_STACKS_DIR;
	}
	if (process.platform === "win32") {
		// Local dev only; production is always an explicit absolute path.
		return path.join(process.cwd(), "data", "stacks");
	}
	return "/opt/stacks";
};

/**
 * The on-disk path of a named stack.
 * @param   {string} name
 * @param   {string} [stacksDir]
 * @returns {string}
 */
export const getStackPath = (name, stacksDir = getStacksDir()) => path.join(stacksDir, name);

/**
 * Find the compose file inside a stack directory, if any.
 * @param   {string} stackPath
 * @returns {string|null} absolute path to the compose file, or null
 */
export const findComposeFile = (stackPath) => {
	for (const name of acceptedComposeFileNames) {
		const p = path.join(stackPath, name);
		if (fs.existsSync(p)) {
			return p;
		}
	}
	return null;
};

/**
 * Build `docker compose ...` argument list, injecting env-files the way Dockge
 * does: ../global.env (shared) then ./.env (per-stack), when they exist.
 * @param   {string}    stackPath
 * @param   {string}    stacksDir
 * @param   {string}    command      e.g. "up"
 * @param   {...string} extraOptions
 * @returns {string[]}
 */
export const getComposeOptions = (stackPath, stacksDir, command, ...extraOptions) => {
	const options = ["compose", command, ...extraOptions];
	if (fs.existsSync(path.join(stacksDir, "global.env"))) {
		if (fs.existsSync(path.join(stackPath, ".env"))) {
			options.splice(1, 0, "--env-file", "./.env");
		}
		options.splice(1, 0, "--env-file", "../global.env");
	}
	return options;
};

/**
 * CompHost's environment for docker and compose, minus its secrets: compose
 * fills `${VAR}` in a stack's file from it, and a compose file is no place to
 * read the database password or signing keys from.
 */
const SENSITIVE_ENV = /PASSWORD|PASSWD|SECRET|TOKEN|PRIVATE|CREDENTIAL|API_KEY|^DB_|^INITIAL_ADMIN_/i;
export const childEnv = () => ({
	...Object.fromEntries(Object.entries(process.env).filter(([k]) => !SENSITIVE_ENV.test(k))),
	// Mirrors Dockge's node-pty workaround; harmless here.
	UV_USE_IO_URING: "0",
});

/**
 * Run a docker command, capturing output. Never rejects on a non-zero exit code
 * (that is returned in the result); only rejects if the process cannot spawn.
 * A missing working folder is one such case: Node reports it as if docker
 * weren't there ("spawn docker ENOENT"), so it gets an error that says so.
 * @param   {string[]} args
 * @param   {Object}   [opts]
 * @param   {string}   [opts.cwd]
 * @param   {(chunk: string) => void} [opts.onData]  live output stream hook
 * @returns {Promise<{exitCode: number, stdout: string, stderr: string}>}
 */
export const run = (args, opts = {}) =>
	new Promise((resolve, reject) => {
		const child = spawn("docker", args, {
			cwd: opts.cwd,
			env: childEnv(),
		});

		let stdout = "";
		let stderr = "";

		child.stdout.on("data", (d) => {
			const s = d.toString();
			stdout += s;
			if (opts.onData) {
				opts.onData(s);
			}
		});
		child.stderr.on("data", (d) => {
			const s = d.toString();
			stderr += s;
			if (opts.onData) {
				opts.onData(s);
			}
		});
		child.on("error", (err) => {
			const noFolder = err.code === "ENOENT" && opts.cwd && !fs.existsSync(opts.cwd);
			reject(noFolder ? new errs.ValidationError(`The stack's folder is missing: ${opts.cwd}`, err) : err);
		});
		child.on("close", (code) => resolve({ exitCode: code ?? -1, stdout, stderr }));
	});

/**
 * Follow `docker events` for container start/die/destroy and network
 * disconnects, calling onEvent with each parsed event. Returns the child: it
 * exits when the daemon connection drops, so the caller restarts it. (`run`
 * would buffer the endless output.)
 * @param   {(event: Object) => void} onEvent
 * @returns {import("node:child_process").ChildProcess}
 */
export const watchEvents = (onEvent) => {
	const filters = ["type=container", "type=network", "event=start", "event=die", "event=destroy", "event=disconnect"];
	const child = spawn("docker", ["events", "--format", "{{json .}}", ...filters.flatMap((f) => ["--filter", f])], {
		env: childEnv(),
	});
	let buffer = "";
	child.stdout.on("data", (d) => {
		buffer += d.toString();
		let nl = buffer.indexOf("\n");
		while (nl >= 0) {
			const line = buffer.slice(0, nl).trim();
			buffer = buffer.slice(nl + 1);
			if (line) {
				try {
					onEvent(JSON.parse(line));
				} catch {
					// not an event line
				}
			}
			nl = buffer.indexOf("\n");
		}
	});
	child.on("error", () => null);
	return child;
};

/**
 * Spawn a docker command and return the live ChildProcess (for streaming, e.g.
 * `compose logs -f`). Caller is responsible for killing it on client disconnect.
 * @param   {string} stackPath
 * @param   {string} stacksDir
 * @param   {string} command
 * @param   {...string} extra
 * @returns {import("node:child_process").ChildProcess}
 */
export const spawnCompose = (stackPath, stacksDir, command, ...extra) => {
	const child = spawn("docker", getComposeOptions(stackPath, stacksDir, command, ...extra), {
		cwd: stackPath,
		env: childEnv(),
	});
	// If it can't start, "close" follows and ends the stream for the caller.
	child.on("error", () => null);
	return child;
};

/**
 * Tolerant parse of docker's `--format json` output, which is a JSON array in
 * some CLI versions and newline-delimited JSON objects in others.
 * @param   {string} out
 * @returns {Array<Object>}
 */
const parseJsonOutput = (out) => {
	const trimmed = (out || "").trim();
	if (!trimmed) {
		return [];
	}
	try {
		const parsed = JSON.parse(trimmed);
		return Array.isArray(parsed) ? parsed : [parsed];
	} catch {
		// NDJSON fallback
		return trimmed
			.split(/\r?\n/)
			.filter((line) => line.trim())
			.map((line) => JSON.parse(line));
	}
};

/**
 * `docker compose ls --all --format json` — all stacks known to the daemon.
 * @returns {Promise<Array<Object>>}
 */
export const composeLs = async () => {
	const { stdout } = await run(["compose", "ls", "--all", "--format", "json"]);
	return parseJsonOutput(stdout);
};

/**
 * Per-container state for every compose-managed container on the host, in one
 * call. `compose ls` only gives an aggregate per project ("exited(1), running(1)"),
 * which can't be filtered — this is what lets a stack exclude its one-shot
 * services from its status.
 *
 * @returns {Promise<Array<{project: string, service: string, state: string}>>}
 */
export const containerStates = async () => {
	const { stdout, exitCode } = await run([
		"ps",
		"-a",
		"--filter",
		"label=com.docker.compose.project",
		"--format",
		'{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.service"}}\t{{.State}}',
	]);
	if (exitCode !== 0) {
		return [];
	}
	return stdout
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean)
		.map((line) => {
			const [project, service, state] = line.split("\t");
			return { project, service, state: (state || "").toLowerCase() };
		})
		.filter((row) => row.project && row.service);
};

/**
 * `docker compose ps --format json` for one stack.
 * @param   {string} stackPath
 * @param   {string} [stacksDir]
 * @returns {Promise<Array<Object>>}
 */
export const composePs = async (stackPath, stacksDir = getStacksDir()) => {
	const { stdout } = await run(getComposeOptions(stackPath, stacksDir, "ps", "--format", "json"), {
		cwd: stackPath,
	});
	return parseJsonOutput(stdout);
};

/**
 * The fully-resolved compose model via `docker compose config --format json`.
 * Authoritative source for services + ports (no YAML parser needed).
 * @param   {string} stackPath
 * @param   {string} [stacksDir]
 * @returns {Promise<Object|null>}
 */
export const composeConfig = async (stackPath, stacksDir = getStacksDir()) => {
	const { stdout, exitCode } = await run(getComposeOptions(stackPath, stacksDir, "config", "--format", "json"), {
		cwd: stackPath,
	});
	if (exitCode !== 0) {
		return null;
	}
	try {
		return JSON.parse(stdout);
	} catch {
		return null;
	}
};

/**
 * Ensure a docker network exists (idempotent). Used for the shared `comphost`
 * network that CompHost proxies over.
 * @param   {string} name
 * @returns {Promise<void>}
 */
export const ensureNetwork = async (name) => {
	const { stdout } = await run(["network", "ls", "--filter", `name=^${name}$`, "--format", "{{.Name}}"]);
	if (stdout.trim() === name) {
		return;
	}
	await run(["network", "create", name]);
};

/**
 * Resolve the container id for a service of a running stack.
 * @param   {string} stackPath
 * @param   {string} service
 * @param   {string} [stacksDir]
 * @returns {Promise<string|null>}
 */
export const getServiceContainerId = async (stackPath, service, stacksDir = getStacksDir()) => {
	const { stdout, exitCode } = await run(getComposeOptions(stackPath, stacksDir, "ps", "-q", service), {
		cwd: stackPath,
	});
	if (exitCode !== 0) {
		return null;
	}
	return stdout.trim().split(/\r?\n/)[0] || null;
};

/**
 * Attach a running service's container to a network with a stable DNS alias
 * (idempotent — reconnects with the alias even if already attached).
 * @param   {string} containerId
 * @param   {string} network
 * @param   {string} alias
 * @returns {Promise<void>}
 */
export const connectContainerToNetwork = async (containerId, network, aliases) => {
	const list = [...new Set((Array.isArray(aliases) ? aliases : [aliases]).filter(Boolean))];
	// Disconnect first so re-connecting refreshes the alias set; ignore if not connected.
	await run(["network", "disconnect", network, containerId]).catch(() => null);
	const args = ["network", "connect"];
	for (const alias of list) {
		args.push("--alias", alias);
	}
	args.push(network, containerId);
	await run(args);
};

/**
 * Inspect a container: returns its exposed ports and the aliases it currently
 * holds on a given network. Used to discover ports the compose file doesn't
 * declare, and to preserve user-declared network aliases.
 * @param   {string} containerId
 * @param   {string} [network]
 * @returns {Promise<{ports: number[], aliases: string[]}>}
 */
export const inspectContainer = async (containerId, network) => {
	const { stdout, exitCode } = await run(["inspect", containerId, "--format", "json"]);
	if (exitCode !== 0) {
		return { ports: [], aliases: [] };
	}
	try {
		const arr = JSON.parse(stdout);
		const c = Array.isArray(arr) ? arr[0] : arr;
		const ports = Object.keys(c?.Config?.ExposedPorts || {})
			.map((p) => Number.parseInt(String(p).split("/")[0], 10))
			.filter((n) => !Number.isNaN(n));
		const net = network ? c?.NetworkSettings?.Networks?.[network] : null;
		return { ports, aliases: net?.Aliases || [] };
	} catch {
		return { ports: [], aliases: [] };
	}
};

/**
 * Every compose-managed container on the host with what it answers to: name,
 * project, service, compose working directory, and per network its IP and
 * aliases. Two docker calls regardless of container count.
 * @returns {Promise<Array<{id: string, name: string, project: string, service: string, workingDir: string, state: string, exit_code: number|null, restart: string, networks: Object<string, {ip: string, aliases: string[]}>}>>}
 */
export const composeContainers = async () => {
	const ps = await run(["ps", "-a", "-q", "--no-trunc", "--filter", "label=com.docker.compose.project"]);
	const ids = ps.stdout
		.split(/\r?\n/)
		.map((s) => s.trim())
		.filter(Boolean);
	if (ps.exitCode !== 0 || !ids.length) {
		return [];
	}
	const { stdout, exitCode } = await run(["inspect", "--format", "json", ...ids]);
	if (exitCode !== 0) {
		return [];
	}
	let arr;
	try {
		arr = JSON.parse(stdout);
	} catch {
		return [];
	}
	return (Array.isArray(arr) ? arr : [arr]).map((c) => {
		const labels = c?.Config?.Labels || {};
		const networks = {};
		for (const [net, n] of Object.entries(c?.NetworkSettings?.Networks || {})) {
			networks[net] = { ip: n?.IPAddress || "", aliases: n?.Aliases || [] };
		}
		return {
			id: c.Id,
			name: String(c.Name || "").replace(/^\//, ""),
			project: labels["com.docker.compose.project"] || "",
			service: labels["com.docker.compose.service"] || "",
			workingDir: labels["com.docker.compose.project.working_dir"] || "",
			state: String(c?.State?.Status || "").toLowerCase(),
			exit_code: c?.State?.ExitCode ?? null,
			restart: c?.HostConfig?.RestartPolicy?.Name || "",
			networks,
			// Host ports it publishes, as "8080/tcp".
			published: Object.entries(c?.NetworkSettings?.Ports || {}).flatMap(([key, binds]) =>
				(binds || []).map((b) => `${b.HostPort}/${key.split("/")[1] || "tcp"}`),
			),
		};
	});
};

/**
 * Compare a service image's local digest with the registry's, without pulling.
 * Uses the shared DOCKER_CONFIG, so private registries configured in Settings →
 * Registries authenticate automatically.
 * @param   {string} image  e.g. "nginx:alpine"
 * @returns {Promise<{image: string, local: string|null, remote: string|null, updateAvailable: boolean, error?: string}>}
 */
export const checkImageUpdate = async (image) => {
	const ref = parseImage(image);
	// Pinned by digest: nothing to update to without editing the compose file.
	if (!ref.tag) return { image, local: ref.digest, remote: ref.digest, updateAvailable: false };

	// Local: the digest recorded when the tag was pulled (none for built images).
	// RepoDigests can list several repositories; take this one's.
	const localRes = await run(["image", "inspect", image, "--format", "{{json .RepoDigests}}"]);
	const locals = [];
	if (localRes.exitCode === 0) {
		try {
			for (const d of JSON.parse(localRes.stdout.trim() || "[]")) {
				const [repo, digest] = String(d).split("@");
				const name = repo.replace(/^docker\.io\//, "").replace(/^library\//, "");
				if (digest && name === ref.name) locals.push(digest);
			}
		} catch {
			// leave empty
		}
	}

	// Remote: the top-level digest the tag points at now — the same kind of
	// digest as the local one (an index for multi-platform images).
	let remote;
	try {
		remote = await remoteDigest(image);
	} catch (err) {
		return { image, local: locals[0] || null, remote: null, updateAvailable: false, error: err.message };
	}

	return {
		image,
		local: locals[0] || null,
		remote,
		// Only claim an update when both digests are known and differ — never guess.
		updateAvailable: locals.length > 0 && !!remote && !locals.includes(remote),
	};
};

let ownImage = null;

/**
 * The image CompHost itself runs from (found by inspecting its own container).
 * Short-lived helper containers use it: it has sh, tar and sqlite3, so nothing
 * extra is pulled.
 * @returns {string}
 */
export const selfImage = () => {
	if (ownImage) return ownImage;
	try {
		ownImage = execFileSync("docker", ["inspect", "--format", "{{.Image}}", os.hostname()], {
			encoding: "utf8",
		}).trim();
	} catch {
		throw new Error("Couldn't find CompHost's own container to run a helper from");
	}
	return ownImage;
};

/**
 * Delete a folder tree, including files containers wrote as root. CompHost
 * runs unprivileged, so those are removed through a short-lived helper
 * container that mounts the parent folder (paths are the Docker host's, which
 * CompHost shares for stack folders).
 * @param   {string} dir  absolute path
 * @returns {Promise<void>}
 */
export const removeTree = async (dir) => {
	try {
		fs.rmSync(dir, { recursive: true, force: true });
		return;
	} catch (err) {
		if (err.code !== "EACCES" && err.code !== "EPERM") throw err;
	}
	const parent = path.dirname(dir);
	const name = path.basename(dir);
	if (!name || name === "." || name === ".." || parent === dir) {
		throw new Error(`Refusing to remove ${dir}`);
	}
	const res = await run([
		"run",
		"--rm",
		"--network",
		"none",
		"-v",
		`${parent}:/parent`,
		"--entrypoint",
		"rm",
		selfImage(),
		"-rf",
		"--",
		`/parent/${name}`,
	]);
	if (res.exitCode !== 0 || fs.existsSync(dir)) {
		throw new Error(`Couldn't remove ${dir}: ${(res.stderr || "").trim().split("\n").pop() || "still there"}`);
	}
};

/**
 * Compose projects the daemon knows about (`docker compose ls --all`), including
 * ones CompHost didn't create — the basis for adopting existing stacks.
 * @returns {Promise<Array<{name: string, status: string, configFiles: string[]}>>}
 */
export const discoverProjects = async () => {
	const list = await composeLs();
	return list.map((p) => ({
		name: p.Name,
		status: p.Status || "",
		configFiles: String(p.ConfigFiles || "")
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean),
	}));
};

// --- Lifecycle wrappers -----------------------------------------------------
// Each resolves {exitCode, stdout, stderr}. Pass opts.onData to stream output.

const lifecycle =
	(command, ...fixed) =>
	(stackPath, stacksDir = getStacksDir(), opts = {}) =>
		run(getComposeOptions(stackPath, stacksDir, command, ...fixed), { cwd: stackPath, ...opts });

export const up = lifecycle("up", "-d", "--remove-orphans");
export const down = lifecycle("down");
export const downRemoveOrphans = lifecycle("down", "--remove-orphans");
export const stop = lifecycle("stop");
export const restart = lifecycle("restart");
export const pull = lifecycle("pull");
export const pause = lifecycle("pause");
export const unpause = lifecycle("unpause");

export default {
	getStacksDir,
	getStackPath,
	findComposeFile,
	getComposeOptions,
	run,
	spawnCompose,
	composeLs,
	containerStates,
	composePs,
	composeConfig,
	ensureNetwork,
	getServiceContainerId,
	connectContainerToNetwork,
	inspectContainer,
	composeContainers,
	watchEvents,
	checkImageUpdate,
	selfImage,
	removeTree,
	discoverProjects,
	up,
	down,
	downRemoveOrphans,
	stop,
	restart,
	pull,
	pause,
	unpause,
};
