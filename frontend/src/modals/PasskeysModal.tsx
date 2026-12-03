import { IconFingerprint, IconTrash } from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import EasyModal, { type InnerModalProps } from "ez-modal-react";
import { type ReactNode, useState } from "react";
import { Alert } from "react-bootstrap";
import Modal from "react-bootstrap/Modal";
import { addPasskey, getPasskeys, removePasskey } from "src/api/backend";
import { Button } from "src/components";
import { useLocaleState } from "src/context";
import { formatDateTime, intl, T } from "src/locale";

const showPasskeysModal = () => {
	EasyModal.show(PasskeysModal, {});
};

/** The signed-in user's passkeys: list, add one on this domain, remove one. */
const PasskeysModal = EasyModal.create(({ visible, remove }: InnerModalProps) => {
	const { locale } = useLocaleState();
	const queryClient = useQueryClient();
	const passkeys = useQuery({ queryKey: ["passkeys", "me"], queryFn: () => getPasskeys("me") });
	const [name, setName] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<ReactNode | null>(null);
	const domain = window.location.hostname;

	const run = async (fn: () => Promise<unknown>) => {
		setBusy(true);
		setError(null);
		try {
			await fn();
			queryClient.invalidateQueries({ queryKey: ["passkeys"] });
			queryClient.invalidateQueries({ queryKey: ["mfa"] });
		} catch (e: any) {
			setError(e?.name === "NotAllowedError" ? intl.formatMessage({ id: "passkeys.cancelled" }) : e.message);
		}
		setBusy(false);
	};

	return (
		<Modal show={visible} onHide={remove}>
			<Modal.Header closeButton>
				<Modal.Title>
					<IconFingerprint size={20} className="me-1" />
					<T id="passkeys.title" />
				</Modal.Title>
			</Modal.Header>
			<Modal.Body>
				<Alert variant="danger" show={!!error} onClose={() => setError(null)} dismissible>
					{error}
				</Alert>
				<p className="text-secondary small">
					<T id="passkeys.help" data={{ domain }} />
				</p>
				{passkeys.data?.length ? (
					<table className="table table-sm small">
						<tbody>
							{passkeys.data.map((p) => (
								<tr key={p.id}>
									<td>
										<div>{p.name}</div>
										<div className="text-secondary">
											{p.rpId}
											{" · "}
											{p.lastUsedOn ? (
												<T
													id="passkeys.used"
													data={{ at: formatDateTime(p.lastUsedOn, locale) }}
												/>
											) : (
												<T id="passkeys.never-used" />
											)}
										</div>
									</td>
									<td className="text-end">
										<Button
											size="sm"
											disabled={busy}
											onClick={() => run(() => removePasskey("me", p.id))}
										>
											<IconTrash size={14} />
										</Button>
									</td>
								</tr>
							))}
						</tbody>
					</table>
				) : (
					<p className="small text-secondary">
						<T id="passkeys.none" />
					</p>
				)}
				<div className="d-flex gap-2">
					<input
						className="form-control form-control-sm"
						maxLength={100}
						value={name}
						placeholder={intl.formatMessage({ id: "passkeys.name-placeholder" })}
						disabled={busy}
						onChange={(e) => setName(e.target.value)}
					/>
					<Button
						size="sm"
						actionType="primary"
						className="text-nowrap"
						isLoading={busy}
						onClick={() =>
							run(async () => {
								await addPasskey(name);
								setName("");
							})
						}
					>
						<T id="passkeys.add" />
					</Button>
				</div>
			</Modal.Body>
		</Modal>
	);
});

export { showPasskeysModal };
