// Copying settings between paired instances.
//
// A bundle is { v, from, version, categories: { <category>: [{ key, name, data }] } }.
// The receiving side previews it (each item new / same / differs) and applies
// it with a choice per item: replace, skip or rename (keep both, the copy
// under a new name). Items not listed in the choices are created when new and
// skipped when they differ. Secrets travel inside the bundle — only between
// paired instances, over the pinned or publicly trusted TLS connection.
import { randomBytes } from "node:crypto";
import Access from "../lib/access.js";
import errs from "../lib/error.js";
import { global as logger } from "../logger.js";
import accessListModel from "../models/access_list.js";
import backupTargetModel from "../models/backup_target.js";
import certificateModel from "../models/certificate.js";
import otlpDestinationModel from "../models/otlp_destination.js";
import registryCredentialModel from "../models/registry_credential.js";
import settingModel from "../models/setting.js";
import smtpRouteModel from "../models/smtp_route.js";
import smtpUpstreamModel from "../models/smtp_upstream.js";
import userModel from "../models/user.js";
import userPermissionModel from "../models/user_permission.js";
import pjson from "../package.json" with { type: "json" };
import internalAccessList from "./access-list.js";
import internalAuditLog from "./audit-log.js";
import internalCertificate from "./certificate.js";
import internalComphostSetting from "./comphost-setting.js";
import internalPeer from "./peer.js";
import internalRegistry from "./registry.js";
import internalSetting from "./setting.js";
import internalSmtpRelay from "./smtp-relay.js";
import internalUser from "./user.js";

/** Stable JSON for comparing: keys sorted, so field order doesn't matter. */
const canon = (v) => {
	if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
	if (v && typeof v === "object") {
		return `{${Object.keys(v)
			.sort()
			.filter((k) => v[k] !== undefined)
			.map((k) => `${JSON.stringify(k)}:${canon(v[k])}`)
			.join(",")}}`;
	}
	return JSON.stringify(v ?? null);
};
const same = (a, b) => canon(a) === canon(b);
const bool = (v) => !!v && v !== "0";

const PERMISSION_FIELDS = [
	"visibility",
	"proxy_hosts",
	"redirection_hosts",
	"dead_hosts",
	"streams",
	"access_lists",
	"certificates",
	"stacks",
	"stack_quota",
	"stack_console",
	"stack_expose",
	"stack_trusted",
	"stack_ports",
	"stack_build",
	"stack_registries",
	"stack_max_memory_mb",
	"stack_max_cpus",
	"stack_max_containers",
];

/** An observability destination, as it's the same on every server. */
const destinationPortable = (d) => ({
	name: d.name,
	url: d.url,
	auth: d.auth,
	username: d.username,
	secret: d.secret,
	headers: d.headers,
	send_host: bool(d.send_host),
	send_stacks: bool(d.send_stacks),
	send_logs: bool(d.send_logs),
	enabled: bool(d.enabled),
});

/**
 * Each category: what it's called, how to export its items, find the local
 * counterpart of one, and apply one. `apply(item, local, choice, ctx)` returns
 * a note (or nothing). Choices "rename" are only offered where `rename` is set.
 */
