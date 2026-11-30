import { IconPlayerPlay } from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import Alert from "react-bootstrap/Alert";
import { useNavigate } from "react-router-dom";
import {
	type BackupMode,
	type BackupPolicy,
	deleteBackupPolicy,
	getBackupPlan,
	getBackupPolicies,
	getBackupRuns,
	getBackupSnapshots,
	getBackupTargetChoices,
	runStackBackup,
	type StackAccess,
	saveBackupPolicy,
} from "src/api/backend";
import { Button } from "src/components";
import { useLocaleState } from "src/context";
import { formatDateTime, intl, T } from "src/locale";
import { showStackRestoreModal } from "src/modals";

const PRESETS: [string, string][] = [
	["backups.schedule.daily", "0 3 * * *"],
	["backups.schedule.6h", "0 */6 * * *"],
	["backups.schedule.weekly", "0 3 * * 0"],
];

const newPolicy = (targetId: number): BackupPolicy => ({
	targetId,
	enabled: true,
	scheduleCron: "0 3 * * *",
	keepLast: 3,
	keepDaily: 7,
	keepWeekly: 4,
	keepMonthly: 6,
	modes: {},
	mounts: {},
	notify: true,
	testRestore: false,
});

export const formatBytes = (n: number | null | undefined) => {
	if (n === null || n === undefined) return "—";
	if (n < 1024) return `${n} B`;
	const units = ["KB", "MB", "GB", "TB"];
	let v = n / 1024;
	let i = 0;
	while (v >= 1024 && i < units.length - 1) {
		v /= 1024;
		i++;
	}
	return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
};

/**
 * A stack's backups: where to, when, how each service's data is captured,
 * history, and what's saved in the target.
 */
