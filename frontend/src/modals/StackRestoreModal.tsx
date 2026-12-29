import { IconAlertTriangle } from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import EasyModal, { type InnerModalProps } from "ez-modal-react";
import { type ReactNode, useEffect, useState } from "react";
import { Alert } from "react-bootstrap";
import Modal from "react-bootstrap/Modal";
import {
	getBackupTargetChoices,
	getRestorePreview,
	getRestoreSources,
	restoreStackAsNew,
	restoreStackInPlace,
} from "src/api/backend";
import { Button } from "src/components";
import { T } from "src/locale";

/** From a stack's saved run: replace the stack, or restore beside it. */
interface FromRun {
	stackId: number;
	stackName: string;
	targetId: number;
	runTime: string;
}

type Props = InnerModalProps<number> & { from?: FromRun };

/**
 * Restore a stack from a saved run. Opened from a stack's Backups card (replace
 * it, part of it, or make a copy) or from the Stacks page (pick a target and
 * any stack saved there — also how a stack comes over from another machine).
 * Resolves with the new stack's id when one was created, else 0.
 */
const showStackRestoreModal = (from?: FromRun) => EasyModal.show(StackRestoreModal, { from });

const suggestName = (name: string) => `${name}-restored`.slice(0, 60);

const partLabel = (part: string) => {
	if (part === "stack") return <T id="restore.part.stack" />;
	const [kind, ...rest] = part.split(":");
	return (
		<>
			<T id={`restore.part.${kind}`} /> <code>{rest.join(":")}</code>
		</>
	);
};

