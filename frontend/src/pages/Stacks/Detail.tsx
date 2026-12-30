import {
	IconActivityHeartbeat,
	IconArrowLeft,
	IconCircleArrowUp,
	IconCloudSearch,
	IconFileCode,
	IconFileText,
	IconPlayerPause,
	IconPlayerPlay,
	IconPlayerStop,
	IconPlayerTrackNext,
	IconPlugConnected,
	IconRefresh,
	IconRotateClockwise,
	IconSquareX,
	IconTerminal2,
	IconTransfer,
	IconVariable,
} from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import Alert from "react-bootstrap/Alert";
import { Link, useNavigate, useParams } from "react-router-dom";
import type { DriftFinding } from "src/api/backend";
import {
	acceptStackDrift,
	getMoveTargets,
	getStackDrift,
	getStackServices,
	getVolumes,
	type StackAction,
	startStackHereAgain,
} from "src/api/backend";
import { HasPermission, IconButton, LoadingPage } from "src/components";
import { useLocaleState } from "src/context";
import { useStacks } from "src/hooks";
import { formatDateTime, intl, T } from "src/locale";
import {
	showMoveStackModal,
	showStackActionModal,
	showStackConsoleModal,
	showStackLogsModal,
	showStackStatusModal,
	showStackStreamModal,
	showStackUpdatesModal,
} from "src/modals";
import { STACKS, VIEW } from "src/modules/Permissions";
import { showError, showSuccess } from "src/notifications";
import DomainsTable from "src/pages/Domains/TableWrapper";
import AccessCard from "./AccessCard";
import BackupsCard, { formatBytes } from "./BackupsCard";
import MailCard from "./MailCard";
import PolicyCard from "./PolicyCard";
import StandbyCard from "./StandbyCard";
import { StackStatus } from "./Table";
import TelemetryCard from "./TelemetryCard";

/** What the drift watch found — problems first, then repairs, then info. */
function DriftCard({
	findings,
	checkedOn,
	onAccept,
}: {
	findings: DriftFinding[];
	checkedOn: string | null;
	/** Absent when the user may not edit the stack */
	onAccept?: () => Promise<void>;
}) {
	const { locale } = useLocaleState();
	const rank = (f: DriftFinding) => (f.level === "info" ? 2 : f.repaired ? 1 : 0);
	const sorted = [...findings].sort((a, b) => rank(a) - rank(b));
	const color = (f: DriftFinding) => (f.level === "info" ? "text-secondary" : f.repaired ? "text-blue" : "text-red");
	return (
		<div className="card mb-4">
			<div className="card-header">
				<h3 className="card-title">
					<T id="drift" />
				</h3>
				<div className="card-actions small text-secondary">
					{checkedOn ? (
						<T id="drift.checked" data={{ date: formatDateTime(checkedOn, locale) }} />
					) : (
						<T id="drift.not-checked" />
					)}
				</div>
			</div>
			<div className="card-body">
				<p className="text-secondary small">
					<T id="drift.help" />
				</p>
				{sorted.length === 0 ? (
					<div className="text-green">
						<T id="drift.none" />
					</div>
				) : (
					<ul className="list-unstyled mb-0">
						{sorted.map((f) => (
							<li key={`${f.code}-${f.service ?? ""}-${f.message}`} className={`mb-2 ${color(f)}`}>
								{f.repaired ? (
									<span className="badge bg-blue-lt me-2">
										<T id="drift.repaired" />
									</span>
								) : null}
								{f.message}
								{f.code === "compose-edited" && onAccept ? (
									<button type="button" className="btn btn-sm ms-2" onClick={onAccept}>
										<T id="drift.accept" />
									</button>
								) : null}
							</li>
						))}
					</ul>
				)}
			</div>
		</div>
	);
}

