import {
	IconAlertTriangle,
	IconChevronDown,
	IconChevronRight,
	IconExternalLink,
	IconServer2,
} from "@tabler/icons-react";
import { type ReactNode, useState } from "react";
import type { FleetInstance } from "src/api/backend";
import { intl, T } from "src/locale";
import { showStandbyFailoverModal } from "src/modals";
import { formatBytes } from "src/pages/Stacks/BackupsCard";
import StackTable from "./StackTable";
import { allows, isDown, openThere } from "./util";
import ViewOnly from "./ViewOnly";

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
	const down = stacks.filter(isDown).length;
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
	for (const d of i.observability?.failing || []) {
		out.push({
			level: "yellow",
			text: (
				<T
					id={d.kind === "logs" ? "fleet.alert.observability-logs" : "fleet.alert.observability"}
					data={{ name: d.name, error: d.error || "" }}
				/>
			),
		});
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

/** One server: its health, what needs attention, and its stacks when opened. */
export default function InstanceCard({ instance }: { instance: FleetInstance }) {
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
								await openThere(instance);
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
			{open && stacks.length > 0 && <StackTable rows={stacks.map((stack) => ({ instance, stack }))} />}
			{open && stacks.length > 0 && <ViewOnly instances={[instance]} />}
		</div>
	);
}
