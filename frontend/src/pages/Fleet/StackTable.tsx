import {
	IconArrowDown,
	IconArrowUp,
	IconCircleArrowUp,
	IconCloudSearch,
	IconExternalLink,
	IconFileCode,
	IconFileText,
	IconPlayerPlay,
	IconPlayerStop,
	IconRotateClockwise,
	IconSquareX,
	IconVariable,
} from "@tabler/icons-react";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import Modal from "react-bootstrap/Modal";
import { Link, useNavigate } from "react-router-dom";
import {
	type FleetAction,
	type FleetInstance,
	fleetStackAction,
	fleetStackLogs,
	getFleetInstance,
} from "src/api/backend";
import { IconButton } from "src/components";
import { intl, T } from "src/locale";
import { showError, showSuccess } from "src/notifications";
import { StackStatus } from "src/pages/Stacks/Table";
import { allows, allowsEdit, type FleetRow, openThere } from "./util";

const ACTIONS: [FleetAction, typeof IconPlayerPlay][] = [
	["deploy", IconPlayerPlay],
	["restart", IconRotateClockwise],
	["stop", IconPlayerStop],
	["down", IconSquareX],
	["update", IconCircleArrowUp],
	["check-updates", IconCloudSearch],
];
/** Asked twice: these change what's running. */
const CONFIRM: FleetAction[] = ["deploy", "restart", "update", "stop", "down"];

