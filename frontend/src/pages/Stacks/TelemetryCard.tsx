import { IconActivity } from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { getStackTelemetry, STACK_SENDS, type StackSends, setStackTelemetry } from "src/api/backend";
import { useUser } from "src/hooks";
import { intl, T } from "src/locale";
import { isAdmin } from "src/modules/Permissions";

/**
 * What of this stack goes to the observability stack: metrics and logs, metrics
 * only, or nothing. Shown once there is one, or while the stack is held back;
 * admins decide, everyone who sees the stack sees the answer.
 */
export default function TelemetryCard({ stackId }: { stackId: number }) {
	const queryClient = useQueryClient();
	const { data: me } = useUser("me");
	const queryKey = ["stack", stackId, "telemetry"];
	const telemetry = useQuery({ queryKey, queryFn: () => getStackTelemetry(stackId) });
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");

	const t = telemetry.data;
	if (!t || (!t.metrics && !t.logs && t.sends === "all")) return null;

	const change = async (sends: StackSends) => {
		setBusy(true);
		setError("");
		try {
			queryClient.setQueryData(queryKey, await setStackTelemetry(stackId, sends));
			queryClient.invalidateQueries({ queryKey: ["observability"] });
		} catch (e: any) {
			setError(e.message);
		}
		setBusy(false);
	};

	const where = !t.metrics && !t.logs ? "nowhere" : !t.logs ? "no-logs" : !t.metrics ? "no-metrics" : "help";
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
					<label className="d-block">
						<span className="form-label mb-1 d-block">
							<T id="observability.sends" />
						</span>
						<select
							className="form-select w-auto"
							value={t.sends}
							disabled={busy}
							onChange={(e) => change(e.target.value as StackSends)}
						>
							{STACK_SENDS.map((sends) => (
								<option key={sends} value={sends}>
									{intl.formatMessage({ id: `observability.sends.${sends}` })}
								</option>
							))}
						</select>
						<small className="form-hint">
							<T id={`stack.telemetry.${where}`} />
						</small>
					</label>
				) : (
					<span className="text-secondary">
						<T id={`stack.telemetry.${t.sends}`} />
					</span>
				)}
				{t.receivesLogs && (
					<div className="small text-secondary mt-2">
						<T id={t.sends === "all" ? "observability.receives.anyway" : "observability.receives"} />
					</div>
				)}
				{error && <div className="text-danger mt-2">{error}</div>}
			</div>
		</div>
	);
}