const CATEGORIES = {
	cloudflare: {
		help: "Cloudflare API token and DNS defaults (each server keeps its own public IP)",
		export: async () => {
			const cfg = await internalComphostSetting.getRaw("cloudflare");
			return cfg?.apiToken ? [{ key: "cloudflare", name: "Cloudflare", data: cloudflarePortable(cfg) }] : [];
		},
		local: async () => {
			const cfg = await internalComphostSetting.getRaw("cloudflare");
			return cfg ? cloudflarePortable(cfg) : null;
		},
		compare: (item, local) => same(cloudflarePortable(item.data), local),
		apply: async (item) => {
			// The public IP is where *this* server's records point: never taken
			// from the other side, or every new record would point there.
			const current = (await internalComphostSetting.getRaw("cloudflare")) || {};
			await internalComphostSetting.setRaw("cloudflare", {
				...cloudflarePortable(item.data),
				publicIp: current.publicIp || "",
			});
		},
	},

	registries: {
		help: "Private registry logins (checked with docker login when copied)",
		export: async () =>
			(await registryCredentialModel.query().where("is_deleted", 0)).map((r) => ({
				key: `${r.registry}|${r.username}`,
				name: `${r.username} @ ${r.registry}`,
				data: { name: r.name, registry: r.registry, username: r.username, secret: r.secret },
			})),
		local: async (item) =>
			registryCredentialModel
				.query()
				.where("is_deleted", 0)
				.andWhere("registry", item.data.registry)
				.andWhere("username", item.data.username)
				.first(),
		compare: (item, local) => item.data.secret === local.secret && item.data.name === local.name,
		apply: async (item, local, _choice, ctx) => {
			if (local) await internalRegistry.delete(ctx.access, local.id);
			await internalRegistry.create(ctx.access, item.data);
		},
	},

	"backup-targets": {
		help: "Backup targets, with their repository passwords (so backups made there can be restored here)",
		rename: true,
		export: async () =>
			(await backupTargetModel.query().where("is_deleted", 0)).map((t) => ({
				key: t.name,
				name: t.name,
				data: { name: t.name, type: t.type, config: t.config, enabled: bool(t.enabled) },
			})),
		local: async (item) => backupTargetModel.query().where("is_deleted", 0).andWhere("name", item.key).first(),
		compare: (item, local) =>
			item.data.type === local.type &&
			same(item.data.config, local.config) &&
			item.data.enabled === bool(local.enabled),
		detail: (item, local) =>
			local && local.config?.restic_password !== item.data.config?.restic_password
				? "Replacing changes its repository password: backups made here to it so far need this target's old recovery kit"
				: undefined,
		apply: async (item, local, choice, ctx) => {
			// Not through createTarget: that makes a new repository password, and
			// the point is to read the repository the other side writes.
			if (local && choice === "replace") {
				await backupTargetModel
					.query()
					.patch({ type: item.data.type, config: item.data.config, enabled: item.data.enabled })
					.where("id", local.id);
				return;
			}
			const row = await backupTargetModel.query().insertAndFetch({
				name: ctx.newName(item),
				type: item.data.type,
				config: item.data.config,
				enabled: item.data.enabled,
				schedule_cron: "",
				schedule_hours: 0,
				owner_user_id: ctx.userId,
				meta: {},
			});
			await ctx.audit("created", "backup-target", row.id, { name: row.name, type: row.type });
		},
	},

	observability: {
		help: "Where metrics and logs are sent, with the sign-in (each server sends its own; what a stack sends is each server's choice)",
		rename: true,
		export: async () =>
			(await otlpDestinationModel.query()).map((d) => ({
				key: d.name,
				name: d.name,
				data: destinationPortable(d),
			})),
		local: async (item) => otlpDestinationModel.query().where("name", item.key).first(),
		compare: (item, local) => same(destinationPortable(item.data), destinationPortable(local)),
		apply: async (item, local, choice, ctx) => {
			const values = destinationPortable(item.data);
			if (local && choice === "replace") {
				await otlpDestinationModel.query().patch(values).where("id", local.id);
				return;
			}
			const row = await otlpDestinationModel.query().insertAndFetch({ ...values, name: ctx.newName(item) });
			await ctx.audit("created", "otlp-destination", row.id, { name: row.name });
		},
	},

	"mail-relay": {
		help: "Mail relay: on/off, size limit, upstream servers (with passwords) and sender routes",
		export: async () => {
			const settings = relaySettings(await internalComphostSetting.getRaw("smtp_relay"));
			const upstreams = await smtpUpstreamModel.query().orderBy("name");
			const routes = await smtpRouteModel.query();
			const nameOf = (id) => upstreams.find((u) => u.id === id)?.name || "";
			return [
				...(settings ? [{ key: "settings", name: "Relay Settings", data: settings }] : []),
				...upstreams.map((u) => ({
					key: `upstream:${u.name}`,
					name: `Server ${u.name}`,
					data: {
						name: u.name,
						host: u.host,
						port: u.port,
						security: u.security,
						username: u.username,
						password: u.password,
					},
				})),
				...routes.map((r) => ({
					key: `route:${r.match}`,
					name: `Route ${r.match}`,
					data: {
						match: r.match,
						upstream: nameOf(r.upstream_id),
						rewrite_from: r.rewrite_from || "",
						keep_reply_to: bool(r.keep_reply_to),
					},
				})),
			];
		},
		local: async (item) => {
			if (item.key === "settings") return relaySettings(await internalComphostSetting.getRaw("smtp_relay"));
			if (item.key.startsWith("upstream:"))
				return smtpUpstreamModel.query().where("name", item.data.name).first();
			const r = await smtpRouteModel.query().where("match", item.data.match).first();
			if (!r) return null;
			const u = await smtpUpstreamModel.query().findById(r.upstream_id);
			return { ...r, upstream: u?.name || "" };
		},
		compare: (item, local) => {
			if (item.key === "settings") return same(item.data, local);
			if (item.key.startsWith("upstream:")) {
				return ["host", "port", "security", "username", "password"].every(
					(k) => String(item.data[k] ?? "") === String(local[k] ?? ""),
				);
			}
			return (
				item.data.upstream === local.upstream &&
				(item.data.rewrite_from || "") === (local.rewrite_from || "") &&
				item.data.keep_reply_to === bool(local.keep_reply_to)
			);
		},
		apply: async (item, local) => {
			if (item.key === "settings") {
				// Turning the relay on reloads nginx and can be refused (ports in use).
				try {
					await internalSmtpRelay.setSettings(item.data);
				} catch (err) {
					return `Relay settings not applied: ${err.message}`;
				}
				return;
			}
			if (item.key.startsWith("upstream:")) {
				await internalSmtpRelay.saveUpstream({ ...(local ? { id: local.id } : {}), ...item.data });
				return;
			}
			const upstream = await smtpUpstreamModel.query().where("name", item.data.upstream).first();
			if (!upstream) return `Route ${item.data.match} skipped: no server named ${item.data.upstream} here`;
			await internalSmtpRelay.saveRoute({
				...(local ? { id: local.id } : {}),
				match: item.data.match,
				upstream_id: upstream.id,
				rewrite_from: item.data.rewrite_from,
				keep_reply_to: item.data.keep_reply_to,
			});
		},
	},

	"access-lists": {
		help: "Access lists: basic-auth users (with passwords) and allowed/denied addresses",
		rename: true,
		export: async () => {
			const rows = await accessListModel
				.query()
				.where("is_deleted", 0)
				.withGraphFetched("[items, clients]")
				.orderBy("name");
			return rows.map((l) => ({ key: l.name, name: l.name, data: listData(l) }));
		},
		local: async (item) =>
			accessListModel
				.query()
				.where("is_deleted", 0)
				.andWhere("name", item.key)
				.withGraphFetched("[items, clients]")
				.first(),
		compare: (item, local) => same(item.data, listData(local)),
		apply: async (item, local, choice, ctx) => {
			if (local && choice === "replace") {
				await internalAccessList.update(ctx.access, { id: local.id, ...item.data });
				return;
			}
			await internalAccessList.create(ctx.access, { ...item.data, name: ctx.newName(item) });
		},
	},

	certificates: {
		help: "Custom (uploaded) certificates with their keys. Let's Encrypt certificates are requested anew where needed",
		rename: true,
		export: async () =>
			(await certificateModel.query().where("is_deleted", 0).andWhere("provider", "other")).map((c) => ({
				key: c.nice_name,
				name: c.nice_name,
				data: {
					nice_name: c.nice_name,
					domain_names: c.domain_names,
					certificate: c.meta?.certificate || "",
					certificate_key: c.meta?.certificate_key || "",
					intermediate_certificate: c.meta?.intermediate_certificate || "",
				},
			})),
		local: async (item) =>
			certificateModel
				.query()
				.where("is_deleted", 0)
				.andWhere("provider", "other")
				.andWhere("nice_name", item.key)
				.first(),
		compare: (item, local) =>
			item.data.certificate === (local.meta?.certificate || "") &&
			item.data.certificate_key === (local.meta?.certificate_key || "") &&
			item.data.intermediate_certificate === (local.meta?.intermediate_certificate || ""),
		apply: async (item, local, choice, ctx) => {
			if (!item.data.certificate || !item.data.certificate_key)
				return `${item.name}: no certificate stored on the other side`;
			let id = local?.id;
			if (!local || choice !== "replace") {
				const created = await internalCertificate.create(ctx.access, {
					provider: "other",
					nice_name: ctx.newName(item),
					domain_names: item.data.domain_names || [],
					meta: {},
				});
				id = created.id;
			}
			const files = {
				certificate: { data: Buffer.from(item.data.certificate) },
				certificate_key: { data: Buffer.from(item.data.certificate_key) },
				...(item.data.intermediate_certificate
					? { intermediate_certificate: { data: Buffer.from(item.data.intermediate_certificate) } }
					: {}),
			};
			await internalCertificate.upload(ctx.access, { id, files });
		},
	},

	"default-site": {
		help: "What unknown domains get (the default site)",
		export: async () => {
			const row = await settingModel.query().findById("default-site");
			return row
				? [{ key: "default-site", name: "Default Site", data: { value: row.value, meta: row.meta || {} } }]
				: [];
		},
		local: async () => {
			const row = await settingModel.query().findById("default-site");
			return row && { value: row.value, meta: row.meta || {} };
		},
		compare: (item, local) => same(item.data, local),
		apply: async (item, _local, _choice, ctx) => {
			await internalSetting.update(ctx.access, {
				id: "default-site",
				value: item.data.value,
				meta: item.data.meta,
			});
		},
	},

	users: {
		help: "Users with their roles and permissions. Passwords aren't copied: new users get a random one, shown once",
		export: async () => {
			const users = await userModel.query().where("is_deleted", 0).orderBy("email");
			const perms = await userPermissionModel.query();
			return users.map((u) => ({
				key: u.email.toLowerCase(),
				name: u.email,
				data: {
					email: u.email,
					name: u.name,
					nickname: u.nickname,
					roles: u.roles || [],
					is_disabled: bool(u.is_disabled),
					permissions: permissionData(perms.find((p) => p.user_id === u.id)),
				},
			}));
		},
		local: async (item) => {
			const u = await userModel.query().where("is_deleted", 0).whereRaw("lower(email) = ?", [item.key]).first();
			if (!u) return null;
			const p = await userPermissionModel.query().where("user_id", u.id).first();
			return { ...u, permissions: permissionData(p) };
		},
		compare: (item, local) =>
			item.data.name === local.name &&
			item.data.nickname === local.nickname &&
			same(item.data.roles, local.roles || []) &&
			item.data.is_disabled === bool(local.is_disabled) &&
			same(item.data.permissions, local.permissions),
		apply: async (item, local, _choice, ctx) => {
			let id = local?.id;
			if (local) {
				// Never take admin away from someone who has it here: that could
				// lock this instance's admins out.
				const roles = (local.roles || []).includes("admin")
					? [...new Set([...(item.data.roles || []), "admin"])]
					: item.data.roles;
				await internalUser.update(ctx.access, {
					id,
					name: item.data.name,
					nickname: item.data.nickname,
					roles,
					is_disabled: item.data.is_disabled && !(local.roles || []).includes("admin"),
				});
			} else {
				const password = randomBytes(12).toString("base64url");
				const created = await internalUser.create(ctx.access, {
					email: item.data.email,
					name: item.data.name,
					nickname: item.data.nickname,
					roles: item.data.roles,
					is_disabled: item.data.is_disabled,
					auth: { type: "password", secret: password },
				});
				id = created.id;
				ctx.users.push({ email: item.data.email, password });
			}
			if (item.data.permissions) {
				await internalUser.setPermissions(ctx.access, { id, ...item.data.permissions });
			}
		},
	},
};