function StackRow({ row: { instance, stack }, showServer }: { row: FleetRow; showServer?: boolean }) {
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const [pending, setPending] = useState<FleetAction | null>(null);
	const [busy, setBusy] = useState<FleetAction | null>(null);
	/** An action finished, and what the row shows is still from before it. */
	const [refreshing, setRefreshing] = useState(false);
	const [logs, setLogs] = useState<string | null>(null);
	const canManage = allows(instance, "fleet.manage");
	/** Its page here, or the way to it on its server. */
	const path = instance.self ? `/stacks/${stack.id}` : `/fleet/${instance.peerId}/stacks/${stack.id}`;
	const canEdit = allowsEdit(instance);

	/** Show the server as it is after an action, without waiting for the other servers. */
	const refresh = async () => {
		setRefreshing(true);
		try {
			const fresh = await getFleetInstance(instance.peerId);
			// A poll that started before the action finished would bring the old state back.
			await queryClient.cancelQueries({ queryKey: ["fleet"] });
			queryClient.setQueryData<FleetInstance[]>(["fleet"], (all) =>
				all?.map((i) => (i.peerId === fresh.peerId ? fresh : i)),
			);
		} catch {
			await queryClient.invalidateQueries({ queryKey: ["fleet"] });
		}
		setRefreshing(false);
	};

	const run = async (action: FleetAction) => {
		setPending(null);
		setBusy(action);
		try {
			const r = await fleetStackAction(instance.peerId, stack.id, action);
			const label = intl.formatMessage({ id: `fleet.action.${action}` });
			// A server from before 1.2.1 doesn't check again itself, and would keep saying there are updates.
			if (action === "update" && r.ok && typeof r.updateCount !== "number") {
				await fleetStackAction(instance.peerId, stack.id, "check-updates").catch(() => null);
			}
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
		await refresh();
	};

	const showLogs = async () => {
		try {
			setLogs((await fleetStackLogs(instance.peerId, stack.id)).logs || "—");
		} catch (e: any) {
			showError(e.message);
		}
	};

	/**
	 * By stack, what a server doesn't allow shows disabled, so each action has the
	 * same place in every row; by server, no row of the card would have it.
	 */
	const tool = (label: string, Icon: typeof IconFileText, onClick: () => void, allowed = true, wait = false) =>
		(allowed || showServer) && (
			<IconButton
				key={label}
				label={label}
				icon={<Icon size={16} />}
				className="btn-sm px-2"
				disabled={!allowed || wait}
				why={allowed ? undefined : intl.formatMessage({ id: "fleet.not-allowed" }, { name: instance.name })}
				onClick={onClick}
			/>
		);

	return (
		<tr>
			<td>
				{instance.self ? <Link to={`/stacks/${stack.id}`}>{stack.name}</Link> : stack.name}
				{stack.owner && <div className="small text-secondary">{stack.owner}</div>}
			</td>
			{showServer && (
				<td>
					{instance.name}
					{instance.self && (
						<span className="badge bg-blue-lt ms-2">
							<T id="fleet.this" />
						</span>
					)}
				</td>
			)}
			<td>
				<StackStatus status={stack.status} statusText={stack.statusText} />
				{stack.movedTo && (
					<span className="badge bg-azure-lt ms-1">
						<T id="move.badge" data={{ peer: stack.movedTo.peerName }} />
					</span>
				)}
				{(stack.updateCount ?? 0) > 0 && (
					<span className="badge bg-yellow-lt ms-1">
						<T id="fleet.updates" data={{ count: stack.updateCount ?? 0 }} />
					</span>
				)}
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
				{(busy || refreshing) && (
					<span className="small text-secondary text-nowrap ms-2" role="status">
						<span className="spinner-border spinner-border-sm me-1" />
						{busy ? (
							<T
								id="fleet.working"
								data={{ action: intl.formatMessage({ id: `fleet.action.${busy}` }) }}
							/>
						) : (
							<T id="refreshing" />
						)}
					</span>
				)}
			</td>
			<td className="text-end text-nowrap">
				{pending ? (
					<>
						<span className="small me-2">
							<T
								id={showServer ? "fleet.confirm-on" : "fleet.confirm"}
								data={{
									action: intl.formatMessage({ id: `fleet.action.${pending}` }),
									name: stack.name,
									server: instance.name,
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
					<div className="d-inline-flex gap-1">
						{instance.self
							? showServer &&
								tool("fleet.open-here", IconExternalLink, () => navigate(`/stacks/${stack.id}`))
							: tool(
									"fleet.open-stack",
									IconExternalLink,
									() => openThere(instance, `/stacks/${stack.id}`),
									allows(instance, "login"),
								)}
						{tool("stack.action.edit-compose", IconFileCode, () => navigate(`${path}/compose`), canEdit)}
						{tool("stack.action.env", IconVariable, () => navigate(`${path}/env`), canEdit)}
						{tool("fleet.logs", IconFileText, showLogs, canManage)}
						{ACTIONS.map(([a, Icon]) =>
							tool(
								`fleet.action.${a}`,
								Icon,
								() => (CONFIRM.includes(a) ? setPending(a) : run(a)),
								canManage,
								!!busy || refreshing,
							),
						)}
					</div>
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

type Column = "stack" | "server" | "status";

/** Problems first, then what runs, then what never did. */
const STATUS_ORDER = [4, 5, 0, 6, 3, 2, 1];

const COMPARE: Record<Column, (a: FleetRow, b: FleetRow) => number> = {
	stack: (a, b) => a.stack.name.localeCompare(b.stack.name),
	server: (a, b) => a.instance.name.localeCompare(b.instance.name),
	status: (a, b) => STATUS_ORDER.indexOf(a.stack.status) - STATUS_ORDER.indexOf(b.stack.status),
};

/** Stacks with their status and actions; across servers, with the server each is on. */
export default function StackTable({ rows, showServer }: { rows: FleetRow[]; showServer?: boolean }) {
	const [sort, setSort] = useState<{ by: Column; down: boolean }>({ by: "stack", down: false });
	const sorted = [...rows].sort(
		(a, b) => COMPARE[sort.by](a, b) * (sort.down ? -1 : 1) || COMPARE.stack(a, b) || COMPARE.server(a, b),
	);

	const header = (column: Column) => (
		<th aria-sort={sort.by !== column ? undefined : sort.down ? "descending" : "ascending"}>
			<button
				type="button"
				className="btn btn-link p-0 text-reset text-uppercase fw-bold fs-5 text-decoration-none"
				onClick={() => setSort((s) => ({ by: column, down: s.by === column && !s.down }))}
			>
				<T id={`fleet.column.${column}`} />
				{sort.by === column &&
					(sort.down ? (
						<IconArrowDown size={12} className="ms-1" />
					) : (
						<IconArrowUp size={12} className="ms-1" />
					))}
			</button>
		</th>
	);

	return (
		<div className="table-responsive">
			<table className="table table-vcenter card-table table-sm">
				<thead>
					<tr>
						{header("stack")}
						{showServer && header("server")}
						{header("status")}
						<th className="w-1" />
					</tr>
				</thead>
				<tbody>
					{sorted.map((row) => (
						<StackRow key={`${row.instance.peerId}:${row.stack.id}`} row={row} showServer={showServer} />
					))}
				</tbody>
			</table>
		</div>
	);
}
