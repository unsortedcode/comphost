import {
	IconAlertTriangle,
	IconChevronDown,
	IconChevronRight,
	IconExternalLink,
	IconFileText,
	IconRefresh,
	IconServer2,
} from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import Alert from "react-bootstrap/Alert";
import Modal from "react-bootstrap/Modal";
import { Link } from "react-router-dom";
import {
	type FleetAction,
	type FleetInstance,
	type FleetStack,
	fleetStackAction,
	fleetStackLogs,
	getFleet,
	openPeer,
} from "src/api/backend";
import { HasPermission, LoadingPage } from "src/components";
import { intl, T } from "src/locale";
import { showStandbyFailoverModal } from "src/modals";
import { ADMIN, VIEW } from "src/modules/Permissions";
import { showError, showSuccess } from "src/notifications";
import { formatBytes } from "src/pages/Stacks/BackupsCard";
import { StackStatus } from "src/pages/Stacks/Table";

const ACTIONS: FleetAction[] = ["deploy", "restart", "update", "stop", "down", "check-updates"];
/** Asked twice: these change what's running. */
const CONFIRM: FleetAction[] = ["deploy", "restart", "update", "stop", "down"];

/** May this server do `scope` on that instance? This one, and older servers that don't say, yes. */
const allows = (i: FleetInstance, scope: string) => i.self || !Array.isArray(i.granted) || i.granted.includes(scope);

const pct = (used: number, total: number) => (total ? Math.round((used / total) * 100) : 0);

function Bar({ label, value, detail }: { label: ReactNode; value: number; detail: string }) {
	const color = value >= 90 ? "bg-red" : value >= 75 ? "bg-yellow" : "bg-green";
	return (
		<div className="mb-2">
			<div className="d-flex small">
				<span className="text-secondary">{label}</span>
				<span className="ms-auto">{detail}</span>
			</div>
			<div className="progress progress-sm">
				<div className={`progress-bar ${color}`} style={{ width: `${value}%` }} />
			</div>
		</div>
	);
}

/** Problems on an instance worth a look, most serious first. */
const alertsOf = (i: FleetInstance) => {
	const out: { level: "red" | "yellow"; text: ReactNode }[] = [];
	if (!i.ok) {
		out.push({ level: "red", text: <T id="fleet.alert.unreachable" data={{ error: i.error || "" }} /> });
		return out;
	}
	const stacks = i.stacks || [];
	const failedBackups = stacks.filter((s) => s.backupStatus === "failed").length;
	const drift = stacks.filter((s) => s.driftCount > 0).length;
	const updates = stacks.filter((s) => (s.updateCount ?? 0) > 0).length;
	// exited or partly running; drafts and stacks moved elsewhere don't count
	const down = stacks.filter((s) => (s.status === 4 || s.status === 5) && !s.movedTo).length;
	if (failedBackups) out.push({ level: "red", text: <T id="fleet.alert.backups" data={{ count: failedBackups }} /> });
	if (i.host?.disk && pct(i.host.disk.total - i.host.disk.free, i.host.disk.total) >= 90) {
		out.push({ level: "red", text: <T id="fleet.alert.disk" /> });
	}
	for (const c of i.standby?.copies || []) {
		if (c.state === "alerted") {
			out.push({
				level: "red",
				text: <T id="fleet.alert.standby" data={{ stack: c.sourceStack, peer: c.peerName ?? "" }} />,
			});
		}
	}
	if (down) out.push({ level: "yellow", text: <T id="fleet.alert.down" data={{ count: down }} /> });
	if (drift) out.push({ level: "yellow", text: <T id="fleet.alert.drift" data={{ count: drift }} /> });
	if (updates) out.push({ level: "yellow", text: <T id="fleet.alert.updates" data={{ count: updates }} /> });
	if (i.certificatesExpiring?.length) {
		out.push({
			level: "yellow",
			text: <T id="fleet.alert.certs" data={{ count: i.certificatesExpiring.length }} />,
		});
	}
	return out;
};

