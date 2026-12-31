import { IconActivity, IconPencil, IconPlus, IconSend, IconTrash } from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Alert } from "react-bootstrap";
import {
	deleteOtlpDestination,
	getObservability,
	type OtlpDestination,
	type OtlpTest,
	testOtlpDestination,
} from "src/api/backend";
import { Button, IconButton, ManagedBadge, ManagedNotice } from "src/components";
import { useLocaleState } from "src/context";
import { useManaged } from "src/hooks";
import { formatDateTime, T } from "src/locale";
import { showDeleteConfirmModal, showOtlpDestinationModal, showStackSendsModal } from "src/modals";

const queryKey = ["observability"];
const DOCS = "https://github.com/unsortedcode/comphost/blob/develop/comphost-docs/OBSERVABILITY.md";
const CATEGORY = "observability";

/** How sending one kind of data goes; `none` is what it says before anything was sent. */
const KindStatus = ({
	kind,
	status: { lastOk, error, failing },
	none,
	waiting,
}: {
	kind: "metrics" | "logs";
	status: { lastOk: string | null; error: string | null; failing: boolean };
	none: string;
	waiting: ReactNode;
}) => {
	const { locale } = useLocaleState();
	return (
		<div className="mb-1">
			<span className="me-2">
				<T id={`observability.kind.${kind}`} />
			</span>
			<span className={`badge ${failing ? "bg-red-lt" : lastOk ? "bg-green-lt" : "bg-secondary-lt"}`}>
				<T id={failing ? "observability.failing" : lastOk ? "observability.ok" : none} />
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
			{failing && waiting && <div className="small text-secondary">{waiting}</div>}
		</div>
	);
};

/** How sending to a destination goes. */
const Status = ({ destination: d }: { destination: OtlpDestination }) => {
	const { locale } = useLocaleState();
	const { metrics, logs } = d.status;
	if (!d.enabled) {
		return (
			<span className="badge bg-secondary-lt">
				<T id="observability.off" />
			</span>
		);
	}
	return (
		<>
			{metrics && (
				<KindStatus
					kind="metrics"
					status={metrics}
					none="observability.starting"
					waiting={metrics.waiting > 0 && <T id="observability.waiting" data={{ count: metrics.waiting }} />}
				/>
			)}
			{logs && (
				<KindStatus
					kind="logs"
					status={logs}
					none="observability.no-lines"
					waiting={
						logs.waitingSince && (
							<T
								id="observability.waiting-logs"
								data={{ at: formatDateTime(logs.waitingSince, locale) }}
							/>
						)
					}
				/>
			)}
		</>
	);
};

/** How "Send Now and Check" went, for each kind of data. */
const TestResult = ({ name, result, onClose }: { name: string; result: OtlpTest | string; onClose: () => void }) => {
	const parts =
		typeof result === "string"
			? [{ kind: "", ok: false, error: result, text: null }]
			: [
					result.metrics && {
						kind: "metrics",
						...result.metrics,
						text: <T id="observability.test.metrics" data={{ count: result.metrics.values }} />,
					},
					result.logs && { kind: "logs", ...result.logs, text: <T id="observability.test.logs" /> },
				].filter((p) => !!p);
	const variant = parts.some((p) => !p.ok) ? "danger" : parts.some((p) => p.error) ? "warning" : "success";
	return (
		<Alert variant={variant} onClose={onClose} dismissible>
			<div style={{ overflowWrap: "anywhere" }}>
				<strong>{name}</strong>
				{parts.map((p) => (
					<div key={p.kind}>
						{p.error && p.kind && (
							<>
								<T id={`observability.kind.${p.kind}`} />:{" "}
							</>
						)}
						{p.error || p.text}
					</div>
				))}
			</div>
		</Alert>
	);
};

/**
 * Observability: where this server's metrics and its stacks' metrics and logs
 * are pushed (OTLP), added and changed in a dialog, and what each stack sends.
 */
export default function ObservabilitySettings() {
	const queryClient = useQueryClient();
	const { managedBy } = useManaged();
	const settings = useQuery({ queryKey, queryFn: getObservability, refetchInterval: 15 * 1000 });
	const [testing, setTesting] = useState<number | null>(null);
	const [result, setResult] = useState<{ name: string; result: OtlpTest | string } | null>(null);
	const destinations = settings.data?.destinations || [];
	const stacks = settings.data?.stacks || [];
	const namesOf = (sends: string) => stacks.filter((s) => s.sends === sends).map((s) => s.name);
	const exceptions = (["metrics", "off"] as const).filter((sends) => namesOf(sends).length > 0);

	const edit = (destination?: OtlpDestination) =>
		showOtlpDestinationModal({ destination }).then((saved) => {
			if (!saved) return;
			setResult(null);
			settings.refetch();
		});

	const chooseStacks = () =>
		showStackSendsModal({ stacks }).then((saved) => {
			if (!saved) return;
			settings.refetch();
			queryClient.invalidateQueries({ queryKey: ["stack"] });
		});

	const test = async (d: OtlpDestination) => {
		setTesting(d.id);
		setResult(null);
		try {
			setResult({ name: d.name, result: await testOtlpDestination(d.id) });
			settings.refetch();
		} catch (e: any) {
			setResult({ name: d.name, result: e.message });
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
			{result && <TestResult name={result.name} result={result.result} onClose={() => setResult(null)} />}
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
											{d.sendLogs && (
												<div>
													<T id="observability.stack-logs" />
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

			{!!stacks.length && (!!destinations.length || !!exceptions.length) && (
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
					<div style={{ overflowWrap: "anywhere" }}>
						<T id={exceptions.length ? "observability.stacks.except" : "observability.stacks.all"} />
						{exceptions.map((sends) => (
							<div key={sends}>
								<T id={`observability.stacks.${sends}`} data={{ names: namesOf(sends).join(", ") }} />
							</div>
						))}
					</div>
				</>
			)}
		</div>
	);
}
