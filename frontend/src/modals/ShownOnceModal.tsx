import { IconCheck, IconCopy } from "@tabler/icons-react";
import { type ReactNode, useState } from "react";
import Modal from "react-bootstrap/Modal";
import { Button } from "src/components";
import { intl, T } from "src/locale";

interface Props {
	visible: boolean;
	/** Locale ids: the dialog's title, and what the value is called. */
	title: string;
	label: string;
	value: string;
	/** Above and below the value. */
	intro: ReactNode;
	usage: ReactNode;
	onClose: () => void;
}

/** A key or secret that is shown this one time, to copy. Doesn't close by a click beside it. */
export function ShownOnceModal({ visible, title, label, value, intro, usage, onClose }: Props) {
	const [copied, setCopied] = useState(false);
	const copy = async () => {
		try {
			await navigator.clipboard.writeText(value);
			setCopied(true);
		} catch {
			setCopied(false);
		}
	};
	return (
		<Modal show={visible} onHide={onClose} backdrop="static">
			<Modal.Header closeButton>
				<Modal.Title>
					<T id={title} />
				</Modal.Title>
			</Modal.Header>
			<Modal.Body>
				<p>{intro}</p>
				<div className="input-group">
					<input
						className="form-control font-monospace"
						readOnly
						value={value}
						aria-label={intl.formatMessage({ id: label })}
						onFocus={(e) => e.target.select()}
					/>
					<button type="button" className="btn" onClick={copy}>
						{copied ? <IconCheck size={16} className="me-1" /> : <IconCopy size={16} className="me-1" />}
						<T id={copied ? "api-keys.copied" : "api-keys.copy"} />
					</button>
				</div>
				<p className="small text-secondary mt-3 mb-0">{usage}</p>
			</Modal.Body>
			<Modal.Footer>
				<Button actionType="primary" className="ms-auto" onClick={onClose}>
					<T id="api-keys.done" />
				</Button>
			</Modal.Footer>
		</Modal>
	);
}
