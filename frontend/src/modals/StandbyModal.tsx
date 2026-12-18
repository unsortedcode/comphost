import EasyModal, { type InnerModalProps } from "ez-modal-react";
import { type ReactNode, useState } from "react";
import { Alert } from "react-bootstrap";
import Modal from "react-bootstrap/Modal";
import { type MoveTarget, type StackStandby, saveStackStandby } from "src/api/backend";
import { Button } from "src/components";
import { T } from "src/locale";

interface ShowProps {
	stackId: number;
	stackName: string;
	peers: MoveTarget[];
	/** The standby to edit; none adds one. */
	standby?: StackStandby | null;
}

interface Props extends InnerModalProps<boolean>, ShowProps {}

/** Resolves true once saved. */
const showStandbyModal = (props: ShowProps) => EasyModal.show(StandbyModal, props);

/** Add or edit a stack's warm standby on a paired server. */
const StandbyModal = EasyModal.create(({ stackId, stackName, peers, standby, visible, remove, resolve }: Props) => {
	const [peerId, setPeerId] = useState(standby?.peerId || peers[0]?.id || 0);
	const [interval, setIntervalMinutes] = useState(standby?.intervalMinutes || 15);
	const [enabled, setEnabled] = useState(standby ? !!standby.enabled : true);
	const [exposures, setExposures] = useState(standby ? !!standby.exposures : true);
	const [cloudflare, setCloudflare] = useState(standby ? !!standby.cloudflare : false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<ReactNode | null>(null);

	const close = () => {
		resolve(false);
		remove();
	};

	const save = async () => {
		setBusy(true);
		setError(null);
		try {
			await saveStackStandby(stackId, { peerId, intervalMinutes: interval, enabled, exposures, cloudflare });
			resolve(true);
			remove();
		} catch (e: any) {
			setError(e.message);
			setBusy(false);
		}
	};

	const checks: [string, boolean, (v: boolean) => void][] = [
		["standby.enabled", enabled, setEnabled],
		["standby.exposures", exposures, setExposures],
		["standby.cloudflare", cloudflare, setCloudflare],
	];

	return (
		<Modal show={visible} onHide={close}>
			<Modal.Header closeButton>
				<Modal.Title>
					<T id={standby ? "standby.edit" : "standby.add"} />
					{` — ${stackName}`}
				</Modal.Title>
			</Modal.Header>
			<Modal.Body>
				<Alert variant="danger" show={!!error} onClose={() => setError(null)} dismissible>
					{error}
				</Alert>
				<p className="text-secondary small">
					<T id="standby.help" />
				</p>
				<div className="mb-3">
					<label className="form-label" htmlFor="standby-peer">
						<T id="standby.on" />
					</label>
					{/* The other server keeps the copy: moving it means removing this one and adding a new one. */}
					<select
						id="standby-peer"
						className="form-select"
						value={peerId}
						disabled={busy || !!standby}
						onChange={(e) => setPeerId(Number(e.target.value))}
					>
						{peers.map((p) => (
							<option key={p.id} value={p.id}>
								{p.name}
							</option>
						))}
					</select>
					{standby && (
						<small className="form-hint">
							<T id="standby.server-fixed" />
						</small>
					)}
				</div>
				<div className="mb-3">
					<label className="form-label" htmlFor="standby-interval">
						<T id="standby.every" />
					</label>
					<div className="input-group w-auto">
						<input
							id="standby-interval"
							type="number"
							min={1}
							max={1440}
							className="form-control"
							value={interval}
							disabled={busy}
							onChange={(e) => setIntervalMinutes(Number(e.target.value) || 15)}
						/>
						<span className="input-group-text">
							<T id="standby.minutes" />
						</span>
					</div>
				</div>
				{checks.map(([label, value, set]) => (
					<label key={label} className="form-check">
						<input
							type="checkbox"
							className="form-check-input"
							checked={value}
							disabled={busy}
							onChange={(e) => set(e.target.checked)}
						/>
						<span className="form-check-label">
							<T id={label} />
						</span>
					</label>
				))}
				<p className="small text-secondary mt-2 mb-0">
					<T id="standby.loss" data={{ minutes: interval }} />
				</p>
			</Modal.Body>
			<Modal.Footer>
				<Button onClick={close} disabled={busy}>
					<T id="cancel" />
				</Button>
				<Button
					actionType="primary"
					className="ms-auto"
					onClick={save}
					isLoading={busy}
					disabled={busy || !peerId}
				>
					<T id="save" />
				</Button>
			</Modal.Footer>
		</Modal>
	);
});

export { showStandbyModal };