/** One stack: status, services, everything it's published as, and its actions. */
function StackDetail() {
	const id = Number(useParams().id);
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const [busy, setBusy] = useState(false);
	const [refreshing, setRefreshing] = useState(false);
	// The list call carries live status + update count; a single GET doesn't.
	const { data: stacks, isLoading, isError, error } = useStacks(["owner"]);
	const stack = stacks?.find((s) => s.id === id);
	const can = stack?.access;
	const services = useQuery({
		queryKey: ["stack", id, "services"],
		queryFn: () => getStackServices(id),
		enabled: !!stack,
	});
	const drift = useQuery({
		queryKey: ["stack", id, "drift"],
		queryFn: () => getStackDrift(id),
		enabled: !!stack,
		refetchInterval: 30 * 1000,
	});
	// What this stack keeps on disk (the overview is cached server-side).
	const storage = useQuery({
		queryKey: ["volumes", false],
		queryFn: () => getVolumes(false),
		enabled: !!stack,
		staleTime: 60 * 1000,
	});
	// Paired instances to move to: admins who own the stack only (the call is refused otherwise).
	const moveTargets = useQuery({
		queryKey: ["stack", id, "move-targets"],
		queryFn: () => getMoveTargets(id),
		enabled: !!stack?.access?.manageAccess,
		retry: false,
	});

	if (isLoading) return <LoadingPage />;
	if (isError) return <Alert variant="danger">{error?.message || "Unknown error"}</Alert>;
	if (!stack) {
		return (
			<Alert variant="warning" className="mt-4">
				<T id="stack.not-found" />
			</Alert>
		);
	}

	const act = async (action: StackAction) => {
		setBusy(true);
		try {
			await showStackActionModal(id, action);
		} finally {
			// Say so until the page shows what the action changed.
			setRefreshing(true);
			// The action's window asked for these when it ended: wait for that answer.
			queryClient.invalidateQueries({ queryKey: ["stack", id] }, { cancelRefetch: false });
			await queryClient.invalidateQueries({ queryKey: ["stacks"] }, { cancelRefetch: false });
			setRefreshing(false);
			setBusy(false);
		}
	};
	const showUpdates = () =>
		showStackUpdatesModal(id).then((choice) => {
			if (choice === "update") act("update");
		});
	const movedTo = stack.meta?.movedTo as { peerName: string; name: string; at: string } | undefined;
	const tool = (label: string, Icon: typeof IconFileText, onClick: () => void, className?: string) => (
		<IconButton
			key={label}
			label={label}
			icon={<Icon size={18} />}
			onClick={onClick}
			disabled={busy}
			className={className}
		/>
	);
	// Only what this user's role on the stack (and their rights) allows, grouped:
	// look at it, run it, configure it, publish or move it.
	const toolGroups = [
		[
			tool("stack.action.logs", IconFileText, () => showStackLogsModal(id)),
			can?.console && tool("stack.action.console", IconTerminal2, () => showStackConsoleModal(id)),
		],
		can?.operate
			? [
					tool("stack.action.deploy", IconPlayerPlay, () => act("deploy"), "btn-purple"),
					tool("stack.action.restart", IconRotateClockwise, () => act("restart")),
					stack.status === 6
						? tool("stack.action.resume", IconPlayerTrackNext, () => act("unpause"))
						: tool("stack.action.pause", IconPlayerPause, () => act("pause")),
					tool("stack.action.stop", IconPlayerStop, () => act("stop")),
					tool("stack.action.down", IconSquareX, () => act("down")),
					tool("stack.action.update", IconCircleArrowUp, () => act("update")),
					tool("stack.action.check-updates", IconCloudSearch, showUpdates),
				]
			: [],
		can?.edit
			? [
					tool("stack.action.edit-compose", IconFileCode, () => navigate(`/stacks/${id}/compose`)),
					tool("stack.action.env", IconVariable, () => navigate(`/stacks/${id}/env`)),
					tool("stack.action.status-settings", IconActivityHeartbeat, () => showStackStatusModal(id)),
				]
			: [],
		[
			can?.expose && tool("stack.action.stream", IconPlugConnected, () => showStackStreamModal(id)),
			!!moveTargets.data?.length &&
				!movedTo &&
				tool("move.action", IconTransfer, () => showMoveStackModal(id, stack.name, moveTargets.data || [])),
		],
	]
		.map((group) => group.filter(Boolean))
		.filter((group) => group.length);

	return (
		<div className="mt-4">
			<div className="mb-3">
				<Link to="/stacks" className="text-secondary">
					<IconArrowLeft size={16} className="me-1" />
					<T id="stacks" />
				</Link>
			</div>
			<div className="d-flex flex-wrap align-items-center gap-2 mb-3">
				<h2 className="mb-0 me-2">{stack.name}</h2>
				{busy ? (
					<span className="text-secondary">
						<span className="spinner-border spinner-border-sm me-2" role="status" />
						<T id={refreshing ? "refreshing" : "stack.action.running"} />
					</span>
				) : (
					<StackStatus status={stack.status} statusText={stack.statusText} />
				)}
				{(stack.updateCount ?? 0) > 0 && (
					<button type="button" className="badge bg-yellow text-dark border-0" onClick={showUpdates}>
						<IconRefresh size={11} className="me-1" />
						{stack.updateCount}
					</button>
				)}
			</div>

			<div className="d-flex flex-wrap align-items-center gap-3 mb-4" role="toolbar">
				{toolGroups.map((group, i) => (
					<div key={i} className={`d-flex gap-1${i ? " border-start ps-3" : ""}`}>
						{group}
					</div>
				))}
			</div>

			{(() => {
				const mine = (storage.data?.rows || []).filter((r) => r.stackId === id);
				if (!mine.length) return null;
				const size = mine.reduce((n, r) => n + (r.size || 0), 0);
				return (
					<div className="small text-secondary mb-3">
						<Link to={`/stacks/volumes?stack=${encodeURIComponent(stack.name)}`} className="text-secondary">
							<T id="volumes.storage" data={{ size: formatBytes(size), count: mine.length }} />
						</Link>
					</div>
				);
			})()}

			{stack.meta?.failedOverTo && (
				<Alert variant="warning">
					<T
						id="standby.taken-over"
						data={{ peer: stack.meta.failedOverTo.peerName, at: stack.meta.failedOverTo.at }}
					/>
				</Alert>
			)}

			{movedTo && (
				<Alert variant="info">
					<T id="move.banner" data={{ peer: movedTo.peerName, name: movedTo.name, at: movedTo.at }} />
					{can?.manageAccess && (
						<div className="mt-2">
							<button
								type="button"
								className="btn btn-sm"
								disabled={busy}
								onClick={async () => {
									setBusy(true);
									try {
										const r = await startStackHereAgain(id);
										showSuccess(
											intl.formatMessage({
												id: r.stoppedThere ? "move.back-done" : "move.back-done-alone",
											}),
										);
									} catch (e: any) {
										showError(e.message);
									} finally {
										setBusy(false);
										queryClient.invalidateQueries({ queryKey: ["stacks"] });
									}
								}}
							>
								<T id="move.start-here" />
							</button>
						</div>
					)}
				</Alert>
			)}

			<div className="card mb-4">
				<div className="card-header">
					<h3 className="card-title">
						<T id="stack.services" />
					</h3>
				</div>
				<div className="table-responsive">
					<table className="table table-vcenter card-table">
						<thead>
							<tr>
								<th>
									<T id="stack.expose.service" />
								</th>
								<th>
									<T id="column.status" />
								</th>
								<th>
									<T id="stack.expose.port" />
								</th>
								<th>
									<T id="stack.alias" />
								</th>
							</tr>
						</thead>
						<tbody>
							{services.isLoading ? (
								<tr>
									<td colSpan={4} className="text-secondary">
										<span className="spinner-border spinner-border-sm" role="status" />
									</td>
								</tr>
							) : (
								(services.data || []).map((s) => (
									<tr key={s.name}>
										<td className="fw-medium">{s.name}</td>
										<td>
											<span
												className={`badge ${String(s.state).includes("running") ? "bg-green-lt" : "bg-secondary-lt"}`}
											>
												{s.state || "—"}
											</span>
										</td>
										<td>{s.ports?.length ? s.ports.join(", ") : "—"}</td>
										<td className="text-secondary">
											{[
												...new Set([s.suggestedAlias, ...(s.aliases || [])].filter(Boolean)),
											].join(", ") || "—"}
										</td>
									</tr>
								))
							)}
						</tbody>
					</table>
				</div>
			</div>

			<DriftCard
				findings={drift.data?.findings ?? []}
				checkedOn={drift.data?.checkedOn ?? null}
				onAccept={
					can?.edit
						? async () => {
								await acceptStackDrift(id);
								showSuccess(intl.formatMessage({ id: "drift.accepted" }));
								queryClient.invalidateQueries({ queryKey: ["stack", id] });
								queryClient.invalidateQueries({ queryKey: ["stacks"] });
							}
						: undefined
				}
			/>

			<BackupsCard key={id} stackId={id} stackName={stack.name} can={can} />

			{!!moveTargets.data?.length && <StandbyCard stackId={id} stackName={stack.name} peers={moveTargets.data} />}

			<MailCard stackId={id} />

			<TelemetryCard stackId={id} />

			<PolicyCard stackId={id} />

			{can?.manageAccess && <AccessCard stackId={id} />}

			<DomainsTable stackId={id} />
		</div>
	);
}

const Detail = () => (
	<HasPermission section={STACKS} permission={VIEW} pageLoading loadingNoLogo>
		<StackDetail />
	</HasPermission>
);

export default Detail;
