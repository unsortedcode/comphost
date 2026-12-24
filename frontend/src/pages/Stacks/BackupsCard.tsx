import { IconPencil, IconPlayerPlay, IconPlus, IconTrash } from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import Alert from "react-bootstrap/Alert";
import { useNavigate } from "react-router-dom";
import {
	type BackupPolicy,
	deleteBackupPolicy,
	getBackupPolicies,
	getBackupRuns,
	getBackupSnapshots,
	getBackupTargetChoices,
	runStackBackup,
	type StackAccess,
} from "src/api/backend";
import { Button, IconButton } from "src/components";
import { useLocaleState } from "src/context";
import { formatDateTime, intl, T } from "src/locale";
import { BACKUP_SCHEDULES, showBackupPolicyModal, showDeleteConfirmModal, showStackRestoreModal } from "src/modals";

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

const RunStatus = ({ status }: { status: "running" | "ok" | "failed" }) => (
	<span className={`badge ${status === "ok" ? "bg-green-lt" : status === "failed" ? "bg-red-lt" : "bg-blue-lt"}`}>
		<T id={`backups.status.${status}`} />
	</span>
);

/** A schedule in words when it's one of the usual ones, else its cron expression. */
const Schedule = ({ policy }: { policy: BackupPolicy }) => {
	const usual = BACKUP_SCHEDULES.find(([, cron]) => cron === policy.scheduleCron);
	if (!policy.enabled || !policy.scheduleCron) {
		return (
			<span className="badge bg-secondary-lt">
				<T id="backups.paused" />
			</span>
		);
	}
	return usual ? <T id={usual[0]} /> : <code>{policy.scheduleCron}</code>;
};

