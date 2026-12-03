import { IconShieldLock } from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import Alert from "react-bootstrap/Alert";
import { getStackPolicy, setStackPolicyExempt } from "src/api/backend";
import { useUser } from "src/hooks";
import { T } from "src/locale";
import { isAdmin } from "src/modules/Permissions";

/**
 * The compose policy and this stack: for an admin, whether the stack is exempt
 * (for something like a monitoring agent that needs the Docker socket); for a
 * user the policy applies to, that their changes are checked.
 */
export default function PolicyCard({ stackId }: { stackId: number }) {
	const queryClient = useQueryClient();
	const { data: me } = useUser("me");
	const admin = isAdmin(me?.roles);
	const policy = useQuery({ queryKey: ["stack", stackId, "policy"], queryFn: () => getStackPolicy(stackId) });
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<ReactNode | null>(null);

	const p = policy.data;
	if (!p || (!admin && !p.applies)) return null;

	const toggle = async (exempt: boolean) => {
		setBusy(true);
		setError(null);
		try {
			await setStackPolicyExempt(stackId, exempt);
			queryClient.invalidateQueries({ queryKey: ["stack", stackId, "policy"] });
		} catch (e: any) {
			setError(e.message);
		}
		setBusy(false);
	};

	return (
		<div className="card mb-4">
			<div className="card-header">
				<h3 className="card-title">
					<IconShieldLock size={18} className="me-1" />
					<T id="stack.policy.title" />
				</h3>
				{p.exempt && (
					<div className="card-actions">
						<span className="badge bg-orange-lt">
							<T id="stack.policy.exempt-badge" />
						</span>
					</div>
				)}
			</div>
			<div className="card-body">
				<Alert variant="danger" show={!!error} onClose={() => setError(null)} dismissible>
					{error}
				</Alert>
				{admin ? (
					<>
						<p className="text-secondary small">
							<T id="stack.policy.admin-help" />
						</p>
						<label className="form-check form-switch mb-0">
							<input
								className="form-check-input"
								type="checkbox"
								checked={p.exempt}
								disabled={busy}
								onChange={(e) => toggle(e.target.checked)}
							/>
							<span className="form-check-label">
								<T id="stack.policy.exempt" />
							</span>
						</label>
					</>
				) : (
					<p className="text-secondary small mb-0">
						<T id={p.exempt ? "stack.policy.user-exempt" : "stack.policy.user-help"} />
					</p>
				)}
			</div>
		</div>
	);
}
