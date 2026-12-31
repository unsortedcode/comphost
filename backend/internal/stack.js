import { createHash } from "node:crypto";
import fs from "node:fs";
import { isIP } from "node:net";
import path from "node:path";
import _ from "lodash";
import errs from "../lib/error.js";
import { report } from "../lib/events.js";
import { checkHostInput, isAdminAccess } from "../lib/nginx-input.js";
import utils from "../lib/utils.js";
import stackModel from "../models/stack.js";
import proxyHostModel from "../models/proxy_host.js";
import streamModel from "../models/stream.js";
import { CREATED_FILE, composeStackNameRegex, statusConvert, statusFromStates, UNKNOWN } from "../lib/compose/constants.js";
import { clearBusy, markBusy } from "../lib/compose/busy.js";
import { envValueProblem, isEmptyEnvValue, readEnvFile, setEnvValues } from "../lib/compose/env-file.js";
import orchestrator from "../lib/compose/orchestrator.js";
import { global as logger } from "../logger.js";
import internalAccessList from "./access-list.js";
import internalAuditLog from "./audit-log.js";
import internalCertificate from "./certificate.js";
import internalCloudflare from "./cloudflare.js";
import internalComposePolicy from "./compose-policy.js";
import internalHost from "./host.js";
import internalProxyHost from "./proxy-host.js";
import internalStackAccess from "./stack-access.js";
import internalStream from "./stream.js";

const omissions = () => ["is_deleted", "owner.is_deleted"];

// Shared docker network CompHost proxies over. Each exposed
// service is attached to it with a DNS alias that nginx resolves at request time.
const COMPHOST_NETWORK = process.env.COMPHOST_NETWORK || "comphost";

/**
 * Build a DNS-safe network alias for a stack's service.
 * @param   {string} stackName
 * @param   {string} service
 * @returns {string}
 */
export const makeAlias = (stackName, service) =>
	`${stackName}-${service}`.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-");

/**
 * Aliases the user declared for a service on the comphost network in their
 * compose file, e.g.
 *   services: { web: { networks: { comphost: { aliases: ["my-app"] } } } }
 * Declaring them is optional — CompHost assigns `<stack>-<service>` otherwise —
 * but when present we honour and preserve them.
 * @param   {Object} cfg      parsed `docker compose config` output
 * @param   {string} service
 * @returns {string[]}
 */
const declaredAliases = (cfg, service) => {
	const net = cfg?.services?.[service]?.networks?.[COMPHOST_NETWORK];
	return Array.isArray(net?.aliases) ? net.aliases.filter(Boolean) : [];
};

/**
 * Resolve the on-disk directory for a stack row.
 * @param   {Object} row
 * @returns {string}
 */
const stackPathOf = (row) =>
	// Adopted stacks keep their original directory (see the compose_dir migration);
	// everything else lives at <stacksDir>/<name>.
	row.compose_dir ? row.compose_dir : orchestrator.getStackPath(row.name);

/** A compose file name is a plain .yml/.yaml file name inside the stack folder. */
export const COMPOSE_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.ya?ml$/;

/** The stack's compose file path; refuses anything but a plain file name. */
const composeFileOf = (row) => {
	const name = String(row.compose_file_name || "");
	if (!COMPOSE_FILE_NAME.test(name)) {
		throw new errs.ValidationError("The compose file name must be a plain .yml or .yaml file name");
	}
	return path.join(stackPathOf(row), name);
};

/**
 * Read the compose file content from disk for a stack row.
 * @param   {Object} row
 * @returns {string}
 */
const readComposeContent = (row) => {
	const file = composeFileOf(row);
	if (fs.existsSync(file)) {
		return fs.readFileSync(file, "utf8");
	}
	return "";
};

/**
 * Variables a RAW compose file references, in every form compose interpolates:
 * $VAR, ${VAR}, ${VAR-default}, ${VAR:-default}, ${VAR?msg}, ${VAR:?msg},
 * ${VAR+alt}, ${VAR:+alt}. `$$` is a literal dollar, not a variable. Read the
 * raw file, not `compose config`, which has already substituted them.
 * @param   {string} raw
 * @returns {Map<string, {defaultValue: string, required: boolean, nonEmpty: boolean}>}
 */
const referencedVariables = (raw) => {
	const vars = new Map();
	const text = String(raw || "").replace(/\$\$/g, "");
	for (const m of text.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?)([-?+=])((?:[^{}]|\{[^{}]*\})*))?\}/g)) {
		const [, name, colon, op, arg] = m;
		const prev = vars.get(name) || { defaultValue: "", required: false, nonEmpty: false };
		vars.set(name, {
			defaultValue: op === "-" || op === "=" ? arg : prev.defaultValue,
			required: prev.required || op === "?",
			// ${VAR:?} also rejects an empty value; ${VAR?} only needs it set
			nonEmpty: prev.nonEmpty || (op === "?" && colon === ":"),
		});
	}
	// $VAR, and the inner one of ${VAR:-${OTHER}}.
	for (const m of text.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)) {
		if (!vars.has(m[1])) vars.set(m[1], { defaultValue: "", required: false, nonEmpty: false });
	}
	return vars;
};

/**
 * Does a service take the whole .env (`env_file: .env`)? Then every variable in
 * it is used, whether or not the compose file names it.
 * @param   {string} raw
 * @returns {boolean}
 */