function StackRow({ instance, stack }: { instance: FleetInstance; stack: FleetStack }) {
	const queryClient = useQueryClient();
	const [pending, setPending] = useState<FleetAction | null>(null);
	const [busy, setBusy] = useState<FleetAction | null>(null);
	const [logs, setLogs] = useState<string | null>(null);
	const canManage = allows(instance, "fleet.manage");

	const run = async (action: FleetAction) => {
		setPending(null);
		setBusy(action);
		try {
			const r = await fleetStackAction(instance.peerId, stack.id, action);
			const label = intl.formatMessage({ id: `fleet.action.${action}` });
			if (r.ok) showSuccess(intl.formatMessage({ id: "fleet.action-done" }, { name: stack.name, action: label }));
			else
				showError(
					intl.formatMessage(
						{ id: "fleet.action-failed" },
						{ name: stack.name, action: label, why: r.output?.split("\n").pop() || "" },
					),
				);
		} catch (e: any) {
			showError(e.message);
		}
		setBusy(null);
		queryClient.invalidateQueries({ queryKey: ["fleet"] });
	};

	return (
		<tr>
			<td>
				{instance.self ? <Link to={`/stacks/${stack.id}`}>{stack.name}</Link> : stack.name}
				{stack.owner && <div className="small text-secondary">{stack.owner}</div>}
			</td>
			<td>
				<StackStatus status={stack.status} statusText={stack.statusText} />
				{stack.movedTo && (
					<span className="badge bg-azure-lt ms-1">
						<T id="move.badge" data={{ peer: stack.movedTo.peerName }} />
					</span>
				)}
				{(stack.updateCount ?? 0) > 0 && <span className="badge bg-yellow-lt ms-1">↑{stack.updateCount}</span>}
				{stack.driftCount > 0 && (
					<span className="badge bg-orange-lt ms-1">
						<T id="fleet.drift" data={{ count: stack.driftCount }} />
					</span>
				)}
				{stack.backupStatus === "failed" && (
					<span className="badge bg-red-lt ms-1">
						<T id="backups.failed-badge" />
					</span>
				)}
			</td>
			<td className="text-end text-nowrap">
				{!canManage ? null : pending ? (
					<>
						<span className="small me-2">
							<T
								id="fleet.confirm"
								data={{
									action: intl.formatMessage({ id: `fleet.action.${pending}` }),
									name: stack.name,
								}}
							/>
						</span>
						<button type="button" className="btn btn-sm btn-danger me-1" onClick={() => run(pending)}>
							<T id="fleet.yes" />
						</button>
						<button type="button" className="btn btn-sm" onClick={() => setPending(null)}>
							<T id="cancel" />
						</button>
					</>
				) : (
					<>
						{ACTIONS.map((a) => (
							<button
								key={a}
								type="button"
								className="btn btn-sm me-1"
								disabled={!!busy}
								onClick={() => (CONFIRM.includes(a) ? setPending(a) : run(a))}
							>
								{busy === a && <span className="spinner-border spinner-border-sm me-1" />}
								<T id={`fleet.action.${a}`} />
							</button>
						))}
						<button
							type="button"
							className="btn btn-sm"
							title={intl.formatMessage({ id: "fleet.logs" })}
							onClick={async () => {
								try {
									setLogs((await fleetStackLogs(instance.peerId, stack.id)).logs || "—");
								} catch (e: any) {
									showError(e.message);
								}
							}}
						>
							<IconFileText size={14} />
						</button>
					</>
				)}
				<Modal show={logs !== null} onHide={() => setLogs(null)} size="xl">
					<Modal.Header closeButton>
						<Modal.Title>
							{instance.name} · {stack.name}
						</Modal.Title>
					</Modal.Header>
					<Modal.Body>
						<pre
							className="small bg-dark text-light p-2 mb-0"
							style={{ maxHeight: "65vh", overflow: "auto" }}
						>
							{logs}
						</pre>
					</Modal.Body>
				</Modal>
			</td>
		</tr>
	);
}