/** The Cloudflare settings that make sense on another server: not the public IP. */
function cloudflarePortable(cfg) {
	return { apiToken: cfg?.apiToken || "", email: cfg?.email || "", proxied: !!cfg?.proxied };
}

/** Relay settings as the relay reads them (stored rows may predate a field). */
function relaySettings(raw) {
	if (!raw) return null;
	return { enabled: !!raw.enabled, max_size_mb: Number(raw.max_size_mb) || 25, system_from: raw.system_from || "" };
}

function listData(l) {
	return {
		name: l.name,
		satisfy_any: bool(l.satisfy_any),
		pass_auth: bool(l.pass_auth),
		items: (l.items || [])
			.map((i) => ({ username: i.username, password: i.password }))
			.sort((a, b) => a.username.localeCompare(b.username)),
		clients: (l.clients || [])
			.map((c) => ({ address: c.address, directive: c.directive }))
			.sort((a, b) => `${a.directive}${a.address}`.localeCompare(`${b.directive}${b.address}`)),
	};
}

function permissionData(p) {
	if (!p) return null;
	const out = Object.fromEntries(PERMISSION_FIELDS.map((k) => [k, p[k] ?? null]));
	out.stack_console = bool(out.stack_console);
	out.stack_expose = bool(out.stack_expose);
	out.stack_trusted = bool(out.stack_trusted);
	out.stack_build = bool(out.stack_build);
	out.stack_ports = out.stack_ports || "";
	out.stack_registries = out.stack_registries || "";
	return out;
}

