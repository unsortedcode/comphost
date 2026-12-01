import { useQuery } from "@tanstack/react-query";
import EasyModal, { type InnerModalProps } from "ez-modal-react";
import { type ReactNode, useState } from "react";
import { Alert } from "react-bootstrap";
import Modal from "react-bootstrap/Modal";
import { getTransferCategories, type Peer, setPeerSync, syncPeerNow } from "src/api/backend";
import { Button } from "src/components";
import { T } from "src/locale";

type Props = InnerModalProps & { peer: Peer };

/**
 * Keep a paired server's settings in sync from this one: choose what this
 * server is the master of. The other server follows, can't change those
 * settings itself, and keeps everything else of its own.
 */
const showPeerSyncModal = (peer: Peer) => EasyModal.show(PeerSyncModal, { peer });

const PeerSyncModal = EasyModal.create(({ visible, remove, resolve, peer }: Props) => {
	const categories = useQuery({ queryKey: ["transfer-categories"], queryFn: getTransferCategories });
	const [chosen, setChosen] = useState<string[]>(peer.role === "master" ? peer.syncCategories : []);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<ReactNode | null>(null);
	const [result, setResult] = useState<ReactNode | null>(null);

	const close = () => {
		resolve();
		remove();
	};

	const act = async (fn: () => Promise<{ ok: boolean; changed?: number; error?: string; failed?: string[] }>) => {
		setError(null);
		setResult(null);
		setBusy(true);
		try {
			const r = await fn();
			if (r.ok === false) setError(r.error || (r.failed || []).join("; "));
			else
				setResult(
					r.changed !== undefined ? (
						<T id="sync.done" data={{ changed: r.changed }} />
					) : (
						<T id="sync.stopped" data={{ name: peer.name }} />
					),
				);
		} catch (e: any) {
			setError(e.message);
		}
		setBusy(false);
	};

	return (
		<Modal show={visible} onHide={busy ? undefined : close} size="lg">
			<Modal.Header closeButton={!busy}>
				<Modal.Title>
					<T id="sync.title" data={{ name: peer.name }} />
				</Modal.Title>
			</Modal.Header>
			<Modal.Body>
				<Alert variant="danger" show={!!error} onClose={() => setError(null)} dismissible>
					{error}
				</Alert>
				<Alert variant="success" show={!!result} onClose={() => setResult(null)} dismissible>
					{result}
				</Alert>
				<p className="text-secondary">
					<T id="sync.help" data={{ name: peer.name }} />
				</p>
				{(categories.data || []).map((c) => (
					<label key={c.key} className="form-check">
						<input
							type="checkbox"
							className="form-check-input"
							disabled={busy}
							checked={chosen.includes(c.key)}
							onChange={(e) =>
								setChosen((cur) =>
									e.target.checked ? [...cur, c.key] : cur.filter((k) => k !== c.key),
								)
							}
						/>
						<span className="form-check-label">
							<strong>
								<T id={`peers.category.${c.key}`} />
							</strong>
							<span className="d-block small text-secondary">{c.help}</span>
						</span>
					</label>
				))}
				{chosen.includes("users") && (
					<Alert variant="warning" className="mt-2 mb-0 py-2 small">
						<T id="sync.users-note" data={{ name: peer.name }} />
					</Alert>
				)}
			</Modal.Body>
			<Modal.Footer>
				{peer.role === "master" && (
					<>
						<Button disabled={busy} onClick={() => act(() => setPeerSync(peer.id, "independent"))}>
							<T id="sync.stop" />
						</Button>
						<Button disabled={busy} onClick={() => act(() => syncPeerNow(peer.id))}>
							<T id="sync.now" />
						</Button>
					</>
				)}
				<Button disabled={busy} onClick={close}>
					<T id="action.close" />
				</Button>
				<Button
					actionType="primary"
					disabled={busy || !chosen.length}
					isLoading={busy}
					onClick={() => act(() => setPeerSync(peer.id, "master", chosen))}
				>
					<T id={peer.role === "master" ? "sync.save" : "sync.start"} />
				</Button>
			</Modal.Footer>
		</Modal>
	);
});

export { showPeerSyncModal };
