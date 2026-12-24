import {
	IconDownload,
	IconKey,
	IconPencil,
	IconPlugConnected,
	IconPlus,
	IconShieldCheck,
	IconTerminal2,
	IconTrash,
} from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Alert } from "react-bootstrap";
import {
	type BackupTarget,
	checkBackupTarget,
	deleteBackupTarget,
	downloadConfigBackup,
	downloadRecoveryKit,
	forgetBackupHostKey,
	getBackupTargets,
	testBackupTarget,
} from "src/api/backend";
import { Button, IconButton, ManagedBadge, ManagedNotice } from "src/components";
import { useLocaleState } from "src/context";
import { formatDateTime, T } from "src/locale";
import { showBackupTargetKeyModal, showBackupTargetModal, showDeleteConfirmModal } from "src/modals";

const queryKey = ["backup-targets"];

/** Where a target is, in a line. */
const placeOf = (t: BackupTarget) =>
	t.type === "ssh"
		? `${t.config.user}@${t.config.host}${Number(t.config.port || 22) === 22 ? "" : `:${t.config.port}`}:${t.config.path}`
		: [t.config.endpoint, t.config.bucket, t.config.pathPrefix].filter(Boolean).join("/");

/**
 * Backup settings: one-click config backup download, and the targets stack
 * backups go to (S3 or SSH/SFTP), added and changed in a dialog. What gets
 * backed up, and when, is set per stack on its page.
 */