const pickCategories = (list) => {
	const keys = (list || []).filter((k) => CATEGORIES[k]);
	if (!keys.length) throw new errs.ValidationError("Choose at least one kind of setting to copy");
	return keys;
};

const exportSettings = async (categories) => {
	const out = {};
	for (const key of pickCategories(categories)) out[key] = await CATEGORIES[key].export();
	return { v: 1, from: await internalPeer.selfName(), version: pjson.version, categories: out };
};

const checkBundle = (bundle) => {
	if (!bundle || bundle.v !== 1 || typeof bundle.categories !== "object") {
		throw new errs.ValidationError("That isn't a settings bundle this version understands");
	}
};

/** The choices list from the UI as a map. */
const choiceMap = (choices) =>
	Array.isArray(choices) ? Object.fromEntries(choices.map((c) => [c.key, c.choice])) : choices || {};

const internalSettingsTransfer = {
	/** The category handlers themselves, for the keep-in-sync engine. */
	CATEGORIES,

	categories: () => Object.entries(CATEGORIES).map(([key, c]) => ({ key, help: c.help, rename: !!c.rename })),

	exportSettings,

	/** A peer asks for our settings. */
	exportFor: async (peer, categories) => {
		const bundle = await exportSettings(categories);
		await internalAuditLog.add(internalPeer.systemAccess(peer.created_by), {
			action: "exported-settings",
			object_type: "peer",
			object_id: peer.id,
			meta: { name: peer.name, categories: Object.keys(bundle.categories) },
		});
		return bundle;
	},

	/** How a bundle compares with what's here. */
	preview: async (bundle) => {
		checkBundle(bundle);
		const result = { from: bundle.from, version: bundle.version, categories: [], notes: [] };
		for (const [key, items] of Object.entries(bundle.categories)) {
			const cat = CATEGORIES[key];
			if (!cat) {
				result.notes.push(`“${key}” isn't known here and will be ignored`);
				continue;
			}
			const out = [];
			for (const item of items || []) {
				const local = await cat.local(item);
				const status = !local ? "new" : cat.compare(item, local) ? "same" : "differs";
				out.push({ key: item.key, name: item.name, status, detail: cat.detail?.(item, local) });
			}
			result.categories.push({ key, rename: !!cat.rename, items: out });
		}
		if (bundle.version && bundle.version !== pjson.version) {
			result.notes.push(`The other side runs CompHost ${bundle.version}; this one runs ${pjson.version}`);
		}
		return result;
	},

	/**
	 * Import a bundle. `access` must be allowed everything (an admin, or the
	 * internal access a peer's call runs with); `userId` owns what's created.
	 */
	apply: async (bundle, choices, { access, userId, from }) => {
		checkBundle(bundle);
		const map = choiceMap(choices);
		const applied = [];
		const users = [];
		const audit = (action, object_type, object_id, meta) =>
			internalAuditLog.add(access, { user_id: userId, action, object_type, object_id, meta });
		const ctx = {
			access,
			userId,
			users,
			audit,
			newName: (item) =>
				map[`${ctx.category}:${item.key}`] === "rename" ? `${item.name} (${from || "copy"})` : item.name,
		};
		for (const [key, items] of Object.entries(bundle.categories)) {
			const cat = CATEGORIES[key];
			if (!cat) continue;
			ctx.category = key;
			for (const item of items || []) {
				const local = await cat.local(item);
				let choice = map[`${key}:${item.key}`] || (local ? "skip" : "replace");
				if (choice === "rename" && !cat.rename) choice = "skip";
				if (local && cat.compare(item, local)) choice = "skip";
				let action =
					choice === "skip"
						? local
							? "kept"
							: "skipped"
						: !local
							? "created"
							: choice === "replace"
								? "replaced"
								: "created as a copy";
				let note;
				if (choice !== "skip") {
					try {
						note = await cat.apply(item, local, choice, ctx);
					} catch (err) {
						action = "failed";
						note = err.message;
						logger.warn(`Settings import, ${key} ${item.name}: ${err.message}`);
					}
				}
				applied.push({ category: key, key: item.key, name: item.name, action, note });
			}
		}
		await audit("imported-settings", "peer", 0, {
			from,
			categories: Object.keys(bundle.categories),
			changed: applied.filter((a) => !["kept", "skipped", "failed"].includes(a.action)).length,
		});
		return { applied, users };
	},

	/** A peer sends its settings to be applied here. */
	applyFrom: async (peer, bundle, choices) => {
		const access = new Access(null);
		await access.load(true);
		return internalSettingsTransfer.apply(bundle, choices, {
			access,
			userId: peer.created_by || 1,
			from: peer.name,
		});
	},

	/** The admin UI's preview/apply, in either direction. */
	withPeer: async (access, peerId, direction, step, { categories, choices }) => {
		await access.can("settings:update");
		await access.can("users:create");
		const peer = await internalPeer.getRaw(access, peerId);
		if (direction === "fetch") {
			const bundle = await internalPeer.callOk(
				peer,
				"POST",
				"/api/peer/settings/export",
				{ categories: pickCategories(categories) },
				`Fetching settings from ${peer.name}`,
			);
			if (step === "preview") return internalSettingsTransfer.preview(bundle);
			return internalSettingsTransfer.apply(bundle, choices, {
				access,
				userId: access.token.getUserId(1),
				from: peer.name,
			});
		}
		const bundle = await exportSettings(categories);
		if (step === "preview") {
			return internalPeer.callOk(peer, "POST", "/api/peer/settings/preview", { bundle }, `${peer.name} refused`);
		}
		const result = await internalPeer.callOk(
			peer,
			"POST",
			"/api/peer/settings/apply",
			{ bundle, choices },
			`${peer.name} refused`,
		);
		await internalAuditLog.add(access, {
			action: "sent-settings",
			object_type: "peer",
			object_id: peer.id,
			meta: { name: peer.name, categories: Object.keys(bundle.categories) },
		});
		return result;
	},
};

export default internalSettingsTransfer;