/**
 * A stack's backups: each target it goes to with its schedule and last run,
 * set up and changed in a dialog; then what ran, and what's saved to restore.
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
	/** Whose saved backups are listed; the first target in use until one is chosen. */
	const [chosen, setChosen] = useState(0);
	const [error, setError] = useState<ReactNode | null>(null);
	const [notice, setNotice] = useState<ReactNode | null>(null);
	/** The target being backed up to now. */
	const [running, setRunning] = useState(0);
	const [progress, setProgress] = useState<string[]>([]);

	const all = targets.data || [];
	const used = policies.data || [];
	const unused = all.filter((t) => !used.some((p) => p.targetId === t.id));
	const savedIn = chosen || used[0]?.targetId || all[0]?.id || 0;
	const snapshots = useQuery({
		queryKey: ["stack", stackId, "backup-snapshots", savedIn],
		queryFn: () => getBackupSnapshots(stackId, savedIn),
		enabled: !!savedIn && policies.isSuccess,
	});
	const nameOf = (targetId: number) => all.find((t) => t.id === targetId)?.name ?? `#${targetId}`;

	const refresh = () => {
		for (const k of ["backup-policies", "backup-runs", "backup-plan", "backup-snapshots"]) {
			queryClient.invalidateQueries({ queryKey: ["stack", stackId, k] });
		}
		queryClient.invalidateQueries({ queryKey: ["stacks"] });
	};

	const edit = (policy?: BackupPolicy) =>
		showBackupPolicyModal({
			stackId,
			stackName,
			targets: policy ? all.filter((t) => t.id === policy.targetId) : unused,
			policy,
		}).then((saved) => {
			if (!saved) return;
			setNotice(<T id="backups.saved" />);
			refresh();
		});

	const removeIt = (policy: BackupPolicy) =>
		showDeleteConfirmModal({
			tTitle: "backups.remove-policy",
			tAction: "action.stop",
			children: <T id="backups.remove-confirm" data={{ target: nameOf(policy.targetId), stack: stackName }} />,
			onConfirm: async () => {
				await deleteBackupPolicy(stackId, policy.id as number);
				setNotice(null);
				refresh();
			},
		});

	const backupNow = async (targetId: number) => {
		setError(null);
		setNotice(null);
		setProgress([]);
		setRunning(targetId);
		try {
			const r = await runStackBackup(stackId, targetId, (line) => setProgress((p) => [...p, line]));
			setNotice(<T id="backups.done" data={{ size: formatBytes(r?.bytes_added) }} />);
		} catch (e: any) {
			setError(e.message);
		}
		setRunning(0);
		refresh();
	};

	const runButton = (targetId: number) =>
		running === targetId ? (
			<span className="btn btn-icon disabled">
				<span className="spinner-border spinner-border-sm" role="status" />
			</span>
		) : (
			<IconButton
				label="backups.now"
				icon={<IconPlayerPlay size={18} />}
				onClick={() => backupNow(targetId)}
				disabled={!!running}
			/>
		);

	const row = (p: BackupPolicy) => {
		const last = runs.data?.find((r) => r.targetId === p.targetId && r.kind === "backup");
		return (
			<tr key={p.targetId}>
				<td className="fw-medium">{nameOf(p.targetId)}</td>
				<td>
					<Schedule policy={p} />
				</td>
				<td>
					{last ? (
						<>
							<RunStatus status={last.status} />
							<span className="text-secondary ms-2">{formatDateTime(last.createdOn, locale)}</span>
						</>
					) : (
						<span className="text-secondary">
							<T id="backups.never" />
						</span>
					)}
				</td>
				<td className="text-nowrap">
					<div className="d-flex gap-1 justify-content-end">
						{can?.operate && runButton(p.targetId)}
						{can?.edit && (
							<>
								<IconButton
									label="backups.edit"
									icon={<IconPencil size={18} />}
									onClick={() => edit(p)}
									disabled={!!running}
								/>
								<IconButton
									label="backups.remove-policy"
									icon={<IconTrash size={18} />}
									onClick={() => removeIt(p)}
									disabled={!!running}
								/>
							</>
						)}
					</div>
				</td>
			</tr>
		);
	};

	return (
		<div className="card mb-4">
			<div className="card-header">
				<h3 className="card-title">
					<T id="backups" />
				</h3>
				{can?.edit && policies.isSuccess && unused.length > 0 && (
					<div className="card-actions">
						<Button size="sm" actionType="primary" onClick={() => edit()}>
							<IconPlus size={14} className="me-1" />
							<T id="backups.add" />
						</Button>
					</div>
				)}
			</div>
			<Alert variant="danger" show={!!error} onClose={() => setError(null)} dismissible className="m-3 mb-0">
				{error}
			</Alert>
			<Alert variant="success" show={!!notice} onClose={() => setNotice(null)} dismissible className="m-3 mb-0">
				{notice}
			</Alert>
			{targets.isSuccess && policies.isSuccess && !used.length && (
				<div className="card-body text-secondary">
					<T id={all.length ? "backups.none" : "backups.no-targets"} />
				</div>
			)}
			{used.length > 0 && (
				<div className="table-responsive">
					<table className="table table-vcenter card-table">
						<thead>
							<tr>
								<th>
									<T id="backups.target" />
								</th>
								<th>
									<T id="backups.schedule" />
								</th>
								<th>
									<T id="backups.last" />
								</th>
								<th className="w-1" />
							</tr>
						</thead>
						<tbody>{used.map(row)}</tbody>
					</table>
				</div>
			)}
			{progress.length > 0 && (
				<pre className="small bg-dark text-light p-2 m-3" style={{ maxHeight: 160, overflow: "auto" }}>
					{progress.join("\n")}
				</pre>
			)}
			{all.length > 0 && (
				<div className="card-body border-top">
					<h4 className="mb-2">
						<T id="backups.history" />
					</h4>
					{runs.data?.length ? (
						<div className="table-responsive">
							<table className="table table-sm small">
								<tbody>
									{runs.data.slice(0, 10).map((r) => (
										<tr key={r.id}>
											<td className="text-nowrap">{formatDateTime(r.createdOn, locale)}</td>
											<td>
												<T id={`backups.kind.${r.kind}`} />
											</td>
											<td>{nameOf(r.targetId)}</td>
											<td>
												<RunStatus status={r.status} />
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
						</div>
					) : (
						<p className="text-secondary small">
							<T id="backups.none-yet" />
						</p>
					)}

					<div className="d-flex align-items-center gap-2 mt-4 mb-2">
						<h4 className="mb-0">
							<T id="backups.saved-runs" />
						</h4>
						<select
							className="form-select form-select-sm w-auto"
							aria-label={intl.formatMessage({ id: "backups.target" })}
							value={savedIn}
							onChange={(e) => setChosen(Number(e.target.value))}
						>
							{all.map((t) => (
								<option key={t.id} value={t.id}>
									{t.name}
								</option>
							))}
						</select>
						{/* A backup without a schedule, to a target not in the list above. */}
						{can?.operate && !used.some((p) => p.targetId === savedIn) && runButton(savedIn)}
					</div>
					{snapshots.isLoading && <span className="spinner-border spinner-border-sm" role="status" />}
					{snapshots.isError && (
						<p className="text-danger small mb-0" style={{ overflowWrap: "anywhere" }}>
							{(snapshots.error as Error).message}
						</p>
					)}
					{snapshots.data?.length ? (
						<div className="table-responsive">
							<table className="table table-sm table-vcenter small mb-0">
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
																targetId: savedIn,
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
						</div>
					) : snapshots.data ? (
						<p className="text-secondary small mb-0">
							<T id="backups.none-saved" />
						</p>
					) : null}
				</div>
			)}
		</div>
	);
}
