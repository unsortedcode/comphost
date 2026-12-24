import { IconPencil, IconPlus, IconRefresh, IconShieldCheck, IconTrash } from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import Alert from "react-bootstrap/Alert";
import { getStackStandby, type MoveTarget, removeStackStandby, syncStackStandby } from "src/api/backend";
import { Button, IconButton } from "src/components";
import { useLocaleState } from "src/context";
import { formatDateTime, T } from "src/locale";
import { showDeleteConfirmModal, showStandbyModal } from "src/modals";

/**
 * A warm standby of this stack on a paired server: refreshed every few
 * minutes, watched from there, started there by hand if this server fails.
 * Listed like any other item; set up and changed in a dialog. One per stack.
 */
export default function StandbyCard({
	stackId,
	stackName,
	peers,
}: {
	stackId: number;
	stackName: string;
	peers: MoveTarget[];
}) {
	const queryClient = useQueryClient();
	const { locale } = useLocaleState();
	const queryKey = ["stack", stackId, "standby"];
	const standby = useQuery({ queryKey, queryFn: () => getStackStandby(stackId) });
	const [syncing, setSyncing] = useState(false);
	const [progress, setProgress] = useState<string[]>([]);
	const [error, setError] = useState<ReactNode | null>(null);
	const [notice, setNotice] = useState<ReactNode | null>(null);

	const s = standby.data;
	const refresh = () => queryClient.invalidateQueries({ queryKey });

	const edit = () =>
		showStandbyModal({ stackId, stackName, peers, standby: s }).then((saved) => {
			if (saved) {
				setNotice(<T id="standby.saved" />);
				refresh();
			}
		});

	const syncNow = async () => {
		setError(null);
		setNotice(null);
		setProgress([]);
		setSyncing(true);
		try {
			await syncStackStandby(stackId, (line) => setProgress((p) => [...p, line]));
			setNotice(<T id="standby.synced" />);
		} catch (e: any) {
			setError(e.message);
		}
		setSyncing(false);
		refresh();
	};

	const removeIt = () =>
		s &&
		showDeleteConfirmModal({
			tTitle: "standby.remove",
			tAction: "action.remove",
			children: <T id="standby.remove-confirm" data={{ peer: s.peerName ?? "", stack: stackName }} />,
			onConfirm: async () => {
				await removeStackStandby(stackId);
				setNotice(null);
				setProgress([]);
			},
			invalidations: [queryKey],
		});

	const status = (() => {
		if (!s) return null;
		if (s.lastStatus === "failed") {
			return (
				<span className="badge bg-red-lt">
					<T id="standby.status.failed" data={{ at: formatDateTime(s.lastSync ?? "", locale) }} />
				</span>
			);
		}
		if (!s.enabled) {
			return (
				<span className="badge bg-secondary-lt">
					<T id="standby.paused" />
				</span>
			);
		}
		if (!s.lastSync) {
			return (
				<span className="text-secondary">
					<T id="standby.status.never" />
				</span>
			);
		}
		return (
			<span className="text-secondary">
				<T id="standby.status.at" data={{ at: formatDateTime(s.lastSync, locale) }} />
			</span>
		);
	})();

	return (
		<div className="card mb-4">
			<div className="card-header">
				<h3 className="card-title">
					<IconShieldCheck size={18} className="me-1" />
					<T id="standby.title" />
				</h3>
				{standby.isSuccess && !s && (
					<div className="card-actions">
						<Button size="sm" actionType="primary" onClick={edit}>
							<IconPlus size={14} className="me-1" />
							<T id="standby.add" />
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
			{standby.isLoading && (
				<div className="card-body">
					<span className="spinner-border spinner-border-sm" role="status" />
				</div>
			)}
			{standby.isSuccess && !s && (
				<div className="card-body text-secondary">
					<T id="standby.none" />
				</div>
			)}
			{s && (
				<div className="table-responsive">
					<table className="table table-vcenter card-table">
						<thead>
							<tr>
								<th>
									<T id="standby.server" />
								</th>
								<th>
									<T id="standby.every" />
								</th>
								<th>
									<T id="column.status" />
								</th>
								<th className="w-1" />
							</tr>
						</thead>
						<tbody>
							<tr>
								<td className="fw-medium">{s.peerName ?? "—"}</td>
								<td>
									<T id="standby.every-n" data={{ minutes: s.intervalMinutes }} />
								</td>
								<td>
									{status}
									{s.error && s.lastStatus === "failed" && (
										<div className="text-red small mt-1">{s.error}</div>
									)}
								</td>
								<td className="text-nowrap">
									<div className="d-flex gap-1">
										{syncing ? (
											<span className="btn btn-icon disabled">
												<span className="spinner-border spinner-border-sm" role="status" />
											</span>
										) : (
											<IconButton
												label="standby.sync-now"
												icon={<IconRefresh size={18} />}
												onClick={syncNow}
											/>
										)}
										<IconButton
											label="standby.edit"
											icon={<IconPencil size={18} />}
											onClick={edit}
											disabled={syncing}
										/>
										<IconButton
											label="standby.remove"
											icon={<IconTrash size={18} />}
											onClick={removeIt}
											disabled={syncing}
										/>
									</div>
								</td>
							</tr>
						</tbody>
					</table>
				</div>
			)}
			{progress.length > 0 && (
				<pre className="small bg-dark text-light p-2 m-3" style={{ maxHeight: 200, overflow: "auto" }}>
					{progress.join("\n")}
				</pre>
			)}
		</div>
	);
}