export default function BackupSettings() {
	const { locale } = useLocaleState();
	const targets = useQuery({ queryKey, queryFn: getBackupTargets });
	const [downloading, setDownloading] = useState(false);
	const [error, setError] = useState<ReactNode | null>(null);
	/** What runs on which target now. */
	const [busy, setBusy] = useState<{ id: number; what: "test" | "check" } | null>(null);
	const [result, setResult] = useState<{ target: BackupTarget; ok: boolean; message: string } | null>(null);

	const download = async () => {
		setDownloading(true);
		setError(null);
		try {
			await downloadConfigBackup();
		} catch (e: any) {
			setError(e.message);
		}
		setDownloading(false);
	};

	const run = async (target: BackupTarget, what: "test" | "check") => {
		setBusy({ id: target.id, what });
		setResult(null);
		try {
			if (what === "test") {
				setResult({ target, ...(await testBackupTarget(target.id)) });
			} else {
				const r = await checkBackupTarget(target.id);
				setResult({ target, ok: r.ok, message: r.output });
				targets.refetch();
			}
		} catch (e: any) {
			setResult({ target, ok: false, message: e.message });
		}
		setBusy(null);
	};

	const edit = (target?: BackupTarget) =>
		showBackupTargetModal({ target }).then((saved) => {
			if (!saved) return;
			setResult(null);
			targets.refetch();
		});

	const removeIt = (t: BackupTarget) =>
		showDeleteConfirmModal({
			tTitle: "settings.backup.remove-target",
			tAction: "action.remove",
			children: <T id="settings.backup.remove-target.confirm" data={{ name: t.name }} />,
			onConfirm: async () => {
				await deleteBackupTarget(t.id);
				setResult(null);
			},
			invalidations: [queryKey, ["backup-target-choices"]],
		});

	// ssh refuses a server whose host key changed since the first connection.
	const hostKeyChanged =
		result && !result.ok && result.target.type === "ssh" && /host key|HOST IDENTIFICATION/i.test(result.message);

	const trustNewKey = async (target: BackupTarget) => {
		try {
			await forgetBackupHostKey(target.id);
			await run(target, "test");
		} catch (e: any) {
			setResult({ target, ok: false, message: e.message });
		}
	};

	const action = (t: BackupTarget, what: "test" | "check", icon: ReactNode) =>
		busy?.id === t.id && busy.what === what ? (
			<span className="btn btn-icon disabled">
				<span className="spinner-border spinner-border-sm" role="status" />
			</span>
		) : (
			<IconButton label={`settings.backup.${what}`} icon={icon} onClick={() => run(t, what)} disabled={!!busy} />
		);

	return (
		<div className="card-body">
			<h3 className="mb-3">
				<T id="settings.backup" />
			</h3>
			<ManagedNotice category="backup-targets" />
			<Alert variant="danger" show={!!error} onClose={() => setError(null)} dismissible>
				{error}
			</Alert>

			<div className="d-flex align-items-center mb-2">
				<h4 className="mb-0">
					<T id="settings.backup.targets" />
				</h4>
				<Button size="sm" actionType="primary" className="ms-auto" onClick={() => edit()}>
					<IconPlus size={16} className="me-1" />
					<T id="settings.backup.add-target" />
				</Button>
			</div>
			<p className="text-secondary">
				<T id="settings.backup.targets-help" />
			</p>
			{targets.isError && <div className="text-danger">{(targets.error as Error).message}</div>}
			{targets.isSuccess && !targets.data.length && (
				<p className="text-secondary">
					<T id="settings.backup.no-targets" />
				</p>
			)}
			{!!targets.data?.length && (
				<div className="table-responsive mb-3">
					<table className="table table-vcenter card-table">
						<thead>
							<tr>
								<th>
									<T id="settings.backup.name" />
								</th>
								<th>
									<T id="settings.backup.where" />
								</th>
								<th>
									<T id="settings.backup.repository" />
								</th>
								<th className="w-1" />
							</tr>
						</thead>
						<tbody>
							{targets.data.map((t) => (
								<tr key={t.id}>
									<td className="fw-medium">
										{t.name}
										<ManagedBadge category="backup-targets" id={t.id} />
									</td>
									<td>
										<T id={`settings.backup.type.${t.type}`} />
										<div className="small text-secondary" style={{ overflowWrap: "anywhere" }}>
											{placeOf(t)}
										</div>
									</td>
									<td className="small text-secondary">
										{t.meta?.lastMaintained ? (
											<span className={t.meta.lastCheckOk ? "text-green" : "text-red"}>
												<T
													id={
														t.meta.lastCheckOk
															? "settings.backup.check-ok"
															: "settings.backup.check-failed"
													}
													data={{ date: formatDateTime(t.meta.lastMaintained, locale) }}
												/>
											</span>
										) : (
											<T id="settings.backup.unchecked" />
										)}
									</td>
									<td className="text-nowrap">
										<div className="d-flex gap-1 justify-content-end">
											{action(t, "test", <IconPlugConnected size={18} />)}
											{action(t, "check", <IconShieldCheck size={18} />)}
											<IconButton
												label="settings.backup.recovery-kit"
												icon={<IconKey size={18} />}
												onClick={() =>
													downloadRecoveryKit(t.id, t.name).catch((e) => setError(e.message))
												}
											/>
											{t.config?.publicKey && (
												<IconButton
													label="settings.backup.public-key"
													icon={<IconTerminal2 size={18} />}
													onClick={() => showBackupTargetKeyModal(t)}
												/>
											)}
											<IconButton
												label="settings.backup.edit-target"
												icon={<IconPencil size={18} />}
												onClick={() => edit(t)}
												disabled={!!busy}
											/>
											<IconButton
												label="settings.backup.remove-target"
												icon={<IconTrash size={18} />}
												onClick={() => removeIt(t)}
												disabled={!!busy}
											/>
										</div>
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}

			{result && (
				<Alert variant={result.ok ? "success" : "danger"} onClose={() => setResult(null)} dismissible>
					<div style={{ overflowWrap: "anywhere" }}>
						<strong>{result.target.name}:</strong> {result.message}
						{hostKeyChanged && (
							<div className="mt-2">
								<div className="small mb-2">
									<T id="settings.backup.host-key-changed" />
								</div>
								<Button size="sm" onClick={() => trustNewKey(result.target)}>
									<T id="settings.backup.trust-new-host-key" />
								</Button>
							</div>
						)}
					</div>
				</Alert>
			)}

			<h4 className="mt-4">
				<T id="settings.backup.config" />
			</h4>
			<p className="text-secondary">
				<T id="settings.backup.config-help" />
			</p>
			<Button onClick={download} isLoading={downloading} disabled={downloading}>
				<IconDownload size={16} className="me-1" />
				<T id="settings.backup.download-config" />
			</Button>
		</div>
	);
}
