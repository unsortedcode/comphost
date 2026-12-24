import EasyModal, { type InnerModalProps } from "ez-modal-react";
import { useState } from "react";
import { sendSmtpTest } from "src/api/backend";
import { T } from "src/locale";
import { Field, FormDialog, useSaving } from "./FormDialog";

interface Sent {
	upstream: string;
	from: string;
}

interface Props extends InnerModalProps<Sent | null> {}

/** Resolves to how the message went out once it's sent, else null. */
const showSmtpTestModal = () => EasyModal.show(SmtpTestModal, {});

/** Send a message through the relay, routed like any other by its sender. */
const SmtpTestModal = EasyModal.create(({ visible, remove, resolve }: Props) => {
	const saving = useSaving();
	const [from, setFrom] = useState("");
	const [to, setTo] = useState("");

	const close = (sent: Sent | null = null) => {
		resolve(sent);
		remove();
	};

	const send = () =>
		saving.run(async () => {
			const r = await sendSmtpTest({ from, to });
			if (!r.ok) throw new Error(r.error);
			close({ upstream: r.upstream ?? "", from: r.from ?? "" });
		});

	return (
		<FormDialog
			visible={visible}
			title={<T id="settings.smtp.send-test" />}
			saving={saving}
			complete={!!from.trim() && !!to.trim()}
			saveLabel="settings.smtp.send"
			onClose={() => close()}
			onSave={send}
		>
			<div className="row">
				<Field label="settings.smtp.test-from" cols="col-12">
					<input
						className="form-control"
						placeholder="app@example.com"
						value={from}
						onChange={(e) => setFrom(e.target.value)}
					/>
				</Field>
				<Field label="settings.smtp.test-to" cols="col-12">
					<input
						className="form-control"
						placeholder="you@example.com"
						value={to}
						onChange={(e) => setTo(e.target.value)}
					/>
				</Field>
			</div>
		</FormDialog>
	);
});

export { showSmtpTestModal };
