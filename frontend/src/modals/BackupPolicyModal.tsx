import { useQuery } from "@tanstack/react-query";
import EasyModal, { type InnerModalProps } from "ez-modal-react";
import { useState } from "react";
import {
	type BackupMode,
	type BackupPolicy,
	type BackupTargetChoice,
	getBackupPlan,
	saveBackupPolicy,
} from "src/api/backend";
import { intl, T } from "src/locale";
import { Check, Field, FormDialog, useSaving } from "./FormDialog";

interface ShowProps {
	stackId: number;
	stackName: string;
	/** Where it may go: the targets not used yet, or the edited policy's own. */
	targets: BackupTargetChoice[];
	/** The policy to edit; none adds one. */
	policy?: BackupPolicy;
}

interface Props extends InnerModalProps<boolean>, ShowProps {}

/** Label and cron expression of the usual schedules. */
export const BACKUP_SCHEDULES: [string, string][] = [
	["backups.schedule.daily", "0 3 * * *"],
	["backups.schedule.6h", "0 */6 * * *"],
	["backups.schedule.weekly", "0 3 * * 0"],
];

const KEEP: ["keepLast" | "keepDaily" | "keepWeekly" | "keepMonthly", string][] = [
	["keepLast", "backups.keep.last"],
	["keepDaily", "backups.keep.daily"],
	["keepWeekly", "backups.keep.weekly"],
	["keepMonthly", "backups.keep.monthly"],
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

/** Resolves true once saved. */
const showBackupPolicyModal = (props: ShowProps) => EasyModal.show(BackupPolicyModal, props);

/** Back a stack up to a target: when, what of it, and how many runs to keep. */
const BackupPolicyModal = EasyModal.create(
	({ stackId, stackName, targets, policy: edited, visible, remove, resolve }: Props) => {
		const saving = useSaving();
		const [policy, setPolicy] = useState<BackupPolicy>(edited || newPolicy(targets[0]?.id || 0));
		const set = (patch: Partial<BackupPolicy>) => setPolicy((p) => ({ ...p, ...patch }));
		const plan = useQuery({
			queryKey: ["stack", stackId, "backup-plan", policy.targetId],
			queryFn: () => getBackupPlan(stackId, policy.targetId),
			enabled: !!policy.targetId,
		});

		const close = (saved = false) => {
			resolve(saved);
			remove();
		};

		const save = () =>
			saving.run(async () => {
				await saveBackupPolicy(stackId, policy);
				close(true);
			});

		const setMode = (service: string, mode: string) => {
			const modes = { ...policy.modes };
			if (mode) modes[service] = mode as BackupMode;
			else delete modes[service];
			set({ modes });
		};

		const include = (key: string, wanted: boolean) => {
			const mounts = { ...policy.mounts };
			if (wanted) delete mounts[key];
			else mounts[key] = false;
			set({ mounts });
		};

		const modeName = (mode: string) => intl.formatMessage({ id: `backups.mode.${mode}` });

		return (
			<FormDialog
				visible={visible}
				size="lg"
				title={
					<>
						<T id={edited ? "backups.edit" : "backups.add"} />
						{` — ${stackName}`}
					</>
				}
				saving={saving}
				complete={!!policy.targetId}
				onClose={() => close()}
				onSave={save}
			>
				<div className="row">
					<Field label="backups.target">
						<select
							className="form-select"
							value={policy.targetId}
							disabled={!!edited}
							onChange={(e) => set({ targetId: Number(e.target.value) })}
						>
							{targets.map((t) => (
								<option key={t.id} value={t.id}>
									{t.name}
								</option>
							))}
						</select>
					</Field>
					<Field label="backups.schedule">
						<input
							className="form-control font-monospace"
							placeholder="0 3 * * *"
							value={policy.scheduleCron}
							onChange={(e) => set({ scheduleCron: e.target.value })}
						/>
					</Field>
				</div>
				<div className="d-flex flex-wrap gap-2 mb-3">
					{BACKUP_SCHEDULES.map(([label, cron]) => (
						<button
							key={cron}
							type="button"
							className={`btn btn-sm ${policy.scheduleCron === cron ? "btn-primary" : ""}`}
							aria-pressed={policy.scheduleCron === cron}
							onClick={() => set({ scheduleCron: cron })}
						>
							<T id={label} />
						</button>
					))}
				</div>
				<Check
					isSwitch
					label="backups.enabled"
					checked={policy.enabled}
					onChange={(enabled) => set({ enabled })}
				/>

				<h4 className="mt-4 mb-1">
					<T id="backups.keep" />
				</h4>
				<div className="row">
					{KEEP.map(([key, label]) => (
						<Field key={key} label={label} cols="col-6 col-md-3">
							<input
								type="number"
								min={0}
								className="form-control"
								value={policy[key] ?? 0}
								onChange={(e) => set({ [key]: Number(e.target.value) })}
							/>
						</Field>
					))}
				</div>

				<h4 className="mb-2">
					<T id="backups.what" />
				</h4>
				{plan.isLoading && <span className="spinner-border spinner-border-sm" role="status" />}
				{plan.isError && <div className="text-danger small">{(plan.error as Error).message}</div>}
				{plan.data && (
					<table className="table table-sm table-vcenter">
						<tbody>
							{plan.data.services.map((s) => (
								<tr key={s.name}>
									<td>
										<div className="fw-medium">{s.name}</div>
										<div className="text-secondary small" style={{ overflowWrap: "anywhere" }}>
											{s.image}
										</div>
									</td>
									<td style={{ width: "50%" }}>
										<select
											className="form-select form-select-sm"
											aria-label={s.name}
											value={policy.modes[s.name] || ""}
											onChange={(e) => setMode(s.name, e.target.value)}
										>
											<option value="">
												{intl.formatMessage(
													{ id: "backups.mode.default" },
													{ mode: modeName(s.label || s.detected) },
												)}
											</option>
											{(s.engine && s.engine !== "redis"
												? ["dump", "live", "stop", "skip"]
												: ["live", "stop", "skip"]
											).map((m) => (
												<option key={m} value={m}>
													{modeName(m)}
												</option>
											))}
										</select>
									</td>
								</tr>
							))}
						</tbody>
					</table>
				)}
				{plan.data?.mounts.map((m) => (
					<label key={m.key} className="form-check mb-1">
						<input
							className="form-check-input"
							type="checkbox"
							checked={policy.mounts[m.key] !== false}
							onChange={(e) => include(m.key, e.target.checked)}
						/>
						<span className="form-check-label small" style={{ overflowWrap: "anywhere" }}>
							<code>{m.source}</code> <span className="text-secondary">({m.services.join(", ")})</span>
							{m.reason && policy.mounts[m.key] !== false ? (
								<span className="text-secondary"> — {m.reason}</span>
							) : null}
						</span>
					</label>
				))}

				<div className="mt-4">
					<Check
						label="backups.notify"
						hint="backups.notify.help"
						checked={policy.notify}
						onChange={(notify) => set({ notify })}
					/>
					<Check
						label="backups.test-restore"
						hint="backups.test-restore.help"
						checked={policy.testRestore}
						onChange={(testRestore) => set({ testRestore })}
					/>
				</div>
			</FormDialog>
		);
	},
);

export { showBackupPolicyModal };
