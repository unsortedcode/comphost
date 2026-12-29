import { IconAlertTriangle } from "@tabler/icons-react";
import { useQueryClient } from "@tanstack/react-query";
import EasyModal, { type InnerModalProps } from "ez-modal-react";
import { type ReactNode, useEffect, useState } from "react";
import { Alert } from "react-bootstrap";
import Modal from "react-bootstrap/Modal";
import { checkStackMove, type MoveTarget, moveStack } from "src/api/backend";
import { Button } from "src/components";
import { T } from "src/locale";

type Props = InnerModalProps & { stackId: number; stackName: string; targets: MoveTarget[] };

/**
 * Move or copy a stack, with its data, to a paired instance. A move stops the
 * stack here once the other side has a final copy; it stays here, stopped and
 * marked as moved, until deleted.
 */
const showMoveStackModal = (stackId: number, stackName: string, targets: MoveTarget[]) =>
	EasyModal.show(MoveStackModal, { stackId, stackName, targets });

const MoveStackModal = EasyModal.create(({ visible, remove, resolve, stackId, stackName, targets }: Props) => {
	const queryClient = useQueryClient();
	const [peerId, setPeerId] = useState(targets[0]?.id || 0);
	const [mode, setMode] = useState<"move" | "copy">("move");
	const [name, setName] = useState(stackName);
	const [exposures, setExposures] = useState(true);
	const [cloudflare, setCloudflare] = useState(false);
	const [warmup, setWarmup] = useState(true);
	const [check, setCheck] = useState<{ problems: string[]; warnings: string[] } | null>(null);
	const [checking, setChecking] = useState(false);
	const [busy, setBusy] = useState(false);
	const [progress, setProgress] = useState<string[]>([]);
	const [error, setError] = useState<ReactNode | null>(null);
	const [done, setDone] = useState<{ url: string } | null>(null);

	// Copies usually live beside the original, under another name, unpublished.
	useEffect(() => {
		setExposures(mode === "move");
		setName((n) => (mode === "copy" && n === stackName ? `${stackName}-copy` : n));
	}, [mode, stackName]);

	useEffect(() => {
		setCheck(null);
		if (!peerId || !/^[a-z0-9_-]+$/.test(name)) return;
		const t = setTimeout(() => {
			setChecking(true);
			checkStackMove(stackId, peerId, name)
				.then(setCheck)
				.catch((e) => setCheck({ problems: [e.message], warnings: [] }))
				.finally(() => setChecking(false));
		}, 400);
		return () => clearTimeout(t);
	}, [stackId, peerId, name]);

	const close = () => {
		resolve();
		remove();
	};

	const start = async () => {
		setError(null);
		setProgress([]);
		setBusy(true);
		try {
			const r = await moveStack(stackId, { peerId, mode, name, exposures, cloudflare, warmup }, (line) =>
				setProgress((p) => [...p, line]),
			);
			setDone({ url: r?.url });
			queryClient.invalidateQueries({ queryKey: ["stacks"] });
			queryClient.invalidateQueries({ queryKey: ["stack", stackId] });
		} catch (e: any) {
			setError(e.message);
		}
		setBusy(false);
	};

	const peer = targets.find((t) => t.id === peerId);
	const ready = !!peer && /^[a-z0-9_-]+$/.test(name) && !!check && !check.problems.length;

	return (
		<Modal show={visible} onHide={busy ? undefined : close} size="lg" backdrop={busy ? "static" : true}>
			<Modal.Header closeButton={!busy}>
				<Modal.Title>
					<T id="move.title" data={{ name: stackName }} />
				</Modal.Title>
			</Modal.Header>
			<Modal.Body>
				<Alert variant="danger" show={!!error} onClose={() => setError(null)} dismissible>
					{error}
				</Alert>
				{!done && (
					<>
						<div className="btn-group w-100 mb-3">
							{(["move", "copy"] as const).map((m) => (
								<button
									key={m}
									type="button"
									disabled={busy}
									className={`btn ${mode === m ? "btn-primary" : "btn-outline-primary"}`}
									onClick={() => setMode(m)}
								>
									<T id={`move.mode.${m}`} />
								</button>
							))}
						</div>
						<p className="small text-secondary">
							<T id={`move.mode.${mode}-help`} />
						</p>
						<div className="row g-2 mb-2">
							<div className="col-md-6">
								<label className="form-label" htmlFor="move-peer">
									<T id="move.to" />
								</label>
								<select
									id="move-peer"
									className="form-select"
									value={peerId}
									disabled={busy}
									onChange={(e) => setPeerId(Number(e.target.value))}
								>
									{targets.map((t) => (
										<option key={t.id} value={t.id}>
											{t.name} ({t.url})
										</option>
									))}
								</select>
							</div>
							<div className="col-md-6">
								<label className="form-label" htmlFor="move-name">
									<T id="move.name" />
								</label>
								<input
									id="move-name"
									className="form-control"
									value={name}
									disabled={busy}
									autoComplete="off"
									onChange={(e) => setName(e.target.value.toLowerCase())}
								/>
							</div>
						</div>
						{mode === "move" && (
							<label className="form-check">
								<input
									type="checkbox"
									className="form-check-input"
									checked={warmup}
									disabled={busy}
									onChange={(e) => setWarmup(e.target.checked)}
								/>
								<span className="form-check-label">
									<T id="move.warmup" />
								</span>
								<span className="form-check-description">
									<T id="move.warmup.help" />
								</span>
							</label>
						)}
						<label className="form-check">
							<input
								type="checkbox"
								className="form-check-input"
								checked={exposures}
								disabled={busy}
								onChange={(e) => setExposures(e.target.checked)}
							/>
							<span className="form-check-label">
								<T id="move.exposures" />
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
									<T id="move.cloudflare" />
								</span>
								<span className="form-check-description">
									<T id="move.cloudflare.help" />
								</span>
							</label>
						)}
						<div className="mt-2 small">
							{checking && <span className="spinner-border spinner-border-sm me-2" />}
							{check?.problems.map((p) => (
								<div key={p} className="text-red">
									<IconAlertTriangle size={14} className="me-1" />
									{p}
								</div>
							))}
							{check?.warnings.map((w) => (
								<div key={w} className="text-warning">
									{w}
								</div>
							))}
							{check && !check.problems.length && !check.warnings.length && (
								<span className="text-green">
									<T id="move.fits" data={{ name: peer?.name }} />
								</span>
							)}
						</div>
					</>
				)}
				{progress.length > 0 && (
					<pre
						className="small bg-dark text-light p-2 mt-3 mb-0"
						style={{ maxHeight: 280, overflow: "auto" }}
					>
						{progress.join("\n")}
					</pre>
				)}
				{done && (
					<Alert variant="success" className="mt-3 mb-0">
						<T id={mode === "move" ? "move.done-move" : "move.done-copy"} data={{ name: peer?.name }} />{" "}
						{done.url && (
							<a href={done.url} target="_blank" rel="noreferrer">
								{done.url}
							</a>
						)}
					</Alert>
				)}
			</Modal.Body>
			<Modal.Footer>
				{done ? (
					<Button actionType="primary" onClick={close}>
						<T id="action.close" />
					</Button>
				) : (
					<>
						<Button disabled={busy} onClick={close}>
							<T id="cancel" />
						</Button>
						<Button actionType="primary" disabled={!ready || busy} isLoading={busy} onClick={start}>
							<T id={`move.action.${mode}`} />
						</Button>
					</>
				)}
			</Modal.Footer>
		</Modal>
	);
});

export { showMoveStackModal };
