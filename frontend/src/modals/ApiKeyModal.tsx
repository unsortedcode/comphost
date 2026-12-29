import EasyModal, { type InnerModalProps } from "ez-modal-react";
import { type ReactNode, useState } from "react";
import { Alert } from "react-bootstrap";
import Modal from "react-bootstrap/Modal";
import { createApiKey } from "src/api/backend";
import { Button } from "src/components";
import { intl, T } from "src/locale";
import { Check } from "./FormDialog";
import { ShownOnceModal } from "./ShownOnceModal";
import { StackChoice } from "./StackChoice";

interface Props extends InnerModalProps<boolean> {}

/** Resolves true once a key was made. */
const showApiKeyModal = () => EasyModal.show(ApiKeyModal, {});

const EXPIRY = [30, 90, 365];

/** Make an API key: its level, its stacks and when it expires. The key is shown here once. */
const ApiKeyModal = EasyModal.create(({ visible, remove, resolve }: Props) => {
	const [name, setName] = useState("");
	const [level, setLevel] = useState<"read" | "operate">("read");
	const [stacks, setStacks] = useState<number[] | null>(null);
	const [webhooks, setWebhooks] = useState(false);
	const [expires, setExpires] = useState<number | null>(90);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<ReactNode | null>(null);
	const [key, setKey] = useState<string | null>(null);

	const close = () => {
		resolve(!!key);
		remove();
	};

	const create = async () => {
		setBusy(true);
		setError(null);
		try {
			const made = await createApiKey({
				name: name.trim(),
				level,
				webhooks,
				stacks,
				expiresDays: expires,
			});
			setKey(made.key);
		} catch (e: any) {
			setError(e.message);
		}
		setBusy(false);
	};

	if (key) {
		return (
			<ShownOnceModal
				visible={visible}
				title="api-keys.created"
				label="api-keys.key"
				value={key}
				intro={<T id="api-keys.copy-now" />}
				usage={<T id="api-keys.how-to-use" />}
				onClose={close}
			/>
		);
	}

	return (
		<Modal show={visible} onHide={close}>
			<Modal.Header closeButton>
				<Modal.Title>
					<T id="api-keys.add" />
				</Modal.Title>
			</Modal.Header>
			<Modal.Body>
				<Alert variant="danger" show={!!error} onClose={() => setError(null)} dismissible>
					{error}
				</Alert>
				<div className="mb-3">
					<label className="form-label" htmlFor="api-key-name">
						<T id="api-keys.name" />
					</label>
					<input
						id="api-key-name"
						className="form-control"
						maxLength={100}
						value={name}
						disabled={busy}
						placeholder={intl.formatMessage({ id: "api-keys.name-placeholder" })}
						onChange={(e) => setName(e.target.value)}
					/>
				</div>
				<div className="mb-3">
					<div className="form-label">
						<T id="api-keys.level" />
					</div>
					{(["read", "operate"] as const).map((l) => (
						<label key={l} className="form-check">
							<input
								type="radio"
								name="api-key-level"
								className="form-check-input"
								checked={level === l}
								disabled={busy}
								onChange={() => setLevel(l)}
							/>
							<span className="form-check-label">
								<T id={`api-keys.level.${l}`} />
								<small className="d-block text-secondary">
									<T id={`api-keys.level.${l}.help`} />
								</small>
							</span>
						</label>
					))}
				</div>
				<div className="mb-3">
					<div className="form-label">
						<T id="api-keys.stacks" />
					</div>
					<StackChoice name="api-key-stacks" value={stacks} disabled={busy} onChange={setStacks} />
				</div>
				<div className="mb-3">
					<div className="form-label">
						<T id="settings.webhooks" />
					</div>
					<Check
						label="api-keys.webhooks"
						hint="api-keys.webhooks.help"
						checked={webhooks}
						disabled={busy}
						onChange={setWebhooks}
					/>
				</div>
				<div className="mb-1">
					<label className="form-label" htmlFor="api-key-expires">
						<T id="api-keys.expires" />
					</label>
					<select
						id="api-key-expires"
						className="form-select w-auto"
						value={expires ?? ""}
						disabled={busy}
						onChange={(e) => setExpires(e.target.value ? Number(e.target.value) : null)}
					>
						{EXPIRY.map((d) => (
							<option key={d} value={d}>
								{intl.formatMessage({ id: "api-keys.expires.days" }, { days: d })}
							</option>
						))}
						<option value="">{intl.formatMessage({ id: "api-keys.expires.never" })}</option>
					</select>
				</div>
			</Modal.Body>
			<Modal.Footer>
				<Button onClick={close} disabled={busy}>
					<T id="cancel" />
				</Button>
				<Button
					actionType="primary"
					className="ms-auto"
					onClick={create}
					isLoading={busy}
					disabled={busy || !name.trim() || stacks?.length === 0}
				>
					<T id="api-keys.create" />
				</Button>
			</Modal.Footer>
		</Modal>
	);
});

export { showApiKeyModal };
