import { IconTrash } from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import Alert from "react-bootstrap/Alert";
import {
	getStackGrantCandidates,
	getStackGrants,
	removeStackGrant,
	type StackRole,
	setStackGrant,
} from "src/api/backend";
import { Button } from "src/components";
import { useUser } from "src/hooks";
import { intl, T } from "src/locale";
import { isAdmin } from "src/modules/Permissions";

const ROLES: StackRole[] = ["viewer", "operator", "editor", "owner"];

/** Who besides the owner may work on this stack, and how much. Owner only. */
export default function AccessCard({ stackId }: { stackId: number }) {
	const queryClient = useQueryClient();
	const { data: me } = useUser("me");
	const admin = isAdmin(me?.roles);
	const grants = useQuery({ queryKey: ["stack", stackId, "access"], queryFn: () => getStackGrants(stackId) });
	// Admins choose from a list; other owners type the person's email.
	const candidates = useQuery({
		queryKey: ["stack", stackId, "access-candidates"],
		queryFn: () => getStackGrantCandidates(stackId),
		enabled: admin,
	});
	const [email, setEmail] = useState("");
	const [userId, setUserId] = useState("");
	const [role, setRole] = useState<StackRole>("operator");
	const [error, setError] = useState<ReactNode | null>(null);
	const [busy, setBusy] = useState(false);

	const run = async (fn: () => Promise<unknown>) => {
		setError(null);
		setBusy(true);
		try {
			await fn();
			queryClient.invalidateQueries({ queryKey: ["stack", stackId, "access"] });
		} catch (e: any) {
			setError(e.message);
		}
		setBusy(false);
	};

	const granted = new Set((grants.data?.grants || []).map((g) => g.user.id));
	const choices = (candidates.data || []).filter((u) => !granted.has(u.id));
	const chosen = choices.find((u) => String(u.id) === userId);
	const roleSelect = (value: StackRole, onChange: (r: StackRole) => void) => (
		<select
			className="form-select form-select-sm w-auto"
			value={value}
			disabled={busy}
			onChange={(e) => onChange(e.target.value as StackRole)}
		>
			{ROLES.map((r) => (
				<option key={r} value={r}>
					{intl.formatMessage({ id: `stack.access.role.${r}` })}
				</option>
			))}
		</select>
	);

	return (
		<div className="card mb-4">
			<div className="card-header">
				<h3 className="card-title">
					<T id="stack.access" />
				</h3>
			</div>
			<div className="card-body">
				<Alert variant="danger" show={!!error} onClose={() => setError(null)} dismissible>
					{error}
				</Alert>
				<p className="text-secondary small">
					<T id="stack.access.help" />
				</p>
				{grants.data?.owner ? (
					<div className="mb-2">
						<span className="fw-medium">{grants.data.owner.name}</span>{" "}
						<span className="text-secondary">{grants.data.owner.email}</span>{" "}
						<span className="badge bg-purple-lt ms-1">
							<T id="stack.access.owner" />
						</span>
					</div>
				) : null}
				{(grants.data?.grants || []).map((g) => (
					<div key={g.user.id} className="d-flex align-items-center gap-2 mb-2">
						<div className="me-auto">
							<span className="fw-medium">{g.user.name}</span>{" "}
							<span className="text-secondary">{g.user.email}</span>
						</div>
						{roleSelect(g.role, (r) => run(() => setStackGrant(stackId, g.user.id, r)))}
						<Button
							size="sm"
							disabled={busy}
							onClick={() => run(() => removeStackGrant(stackId, g.user.id))}
						>
							<IconTrash size={14} />
						</Button>
					</div>
				))}
				{!admin && (
					<div className="d-flex flex-wrap align-items-center gap-2 mt-3">
						<input
							type="email"
							className="form-control form-control-sm w-auto"
							placeholder={intl.formatMessage({ id: "stack.access.email" })}
							value={email}
							disabled={busy}
							onChange={(e) => setEmail(e.target.value)}
						/>
						{roleSelect(role, setRole)}
						<Button
							size="sm"
							actionType="primary"
							disabled={busy || !email.includes("@")}
							onClick={() =>
								run(async () => {
									const [found] = await getStackGrantCandidates(stackId, email);
									if (!found)
										throw new Error(intl.formatMessage({ id: "stack.access.no-such-user" }));
									await setStackGrant(stackId, found.id, role);
									setEmail("");
								})
							}
						>
							<T id="stack.access.give" />
						</Button>
					</div>
				)}
				{admin && choices.length > 0 ? (
					<div className="d-flex flex-wrap align-items-center gap-2 mt-3">
						<select
							className="form-select form-select-sm w-auto"
							value={userId}
							onChange={(e) => setUserId(e.target.value)}
						>
							<option value="">{intl.formatMessage({ id: "stack.access.choose-user" })}</option>
							{choices.map((u) => (
								<option key={u.id} value={u.id}>
									{u.name} ({u.email})
								</option>
							))}
						</select>
						{roleSelect(role, setRole)}
						<Button
							size="sm"
							actionType="primary"
							disabled={busy || !userId}
							onClick={() =>
								run(() => setStackGrant(stackId, Number(userId), role)).then(() => setUserId(""))
							}
						>
							<T id="stack.access.add" />
						</Button>
					</div>
				) : null}
				{chosen && chosen.stacks === "hidden" ? (
					<div className="small text-warning mt-2">
						<T id="stack.access.no-stacks" data={{ name: chosen.name }} />
					</div>
				) : null}
			</div>
		</div>
	);
}
