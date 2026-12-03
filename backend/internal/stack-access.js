// Who may do what with a stack.
//
// A user's role on a stack comes from, in order:
//   admin                                → owner of every stack
//   Stacks permission with "all items"   → their section level on every stack
//   owning the stack                     → their section level
//   a grant on that stack                → the granted role
// where the section level is owner for "manage" and viewer for "view".
//
// Roles, each including the ones before it:
//   viewer   — status, logs, services, drift
//   operator — deploy, restart, stop, down, update, backup now, update checks
//   editor   — compose file, .env, stack settings, backup mounts; console with
//              the console right
//   owner    — expose (with the expose right), link domains, delete, manage access
//
// A stack the user has no role on is reported as not found, so its existence
// isn't revealed.
import errs from "../lib/error.js";
import stackModel from "../models/stack.js";
import stackGrantModel from "../models/stack_grant.js";
import userModel from "../models/user.js";
import userPermissionModel from "../models/user_permission.js";
import internalAuditLog from "./audit-log.js";

export const STACK_ROLES = ["viewer", "operator", "editor", "owner"];
const rank = (role) => STACK_ROLES.indexOf(role);

/**
 * The caller as far as stacks are concerned. Cached on the access object, which
 * lives for one request.
 * @param   {Access} access
 * @returns {Promise<Object>}
 */
const subjectOf = async (access) => {
	if (access.stackSubject) {
		return access.stackSubject;
	}
	// Throws for a user whose Stacks permission is hidden: no stacks at all.
	const info = await access.can("stacks:list");
	// Internal (system) access answers `true` rather than the user's data.
	const isAdmin = info === true || (info.roles || []).includes("admin");
	const userId = access.token.getUserId(0);
	const perm = isAdmin ? null : await userPermissionModel.query().where("user_id", userId).first();
	const manage = isAdmin || info.permission_stacks === "manage";
	const subject = {
		userId,
		isAdmin,
		sectionRole: manage ? "owner" : "viewer",
		seesAll: isAdmin || info.permission_visibility === "all",
		canCreate: manage,
		quota: isAdmin ? null : (perm?.stack_quota ?? null),
		rights: {
			console: isAdmin || perm?.stack_console !== false,
			expose: isAdmin || perm?.stack_expose !== false,
		},
	};
	access.stackSubject = subject;
	return subject;
};

const roleOf = (subject, stack, grantRole) => {
	if (subject.isAdmin) return "owner";
	if (subject.seesAll || stack.owner_user_id === subject.userId) return subject.sectionRole;
	return grantRole || null;
};

/** What the UI needs to show or hide for one stack. */
const describe = (subject, role) => ({
	role,
	operate: rank(role) >= rank("operator"),
	edit: rank(role) >= rank("editor"),
	console: rank(role) >= rank("editor") && subject.rights.console,
	expose: rank(role) >= rank("owner") && subject.rights.expose,
	delete: rank(role) >= rank("owner"),
	manage_access: rank(role) >= rank("owner"),
});

const grantMap = async (userId) => {
	const rows = await stackGrantModel.query().where("user_id", userId);
	return new Map(rows.map((g) => [g.stack_id, g.role]));
};

