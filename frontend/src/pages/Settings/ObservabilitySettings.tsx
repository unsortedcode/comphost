import { IconActivity, IconPencil, IconPlus, IconSend, IconTrash } from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Alert } from "react-bootstrap";
import { deleteOtlpDestination, getObservability, type OtlpDestination, testOtlpDestination } from "src/api/backend";
import { Button, IconButton, ManagedBadge, ManagedNotice } from "src/components";
import { useLocaleState } from "src/context";
import { useManaged } from "src/hooks";
import { formatDateTime, T } from "src/locale";
import { showDeleteConfirmModal, showOtlpDestinationModal, showStacksLeftOutModal } from "src/modals";

const queryKey = ["observability"];
const DOCS = "https://github.com/unsortedcode/comphost/blob/develop/comphost-docs/OBSERVABILITY.md";
const CATEGORY = "observability";

/** How sending to a destination goes. */
const Status = ({ destination: d }: { destination: OtlpDestination }) => {
	const { locale } = useLocaleState();
	const { lastOk, error, failing, waiting } = d.status;
	if (!d.enabled) {
		return (
			<span className="badge bg-secondary-lt">
				<T id="observability.off" />
			</span>
		);
	}
	return (
		<>
			<span className={`badge ${failing ? "bg-red-lt" : lastOk ? "bg-green-lt" : "bg-secondary-lt"}`}>
				<T id={failing ? "observability.failing" : lastOk ? "observability.ok" : "observability.starting"} />
			</span>
			{lastOk && (
				<div className="small text-secondary">
					<T id="observability.last" data={{ at: formatDateTime(lastOk, locale) }} />
				</div>
			)}
			{error && (
				<div
					className={`small ${failing ? "text-danger" : "text-warning"}`}
					style={{ overflowWrap: "anywhere" }}
				>
					{error}
				</div>
			)}
			{failing && waiting > 0 && (
				<div className="small text-secondary">
					<T id="observability.waiting" data={{ count: waiting }} />
				</div>
			)}
		</>
	);
};

/**
 * Observability: where this server's and its stacks' metrics are pushed
 * (OTLP), added and changed in a dialog, and which stacks are left out.
 */