const StackRestoreModal = EasyModal.create(({ visible, remove, resolve, from }: Props) => {
	const queryClient = useQueryClient();
	const [mode, setMode] = useState<"replace" | "new">(from ? "replace" : "new");
	const [targetId, setTargetId] = useState(from?.targetId || 0);
	const [sourceStack, setSourceStack] = useState(from?.stackName || "");
	const [runTime, setRunTime] = useState(from?.runTime || "");
	const [name, setName] = useState(from ? suggestName(from.stackName) : "");
	const [exposures, setExposures] = useState(!from);
	const [cloudflare, setCloudflare] = useState(false);
	const [everything, setEverything] = useState(true);
	const [parts, setParts] = useState<string[]>([]);
	const [confirm, setConfirm] = useState("");
	const [busy, setBusy] = useState(false);
	const [progress, setProgress] = useState<string[]>([]);
	const [error, setError] = useState<ReactNode | null>(null);
	const [done, setDone] = useState<{ id?: number; warnings: string[] } | null>(null);

	const targets = useQuery({ queryKey: ["backup-target-choices"], queryFn: getBackupTargetChoices, enabled: !from });
	useEffect(() => {
		if (!targetId && targets.data?.length) setTargetId(targets.data[0].id);
	}, [targets.data, targetId]);

	const sources = useQuery({
		queryKey: ["restore-sources", targetId],
		queryFn: () => getRestoreSources(targetId),
		enabled: !from && !!targetId,
	});
	const preview = useQuery({
		queryKey: ["stack", from?.stackId, "restore-preview", from?.targetId, from?.runTime],
		queryFn: () => getRestorePreview(from?.stackId as number, from?.targetId as number, from?.runTime as string),
		enabled: !!from,
	});
	const restorable = (preview.data?.parts || []).filter((p) => p !== "manifest").sort();
	const domains = (preview.data?.manifest.exposures?.proxyHosts || []).flatMap((h) => h.domainNames);

	const close = () => {
		resolve(done?.id || 0);
		remove();
	};

	const start = async () => {
		setError(null);
		setProgress([]);
		setBusy(true);
		const onProgress = (line: string) => setProgress((p) => [...p, line]);
		try {
			if (mode === "replace" && from) {
				await restoreStackInPlace(
					from.stackId,
					from.targetId,
					from.runTime,
					everything ? null : parts,
					onProgress,
				);
				setDone({ warnings: [] });
			} else {
				const r = await restoreStackAsNew(
					{ targetId, sourceStack, runTime, name, exposures, cloudflare },
					onProgress,
				);
				setDone({ id: r?.id, warnings: r?.warnings || [] });
			}
			queryClient.invalidateQueries({ queryKey: ["stacks"] });
			queryClient.invalidateQueries({ queryKey: ["stack"] });
		} catch (e: any) {
			setError(e.message);
		}
		setBusy(false);
	};

	const ready =
		mode === "replace"
			? confirm === from?.stackName && (everything || parts.length > 0)
			: !!(targetId && sourceStack && runTime && /^[a-z0-9_-]+$/.test(name));

	return (
		<Modal show={visible} onHide={busy ? undefined : close} size="lg" backdrop={busy ? "static" : true}>
			<Modal.Header closeButton={!busy}>
				<Modal.Title>
					<T id="restore.title" />
				</Modal.Title>
			</Modal.Header>
			<Modal.Body>
				<Alert variant="danger" show={!!error} onClose={() => setError(null)} dismissible>
					{error}
				</Alert>

				{!done && from && (
					<>
						<p className="mb-2">
							<T id="restore.from-run" data={{ stack: from.stackName, time: from.runTime }} />
						</p>
						<div className="btn-group w-100 mb-3">
							<button
								type="button"
								className={`btn ${mode === "replace" ? "btn-primary" : "btn-outline-primary"}`}
								onClick={() => setMode("replace")}
								disabled={busy}
							>
								<T id="restore.mode.replace" />
							</button>
							<button
								type="button"
								className={`btn ${mode === "new" ? "btn-primary" : "btn-outline-primary"}`}
								onClick={() => setMode("new")}
								disabled={busy}
							>
								<T id="restore.mode.new" />
							</button>
						</div>
					</>
				)}

				{!done && !from && (
					<div className="row g-2 mb-3">
						<div className="col-md-4">
							<label className="form-label" htmlFor="restore-target">
								<T id="restore.target" />
							</label>
							<select
								id="restore-target"
								className="form-select"
								value={targetId}
								disabled={busy}
								onChange={(e) => {
									setTargetId(Number(e.target.value));
									setSourceStack("");
									setRunTime("");
								}}
							>
								{(targets.data || []).map((t) => (
									<option key={t.id} value={t.id}>
										{t.name}
									</option>
								))}
							</select>
						</div>
						<div className="col-md-4">
							<label className="form-label" htmlFor="restore-source">
								<T id="restore.source-stack" />
							</label>
							<select
								id="restore-source"
								className="form-select"
								value={sourceStack}
								disabled={busy || !sources.data?.length}
								onChange={(e) => {
									const s = sources.data?.find((x) => x.stack === e.target.value);
									setSourceStack(e.target.value);
									setRunTime(s?.runs[0]?.time || "");
									setName(e.target.value);
								}}
							>
								<option value="">—</option>
								{(sources.data || []).map((s) => (
									<option key={s.stack} value={s.stack}>
										{s.stack}
									</option>
								))}
							</select>
						</div>
						<div className="col-md-4">
							<label className="form-label" htmlFor="restore-run">
								<T id="restore.run" />
							</label>
							<select
								id="restore-run"
								className="form-select"
								value={runTime}
								disabled={busy || !sourceStack}
								onChange={(e) => setRunTime(e.target.value)}
							>
								{(sources.data?.find((s) => s.stack === sourceStack)?.runs || []).map((r) => (
									<option key={r.time} value={r.time}>
										{r.time} ({r.host})
									</option>
								))}
							</select>
						</div>
						{sources.isLoading && <span className="spinner-border spinner-border-sm" />}
						{sources.data && !sources.data.length && (
							<p className="text-secondary small mb-0">
								<T id="restore.no-sources" />
							</p>
						)}
						{sources.error ? (
							<p className="text-red small mb-0">{(sources.error as Error).message}</p>
						) : null}
					</div>
				)}

				{!done && mode === "replace" && from && (
					<>
						<Alert variant="warning">
							<IconAlertTriangle size={16} className="me-1" />
							<T id="restore.replace-warning" />
						</Alert>
						<label className="form-check">
							<input
								type="checkbox"
								className="form-check-input"
								checked={everything}
								disabled={busy}
								onChange={(e) => setEverything(e.target.checked)}
							/>
							<span className="form-check-label">
								<T id="restore.everything" />
							</span>
						</label>
						{!everything && (
							<div className="ms-4 mb-2">
								{preview.isLoading && <span className="spinner-border spinner-border-sm" />}
								{restorable.map((p) => (
									<label key={p} className="form-check">
										<input
											type="checkbox"
											className="form-check-input"
											checked={parts.includes(p)}
											disabled={busy}
											onChange={(e) =>
												setParts((cur) =>
													e.target.checked ? [...cur, p] : cur.filter((x) => x !== p),
												)
											}
										/>
										<span className="form-check-label">{partLabel(p)}</span>
									</label>
								))}
							</div>
						)}
						<label className="form-label mt-2" htmlFor="restore-confirm">
							<T id="restore.type-name" data={{ name: from.stackName }} />
						</label>
						<input
							id="restore-confirm"
							className="form-control"
							value={confirm}
							disabled={busy}
							autoComplete="off"
							onChange={(e) => setConfirm(e.target.value)}
						/>
					</>
				)}

				{!done && mode === "new" && (
					<>
						<label className="form-label" htmlFor="restore-name">
							<T id="restore.new-name" />
						</label>
						<input
							id="restore-name"
							className="form-control mb-1"
							value={name}
							disabled={busy}
							autoComplete="off"
							onChange={(e) => setName(e.target.value.toLowerCase())}
						/>
						<p className="text-secondary small">
							<T id="restore.new-hint" />
						</p>
						<label className="form-check">
							<input
								type="checkbox"
								className="form-check-input"
								checked={exposures}
								disabled={busy}
								onChange={(e) => setExposures(e.target.checked)}
							/>
							<span className="form-check-label">
								<T id="restore.exposures" />
								{domains.length ? (
									<span className="text-secondary"> ({domains.join(", ")})</span>
								) : null}
							</span>
							<span className="form-check-description">
								<T id="restore.exposures.help" />
							</span>
						</label>
						{exposures && (
							<label className="form-check ms-4">
								<input
									type="checkbox"
									className="form-check-input"
									checked={cloudflare}
									disabled={busy}
									onChange={(e) => setCloudflare(e.target.checked)}
								/>
								<span className="form-check-label">
									<T id="restore.cloudflare" />
								</span>
							</label>
						)}
					</>
				)}

				{progress.length > 0 && (
					<pre
						className="small bg-dark text-light p-2 mt-3 mb-0"
						style={{ maxHeight: 240, overflow: "auto" }}
					>
						{progress.join("\n")}
					</pre>
				)}

				{done && (
					<Alert variant="success" className="mt-3 mb-0">
						<T id={done.id ? "restore.done-new" : "restore.done"} />
						{done.warnings.length > 0 && (
							<ul className="mb-0 mt-2">
								{done.warnings.map((w) => (
									<li key={w}>{w}</li>
								))}
							</ul>
						)}
					</Alert>
				)}
			</Modal.Body>
			<Modal.Footer>
				{done ? (
					<Button actionType="primary" onClick={close}>
						<T id={done.id ? "restore.open-stack" : "action.close"} />
					</Button>
				) : (
					<>
						<Button onClick={close} disabled={busy}>
							<T id="cancel" />
						</Button>
						<Button
							actionType="primary"
							className={mode === "replace" ? "btn-danger" : undefined}
							disabled={!ready || busy}
							isLoading={busy}
							onClick={start}
						>
							<T id={mode === "replace" ? "restore.replace-action" : "restore.new-action"} />
						</Button>
					</>
				)}
			</Modal.Footer>
		</Modal>
	);
});

export { showStackRestoreModal };