export default function BackupsCard({
	stackId,
	stackName,
	can,
}: {
	stackId: number;
	stackName: string;
	can: StackAccess | null | undefined;
}) {
	const { locale } = useLocaleState();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const targets = useQuery({ queryKey: ["backup-target-choices"], queryFn: getBackupTargetChoices });
	const policies = useQuery({
		queryKey: ["stack", stackId, "backup-policies"],
		queryFn: () => getBackupPolicies(stackId),
	});
	const runs = useQuery({
		queryKey: ["stack", stackId, "backup-runs"],
		queryFn: () => getBackupRuns(stackId),
		refetchInterval: 15_000,
	});
	const [targetId, setTargetId] = useState(0);
	const [policy, setPolicy] = useState<BackupPolicy | null>(null);
	const [error, setError] = useState<ReactNode | null>(null);
	const [notice, setNotice] = useState<ReactNode | null>(null);
	const [busy, setBusy] = useState(false);
	const [progress, setProgress] = useState<string[]>([]);

	// Default to the first target that already has a policy, else the first target.
	useEffect(() => {
		if (targetId || !targets.data?.length || !policies.data) return;
		setTargetId(policies.data[0]?.targetId || targets.data[0].id);
	}, [targets.data, policies.data, targetId]);

	useEffect(() => {
		if (!targetId || !policies.data) return;
		setPolicy(policies.data.find((p) => p.targetId === targetId) ?? newPolicy(targetId));
	}, [targetId, policies.data]);

	const plan = useQuery({
		queryKey: ["stack", stackId, "backup-plan", targetId],
		queryFn: () => getBackupPlan(stackId, targetId),
		enabled: !!targetId,
	});
	const snapshots = useQuery({
		queryKey: ["stack", stackId, "backup-snapshots", targetId],
		queryFn: () => getBackupSnapshots(stackId, targetId),
		enabled: !!targetId,
	});

	const refresh = () => {
		for (const k of ["backup-policies", "backup-runs", "backup-plan", "backup-snapshots"]) {
			queryClient.invalidateQueries({ queryKey: ["stack", stackId, k] });
		}
		queryClient.invalidateQueries({ queryKey: ["stacks"] });
	};

	const run = async (fn: () => Promise<unknown>, done?: ReactNode) => {
		setError(null);
		setNotice(null);
		setBusy(true);
		try {
			await fn();
			if (done) setNotice(done);
			refresh();
		} catch (e: any) {
			setError(e.message);
		}
		setBusy(false);
	};

	const backupNow = () =>
		run(async () => {
			setProgress([]);
			const r = await runStackBackup(stackId, targetId, (line) => setProgress((p) => [...p, line]));
			setNotice(<T id="backups.done" data={{ size: formatBytes(r?.bytes_added) }} />);
		});

	const readOnly = !can?.edit;
	const set = (patch: Partial<BackupPolicy>) => setPolicy((p) => (p ? { ...p, ...patch } : p));
	const num = (key: keyof BackupPolicy, label: string) => (
		<label className="col-6 col-md-3 mb-2">
			<span className="form-label small mb-0 d-block">
				<T id={label} />
			</span>
			<input
				type="number"
				min={0}
				className="form-control form-control-sm"
				disabled={readOnly}
				value={(policy?.[key] as number) ?? 0}
				onChange={(e) => set({ [key]: Number(e.target.value) } as Partial<BackupPolicy>)}
			/>
		</label>
	);

	if (targets.data && !targets.data.length) {
		return (
			<div className="card mb-4">
				<div className="card-header">
					<h3 className="card-title">
						<T id="backups" />
					</h3>
				</div>
				<div className="card-body text-secondary">
					<T id="backups.no-targets" />
				</div>
			</div>
		);
	}

	return (
		<div className="card mb-4">
			<div className="card-header">
				<h3 className="card-title">
					<T id="backups" />
				</h3>
				<div className="card-actions d-flex gap-2 align-items-center">
					<select
						className="form-select form-select-sm w-auto"
						value={targetId}
						onChange={(e) => setTargetId(Number(e.target.value))}
					>
						{(targets.data || []).map((t) => (
							<option key={t.id} value={t.id}>
								{t.name}
							</option>
						))}
					</select>
					{can?.operate && (
						<Button
							size="sm"
							actionType="primary"
							onClick={backupNow}
							disabled={busy || !targetId}
							isLoading={busy}
						>
							<IconPlayerPlay size={14} className="me-1" />
							<T id="backups.now" />
						</Button>
					)}
				</div>
			</div>
			<div className="card-body">
				<Alert variant="danger" show={!!error} onClose={() => setError(null)} dismissible>
					{error}
				</Alert>
				<Alert variant="success" show={!!notice} onClose={() => setNotice(null)} dismissible>
					{notice}
				</Alert>
				{progress.length > 0 && (
					<pre
						className="p-2 small mb-3"
						style={{
							maxHeight: 160,
							overflowY: "auto",
							background: "var(--tblr-bg-surface-dark)",
							borderRadius: "0.3rem",
						}}
					>
						{progress.join("\n")}
					</pre>
				)}

				{policy && (
					<>
						<h4 className="mb-2">
							<T id="backups.schedule" />
						</h4>
						<label className="form-check form-switch mb-2">
							<input
								className="form-check-input"
								type="checkbox"
								disabled={readOnly}
								checked={policy.enabled}
								onChange={(e) => set({ enabled: e.target.checked })}
							/>
							<span className="form-check-label">
								<T id="backups.enabled" />
							</span>
						</label>
						<div className="d-flex flex-wrap gap-2 align-items-center mb-2">
							<input
								className="form-control form-control-sm font-monospace w-auto"
								disabled={readOnly}
								value={policy.scheduleCron}
								placeholder="0 3 * * *"
								onChange={(e) => set({ scheduleCron: e.target.value })}
							/>
							{!readOnly &&
								PRESETS.map(([label, cron]) => (
									<button
										key={cron}
										type="button"
										className="btn btn-sm"
										onClick={() => set({ scheduleCron: cron })}
									>
										<T id={label} />
									</button>
								))}
						</div>
						<div className="row">
							{num("keepLast", "backups.keep.last")}
							{num("keepDaily", "backups.keep.daily")}
							{num("keepWeekly", "backups.keep.weekly")}
							{num("keepMonthly", "backups.keep.monthly")}
						</div>

						<h4 className="mt-3 mb-2">
							<T id="backups.what" />
						</h4>
						{plan.isLoading && <span className="spinner-border spinner-border-sm" />}
						{plan.data && (
							<table className="table table-sm">
								<tbody>
									{plan.data.services.map((s) => (
										<tr key={s.name}>
											<td className="fw-medium">{s.name}</td>
											<td className="text-secondary small">{s.image}</td>
											<td style={{ width: "12rem" }}>
												<select
													className="form-select form-select-sm"
													disabled={readOnly}
													value={policy.modes[s.name] || ""}
													onChange={(e) => {
														const modes = { ...policy.modes };
														if (e.target.value)
															modes[s.name] = e.target.value as BackupMode;
														else delete modes[s.name];
														set({ modes });
													}}
												>
													<option value="">
														{intl.formatMessage(
															{ id: "backups.mode.default" },
															{
																mode: intl.formatMessage({
																	id: `backups.mode.${s.label || s.detected}`,
																}),
															},
														)}
													</option>
													{(s.engine && s.engine !== "redis"
														? ["dump", "live", "stop", "skip"]
														: ["live", "stop", "skip"]
													).map((m) => (
														<option key={m} value={m}>
															{intl.formatMessage({ id: `backups.mode.${m}` })}
														</option>
													))}
												</select>
											</td>
										</tr>
									))}
								</tbody>
							</table>
						)}
						{plan.data && plan.data.mounts.length > 0 && (
							<div className="mb-2">
								{plan.data.mounts.map((m) => (
									<label key={m.key} className="form-check" htmlFor={`mount-${m.key}`}>
										<input
											id={`mount-${m.key}`}
											className="form-check-input"
											type="checkbox"
											disabled={readOnly}
											checked={policy.mounts[m.key] !== false}
											onChange={(e) => {
												const mounts = { ...policy.mounts };
												if (e.target.checked) delete mounts[m.key];
												else mounts[m.key] = false;
												set({ mounts });
											}}
										/>
										<span className="form-check-label small">
											<code>{m.source}</code>{" "}
											<span className="text-secondary">({m.services.join(", ")})</span>
											{m.reason && policy.mounts[m.key] !== false ? (
												<span className="text-secondary"> — {m.reason}</span>
											) : null}
										</span>
									</label>
								))}
							</div>
						)}
						<label className="form-check mb-1" htmlFor="backup-notify">
							<input
								id="backup-notify"
								className="form-check-input"
								type="checkbox"
								disabled={readOnly}
								checked={policy.notify}
								onChange={(e) => set({ notify: e.target.checked })}
							/>
							<span className="form-check-label">
								<T id="backups.notify" />
							</span>
						</label>
						<label className="form-check mb-3" htmlFor="backup-test-restore">
							<input
								id="backup-test-restore"
								className="form-check-input"
								type="checkbox"
								disabled={readOnly}
								checked={policy.testRestore}
								onChange={(e) => set({ testRestore: e.target.checked })}
							/>
							<span className="form-check-label">
								<T id="backups.test-restore" />
							</span>
						</label>
						{!readOnly && (
							<div className="d-flex gap-2 mb-4">
								<Button
									size="sm"
									actionType="primary"
									disabled={busy}
									onClick={() =>
										run(() => saveBackupPolicy(stackId, policy), <T id="backups.saved" />)
									}
								>
									<T id="save" />
								</Button>
								{policy.id ? (
									<Button
										size="sm"
										disabled={busy}
										onClick={() => run(() => deleteBackupPolicy(stackId, policy.id as number))}
									>
										<T id="backups.remove-policy" />
									</Button>
								) : null}
							</div>
						)}
					</>
				)}

				<h4 className="mb-2">
					<T id="backups.history" />
				</h4>
				{runs.data?.length ? (
					<table className="table table-sm small">
						<tbody>
							{runs.data.slice(0, 10).map((r) => (
								<tr key={r.id}>
									<td className="text-nowrap">{formatDateTime(r.createdOn, locale)}</td>
									<td>
										<T id={`backups.kind.${r.kind}`} />
									</td>
									<td>
										{(targets.data || []).find((t) => t.id === r.targetId)?.name ??
											`#${r.targetId}`}
									</td>
									<td>
										<span
											className={`badge ${r.status === "ok" ? "bg-green-lt" : r.status === "failed" ? "bg-red-lt" : "bg-blue-lt"}`}
										>
											<T id={`backups.status.${r.status}`} />
										</span>
									</td>
									<td className="text-secondary">
										{r.status === "ok" && r.kind === "backup"
											? `+${formatBytes(r.bytesAdded)}`
											: ""}
									</td>
									<td className="text-red">{r.error}</td>
								</tr>
							))}
						</tbody>
					</table>
				) : (
					<p className="text-secondary small">
						<T id="backups.none-yet" />
					</p>
				)}

				<h4 className="mb-2">
					<T id="backups.saved-runs" />
				</h4>
				{snapshots.isLoading && <span className="spinner-border spinner-border-sm" />}
				{snapshots.data?.length ? (
					<table className="table table-sm small">
						<tbody>
							{snapshots.data.map((s) => (
								<tr key={s.time}>
									<td className="text-nowrap">{formatDateTime(s.time, locale)}</td>
									<td className="text-secondary">
										{s.parts
											.map((p) => p.part)
											.filter((p) => p !== "manifest")
											.sort()
											.join(", ")}
									</td>
									{can?.edit && (
										<td className="text-end">
											<Button
												size="sm"
												onClick={() =>
													showStackRestoreModal({
														stackId,
														stackName,
														targetId,
														runTime: s.time,
													}).then((id) => {
														refresh();
														if (id) navigate(`/stacks/${id}`);
													})
												}
											>
												<T id="restore.action" />
											</Button>
										</td>
									)}
								</tr>
							))}
						</tbody>
					</table>
				) : snapshots.data ? (
					<p className="text-secondary small">
						<T id="backups.none-saved" />
					</p>
				) : null}
			</div>
		</div>
	);
}
