import { IconCheck, IconCopy } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import EasyModal, { type InnerModalProps } from "ez-modal-react";
import { type ReactNode, useState } from "react";
import { Alert } from "react-bootstrap";
import Modal from "react-bootstrap/Modal";
import { createApiKey, getStacks } from "src/api/backend";
import { Button } from "src/components";
import { intl, T } from "src/locale";

interface Props extends InnerModalProps<boolean> {}

/** Resolves true once a key was made. */
const showApiKeyModal = () => EasyModal.show(ApiKeyModal, {});

const EXPIRY = [30, 90, 365];

/** Make an API key: its level, its stacks and when it expires. The key is shown here once. */
const ApiKeyModal = EasyModal.create(({ visible, remove, resolve }: Props) => {
	const stacks = useQuery({ queryKey: ["stacks", "api-key"], queryFn: () => getStacks() });
	const [name, setName] = useState("");
	const [level, setLevel] = useState<"read" | "operate">("read");
	const [allStacks, setAllStacks] = useState(true);
	const [chosen, setChosen] = useState<number[]>([]);
	const [expires, setExpires] = useState<number | null>(90);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<ReactNode | null>(null);
	const [key, setKey] = useState<string | null>(null);
	const [copied, setCopied] = useState(false);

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
				stacks: allStacks ? null : chosen,
				expiresDays: expires,
			});
			setKey(made.key);
		} catch (e: any) {
			setError(e.message);
		}
		setBusy(false);
	};

	const copy = async () => {
		if (!key) return;
		try {
			await navigator.clipboard.writeText(key);
			setCopied(true);
		} catch {
			setCopied(false);
		}
	};

	const toggle = (id: number) => setChosen((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));

	if (key) {
		return (
			<Modal show={visible} onHide={close} backdrop="static">
				<Modal.Header closeButton>
					<Modal.Title>
						<T id="api-keys.created" />
					</Modal.Title>
				</Modal.Header>
				<Modal.Body>
					<p>
						<T id="api-keys.copy-now" />
					</p>
					<div className="input-group">
						<input
							className="form-control font-monospace"
							readOnly
							value={key}
							aria-label={intl.formatMessage({ id: "api-keys.key" })}
							onFocus={(e) => e.target.select()}
						/>
						<button type="button" className="btn" onClick={copy}>
							{copied ? (
								<IconCheck size={16} className="me-1" />
							) : (
								<IconCopy size={16} className="me-1" />
							)}
							<T id={copied ? "api-keys.copied" : "api-keys.copy"} />
						</button>
					</div>
					<p className="small text-secondary mt-3 mb-0">
						<T id="api-keys.how-to-use" />
					</p>
				</Modal.Body>
				<Modal.Footer>
					<Button actionType="primary" className="ms-auto" onClick={close}>
						<T id="api-keys.done" />
					</Button>
				</Modal.Footer>
			</Modal>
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
					<label className="form-check">
						<input
							type="radio"
							name="api-key-stacks"
							className="form-check-input"
							checked={allStacks}
							disabled={busy}
							onChange={() => setAllStacks(true)}
						/>
						<span className="form-check-label">
							<T id="api-keys.stacks.all" />
						</span>
					</label>
					<label className="form-check">
						<input
							type="radio"
							name="api-key-stacks"
							className="form-check-input"
							checked={!allStacks}
							disabled={busy}
							onChange={() => setAllStacks(false)}
						/>
						<span className="form-check-label">
							<T id="api-keys.stacks.chosen" />
						</span>
					</label>
					{!allStacks && (
						<div className="border rounded p-2 ms-4 overflow-auto" style={{ maxHeight: "12rem" }}>
							{(stacks.data || []).map((s) => (
								<label key={s.id} className="form-check mb-1">
									<input
										type="checkbox"
										className="form-check-input"
										checked={chosen.includes(s.id)}
										disabled={busy}
										onChange={() => toggle(s.id)}
									/>
									<span className="form-check-label">{s.name}</span>
								</label>
							))}
							{stacks.isSuccess && !stacks.data?.length && (
								<span className="text-secondary small">
									<T id="api-keys.stacks.none" />
								</span>
							)}
						</div>
					)}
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
					disabled={busy || !name.trim() || (!allStacks && !chosen.length)}
				>
					<T id="api-keys.create" />
				</Button>
			</Modal.Footer>
		</Modal>
	);
});

export { showApiKeyModal };