const internalStackAccess = {
	/**
	 * Stack ids the caller may see, or null when they may see every stack.
	 * @param   {Access} access
	 * @returns {Promise<number[]|null>}
	 */
	visibleIds: async (access) => {
		const subject = await subjectOf(access);
		if (subject.seesAll) {
			return null;
		}
		const [owned, grants] = await Promise.all([
			stackModel.query().select("id").where("is_deleted", 0).andWhere("owner_user_id", subject.userId),
			stackGrantModel.query().select("stack_id").where("user_id", subject.userId),
		]);
		return [...new Set([...owned.map((s) => s.id), ...grants.map((g) => g.stack_id)])];
	},

	/**
	 * The caller's role and abilities on each stack row (sets `row.access`).
	 * @param   {Access} access
	 * @param   {Array}  rows
	 */
	annotate: async (access, rows) => {
		const subject = await subjectOf(access);
		const grants = subject.seesAll ? new Map() : await grantMap(subject.userId);
		for (const row of rows) {
			const role = roleOf(subject, row, grants.get(row.id));
			row.access = role ? describe(subject, role) : null;
		}
		return rows;
	},

	/**
	 * Require at least `minRole` on a stack (and a right, where the action
	 * needs one). Resolves with the stack row.
	 * @param   {Access} access
	 * @param   {Number} stackId
	 * @param   {string} minRole       viewer | operator | editor | owner
	 * @param   {string} [right]       console | expose
	 * @returns {Promise<Object>}
	 */
	require: async (access, stackId, minRole, right) => {
		const subject = await subjectOf(access);
		const stack = await stackModel.query().where("is_deleted", 0).andWhere("id", stackId).first();
		if (!stack) {
			throw new errs.ItemNotFoundError(stackId);
		}
		const grant = subject.seesAll
			? null
			: await stackGrantModel.query().where("stack_id", stackId).andWhere("user_id", subject.userId).first();
		const role = roleOf(subject, stack, grant?.role);
		if (!role) {
			throw new errs.ItemNotFoundError(stackId);
		}
		if (rank(role) < rank(minRole)) {
			throw new errs.PermissionError("Your access to this stack doesn't allow this");
		}
		if (right && !subject.rights[right]) {
			throw new errs.PermissionError(
				right === "console"
					? "Opening a console isn't allowed for your account"
					: "Publishing stacks isn't allowed for your account",
			);
		}
		return stack;
	},

	/**
	 * Creating (or adopting) a stack: needs Stacks "manage", and room under the
	 * user's quota.
	 * @param   {Access} access
	 */
	assertCanCreate: async (access) => {
		const subject = await subjectOf(access);
		if (!subject.canCreate) {
			throw new errs.PermissionError("Permission Denied");
		}
		if (subject.quota !== null && subject.quota !== undefined) {
			const [{ count }] = await stackModel
				.query()
				.count("id as count")
				.where("is_deleted", 0)
				.andWhere("owner_user_id", subject.userId);
			if (Number(count) >= subject.quota) {
				throw new errs.ValidationError(
					subject.quota === 0
						? "Your account may not create stacks"
						: `Your account may own ${subject.quota} stack${subject.quota === 1 ? "" : "s"}, and has reached that`,
				);
			}
		}
	},

	/**
	 * Who has access to a stack: its owner and every grant.
	 * @param   {Access} access
	 * @param   {Number} stackId
	 */
	listGrants: async (access, stackId) => {
		const stack = await internalStackAccess.require(access, stackId, "owner");
		const grants = await stackGrantModel.query().where("stack_id", stack.id);
		const users = await userModel
			.query()
			.whereIn("id", [stack.owner_user_id, ...grants.map((g) => g.user_id)])
			.andWhere("is_deleted", 0);
		const byId = new Map(users.map((u) => [u.id, u]));
		const person = (u) => (u ? { id: u.id, name: u.name, email: u.email } : null);
		return {
			owner: person(byId.get(stack.owner_user_id)),
			grants: grants
				.filter((g) => byId.has(g.user_id))
				.map((g) => ({ user: person(byId.get(g.user_id)), role: g.role })),
		};
	},

	/**
	 * Users a stack owner can grant access to: active, not admins (they have
	 * access anyway), not the owner. Includes their Stacks permission, since a
	 * grant only takes effect for users who can see Stacks at all.
	 * @param   {Access} access
	 * @param   {Number} stackId
	 */
	grantCandidates: async (access, stackId, email) => {
		const stack = await internalStackAccess.require(access, stackId, "owner");
		const subject = await subjectOf(access);
		// Admins pick from everyone; other owners name the person by their exact
		// email, so the user list isn't readable by every stack owner.
		const q = userModel
			.query()
			.where("is_deleted", 0)
			.andWhere("is_disabled", 0)
			.whereNot("id", stack.owner_user_id)
			.withGraphFetched("permissions")
			.orderBy("name");
		if (!subject.isAdmin) {
			const wanted = String(email || "")
				.trim()
				.toLowerCase();
			if (!wanted) return [];
			q.whereRaw("lower(email) = ?", [wanted]);
		}
		const users = await q;
		return users
			.filter((u) => !(u.roles || []).includes("admin"))
			.map((u) => ({ id: u.id, name: u.name, email: u.email, stacks: u.permissions?.stacks || "hidden" }));
	},

	/**
	 * Give a user a role on a stack, change it, or (role null) take it away.
	 * @param   {Access} access
	 * @param   {Number} stackId
	 * @param   {Number} userId
	 * @param   {string|null} role
	 */
	setGrant: async (access, stackId, userId, role) => {
		const stack = await internalStackAccess.require(access, stackId, "owner");
		if (role !== null && !STACK_ROLES.includes(role)) {
			throw new errs.ValidationError(`Role must be one of ${STACK_ROLES.join(", ")}`);
		}
		const user = await userModel.query().where("id", userId).andWhere("is_deleted", 0).first();
		if (!user) {
			throw new errs.ItemNotFoundError(userId);
		}
		if (user.id === stack.owner_user_id) {
			throw new errs.ValidationError("The owner already has full access");
		}
		const existing = await stackGrantModel.query().where("stack_id", stack.id).andWhere("user_id", user.id).first();
		if (role === null) {
			if (existing) await stackGrantModel.query().deleteById(existing.id);
		} else if (existing) {
			await stackGrantModel.query().patchAndFetchById(existing.id, { role });
		} else {
			await stackGrantModel.query().insert({ stack_id: stack.id, user_id: user.id, role });
		}
		await internalAuditLog.add(access, {
			action: role === null ? "access-revoked" : "access-granted",
			object_type: "stack",
			object_id: stack.id,
			meta: { name: stack.name, user: user.name, user_id: user.id, role },
		});
		return internalStackAccess.listGrants(access, stackId);
	},

	/** Drop every grant on a stack (it's being deleted). */
	removeAll: (stackId) => stackGrantModel.query().delete().where("stack_id", stackId),
};

export default internalStackAccess;
