import { IconActivity } from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { getStackTelemetry, setStackTelemetry } from "src/api/backend";
import { useUser } from "src/hooks";
import { T } from "src/locale";
import { isAdmin } from "src/modules/Permissions";

/**
 * Whether this stack's metrics go to the observability stack. Shown once there
 * is one, or while the stack is left out; admins decide, everyone who sees the
 * stack sees the answer.
 */
export default function TelemetryCard({ stackId }: { stackId: number }) {
	const queryClient = useQueryClient();
	const { data: me } = useUser("me");
	const queryKey = ["stack", stackId, "telemetry"];
	const telemetry = useQuery({ queryKey, queryFn: () => getStackTelemetry(stackId) });
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");

	const t = telemetry.data;
	if (!t || (!t.destinations && t.enabled)) return null;

	const change = async (enabled: boolean) => {
		setBusy(true);
		setError("");
		try {
			queryClient.setQueryData(queryKey, await setStackTelemetry(stackId, enabled));
			queryClient.invalidateQueries({ queryKey: ["observability"] });
		} catch (e: any) {
			setError(e.message);
		}
		setBusy(false);
	};

	return (
		<div className="card mb-4">
			<div className="card-header">
				<h3 className="card-title">
					<IconActivity size={18} className="me-1" />
					<T id="stack.telemetry.title" />
				</h3>
			</div>
			<div className="card-body">
				{isAdmin(me?.roles) ? (
					<label className="form-check form-switch mb-0">
						<input
							type="checkbox"
							className="form-check-input"
							checked={t.enabled}
							disabled={busy}
							onChange={(e) => change(e.target.checked)}
						/>
						<span className="form-check-label">
							<T id="stack.telemetry.send" />
						</span>
						<span className="form-check-description">
							<T id={t.destinations ? "stack.telemetry.help" : "stack.telemetry.nowhere"} />
						</span>
					</label>
				) : (
					<span className="text-secondary">
						<T id={t.enabled ? "stack.telemetry.on" : "stack.telemetry.off"} />
					</span>
				)}
				{error && <div className="text-danger mt-2">{error}</div>}
			</div>
		</div>
	);
}