export default function ObservabilitySettings() {
	const queryClient = useQueryClient();
	const { managedBy } = useManaged();
	const settings = useQuery({ queryKey, queryFn: getObservability, refetchInterval: 15 * 1000 });
	const [testing, setTesting] = useState<number | null>(null);
	const [result, setResult] = useState<{ name: string; ok: boolean; error: string | null; values: number } | null>(
		null,
	);
	const destinations = settings.data?.destinations || [];
	const leftOut = settings.data?.leftOut || [];

	const edit = (destination?: OtlpDestination) =>
		showOtlpDestinationModal({ destination }).then((saved) => {
			if (!saved) return;
			setResult(null);
			settings.refetch();
		});

	const chooseStacks = () =>
		showStacksLeftOutModal({ leftOut: leftOut.map((s) => s.id) }).then((saved) => {
			if (!saved) return;
			settings.refetch();
			queryClient.invalidateQueries({ queryKey: ["stack"] });
		});

	const test = async (d: OtlpDestination) => {
		setTesting(d.id);
		setResult(null);
		try {
			setResult({ name: d.name, ...(await testOtlpDestination(d.id)) });
			settings.refetch();
		} catch (e: any) {
			setResult({ name: d.name, ok: false, error: e.message, values: 0 });
		}
		setTesting(null);
	};

	const removeIt = (d: OtlpDestination) =>
		showDeleteConfirmModal({
			tTitle: "observability.delete",
			tAction: "action.delete",
			children: <T id="observability.delete.confirm" data={{ name: d.name }} />,
			onConfirm: async () => {
				await deleteOtlpDestination(d.id);
				setResult(null);
			},
			invalidations: [queryKey],
		});

	return (
		<div className="card-body">
			<div className="d-flex align-items-center mb-3">
				<h3 className="mb-0">
					<IconActivity size={18} className="me-1" />
					<T id="settings.observability" />
				</h3>
				<Button size="sm" actionType="primary" className="ms-auto" onClick={() => edit()}>
					<IconPlus size={16} className="me-1" />
					<T id="observability.add" />
				</Button>
			</div>
			<ManagedNotice category={CATEGORY} />
			<p className="text-secondary">
				<T id="observability.help" />{" "}
				<a href={DOCS} target="_blank" rel="noopener noreferrer">
					<T id="observability.docs" />
				</a>
			</p>
			{result && (
				<Alert
					variant={!result.ok ? "danger" : result.error ? "warning" : "success"}
					onClose={() => setResult(null)}
					dismissible
				>
					<div style={{ overflowWrap: "anywhere" }}>
						<strong>{result.name}:</strong>{" "}
						{result.error || <T id="observability.test.ok" data={{ count: result.values }} />}
					</div>
				</Alert>
			)}
			{settings.isError && <div className="text-danger">{(settings.error as Error).message}</div>}
			{settings.isSuccess && !destinations.length && (
				<p className="text-secondary">
					<T id="observability.none" />
				</p>
			)}
			{!!destinations.length && (
				<div className="table-responsive mb-4">
					<table className="table table-vcenter card-table">
						<thead>
							<tr>
								<th>
									<T id="observability.name" />
								</th>
								<th>
									<T id="observability.sends" />
								</th>
								<th>
									<T id="observability.status" />
								</th>
								<th className="w-1" />
							</tr>
						</thead>
						<tbody>
							{destinations.map((d) => {
								const managed = !!managedBy(CATEGORY, d.id);
								return (
									<tr key={d.id}>
										<td>
											<span className="fw-medium">{d.name}</span>
											<ManagedBadge category={CATEGORY} id={d.id} />
											<div className="small text-secondary" style={{ overflowWrap: "anywhere" }}>
												{d.url}
											</div>
										</td>
										<td className="small">
											{d.sendHost && (
												<div>
													<T id="observability.host-metrics" />
												</div>
											)}
											{d.sendStacks && (
												<div>
													<T id="observability.stack-metrics" />
												</div>
											)}
										</td>
										<td>
											<Status destination={d} />
										</td>
										<td className="text-nowrap">
											<div className="d-flex gap-1 justify-content-end">
												{testing === d.id ? (
													<span className="btn btn-icon disabled">
														<span
															className="spinner-border spinner-border-sm"
															role="status"
														/>
													</span>
												) : (
													<IconButton
														label="observability.test"
														icon={<IconSend size={18} />}
														onClick={() => test(d)}
														disabled={testing !== null}
													/>
												)}
												<IconButton
													label="observability.edit"
													icon={<IconPencil size={18} />}
													onClick={() => edit(d)}
													disabled={managed}
												/>
												<IconButton
													label="observability.delete"
													icon={<IconTrash size={18} />}
													onClick={() => removeIt(d)}
													disabled={managed}
												/>
											</div>
										</td>
									</tr>
								);
							})}
						</tbody>
					</table>
				</div>
			)}

			{(!!destinations.length || !!leftOut.length) && (
				<>
					<div className="d-flex align-items-center mb-2">
						<h4 className="mb-0">
							<T id="observability.stacks" />
						</h4>
						<div className="ms-auto">
							<IconButton
								label="observability.stacks.choose"
								icon={<IconPencil size={18} />}
								onClick={chooseStacks}
							/>
						</div>
					</div>
					<p className="mb-0" style={{ overflowWrap: "anywhere" }}>
						{leftOut.length ? (
							<T
								id="observability.stacks.except"
								data={{ names: leftOut.map((s) => s.name).join(", ") }}
							/>
						) : (
							<T id="observability.stacks.all" />
						)}
					</p>
				</>
			)}
		</div>
	);
}