function InstanceCard({ instance }: { instance: FleetInstance }) {
	const [open, setOpen] = useState(false);
	const [opening, setOpening] = useState(false);
	const h = instance.host;
	const alerts = alertsOf(instance);
	const stacks = instance.stacks || [];
	const running = stacks.filter((s) => s.status === 3).length;

	return (
		<div className="card mb-3">
			<div
				className={`card-status-top ${!instance.ok ? "bg-red" : alerts.some((a) => a.level === "red") ? "bg-orange" : "bg-green"}`}
			/>
			<div className="card-header">
				<div>
					<h3 className="card-title">
						<IconServer2 size={18} className="me-1" />
						{instance.name}
						{instance.self && (
							<span className="badge bg-blue-lt ms-2">
								<T id="fleet.this" />
							</span>
						)}
						{instance.role && instance.role !== "independent" && (
							<span className="badge bg-purple-lt ms-2">
								<T id={`fleet.role.${instance.role}`} />
							</span>
						)}
					</h3>
					<div className="small text-secondary">
						{instance.url || window.location.origin}
						{instance.version ? ` · CompHost ${instance.version}` : ""}
						{h?.docker ? ` · Docker ${h.docker.version}` : ""}
					</div>
				</div>
				{!instance.self && allows(instance, "login") && (
					<div className="card-actions">
						<button
							type="button"
							className="btn btn-sm"
							disabled={opening}
							onClick={async () => {
								setOpening(true);
								// Open the tab now (in the click) so it isn't blocked as a popup.
								const tab = window.open("about:blank", "_blank");
								try {
									const r = await openPeer(instance.peerId);
									if (tab) tab.location.href = r.url;
									else window.location.href = r.url;
								} catch (e: any) {
									tab?.close();
									showError(e.message);
								}
								setOpening(false);
							}}
						>
							<IconExternalLink size={14} className="me-1" />
							<T id="fleet.open" />
						</button>
					</div>
				)}
			</div>
			<div className="card-body">
				{alerts.length > 0 && (
					<div className="mb-3">
						{alerts.map((a, n) => (
							<div key={n} className={`small text-${a.level}`}>
								<IconAlertTriangle size={14} className="me-1" />
								{a.text}
							</div>
						))}
					</div>
				)}
				{h && (
					<div className="row">
						<div className="col-md-4">
							{h.disk && (
								<Bar
									label={<T id="fleet.disk" />}
									value={pct(h.disk.total - h.disk.free, h.disk.total)}
									detail={intl.formatMessage(
										{ id: "fleet.free" },
										{ size: formatBytes(h.disk.free) },
									)}
								/>
							)}
						</div>
						<div className="col-md-4">
							<Bar
								label={<T id="fleet.memory" />}
								value={pct(h.memory.total - h.memory.free, h.memory.total)}
								detail={`${formatBytes(h.memory.total - h.memory.free)} / ${formatBytes(h.memory.total)}`}
							/>
						</div>
						<div className="col-md-4">
							<Bar
								label={<T id="fleet.load" />}
								value={Math.min(100, Math.round((h.load[0] / Math.max(1, h.cpus)) * 100))}
								detail={`${h.load.map((l) => l.toFixed(2)).join(" ")} · ${h.cpus} CPU`}
							/>
						</div>
					</div>
				)}
				{(instance.standby?.copies || []).length > 0 && (
					<div className="mb-3">
						<div className="small text-secondary mb-1">
							<T id="fleet.standby-copies" />
						</div>
						{instance.standby?.copies.map((c) => (
							<div key={c.id} className="d-flex align-items-center gap-2 small mb-1">
								<span
									className={`badge ${c.state === "alerted" ? "bg-red-lt" : c.state === "failed_over" ? "bg-azure-lt" : "bg-green-lt"}`}
								>
									<T id={`standby.state.${c.state}`} />
								</span>
								<span>
									<T
										id="fleet.standby-copy"
										data={{ stack: c.sourceStack, peer: c.peerName ?? "", run: c.lastRunTime }}
									/>
								</span>
								{instance.self && c.state !== "failed_over" && (
									<button
										type="button"
										className={`btn btn-sm ms-auto ${c.state === "alerted" ? "btn-danger" : ""}`}
										onClick={() => showStandbyFailoverModal(c)}
									>
										<T id="standby.failover.action" />
									</button>
								)}
							</div>
						))}
					</div>
				)}
				{instance.ok && (
					<button type="button" className="btn btn-link p-0" onClick={() => setOpen(!open)}>
						{open ? <IconChevronDown size={16} /> : <IconChevronRight size={16} />}
						<T id="fleet.stacks" data={{ count: stacks.length, running }} />
						{instance.volumes ? (
							<span className="text-secondary ms-2">
								· <T id="fleet.volumes" data={{ size: formatBytes(instance.volumes.volumes) }} />
							</span>
						) : null}
					</button>
				)}
			</div>
			{open && stacks.length > 0 && !allows(instance, "fleet.manage") && (
				<div className="card-body border-top py-2 small text-secondary">
					<T id="fleet.view-only" data={{ name: instance.name }} />
				</div>
			)}
			{open && stacks.length > 0 && (
				<div className="table-responsive">
					<table className="table table-vcenter card-table table-sm">
						<tbody>
							{stacks.map((s) => (
								<StackRow key={s.id} instance={instance} stack={s} />
							))}
						</tbody>
					</table>
				</div>
			)}
		</div>
	);
}

/**
 * Every paired CompHost on one page: health, stacks, what needs attention, and
 * the common stack actions — run on whichever instance the stack lives on.
 */
export default function Fleet() {
	const queryClient = useQueryClient();
	const fleet = useQuery({ queryKey: ["fleet"], queryFn: getFleet, refetchInterval: 30 * 1000 });

	return (
		<HasPermission section={ADMIN} permission={VIEW} pageLoading loadingNoLogo>
			<div className="mt-4">
				<div className="d-flex align-items-center mb-3">
					<h2 className="mb-0 me-auto">
						<T id="fleet" />
					</h2>
					<button
						type="button"
						className="btn btn-sm"
						disabled={fleet.isFetching}
						onClick={() => queryClient.invalidateQueries({ queryKey: ["fleet"] })}
					>
						<IconRefresh size={16} className="me-1" />
						<T id="fleet.refresh" />
					</button>
				</div>
				{fleet.isLoading ? (
					<LoadingPage noLogo />
				) : fleet.isError ? (
					<Alert variant="danger">{(fleet.error as Error).message}</Alert>
				) : (
					(fleet.data || []).map((i) => <InstanceCard key={`${i.peerId}`} instance={i} />)
				)}
			</div>
		</HasPermission>
	);
}
