import { type FormEvent, type ReactNode, useState } from "react";
import { Alert } from "react-bootstrap";
import Modal from "react-bootstrap/Modal";
import { Button } from "src/components";
import { T } from "src/locale";

/** What a dialog's Save needs: runs it once at a time and keeps what went wrong. */
export const useSaving = () => {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<ReactNode | null>(null);
	const run = async (fn: () => Promise<void>) => {
		setBusy(true);
		setError(null);
		try {
			await fn();
		} catch (e: any) {
			setError(e.message);
		}
		setBusy(false);
	};
	return { busy, error, setError, run };
};

interface Props {
	visible: boolean;
	title: ReactNode;
	size?: "lg" | "xl";
	saving: ReturnType<typeof useSaving>;
	/** What's filled in is enough to save. */
	complete?: boolean;
	saveLabel?: string;
	onClose: () => void;
	onSave: () => void;
	children: ReactNode;
}

/** A dialog around a form: the error on top, Cancel and Save below, Enter saves. */
export function FormDialog({
	visible,
	title,
	size,
	saving,
	complete = true,
	saveLabel = "save",
	onClose,
	onSave,
	children,
}: Props) {
	const submit = (e: FormEvent) => {
		e.preventDefault();
		if (!saving.busy && complete) onSave();
	};
	return (
		<Modal show={visible} onHide={onClose} size={size}>
			<form onSubmit={submit}>
				<Modal.Header closeButton>
					<Modal.Title>{title}</Modal.Title>
				</Modal.Header>
				<Modal.Body>
					<Alert
						variant="danger"
						show={!!saving.error}
						onClose={() => saving.setError(null)}
						dismissible
						style={{ overflowWrap: "anywhere" }}
					>
						{saving.error}
					</Alert>
					{children}
				</Modal.Body>
				<Modal.Footer>
					<Button onClick={onClose} disabled={saving.busy}>
						<T id="cancel" />
					</Button>
					<Button
						type="submit"
						actionType="primary"
						className="ms-auto"
						isLoading={saving.busy}
						disabled={saving.busy || !complete}
					>
						<T id={saveLabel} />
					</Button>
				</Modal.Footer>
			</form>
		</Modal>
	);
}

/** A labelled field, for a form laid out in Bootstrap columns. */
export function Field({
	label,
	hint,
	cols = "col-md-6",
	children,
}: {
	label: string;
	hint?: ReactNode;
	cols?: string;
	children: ReactNode;
}) {
	return (
		// biome-ignore lint/a11y/noLabelWithoutControl: the control is the child
		<label className={`${cols} mb-3`}>
			<span className="form-label mb-1 d-block">
				<T id={label} />
			</span>
			{children}
			{hint && <small className="form-hint">{hint}</small>}
		</label>
	);
}

/** A checkbox with its text. */
export function Check({
	label,
	hint,
	checked,
	disabled,
	onChange,
	isSwitch,
}: {
	label: string;
	/** What the label has no room for, as a sentence below it. */
	hint?: string;
	checked: boolean;
	disabled?: boolean;
	onChange: (v: boolean) => void;
	isSwitch?: boolean;
}) {
	return (
		<label className={`form-check mb-2 ${isSwitch ? "form-switch" : ""}`}>
			<input
				type="checkbox"
				className="form-check-input"
				checked={checked}
				disabled={disabled}
				onChange={(e) => onChange(e.target.checked)}
			/>
			<span className="form-check-label">
				<T id={label} />
			</span>
			{hint && (
				<span className="form-check-description">
					<T id={hint} />
				</span>
			)}
		</label>
	);
}
