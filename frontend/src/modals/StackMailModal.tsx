import EasyModal, { type InnerModalProps } from "ez-modal-react";
import { useState } from "react";
import { setStackMailRelay } from "src/api/backend";
import { T } from "src/locale";
import { Field, FormDialog, useSaving } from "./FormDialog";

interface ShowProps {
	stackId: number;
	/** The senders it may use now, when it may send already. */
	senders?: string[];
}

interface Props extends InnerModalProps<boolean>, ShowProps {}

/** Resolves true once saved. */
const showStackMailModal = (props: ShowProps) => EasyModal.show(StackMailModal, props);

/** Let a stack send mail through the relay, as any sender or only some. */
const StackMailModal = EasyModal.create(({ stackId, senders, visible, remove, resolve }: Props) => {
	const saving = useSaving();
	const [text, setText] = useState((senders || []).join("\n"));

	const close = (saved = false) => {
		resolve(saved);
		remove();
	};

	const save = () =>
		saving.run(async () => {
			await setStackMailRelay(stackId, { enabled: true, senders: text.split(/[\s,]+/).filter(Boolean) });
			close(true);
		});

	return (
		<FormDialog
			visible={visible}
			title={<T id={senders ? "stack.mail.edit" : "stack.mail.add"} />}
			saving={saving}
			onClose={() => close()}
			onSave={save}
		>
			<p className="text-secondary">
				<T id="stack.mail.add-help" />
			</p>
			<div className="row">
				<Field label="stack.mail.senders" cols="col-12" hint={<T id="stack.mail.senders.hint" />}>
					<textarea
						className="form-control"
						rows={3}
						placeholder={"noreply@example.com\n@example.org"}
						value={text}
						onChange={(e) => setText(e.target.value)}
					/>
				</Field>
			</div>
		</FormDialog>
	);
});

export { showStackMailModal };
