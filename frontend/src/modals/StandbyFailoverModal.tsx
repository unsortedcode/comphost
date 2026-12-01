import { IconAlertTriangle } from "@tabler/icons-react";
import { useQueryClient } from "@tanstack/react-query";
import EasyModal, { type InnerModalProps } from "ez-modal-react";
import { type ReactNode, useState } from "react";
import { Alert } from "react-bootstrap";
import Modal from "react-bootstrap/Modal";
import { failoverStandby, type StandbyCopy } from "src/api/backend";
import { Button } from "src/components";
import { T } from "src/locale";

type Props = InnerModalProps & { copy: StandbyCopy };

/**
 * Start a standby copy on this server: the latest run another server sent is
 * restored as a stack here and started, and that server is told to stop its
 * own. Confirmed by typing the stack's name.
 */
const showStandbyFailoverModal = (copy: StandbyCopy) => EasyModal.show(StandbyFailoverModal, { copy });

const StandbyFailoverModal = EasyModal.create(({ visible, remove, resolve, copy }: Props) => {
	const queryClient = useQueryClient();
	const [name, setName] = useState(copy.name);
	const [confirm, setConfirm] = useState("");
	const [busy, setBusy] = useState(false);
	const [progress, setProgress] = useState<string[]>([]);
	const [error, setError] = useState<ReactNode | null>(null);
	const [done, setDone] = useState(false);

	const close = () => {
		resolve();
		remove();
	};

	const start = async () => {
		setError(null);
		setProgress([]);
		setBusy(true);
		try {
			await failoverStandby(copy.id, name, (line) => setProgress((p) => [...p, line]));
			setDone(true);
			queryClient.invalidateQueries({ queryKey: ["fleet"] });
			queryClient.invalidateQueries({ queryKey: ["stacks"] });
		} catch (e: any) {
			setError(e.message);
		}
		setBusy(false);
	};

	return (
		<Modal show={visible} onHide={busy ? undefined : close} size="lg" backdrop={busy ? "static" : true}>
			<Modal.Header closeButton={!busy}>
				<Modal.Title>
					<T id="standby.failover.title" data={{ stack: copy.sourceStack }} />
				</Modal.Title>
			</Modal.Header>
			<Modal.Body>
				<Alert variant="danger" show={!!error} onClose={() => setError(null)} dismissible>
					{error}
				</Alert>
				{!done && (
					<>
						<Alert variant="warning">
							<IconAlertTriangle size={16} className="me-1" />
							<T
								id="standby.failover.warning"
								data={{ peer: copy.peerName ?? "", run: copy.lastRunTime, stack: copy.sourceStack }}
							/>
						</Alert>
						<label className="form-label" htmlFor="failover-name">
							<T id="standby.failover.name" />
						</label>
						<input
							id="failover-name"
							className="form-control mb-3"
							value={name}
							disabled={busy}
							onChange={(e) => setName(e.target.value.toLowerCase())}
						/>
						<label className="form-label" htmlFor="failover-confirm">
							<T id="restore.type-name" data={{ name: copy.sourceStack }} />
						</label>
						<input
							id="failover-confirm"
							className="form-control"
							value={confirm}
							disabled={busy}
							autoComplete="off"
							onChange={(e) => setConfirm(e.target.value)}
						/>
					</>
				)}
				{progress.length > 0 && (
					<pre
						className="small bg-dark text-light p-2 mt-3 mb-0"
						style={{ maxHeight: 260, overflow: "auto" }}
					>
						{progress.join("\n")}
					</pre>
				)}
				{done && (
					<Alert variant="success" className="mt-3 mb-0">
						<T id="standby.failover.done" data={{ name }} />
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
						<Button
							actionType="primary"
							className="btn-danger"
							disabled={busy || confirm !== copy.sourceStack || !/^[a-z0-9_-]+$/.test(name)}
							isLoading={busy}
							onClick={start}
						>
							<T id="standby.failover.action" />
						</Button>
					</>
				)}
			</Modal.Footer>
		</Modal>
	);
});

export { showStandbyFailoverModal };
