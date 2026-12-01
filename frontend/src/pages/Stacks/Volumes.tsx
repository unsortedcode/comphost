import { IconArrowLeft, IconDatabase, IconFolder, IconRefresh, IconTrash } from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import Alert from "react-bootstrap/Alert";
import { Link, useSearchParams } from "react-router-dom";
import { deleteOrphanVolume, getVolumes, type VolumeRow } from "src/api/backend";
import { HasPermission, LoadingPage } from "src/components";
import { intl, T } from "src/locale";
import { showDeleteConfirmModal } from "src/modals";
import { ADMIN, MANAGE } from "src/modules/Permissions";
import { formatBytes } from "./BackupsCard";

type Filter = "all" | "stacks" | "orphaned" | "other";
type Sort = "size" | "name" | "stack";

const LARGE = 1024 * 1024 * 1024;

/**
 * Where the disk goes: every Docker volume and every folder a stack mounts,
 * with its size, the stack and containers using it, and whether it's backed up.
 */
export default function Volumes() {
	const queryClient = useQueryClient();
	const [params, setParams] = useSearchParams();
	const [refresh, setRefresh] = useState(false);
	const data = useQuery({
		queryKey: ["volumes", refresh],
		queryFn: () => getVolumes(refresh),
		// Folder sizes arrive in the background: poll until they're in.
		refetchInterval: (q) => (q.state.data?.measuring ? 5000 : false),
	});
	const filter = (params.get("filter") as Filter) || "all";
	const stack = params.get("stack");
	const [sort, setSort] = useState<Sort>("size");
	const [search, setSearch] = useState("");

	const rows = useMemo(() => {
		let r: VolumeRow[] = data.data?.rows || [];
		if (stack) r = r.filter((x) => x.stackName === stack);
		if (filter === "stacks") r = r.filter((x) => x.managed);
		if (filter === "orphaned") r = r.filter((x) => x.orphan);
		if (filter === "other") r = r.filter((x) => !x.managed && !x.orphan);
		if (search) {
			const q = search.toLowerCase();
			r = r.filter(
				(x) =>
					x.name.toLowerCase().includes(q) ||
					(x.stackName || "").toLowerCase().includes(q) ||
					x.containers.some((c) => c.name.toLowerCase().includes(q)),
			);
		}
		return [...r].sort((a, b) =>
			sort === "size"
				? (b.size ?? -1) - (a.size ?? -1)
				: sort === "stack"
					? (a.stackName || "~").localeCompare(b.stackName || "~") || a.name.localeCompare(b.name)
					: a.name.localeCompare(b.name),
		);
	}, [data.data, filter, stack, sort, search]);

	if (data.isLoading) return <LoadingPage />;
	if (data.isError) return <Alert variant="danger">{(data.error as Error).message}</Alert>;
	const t = data.data?.totals;
	const setFilter = (f: Filter) => {
		const p = new URLSearchParams(params);
		if (f === "all") p.delete("filter");
		else p.set("filter", f);
		setParams(p);
	};
	const shownTotal = rows.reduce((n, r) => n + (r.size || 0), 0);

	return (
		<div className="mt-4">
			<div className="mb-3">
				<Link to="/stacks" className="text-secondary">
					<IconArrowLeft size={16} className="me-1" />
					<T id="stacks" />
				</Link>
			</div>
			<div className="d-flex flex-wrap align-items-center gap-2 mb-3">
				<h2 className="mb-0 me-auto">
					<T id="volumes.title" />
					{stack && <span className="text-secondary"> · {stack}</span>}
				</h2>
				<button
					type="button"
					className="btn btn-sm"
					disabled={data.isFetching}
					onClick={() => {
						setRefresh(true);
						queryClient.invalidateQueries({ queryKey: ["volumes"] });
					}}
				>
					<IconRefresh size={16} className="me-1" />
					<T id="volumes.refresh" />
				</button>
			</div>

			{t && (
				<div className="row row-cards mb-3">
					{[
						["volumes.total-volumes", formatBytes(t.volumes)],
						["volumes.total-binds", formatBytes(t.binds)],
						["volumes.total-orphaned", `${formatBytes(t.orphaned)} (${t.orphanedCount})`],
						["volumes.total-images", formatBytes(t.images + t.buildCache)],
						[
							"volumes.disk-free",
							t.disk ? `${formatBytes(t.disk.free)} / ${formatBytes(t.disk.total)}` : "—",
						],
					].map(([label, value]) => (
						<div key={label} className="col-6 col-md">
							<div className="card card-sm">
								<div className="card-body">
									<div className="text-secondary small">
										<T id={label} />
									</div>
									<div className="h3 mb-0">{value}</div>
								</div>
							</div>
						</div>
					))}
				</div>
			)}

			<div className="card">
				<div className="card-header d-flex flex-wrap gap-2">
					<div className="btn-group">
						{(["all", "stacks", "orphaned", "other"] as const).map((f) => (
							<button
								key={f}
								type="button"
								className={`btn btn-sm ${filter === f ? "btn-primary" : ""}`}
								onClick={() => setFilter(f)}
							>
								<T id={`volumes.filter.${f}`} />
							</button>
						))}
					</div>
					{stack && (
						<button
							type="button"
							className="btn btn-sm"
							onClick={() => {
								const p = new URLSearchParams(params);
								p.delete("stack");
								setParams(p);
							}}
						>
							<T id="volumes.all-stacks" />
						</button>
					)}
					<select
						className="form-select form-select-sm w-auto"
						value={sort}
						onChange={(e) => setSort(e.target.value as Sort)}
					>
						{(["size", "name", "stack"] as const).map((o) => (
							<option key={o} value={o}>
								{intl.formatMessage({ id: `volumes.sort.${o}` })}
							</option>
						))}
					</select>
					<input
						className="form-control form-control-sm w-auto ms-auto"
						placeholder={intl.formatMessage({ id: "volumes.search" })}
						value={search}
						onChange={(e) => setSearch(e.target.value)}
					/>
				</div>
				<div className="table-responsive">
					<table className="table table-vcenter card-table">
						<thead>
							<tr>
								<th>
									<T id="volumes.column.name" />
								</th>
								<th className="text-end">
									<T id="volumes.column.size" />
								</th>
								<th>
									<T id="volumes.column.stack" />
								</th>
								<th>
									<T id="volumes.column.containers" />
								</th>
								<th />
							</tr>
						</thead>
						<tbody>
							{rows.map((r) => (
								<tr key={`${r.kind}:${r.name}`}>
									<td className="text-break">
										{r.kind === "volume" ? (
											<IconDatabase size={14} className="me-1 text-secondary" />
										) : (
											<IconFolder size={14} className="me-1 text-secondary" />
										)}
										<span className={r.anonymous ? "font-monospace small" : ""}>
											{r.anonymous ? `${r.name.slice(0, 12)}…` : r.name}
										</span>
										{r.orphan && (
											<span className="badge bg-yellow-lt ms-2">
												<T id="volumes.orphan" />
											</span>
										)}
										{r.backedUp && (
											<span className="badge bg-green-lt ms-2">
												<T id="volumes.backed-up" />
											</span>
										)}
									</td>
									<td className={`text-end text-nowrap ${(r.size || 0) >= LARGE ? "fw-bold" : ""}`}>
										{r.size === null ? (
											r.measuring ? (
												<span className="spinner-border spinner-border-sm" />
											) : (
												"—"
											)
										) : (
											formatBytes(r.size)
										)}
									</td>
									<td>
										{r.stackId ? (
											<Link to={`/stacks/${r.stackId}`}>{r.stackName}</Link>
										) : r.stackName ? (
											<span className="text-secondary">{r.stackName}</span>
										) : (
											"—"
										)}
									</td>
									<td className="small">
										{r.containers.length
											? r.containers.map((c) => (
													<div key={c.name}>
														<span
															className={
																c.state === "running" ? "text-green" : "text-secondary"
															}
														>
															●
														</span>{" "}
														{c.name}
														<span className="text-secondary">
															{" "}
															→ {c.target}
															{c.rw ? "" : " (ro)"}
														</span>
													</div>
												))
											: "—"}
									</td>
									<td className="text-end">
										{r.orphan && (
											<HasPermission section={ADMIN} permission={MANAGE} hideError>
												<button
													type="button"
													className="btn btn-sm"
													title={intl.formatMessage({ id: "volumes.delete" })}
													onClick={() =>
														showDeleteConfirmModal({
															title: <T id="volumes.delete" />,
															onConfirm: async () => {
																await deleteOrphanVolume(r.name);
															},
															invalidations: [["volumes"]],
															children: (
																<T
																	id="volumes.delete-confirm"
																	data={{ name: r.name, size: formatBytes(r.size) }}
																/>
															),
														})
													}
												>
													<IconTrash size={14} />
												</button>
											</HasPermission>
										)}
									</td>
								</tr>
							))}
						</tbody>
						<tfoot>
							<tr>
								<td className="text-secondary small">
									<T id="volumes.shown" data={{ count: rows.length }} />
								</td>
								<td className="text-end text-nowrap fw-bold">{formatBytes(shownTotal)}</td>
								<td colSpan={3} className="text-secondary small text-end">
									{data.data?.measuring && <T id="volumes.measuring" />}
								</td>
							</tr>
						</tfoot>
					</table>
				</div>
			</div>
		</div>
	);
}
