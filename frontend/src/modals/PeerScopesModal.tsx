import { IconCheck } from "@tabler/icons-react";
import EasyModal, { type InnerModalProps } from "ez-modal-react";
import { Fragment, type ReactNode, useState } from "react";
import { Alert } from "react-bootstrap";
import Modal from "react-bootstrap/Modal";
import { type Peer, type PeerScope, setPeerScopes } from "src/api/backend";
import { Button } from "src/components";
import { T } from "src/locale";
import { AreaName, SCOPE_AREAS, ScopeText } from "src/pages/Settings/PeerScopes";

interface ShowProps {
	/** this server's name */
	self: string;
	peer: Peer;
}

/** Resolves once saved, with whether the other server was told; null when cancelled. */
interface Props extends InnerModalProps<{ told: boolean } | null>, ShowProps {}

const showPeerScopesModal = (props: ShowProps) => EasyModal.show(PeerScopesModal, props);

/**
 * Both directions of one pairing side by side: what the paired server may do
 * here (ticked here) and what this server may do there (its admin's choice,
 * shown as it last said).
 */
const PeerScopesModal = EasyModal.create(({ self, peer, visible, remove, resolve }: Props) => {
	const [scopes, setScopes] = useState<PeerScope[]>(peer.scopes);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<ReactNode | null>(null);
	const changed = scopes.length !== peer.scopes.length || scopes.some((s) => !peer.scopes.includes(s));

	const close = () => {
		resolve(null);
		remove();
	};

	const save = async () => {
		setBusy(true);
		setError(null);
		try {
			const r = await setPeerScopes(peer.id, scopes);
			resolve({ told: r.told });
			remove();
		} catch (e: any) {
			setError(e.message);
			setBusy(false);
		}
	};

	const toggle = (s: PeerScope, on: boolean) => setScopes((was) => (on ? [...was, s] : was.filter((x) => x !== s)));

	return (
		<Modal show={visible} onHide={close} size="lg">
			<Modal.Header closeButton>
				<Modal.Title>
					<T id="peers.permissions.title" data={{ self, name: peer.name }} />
				</Modal.Title>
			</Modal.Header>
			<Modal.Body>
				<Alert variant="danger" show={!!error} onClose={() => setError(null)} dismissible>
					{error}
				</Alert>
				<p className="text-secondary small">
					<T id="peers.permissions.help" data={{ self, name: peer.name }} />
				</p>
				<table className="table table-sm table-vcenter mb-0">
					<colgroup>
						<col />
						<col style={{ width: "9rem" }} />
						<col style={{ width: "9rem" }} />
					</colgroup>
					<thead>
						<tr>
							<th />
							<th className="text-center" style={{ textTransform: "none" }}>
								<div>
									<strong>{peer.name}</strong> → {self}
								</div>
								<div className="fw-normal">
									<T id="peers.decides.you" />
								</div>
							</th>
							<th className="text-center" style={{ textTransform: "none" }}>
								<div>
									<strong>{self}</strong> → {peer.name}
								</div>
								<div className="fw-normal">
									<T id="peers.decides.them" data={{ name: peer.name }} />
								</div>
							</th>
						</tr>
					</thead>
					<tbody>
						{SCOPE_AREAS.map((area) => (
							<Fragment key={area.key}>
								<tr>
									<td colSpan={3} className="small text-secondary pt-3">
										<AreaName area={area} />
									</td>
								</tr>
								{area.scopes.map((s) => {
									const id = `peer-scope-${s}`;
									return (
										<tr key={s}>
											<td className="small">
												<label htmlFor={id} className="mb-0">
													<ScopeText scope={s} />
												</label>
											</td>
											<td className="text-center">
												<input
													id={id}
													type="checkbox"
													className="form-check-input m-0"
													checked={scopes.includes(s)}
													disabled={busy}
													onChange={(e) => toggle(s, e.target.checked)}
												/>
											</td>
											<td className="text-center">
												{peer.granted === null ? (
													<span className="text-secondary">?</span>
												) : peer.granted.includes(s) ? (
													<>
														<IconCheck size={18} className="text-green" aria-hidden />
														<span className="visually-hidden">
															<T id="peers.allowed" />
														</span>
													</>
												) : (
													<>
														<span className="text-secondary" aria-hidden>
															—
														</span>
														<span className="visually-hidden">
															<T id="peers.not-allowed" />
														</span>
													</>
												)}
											</td>
										</tr>
									);
								})}
							</Fragment>
						))}
					</tbody>
				</table>
				{peer.granted === null && (
					<p className="small text-secondary mt-2 mb-0">
						<T id="peers.unknown" data={{ name: peer.name }} />
					</p>
				)}
			</Modal.Body>
			<Modal.Footer>
				<Button onClick={close} disabled={busy}>
					<T id="cancel" />
				</Button>
				<Button actionType="primary" onClick={save} isLoading={busy} disabled={busy || !changed}>
					<T id="save" />
				</Button>
			</Modal.Footer>
		</Modal>
	);
});

export { showPeerScopesModal };