const passesEnvFile = (raw) => {
	let indent = -1;
	for (const line of String(raw || "").split(/\r?\n/)) {
		if (!line.trim() || line.trim().startsWith("#")) continue;
		const at = line.search(/\S/);
		// Inside env_file: deeper lines, and list items at its own depth.
		if (indent >= 0 && !(at > indent || (at === indent && line[at] === "-"))) indent = -1;
		if (/^\s*(?:-\s+)?["']?env_file["']?\s*:/.test(line)) indent = at;
		if (indent >= 0 && /(?:^|[\s"'[,:])(?:\.\/)?\.env(?:$|[\s"'\],}])/.test(line)) return true;
	}
	return false;
};

/**
 * What the .env editor and the pre-save check show: what .env sets, in its own
 * order with its comments, then what the compose file uses and .env doesn't
 * set; each with its value and default, and whether it's missing. A missing
 * *required* variable (${VAR:?…}) makes deploy fail.
 * @param   {string} raw         compose file content
 * @param   {string} envContent  .env content
 * @returns {Array<Object>}
 */
const envVariables = (raw, envContent) => {
	const referenced = referencedVariables(raw);
	const passed = passesEnvFile(raw);
	const describe = (v, inFile) => {
		const ref = referenced.get(v.name);
		return {
			...v,
			inFile,
			usedInCompose: !!ref || (inFile && passed),
			defaultValue: ref?.defaultValue ?? "",
			required: !!ref?.required,
			missing: !!ref && (!inFile || (ref.nonEmpty && isEmptyEnvValue(v.value))),
		};
	};
	const set = readEnvFile(envContent).variables;
	const names = new Set(set.map((v) => v.name));
	return [
		...set.map((v) => describe(v, true)),
		...[...referenced.keys()]
			.filter((name) => !names.has(name))
			.map((name) => describe({ name, value: "", comment: "", section: "", inlineComment: "" }, false)),
	];
};

const fingerprint = (content) => createHash("sha256").update(content).digest("hex");

/** Names of required variables that have no value — deploy would fail on these. */
const missingRequired = (raw, envContent) =>
	envVariables(raw, envContent)
		.filter((v) => v.required && v.missing)
		.map((v) => v.name);

/** A .env as the editor shows it: its text, and its variables checked against the compose file. */
const envState = (row, content) => ({
	name: row.name,
	content,
	version: fingerprint(content),
	variables: envVariables(readComposeContent(row), content),
	trailingComment: readEnvFile(content).trailingComment,
});

/**
 * A .env after an edit: replaced by `content` when that is given, then with
 * the values in `variables` set in place.
 * @param   {string} current
 * @param   {Object} data  { content?, variables?: [{name, value}] }
 * @returns {string}
 */
const editedEnv = (current, data) => {
	// Neither one must not end up as an emptied file.
	if (data.content === undefined && !Array.isArray(data.variables)) {
		throw new errs.ValidationError("Give the .env's content, or the variables to set");
	}
	const content = data.content ?? current;
	if (content.includes("\0")) throw new errs.ValidationError("That isn't a text file");
	if (!data.variables?.length) return content;
	const present = new Map(readEnvFile(content).variables.map((v) => [v.name, v.value]));
	for (const v of data.variables) {
		// A bad name or a stray line break would write lines compose either
		// ignores or misreads, so reject instead of corrupting .env. What's in
		// the file already isn't questioned.
		if (!present.has(v.name) && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(v.name)) {
			throw new errs.ValidationError(`Invalid variable name: ${v.name}`);
		}
		const problem = present.get(v.name) === v.value ? null : envValueProblem(v.value);
		if (problem) throw new errs.ValidationError(`The value for ${v.name} ${problem}`);
	}
	return setEnvValues(content, data.variables);
};

const writeEnvContent = (row, content) => {
	const dir = stackPathOf(row);
	// New stack folders and .env files are private to CompHost's user: other
	// accounts on the host don't get to read the secrets in them.
	fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
	fs.writeFileSync(envFileOf(row), content ?? "", { encoding: "utf8", mode: 0o600 });
};

const envFileOf = (row) => path.join(stackPathOf(row), ".env");
const hasEnvFile = (row) => fs.existsSync(envFileOf(row));
const readEnvContent = (row) => (hasEnvFile(row) ? fs.readFileSync(envFileOf(row), "utf8") : "");

/** Don't overwrite a .env someone changed since `previous`, the version the editor started from. */
const assertEnvVersion = (current, previous) => {
	if (previous === undefined || previous === fingerprint(current)) return;
	throw new errs.ValidationError(
		"The .env changed on the server since you opened it. Copy your changes, then reload the page.",
	);
};

/**
 * Fingerprint of compose content, stored as the drift-watch baseline whenever
 * CompHost writes or adopts a compose file.
 * @param   {string} content
 * @returns {string}
 */
const composeHashOf = (content) => fingerprint(content);

/**
 * Write compose content to a stack's directory (creating the dir if needed).
 * @param {Object} row
 * @param {string} content
 */
const writeComposeContent = (row, content) => {
	const dir = stackPathOf(row);
	fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
	fs.writeFileSync(composeFileOf(row), content, "utf8");
};

/**
 * Look up the live status of every stack from `docker compose ls` and return a
 * map of stackName -> statusCode. Falls back to an empty map on any error so a
 * broken daemon never takes the API down.
 * @returns {Promise<Object<string, number>>}
 */
/**
 * Services a stack excludes from its status — one-shot init/migration containers
 * that exit 0 by design and would otherwise leave the stack reading Partial
 * forever. Stored per stack; see setIgnoredServices.
 * @param   {Object} row
 * @returns {string[]}
 */
const ignoredServicesOf = (row) => (Array.isArray(row?.meta?.ignore_services) ? row.meta.ignore_services : []);

/**
 * Recompute a stack's status from its individual containers, skipping ignored
 * services. Only called for stacks that actually have an ignore list.
 *
 * @param   {Object} row
 * @param   {Array}  states   from orchestrator.containerStates()
 * @param   {string} project  compose project name for this stack
 * @returns {{code: number, text: string}|null}
 */
const statusIgnoring = (row, states, project) => {
	const ignored = new Set(ignoredServicesOf(row));
	const mine = states.filter((s) => s.project === project);
	if (!mine.length) {
		return null;
	}
	const counted = mine.filter((s) => !ignored.has(s.service));
	if (!counted.length) {
		// Everything is ignored — report on the stack as a whole rather than
		// claiming Unknown, which would be less informative than the truth.
		return null;
	}
	const skipped = mine.length - counted.length;
	const summary = counted.map((s) => `${s.service}:${s.state}`).join(", ");
	return {
		code: statusFromStates(counted.map((s) => s.state)),
		text: skipped ? `${summary} (${skipped} ignored)` : summary,
	};
};

const liveStatusMap = async () => {
	try {
		const list = await orchestrator.composeLs();
		const map = {};
		for (const item of list) {
			if (!item?.Name) {
				continue;
			}
			// Keep compose's own wording alongside the code so the UI can explain
			// a Partial/Exited badge ("exited(1), running(2)") without guessing.
			const entry = { code: statusConvert(item.Status || ""), text: item.Status || "", project: item.Name };
			map[item.Name] = entry;
			// Also key by compose file path. We never pass -p, so compose derives the
			// project name from the directory — for an adopted stack that can differ
			// from the name it was given here, and a name-only lookup would miss and
			// fall back to a stale stored status.
			for (const file of String(item.ConfigFiles || "").split(",")) {
				const trimmed = file.trim();
				if (trimmed) {
					map[path.normalize(trimmed)] = entry;
				}
			}
		}
		return map;
	} catch (_err) {
		return {};
	}
};

/**
 * Live status for a stack row, matched on its compose file first (authoritative)
 * and its name second.
 * @param   {Object} row
 * @param   {Object} statuses  from liveStatusMap()
 * @returns {{code: number, text: string}|null}
 */
const liveStatusOf = (row, statuses) => {
	let file = null;
	try {
		file = path.normalize(composeFileOf(row));
	} catch {
		file = null;
	}
	return (file && statuses[file]) ?? statuses[row.name] ?? null;
};

/**
 * Per-container states, but only when some stack actually needs them — the extra
 * docker call is pointless if nothing has an ignore list.
 * @param   {Array} rows
 * @returns {Promise<Array|null>}
 */
const containerStatesIfNeeded = async (rows) => {
	if (!rows.some((row) => ignoredServicesOf(row).length)) {
		return null;
	}
	try {
		return await orchestrator.containerStates();
	} catch (_err) {
		return null;
	}
};

/**
 * Live status for a row, honouring its ignored services when it has any.
 * @param   {Object} row
 * @param   {Object} statuses
 * @param   {Array|null} states
 * @returns {{code: number, text: string}|null}
 */
const resolveStatus = (row, statuses, states) => {
	const live = liveStatusOf(row, statuses);
	if (!live) {
		return null;
	}
	if (states && ignoredServicesOf(row).length) {
		const filtered = statusIgnoring(row, states, live.project);
		if (filtered) {
			return filtered;
		}
	}
	return live;
};


/**
 * Ask compose to parse a stack directory. Returns null when valid, otherwise the
 * parser message — used to reject bad YAML at save time instead of at deploy.
 * @param   {string} dir
 * @returns {Promise<string|null>}
 */
const validateComposeDir = async (dir) => {
	// --no-interpolate: check the file's structure without needing its variables.
	// A stack is often created before its .env exists; a missing required value
	// is reported separately (missingRequired) instead of refusing the file.
	const res = await orchestrator.run(
		orchestrator.getComposeOptions(dir, orchestrator.getStacksDir(), "config", "-q", "--no-interpolate"),
		{ cwd: dir },
	);
	if (res.exitCode === 0) {
		return null;
	}
	const msg = (res.stderr || res.stdout || "compose could not parse this file").trim();
	return msg.split(/\r?\n/)[0];
};

/** What runLifecycle's audit actions are called on /api/v1 and in webhooks, and in a sentence. */
const ACTION_OF = {
	deployed: "deploy",
	downed: "down",
	stopped: "stop",
	restarted: "restart",
	paused: "pause",
	resumed: "resume",
	updated: "update",
};
const DONE = {
	deployed: "deployed",
	downed: "taken down",
	stopped: "stopped",
	restarted: "restarted",
	paused: "paused",
	resumed: "resumed",
	updated: "updated",
};

const internalStack = {
	/**
	 * @param   {Access} access
	 * @param   {Object} data   { name, compose_content, compose_file_name? }
	 * @returns {Promise<Object>}
	 */
	create: (access, data) => {
		return access
			.can("stacks:create", data)
			.then(() => internalStackAccess.assertCanCreate(access))
			.then(() => {
				const name = (data.name || "").trim();
				if (!composeStackNameRegex.test(name)) {
					throw new errs.ValidationError(
						"Stack name may only contain lowercase letters, numbers, hyphens and underscores",
					);
				}
				if (!data.compose_content) {
					throw new errs.ValidationError("A compose file is required");
				}

				// Reject duplicates (DB row or an existing directory on disk).
				return stackModel
					.query()
					.where("is_deleted", 0)
					.andWhere("name", name)
					.first()
					.then(async (existing) => {
						if (existing || fs.existsSync(orchestrator.getStackPath(name))) {
							throw new errs.ValidationError(`A stack named "${name}" already exists`);
						}

						// Users who aren't trusted with the host: checked before anything is kept.
						const verdict = await internalComposePolicy.assertSave(
							access,
							{ name, meta: {} },
							orchestrator.getStackPath(name),
							{
								compose: data.compose_content,
								env: typeof data.env_content === "string" ? data.env_content : "",
							},
						);

						const row = {
							name,
							compose_file_name: data.compose_file_name || "compose.yaml",
							compose_hash: composeHashOf(data.compose_content),
							status: CREATED_FILE,
							owner_user_id: access.token.getUserId(1),
							meta: {},
						};

						// Write the compose file to disk (filesystem is source of truth),
						// then let compose itself validate it — a typo should fail here
						// with a real parser message, not later at deploy time.
						writeComposeContent(row, data.compose_content);
						if (typeof data.env_content === "string") {
							writeEnvContent(row, data.env_content);
						}
						const problem = await validateComposeDir(stackPathOf(row));
						if (problem) {
							fs.rmSync(stackPathOf(row), { recursive: true, force: true });
							throw new errs.ValidationError(`Invalid compose file: ${problem}`);
						}

						const inserted = await stackModel.query().insertAndFetch(row);
						await internalComposePolicy.remember(access, inserted, stackPathOf(inserted), verdict.usage);
						return utils.omitRow(omissions())(inserted);
					});
			})
			.then((row) => {
				return internalAuditLog
					.add(access, {
						action: "created",
						object_type: "stack",
						object_id: row.id,
						meta: _.omit(row, omissions()),
					})
					.then(() => internalStack.get(access, { id: row.id }))
					.then((stack) => ({
						...stack,
						// Saved anyway; the UI says these need a value before deploying.
						missing_required: missingRequired(stack.compose_content, readEnvContent(stack)),
					}));
			});
	},

	/**
	 * Check a compose file and .env before saving: which variables it uses,
	 * which are set, and which required ones are missing. Nothing is written.
	 * @param   {Access} access
	 * @param   {Object} data  { compose_content, env_content? }
	 * @returns {Promise<{variables: Array<Object>, missing_required: string[]}>}
	 */
	checkEnv: async (access, data) => {
		await access.can("stacks:list");
		return {
			variables: envVariables(data.compose_content, data.env_content || ""),
			missing_required: missingRequired(data.compose_content, data.env_content || ""),
		};
	},

	/**
	 * @param   {Access} access
	 * @param   {Object} data   { id, compose_content?, compose_file_name?, previous?,
	 *                          env_content?, env_previous? } — with `previous`, the
	 *                          compose_version the editor started from (`env_previous` for
	 *                          .env), a file someone changed since isn't overwritten
	 * @returns {Promise<Object>}
	 */
	update: (access, data) => {
		return internalStackAccess
			.require(access, data.id, "editor")
			.then(() => internalStack.get(access, { id: data.id }))
			.then(async (row) => {
				if (!row?.id) {
					throw new errs.ItemNotFoundError(data.id);
				}

				const patch = {};
				if (typeof data.compose_file_name !== "undefined") {
					patch.compose_file_name = data.compose_file_name;
				}

				// Persist the compose file and .env to disk if provided, validating
				// first so a broken edit can't silently replace a working stack
				// definition. Given both, they are checked together and saved both or
				// neither: a variable the new compose file needs may be in the new .env.
				let verdict = null;
				const newCompose = data.compose_content !== undefined;
				const newEnv = data.env_content !== undefined;
				if (newCompose || newEnv) {
					const target = { ...row, ...patch };
					const previous = newCompose ? readComposeContent(target) : null;
					if (newCompose && data.previous !== undefined && data.previous !== composeHashOf(previous)) {
						throw new errs.ValidationError(
							"The compose file changed on the server since you opened it. Copy your changes, then reload the page.",
						);
					}
					const hadEnv = hasEnvFile(target);
					const previousEnv = newEnv ? readEnvContent(target) : null;
					if (newEnv) assertEnvVersion(previousEnv, data.env_previous);
					const env = newEnv ? editedEnv(previousEnv, { content: data.env_content }) : undefined;
					verdict = await internalComposePolicy.assertSave(access, row, stackPathOf(target), {
						compose: data.compose_content,
						env,
					});
					if (newEnv) writeEnvContent(target, env);
					if (newCompose) writeComposeContent(target, data.compose_content);
					const problem = await validateComposeDir(stackPathOf(target));
					if (problem) {
						// Roll back the bad edit.
						if (newCompose) writeComposeContent(target, previous);
						if (newEnv && hadEnv) writeEnvContent(target, previousEnv);
						else if (newEnv) fs.rmSync(envFileOf(target), { force: true });
						throw new errs.ValidationError(`Invalid compose file: ${problem}`);
					}
					if (newCompose) patch.compose_hash = composeHashOf(data.compose_content);
				}

				await stackModel.query().where("id", row.id).patch(patch);
				if (verdict)
					await internalComposePolicy.remember(access, row, stackPathOf({ ...row, ...patch }), verdict.usage);
				return internalStack.get(access, { id: row.id });
			})
			.then((row) => {
				return internalAuditLog
					.add(access, {
						action: "updated",
						object_type: "stack",
						object_id: row.id,
						meta: { ..._.omit(row, omissions()), ...(data.env_content === undefined ? {} : { env: true }) },
					})
					.then(() => ({
						...row,
						// Saved anyway, as on create.
						missing_required: missingRequired(row.compose_content, readEnvContent(row)),
					}));
			});
	},

	/**
	 * @param   {Access} access
	 * @param   {Object} data   { id, expand?, omit? }
	 * @returns {Promise<Object>}
	 */
	get: (access, data) => {
		const thisData = data || {};
		return access
			.can("stacks:get", thisData.id)
			.then(async () => {
				const query = stackModel
					.query()
					.where("is_deleted", 0)
					.andWhere("id", thisData.id)
					.allowGraph(stackModel.defaultAllowGraph)
					.first();

				// Own stacks and stacks shared with the user (unless they see all)
				const visible = await internalStackAccess.visibleIds(access);
				if (visible) {
					query.whereIn("id", visible);
				}

				if (typeof thisData.expand !== "undefined" && thisData.expand !== null) {
					query.withGraphFetched(`[${thisData.expand.join(", ")}]`);
				}

				return query.then(utils.omitRow(omissions()));
			})
			.then(async (row) => {
				if (!row?.id) {
					throw new errs.ItemNotFoundError(thisData.id);
				}
				// Enrich with live status + on-disk compose content.
				const statuses = await liveStatusMap();
				const live = resolveStatus(row, statuses, await containerStatesIfNeeded([row]));
				row.status = live?.code ?? row.status ?? UNKNOWN;
				row.status_text = live?.text ?? null;
				row.ignore_services = ignoredServicesOf(row);
				try {
					row.compose_content = readComposeContent(row);
				} catch {
					row.compose_content = "";
				}
				row.exposures = await internalStack.listExposures(row.id);
				await internalStackAccess.annotate(access, [row]);
				// The compose file can hold secrets inline: editors and up only.
				if (!row.access?.edit) delete row.compose_content;
				else row.compose_version = composeHashOf(row.compose_content);

				if (typeof thisData.omit !== "undefined" && thisData.omit !== null) {
					return _.omit(row, thisData.omit);
				}
				return row;
			});
	},

	/**
	 * @param   {Access}  access
	 * @param   {Array}   [expand]
	 * @param   {String}  [searchQuery]
	 * @returns {Promise<Array>}
	 */
	getAll: (access, expand, searchQuery) => {
		return access
			.can("stacks:list")
			.then(async () => {
				const query = stackModel
					.query()
					.where("is_deleted", 0)
					.groupBy("id")
					.allowGraph(stackModel.defaultAllowGraph)
					.orderBy("name", "ASC");

				// Own stacks and stacks shared with the user (unless they see all)
				const visible = await internalStackAccess.visibleIds(access);
				if (visible) {
					query.whereIn("id", visible);
				}

				if (typeof searchQuery === "string" && searchQuery.length > 0) {
					query.where((builder) => {
						builder.where("name", "like", `%${searchQuery}%`);
					});
				}

				if (typeof expand !== "undefined" && expand !== null) {
					query.withGraphFetched(`[${expand.join(", ")}]`);
				}

				return query.then(utils.omitRows(omissions()));
			})
			.then(async (rows) => {
				// Enrich every row with live status in one `compose ls` call.
				const statuses = await liveStatusMap();
				const states = await containerStatesIfNeeded(rows);
				for (const row of rows) {
					const live = resolveStatus(row, statuses, states);
					row.status = live?.code ?? row.status ?? UNKNOWN;
					row.status_text = live?.text ?? null;
					row.ignore_services = ignoredServicesOf(row);
					// Domains this stack serves + the last cached update count, so the
					// list can show both without a per-row registry round trip.
					row.exposures = await internalStack.listExposures(row.id);
					row.update_count = row.meta?.update_count ?? null;
					row.update_checked_on = row.meta?.update_checked_on ?? null;
				}
				return internalStackAccess.annotate(access, rows);
			});
	},

	/**
	 * @param   {Access} access
	 * @param   {Object} data   { id }
	 * @returns {Promise<Boolean>}
	 */
	delete: (access, data) => {
		return internalStackAccess
			.require(access, data.id, "owner")
			.then(() => internalStack.get(access, { id: data.id }))
			.then(async (row) => {
				if (!row?.id) {
					throw new errs.ItemNotFoundError(data.id);
				}

				// Remove anything CompHost created FOR this stack first, otherwise the
				// auto-created proxy hosts linger pointing at an alias that no longer
				// resolves (and keep serving 502s).
				const hosts = await proxyHostModel.query().where("is_deleted", 0).andWhere("stack_id", row.id);
				for (const host of hosts) {
					await internalProxyHost.delete(access, { id: host.id }).catch(() => null);
				}
				const streams = await streamModel.query().where("is_deleted", 0).andWhere("stack_id", row.id);
				for (const stream of streams) {
					await internalStream.delete(access, { id: stream.id }).catch(() => null);
				}

				// Best-effort tear-down before removing files.
				const dir = stackPathOf(row);
				if (orchestrator.findComposeFile(dir)) {
					await orchestrator.downRemoveOrphans(dir).catch(() => null);
				}
				// Never delete an adopted stack's directory — we don't own it. Files
				// its containers wrote as root are removed through a helper. If even
				// that fails, the stack is still deleted (its containers are already
				// down) and the leftover folder is reported rather than half-deleting.
				let leftover = null;
				if (!row.compose_dir) {
					try {
						await orchestrator.removeTree(dir);
					} catch (err) {
						leftover = dir;
						logger.warn(`Stack ${row.name} deleted, but its folder remains: ${err.message}`);
					}
				}

				await internalStackAccess.removeAll(row.id);
				return stackModel
					.query()
					.where("id", row.id)
					.patch({ is_deleted: 1 })
					.then(() =>
						internalAuditLog.add(access, {
							action: "deleted",
							object_type: "stack",
							object_id: row.id,
							meta: { ..._.omit(row, omissions()), ...(leftover ? { leftover_folder: leftover } : {}) },
						}),
					);
			})
			.then(() => true);
	},

	// --- Lifecycle actions --------------------------------------------------

	/**
	 * Run a compose lifecycle op against a stack, refresh its cached status, and
	 * audit it. `op` is one of the orchestrator lifecycle wrappers.
	 * @param   {Access}   access
	 * @param   {Number}   id
	 * @param   {Function} op       orchestrator fn (stackPath, opts) => Promise
	 * @param   {String}   action   audit-log action label
	 * @param   {Function} [onData] optional live-output callback (streaming)
	 * @returns {Promise<Object>}   { exitCode, stdout, stderr, stack }
	 */
	runLifecycle: (access, id, op, action, onData) => {
		return internalStackAccess
			.require(access, id, "operator")
			.then(() => internalStack.get(access, { id }))
			.then(async (row) => {
				if (!row?.id) {
					throw new errs.ItemNotFoundError(id);
				}
				const dir = stackPathOf(row);
				if (!orchestrator.findComposeFile(dir)) {
					throw new errs.ValidationError("Stack has no compose file on disk");
				}

				// (Re)creating containers from the files: they must pass the policy
				// for users it applies to, as they are on disk now.
				const creates = ["deployed", "updated"].includes(action);
				if (creates) await internalComposePolicy.assertDeploy(access, row, dir);

				// Containers come and go mid-op; keep the drift watch off this stack
				// until the op and its own re-attach are done.
				markBusy(row.id);
				let result;
				try {
					result = await op(dir, onData ? { onData } : {});
					if (creates) await internalComposePolicy.remember(access, row, dir, null);

					// After an `up`-type op the containers may have been recreated, which
					// drops their comphost network attachment — re-attach any exposures.
					if (["deployed", "updated", "restarted"].includes(action)) {
						await internalStack.reattachExposures(row).catch(() => null);
					}
				} finally {
					clearBusy(row.id);
				}

				// Refresh cached status from the daemon.
				const statuses = await liveStatusMap();
				const status = resolveStatus(row, statuses, await containerStatesIfNeeded([row]))?.code ?? UNKNOWN;
				await stackModel.query().where("id", row.id).patch({ status });

				await internalAuditLog.add(access, {
					action,
					object_type: "stack",
					object_id: row.id,
					meta: { name: row.name, exit_code: result.exitCode },
				});

				const ok = result.exitCode === 0;
				report("stack.action", {
					stack: row,
					message: ok ? `${row.name} was ${DONE[action]}` : `${row.name} couldn't be ${DONE[action]} (exit code ${result.exitCode})`,
					data: {
						action: ACTION_OF[action],
						ok,
						exit_code: result.exitCode,
						...(action === "updated" ? { pulled: !!result.pulled } : {}),
					},
				});

				const stack = await internalStack.get(access, { id: row.id });
				return { ...result, stack };
			});
	},

	/**
	 * Resolve a stack (with access check) and return a live `compose logs -f`
	 * ChildProcess for streaming. Caller must kill it on client disconnect.
	 * @param   {Access} access
	 * @param   {Number} id
	 * @returns {Promise<{child: import("node:child_process").ChildProcess, name: string}>}
	 */
	logStream: (access, id) => {
		return internalStack.get(access, { id }).then(async (row) => {
			if (!row?.id) {
				throw new errs.ItemNotFoundError(id);
			}
			const dir = stackPathOf(row);
			if (!orchestrator.findComposeFile(dir)) {
				throw new errs.ValidationError("Stack has no compose file on disk");
			}
			await internalAuditLog
				.add(access, { action: "viewed-logs", object_type: "stack", object_id: row.id, meta: { name: row.name } })
				.catch(() => null);
			const child = orchestrator.spawnCompose(dir, orchestrator.getStacksDir(), "logs", "-f", "--tail", "200");
			return { child, name: row.name };
		});
	},

	/**
	 * Resolve a stack + service (with access check) for an interactive exec
	 * terminal. Returns the info the WS layer needs to spawn the pty.
	 * @param   {Access} access
	 * @param   {Number} id
	 * @param   {String} service
	 * @returns {Promise<{dir: string, stacksDir: string, service: string, name: string}>}
	 */
	execTarget: (access, id, service) => {
		return internalStackAccess.require(access, id, "editor", "console").then(() =>
			internalStack.get(access, { id }).then(async (row) => {
				if (!row?.id) {
					throw new errs.ItemNotFoundError(id);
				}
				const dir = stackPathOf(row);
				if (!orchestrator.findComposeFile(dir)) {
					throw new errs.ValidationError("Stack has no compose file on disk");
				}
				// Shell access is the most sensitive thing in the product — always
				// leave a trail, even though the session itself isn't recorded.
				await internalAuditLog
					.add(access, {
						action: "opened-shell",
						object_type: "stack",
						object_id: row.id,
						meta: { name: row.name, service },
					})
					.catch(() => null);
				return { dir, stacksDir: orchestrator.getStacksDir(), service, name: row.name };
			}),
		);
	},

	/**
	 * List the services of a stack (name + state) from `docker compose ps`.
	 * @param   {Access} access
	 * @param   {Number} id
	 * @returns {Promise<Array<{name: string, state: string}>>}
	 */
	services: (access, id) => {
		return internalStack.get(access, { id }).then(async (row) => {
			if (!row?.id) {
				throw new errs.ItemNotFoundError(id);
			}
			const dir = stackPathOf(row);
			if (!orchestrator.findComposeFile(dir)) {
				return [];
			}
			// Merge running state (compose ps) with declared ports (compose config)
			// and, as a fallback, ports/aliases discovered from the live container.
			const byName = {};
			const containerIds = {};
			try {
				const ps = await orchestrator.composePs(dir);
				for (const s of ps) {
					byName[s.Service] = { name: s.Service, state: s.State, ports: [], aliases: [] };
					if (s.ID) {
						containerIds[s.Service] = s.ID;
					}
				}
			} catch (_err) {
				// daemon issue — fall through to config-only
			}
			try {
				const cfg = await orchestrator.composeConfig(dir);
				const svcs = cfg?.services || {};
				for (const [name, def] of Object.entries(svcs)) {
					if (!byName[name]) {
						byName[name] = { name, state: "not created", ports: [], aliases: [] };
					}
					// Collect candidate container ports from the compose `ports` + `expose`.
					const ports = new Set();
					for (const p of def.ports || []) {
						const target = typeof p === "object" ? p.target : String(p).split(":").pop().split("/")[0];
						if (target) ports.add(Number.parseInt(target, 10));
					}
					for (const e of def.expose || []) {
						ports.add(Number.parseInt(String(e).split("/")[0], 10));
					}
					byName[name].ports = [...ports].filter((n) => !Number.isNaN(n));
					// Aliases the user declared for the comphost network (optional).
					byName[name].aliases = declaredAliases(cfg, name);
				}
			} catch (_err) {
				// config parse issue — return state-only
			}

			// Fallback: for running services with no declared ports, use the ports the
			// image itself exposes — so the UI can prefill without the user knowing them.
			for (const svc of Object.values(byName)) {
				if (svc.ports.length === 0 && containerIds[svc.name]) {
					const info = await orchestrator.inspectContainer(containerIds[svc.name]).catch(() => null);
					if (info?.ports?.length) {
						svc.ports = info.ports;
					}
				}
				// Suggest the alias CompHost would use, so the UI can show the target.
				svc.suggestedAlias = svc.aliases[0] || makeAlias(row.name, svc.name);
			}
			return Object.values(byName);
		});
	},

	/**
	 * Re-attach a stack's exposed services to the comphost network (after a
	 * deploy/redeploy that recreated the containers). Best-effort.
	 * @param {Object} row  stack row
	 */
	reattachExposures: async (row) => {
		const hosts = await proxyHostModel.query().where("is_deleted", 0).andWhere("stack_id", row.id);
		if (!hosts.length) {
			return;
		}
		await orchestrator.ensureNetwork(COMPHOST_NETWORK);
		const dir = stackPathOf(row);
		const cfg = await orchestrator.composeConfig(dir).catch(() => null);
		for (const host of hosts) {
			const service = host.meta?.comphost_service;
			if (!service) continue;
			const cid = await orchestrator.getServiceContainerId(dir, service).catch(() => null);
			if (cid) {
				// Keep the proxy target alias AND any the user declared in compose. A
				// host linked after the fact may target an IP, which is no alias.
				const target = isIP(host.forward_host) ? null : host.forward_host;
				const aliases = [...new Set([target, ...declaredAliases(cfg, service)].filter(Boolean))];
				await orchestrator.connectContainerToNetwork(cid, COMPHOST_NETWORK, aliases).catch(() => null);
			}
		}
	},

	/**
	 * Expose a stack's service as a proxy host over the comphost network.
	 * @param   {Access} access
	 * @param   {Object} data  { id, service, port, domain_names[], forward_scheme?,
	 *                           ssl_forced?, certificate?, certificate_id?,
	 *                           cloudflare?, basic_auth?, alias? }
	 * @param   {Function} [onProgress] step messages for the streaming endpoint
	 * @returns {Promise<Object>} the created proxy host
	 */
	expose: (access, data, onProgress) => {
		const progress = (msg) => onProgress?.(msg);
		return internalStackAccess
			.require(access, data.id, "owner", "expose")
			.then(() => internalStack.get(access, { id: data.id }))
			.then(async (row) => {
				if (!row?.id) {
					throw new errs.ItemNotFoundError(data.id);
				}
				if (!data.service || !data.port) {
					throw new errs.ValidationError("service and port are required");
				}
				if (!Array.isArray(data.domain_names) || data.domain_names.length === 0) {
					throw new errs.ValidationError("At least one domain name is required");
				}

				const dir = stackPathOf(row);

				// Everything that can refuse the host is checked before DNS is touched:
				// a domain another host uses, or one this user may not publish, never
				// gets repointed.
				await access.can("proxy_hosts:create", { domain_names: data.domain_names });
				await checkHostInput(access, "dead", { domain_names: data.domain_names });
				for (const domain of data.domain_names) {
					const taken = await internalHost.isHostnameTaken(domain);
					if (taken.is_taken) throw new errs.ValidationError(`${domain} is already in use`);
				}

				// Alias precedence: explicit request > one the user declared for the
				// comphost network in their compose > generated <stack>-<service>.
				// Declaring aliases is optional; when present we keep ALL of them so a
				// reconnect never clobbers the user's own names.
				const cfg = await orchestrator.composeConfig(dir).catch(() => null);
				const declared = declaredAliases(cfg, data.service);
				const alias = data.alias || declared[0] || makeAlias(row.name, data.service);
				const allAliases = [...new Set([alias, ...declared])];

				// Ensure the shared network exists and attach the running container.
				await orchestrator.ensureNetwork(COMPHOST_NETWORK);
				const cid = await orchestrator.getServiceContainerId(dir, data.service);
				if (!cid) {
					throw new errs.ValidationError(
						`Service "${data.service}" is not running — deploy the stack first`,
					);
				}
				progress(`Attaching ${data.service} to the ${COMPHOST_NETWORK} network as "${alias}"…`);
				await orchestrator.connectContainerToNetwork(cid, COMPHOST_NETWORK, allAliases);

				// Optional: point DNS at this server via Cloudflare — before the
				// certificate, and waiting until the names answer, so Let's Encrypt
				// finds this server. Records pointing elsewhere only change for an
				// admin (or CompHost itself, moving a stack here).
				let dns = null;
				if (data.cloudflare) {
					progress(`Pointing DNS for ${data.domain_names.join(", ")} at this server via Cloudflare…`);
					dns = await internalCloudflare.prepareDns(data.domain_names, {
						forCertificate: data.certificate === "new",
						dnsChallenge: !!data.dns_challenge,
						overwrite: await isAdminAccess(access),
					});
					const done = [...dns.created, ...dns.changed];
					progress(
						done.length
							? `  → ${done.join(", ")} now point here${data.certificate === "new" && !data.dns_challenge ? " and answer" : ""}`
							: "  → already pointing here",
					);
				}

				// Optional: certificate — "new" requests a Let's Encrypt cert (HTTP-01,
				// or DNS-01 through the saved Cloudflare token when dns_challenge is
				// set), a number uses an existing cert, anything else = none.
				let certificateId = 0;
				if (data.certificate === "new") {
					progress(
						`Requesting a Let's Encrypt certificate for ${data.domain_names.join(", ")}${
							data.dns_challenge ? " via a Cloudflare DNS challenge" : ""
						} — this can take 30s or more…`,
					);
					const meta = { letsencrypt_agree: true, dns_challenge: !!data.dns_challenge, key_type: "ecdsa" };
					if (data.dns_challenge) {
						// No credentials of its own: the saved token is used.
						Object.assign(meta, { dns_provider: "cloudflare", dns_provider_credentials: "" });
					}
					const cert = await internalCertificate.create(access, {
						provider: "letsencrypt",
						nice_name: `${row.name} (${data.service})`,
						domain_names: data.domain_names,
						meta,
					});
					certificateId = cert.id;
					progress(`  → certificate #${cert.id} issued`);
				} else if (Number.parseInt(data.certificate_id, 10) > 0) {
					certificateId = Number.parseInt(data.certificate_id, 10);
				}
				const sslForced = certificateId > 0 && data.ssl_forced !== false;

				// Optional: basic auth — inline {username,password} creates an access list,
				// or use an existing access_list_id.
				let accessListId = Number.parseInt(data.access_list_id, 10) || 0;
				if (data.basic_auth?.username && data.basic_auth?.password) {
					progress(`Creating basic-auth access list for user "${data.basic_auth.username}"…`);
					const list = await internalAccessList.create(access, {
						name: `${row.name}-${data.service}`,
						satisfy_any: false,
						pass_auth: false,
						items: [{ username: data.basic_auth.username, password: data.basic_auth.password }],
						clients: [],
						meta: {},
					});
					accessListId = list.id;
				}

				// Create the proxy host pointing at the alias over comphost.
				const proxyData = {
					domain_names: data.domain_names,
					forward_scheme: data.forward_scheme || "http",
					forward_host: alias,
					forward_port: Number.parseInt(data.port, 10),
					access_list_id: accessListId,
					certificate_id: certificateId,
					ssl_forced: sslForced,
					caching_enabled: false,
					block_exploits: true,
					allow_websocket_upgrade: true,
					http2_support: certificateId > 0,
					hsts_enabled: false,
					hsts_subdomains: false,
					advanced_config: "",
					locations: [],
					meta: { comphost_service: data.service, comphost_stack_id: row.id },
					stack_id: row.id,
				};
				progress(`Creating proxy host ${data.domain_names.join(", ")} → ${alias}:${data.port}…`);
				const proxyHost = await internalProxyHost.create(access, proxyData);
				progress(
					`✓ Exposed at ${certificateId > 0 ? "https" : "http"}://${data.domain_names[0]} (proxy host #${proxyHost.id})`,
				);

				await internalAuditLog.add(access, {
					action: "exposed",
					object_type: "stack",
					object_id: row.id,
					meta: {
						name: row.name,
						service: data.service,
						alias,
						port: data.port,
						domains: data.domain_names,
						dns,
						certificate_id: certificateId,
						access_list_id: accessListId,
					},
				});

				return proxyHost;
			});
	},

	/** The stack's directory on disk (adopted stacks keep their own). */
	pathOf: (row) => stackPathOf(row),

	/**
	 * Hash of the stack's compose file as it is on disk now, or null when the
	 * file is missing.
	 * @param   {Object} row
	 * @returns {string|null}
	 */
	composeFileHash: (row) => {
		const file = composeFileOf(row);
		return fs.existsSync(file) ? composeHashOf(fs.readFileSync(file, "utf8")) : null;
	},

	/**
	 * Every compose container on the host, tagged with the managed stack it
	 * belongs to (stack_id null when it's not ours). Matched on the compose
	 * working directory first — an adopted stack's project name needn't match
	 * the name it was adopted under — and the project name second.
	 * @returns {Promise<Array<Object>>}
	 */
	liveContainers: async () => {
		const [containers, stacks] = await Promise.all([
			orchestrator.composeContainers().catch(() => []),
			stackModel.query().where("is_deleted", 0),
		]);
		const stackOf = internalStack.finder(stacks);
		return containers.map((c) => {
			const stack = stackOf(c);
			return { ...c, stack_id: stack?.id ?? null, stack_name: stack?.name ?? null };
		});
	},

	/**
	 * Which of these stacks a container belongs to, by what compose labels it
	 * with: the folder it was started from, else the project's name.
	 * @param   {Array<Object>} stacks  database rows
	 * @returns {(labels: {workingDir: string, project: string}) => Object|null}
	 */
	finder: (stacks) => {
		const byDir = new Map(stacks.map((s) => [path.normalize(stackPathOf(s)), s]));
		const byName = new Map(stacks.map((s) => [s.name, s]));
		return ({ workingDir, project }) =>
			(workingDir && byDir.get(path.normalize(workingDir))) || byName.get(project) || null;
	},

	/**
	 * What a stack is currently published as: proxy hosts (domains) and stream
	 * hosts (ports) CompHost created for it.
	 * @param   {Number} stackId
	 * @returns {Promise<Array<Object>>}
	 */
	listExposures: async (stackId) => {
		const hosts = await proxyHostModel.query().where("is_deleted", 0).andWhere("stack_id", stackId);
		const streams = await streamModel.query().where("is_deleted", 0).andWhere("stack_id", stackId);
		return [
			...hosts.map((h) => ({
				type: "proxy",
				id: h.id,
				service: h.meta?.comphost_service || null,
				domains: h.domain_names || [],
				target: `${h.forward_host}:${h.forward_port}`,
				ssl: !!h.certificate_id,
			})),
			...streams.map((s) => ({
				type: "stream",
				id: s.id,
				service: s.meta?.comphost_service || null,
				incomingPort: s.incoming_port,
				target: `${s.forwarding_host}:${s.forwarding_port}`,
				protocols: [s.tcp_forwarding ? "TCP" : null, s.udp_forwarding ? "UDP" : null].filter(Boolean),
			})),
		];
	},

	/**
	 * Read a stack's .env plus the variables its compose file actually references,
	 * so the editor can show what's expected rather than a blank box.
	 * @param   {Access} access
	 * @param   {Number} id
	 * @returns {Promise<{content: string, variables: Array<Object>, trailingComment: string}>}
	 */
	getEnv: (access, id) => {
		return internalStackAccess
			.require(access, id, "editor")
			.then(() => internalStack.get(access, { id }))
			.then((row) => {
			if (!row?.id) {
				throw new errs.ItemNotFoundError(id);
			}
			return envState(row, readEnvContent(row));
		});
	},

	/**
	 * What a stack's .env would be after an edit, without writing it: the editor
	 * keeps one draft across its list and its text, and shows an uploaded file
	 * before it's saved.
	 * @param   {Access} access
	 * @param   {Number} id
	 * @param   {Object} data  { content?, variables?: [{name, value}] }
	 */
	previewEnv: async (access, id, data) => {
		await internalStackAccess.require(access, id, "editor");
		const row = await internalStack.get(access, { id });
		if (!row?.id) throw new errs.ItemNotFoundError(id);
		return envState(row, editedEnv(readEnvContent(row), data));
	},

	/**
	 * Write a stack's .env: the whole file as `content`, or only the values to
	 * change as `variables`. Those are set in place: comments, order and every
	 * variable not named stay as they are. With `previous`, the version the
	 * editor started from, a file someone changed since isn't overwritten.
	 * @param   {Access} access
	 * @param   {Number} id
	 * @param   {Object} data  { content?, variables?: [{name, value}], previous? }
	 */
	setEnv: (access, id, data) => {
		return internalStackAccess
			.require(access, id, "editor")
			.then(() => internalStack.get(access, { id }))
			.then(async (row) => {
				if (!row?.id) {
					throw new errs.ItemNotFoundError(id);
				}
				const current = readEnvContent(row);
				assertEnvVersion(current, data.previous);
				const content = editedEnv(current, data);
				const verdict = await internalComposePolicy.assertSave(access, row, stackPathOf(row), {
					env: content,
				});
				writeEnvContent(row, content);
				await internalComposePolicy.remember(access, row, stackPathOf(row), verdict.usage);
				await internalAuditLog.add(access, {
					action: "updated",
					object_type: "stack",
					object_id: row.id,
					meta: { name: row.name, env: true },
				});
				return internalStack.getEnv(access, id);
			});
	},

	/**
	 * Expose a stack service as a TCP/UDP stream (non-HTTP: game servers, DBs...).
	 * Same comphost-network mechanism as expose(), but creates an NPM stream host.
	 * @param   {Access} access
	 * @param   {Object} data  { id, service, port, incoming_port, tcp?, udp? }
	 */
	exposeStream: (access, data) => {
		return internalStackAccess
			.require(access, data.id, "owner", "expose")
			.then(() => internalStack.get(access, { id: data.id }))
			.then(async (row) => {
				if (!row?.id) {
					throw new errs.ItemNotFoundError(data.id);
				}
				if (!data.service || !data.port || !data.incoming_port) {
					throw new errs.ValidationError("service, port and incoming_port are required");
				}
				const dir = stackPathOf(row);
				const cfg = await orchestrator.composeConfig(dir).catch(() => null);
				const declared = declaredAliases(cfg, data.service);
				const alias = data.alias || declared[0] || makeAlias(row.name, data.service);

				await orchestrator.ensureNetwork(COMPHOST_NETWORK);
				const cid = await orchestrator.getServiceContainerId(dir, data.service);
				if (!cid) {
					throw new errs.ValidationError(`Service "${data.service}" is not running — deploy the stack first`);
				}
				await orchestrator.connectContainerToNetwork(cid, COMPHOST_NETWORK, [...new Set([alias, ...declared])]);

				const stream = await internalStream.create(access, {
					incoming_port: Number.parseInt(data.incoming_port, 10),
					forwarding_host: alias,
					forwarding_port: Number.parseInt(data.port, 10),
					tcp_forwarding: data.tcp !== false,
					udp_forwarding: !!data.udp,
					certificate_id: 0,
					meta: { comphost_service: data.service, comphost_stack_id: row.id },
					stack_id: row.id,
				});

				await internalAuditLog.add(access, {
					action: "exposed",
					object_type: "stack",
					object_id: row.id,
					meta: { name: row.name, service: data.service, alias, stream: true, port: data.incoming_port },
				});
				return stream;
			});
	},

	/**
	 * Compose projects on this host that CompHost doesn't manage yet — the list
	 * offered for adoption when migrating an existing box.
	 * @param   {Access} access
	 * @returns {Promise<Array<Object>>}
	 */
	discover: async (access) => {
		// Adopting reads compose projects anywhere on the server: admins only.
		await access.can("stacks:list");
		if (!(await isAdminAccess(access))) throw new errs.PermissionError("Only an admin can adopt stacks");
		const projects = await orchestrator.discoverProjects();
		const known = await stackModel.query().where("is_deleted", 0);
		const knownNames = new Set(known.map((s) => s.name));
		const stacksDir = orchestrator.getStacksDir();
		return projects
			.filter((p) => p.name && !knownNames.has(p.name))
			.map((p) => {
				const dir = p.configFiles[0] ? path.dirname(p.configFiles[0]) : "";
				return {
					name: p.name,
					status: p.status,
					composeDir: dir,
					composeFile: p.configFiles[0] || "",
					// Already in our stacks dir? Then it needs no compose_dir override.
					inStacksDir: dir === orchestrator.getStackPath(p.name, stacksDir),
					// We can only manage it if the compose file is visible to us.
					readable: !!p.configFiles[0] && fs.existsSync(p.configFiles[0]),
				};
			});
	},

	/**
	 * Choose which services are excluded from a stack's status. A one-shot init or
	 * migration container exits 0 by design; without this the stack reads Partial
	 * for as long as it runs.
	 *
	 * @param   {Access}   access
	 * @param   {Number}   id
	 * @param   {String[]} services
	 * @returns {Promise<Object>}
	 */
	setIgnoredServices: (access, id, services) => {
		return internalStackAccess
			.require(access, id, "editor")
			.then(() => internalStack.get(access, { id }))
			.then(async (row) => {
				if (!row?.id) {
					throw new errs.ItemNotFoundError(id);
				}
				const list = [...new Set((services || []).map((s) => String(s).trim()).filter(Boolean))];
				await stackModel
					.query()
					.where("id", row.id)
					.patch({ meta: { ...(row.meta || {}), ignore_services: list } });
				await internalAuditLog.add(access, {
					action: "updated",
					object_type: "stack",
					object_id: row.id,
					meta: { name: row.name, ignore_services: list },
				});
				return internalStack.get(access, { id: row.id });
			});
	},

	/**
	 * Browse directories visible to CompHost, so a compose project that isn't
	 * currently up — and therefore never appears in `docker compose ls` — can
	 * still be located and adopted. Lists directory names only, never file
	 * contents, and flags which ones hold a recognised compose file.
	 * @param   {Access} access
	 * @param   {string} [requested]  absolute path; defaults to the stacks dir
	 * @returns {Promise<Object>}
	 */
	browse: async (access, requested) => {
		await access.can("stacks:create", {});
		if (!(await isAdminAccess(access))) throw new errs.PermissionError("Only an admin can browse the server");

		const stacksDir = orchestrator.getStacksDir();
		const wanted = (requested || "").trim();
		const dir = path.resolve(wanted || stacksDir);

		let stat;
		try {
			stat = fs.statSync(dir);
		} catch (_err) {
			throw new errs.ValidationError(`No such directory: ${dir}`);
		}
		if (!stat.isDirectory()) {
			throw new errs.ValidationError(`Not a directory: ${dir}`);
		}

		let names;
		try {
			names = fs.readdirSync(dir);
		} catch (_err) {
			throw new errs.ValidationError(`Cannot read ${dir} — check permissions`);
		}

		const known = await stackModel.query().where("is_deleted", 0);
		const knownDirs = new Set(known.map((s) => path.resolve(stackPathOf(s))));

		const MAX = 500;
		const entries = [];
		let truncated = false;
		for (const name of names.sort((a, b) => a.localeCompare(b))) {
			if (entries.length >= MAX) {
				truncated = true;
				break;
			}
			const full = path.join(dir, name);
			try {
				// Directories only — adoption targets a directory, not a loose file.
				if (!fs.statSync(full).isDirectory()) {
					continue;
				}
			} catch (_err) {
				continue; // unreadable, or a dangling symlink
			}
			const composeFile = orchestrator.findComposeFile(full);
			entries.push({
				name,
				path: full,
				compose_file: composeFile ? path.basename(composeFile) : "",
				managed: knownDirs.has(path.resolve(full)),
			});
		}

		const parent = path.dirname(dir);
		const here = orchestrator.findComposeFile(dir);
		return {
			path: dir,
			parent: parent === dir ? null : parent,
			stacks_dir: stacksDir,
			compose_file: here ? path.basename(here) : "",
			managed: knownDirs.has(dir),
			entries,
			truncated,
		};
	},

	/**
	 * Adopt an existing compose project in place: register it as a CompHost stack
	 * without moving any files (moving would break relative bind mounts and
	 * orphan the running project).
	 * @param   {Access} access
	 * @param   {Object} data  { name, compose_dir? }
	 * @returns {Promise<Object>}
	 */
	adopt: (access, data) => {
		return access
			.can("stacks:create", data)
			.then(async () => {
				if (!(await isAdminAccess(access))) throw new errs.PermissionError("Only an admin can adopt stacks");
			})
			.then(() => internalStackAccess.assertCanCreate(access))
			.then(async () => {
			const name = (data.name || "").trim();
			if (!composeStackNameRegex.test(name)) {
				throw new errs.ValidationError("Stack name may only contain lowercase letters, numbers, - and _");
			}
			const existing = await stackModel.query().where("is_deleted", 0).andWhere("name", name).first();
			if (existing) {
				throw new errs.ValidationError(`A stack named "${name}" is already managed by CompHost`);
			}

			// Locate the project's compose file, preferring an explicit directory.
			let dir = (data.compose_dir || "").trim();
			if (!dir) {
				const found = (await orchestrator.discoverProjects()).find((p) => p.name === name);
				dir = found?.configFiles?.[0] ? path.dirname(found.configFiles[0]) : "";
			}
			if (!dir) {
				throw new errs.ValidationError(`Could not locate a compose file for project "${name}"`);
			}
			// A folder another stack already lives in, or the stacks folder itself,
			// can't be adopted a second time.
			const wantedDir = path.normalize(dir);
			if (wantedDir === path.normalize(orchestrator.getStacksDir())) {
				throw new errs.ValidationError("The stacks folder itself can't be a stack");
			}
			const managed = await stackModel.query().where("is_deleted", 0);
			const taken = managed.find((s) => {
				const other = path.normalize(stackPathOf(s));
				return wantedDir === other || wantedDir.startsWith(`${other}/`) || other.startsWith(`${wantedDir}/`);
			});
			if (taken) {
				throw new errs.ValidationError(`${dir} belongs to the stack "${taken.name}" already`);
			}
			const composeFile = orchestrator.findComposeFile(dir);
			if (!composeFile) {
				throw new errs.ValidationError(
					`No compose file found in ${dir}. If it lives outside CompHost's view, mount that path into the container.`,
				);
			}

			// Default layout needs no override; anything else records its directory.
			const isDefault = dir === orchestrator.getStackPath(name);
			const row = await stackModel
				.query()
				.insertAndFetch({
					name,
					compose_file_name: path.basename(composeFile),
					compose_dir: isDefault ? "" : dir,
					compose_hash: composeHashOf(fs.readFileSync(composeFile, "utf8")),
					status: UNKNOWN,
					owner_user_id: access.token.getUserId(1),
					meta: { adopted: true, adopted_from: dir },
				})
				.then(utils.omitRow(omissions()));

			await internalAuditLog.add(access, {
				action: "adopted",
				object_type: "stack",
				object_id: row.id,
				meta: { name, dir },
			});
			return internalStack.get(access, { id: row.id });
		});
	},

	/**
	 * Per-service image update check: is the tag pointing at a newer digest than
	 * the one we're running?
	 * @param   {Access} access
	 * @param   {Number} id
	 * @returns {Promise<{updates: Array<Object>, updateCount: number}>}
	 */
	checkUpdates: (access, id) => {
		return internalStackAccess
			.require(access, id, "operator")
			.then(() => internalStack.get(access, { id }))
			.then(async (row) => {
			if (!row?.id) {
				throw new errs.ItemNotFoundError(id);
			}
			const dir = stackPathOf(row);
			const cfg = await orchestrator.composeConfig(dir).catch(() => null);
			const services = cfg?.services || {};
			const results = [];
			for (const [name, def] of Object.entries(services)) {
				if (!def.image) {
					// Locally-built services have nothing to compare against.
					results.push({ service: name, image: null, updateAvailable: false, error: "built locally" });
					continue;
				}
				const res = await orchestrator.checkImageUpdate(def.image).catch((err) => ({
					image: def.image,
					updateAvailable: false,
					error: err.message,
				}));
				results.push({ service: name, ...res });
			}
			const updateCount = results.filter((r) => r.updateAvailable).length;
			// Cache on the row so the Stacks list can badge without hitting registries
			// for every stack on every page load. Read again first: the registries
			// took their time, and meta may have changed meanwhile.
			const fresh = await stackModel.query().findById(row.id);
			await stackModel
				.query()
				.where("id", row.id)
				.patch({
					meta: {
						...(fresh?.meta || row.meta || {}),
						update_count: updateCount,
						update_checked_on: new Date().toISOString(),
						// Which ones, for webhooks.
						update_images: results
							.filter((r) => r.updateAvailable)
							.map((r) => ({ service: r.service, image: r.image, digest: r.remote })),
					},
				})
				.catch(() => null);
			return { updates: results, updateCount };
		});
	},

	// Each accepts an optional onData callback to stream live command output.
	deploy: (access, data, onData) =>
		internalStack.runLifecycle(access, data.id, (dir, o) => orchestrator.up(dir, undefined, o), "deployed", onData),
	down: (access, data, onData) =>
		internalStack.runLifecycle(access, data.id, (dir, o) => orchestrator.down(dir, undefined, o), "downed", onData),
	stop: (access, data, onData) =>
		internalStack.runLifecycle(access, data.id, (dir, o) => orchestrator.stop(dir, undefined, o), "stopped", onData),
	restart: (access, data, onData) =>
		internalStack.runLifecycle(
			access,
			data.id,
			(dir, o) => orchestrator.restart(dir, undefined, o),
			"restarted",
			onData,
		),
	pause: (access, data, onData) =>
		internalStack.runLifecycle(access, data.id, (dir, o) => orchestrator.pause(dir, undefined, o), "paused", onData),
	unpause: (access, data, onData) =>
		internalStack.runLifecycle(
			access,
			data.id,
			(dir, o) => orchestrator.unpause(dir, undefined, o),
			"resumed",
			onData,
		),

	/**
	 * Pull latest images, then (re)deploy. Then check for updates again: the
	 * count shown everywhere is the last check's, and would still say there are.
	 * A failed pull doesn't stop it (images built here can't be pulled), so
	 * `pulled` says whether it worked.
	 */
	updateStack: async (access, data, onData) => {
		const result = await internalStack.runLifecycle(
			access,
			data.id,
			async (dir, o) => {
				const pullRes = await orchestrator.pull(dir, undefined, o);
				const upRes = await orchestrator.up(dir, undefined, o);
				return {
					exitCode: upRes.exitCode,
					pulled: pullRes.exitCode === 0,
					stdout: pullRes.stdout + upRes.stdout,
					stderr: pullRes.stderr + upRes.stderr,
				};
			},
			"updated",
			onData,
		);
		if (result.exitCode !== 0) return result;
		onData?.("Checking for updates again\n");
		const checked = await internalStack.checkUpdates(access, data.id).catch(() => null);
		return { ...result, update_count: checked?.updateCount ?? null };
	},
};

export default internalStack;
