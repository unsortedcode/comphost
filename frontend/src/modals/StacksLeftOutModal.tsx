import { useQuery } from "@tanstack/react-query";
import EasyModal, { type InnerModalProps } from "ez-modal-react";
import { useState } from "react";
import { getStacks, setStacksLeftOut } from "src/api/backend";
import { T } from "src/locale";
import { FormDialog, useSaving } from "./FormDialog";

interface ShowProps {
	/** Ids of the stacks left out so far. */
	leftOut: number[];
}

interface Props extends InnerModalProps<boolean>, ShowProps {}

/** Resolves true once something was saved. */
const showStacksLeftOutModal = (props: ShowProps) => EasyModal.show(StacksLeftOutModal, props);

/** Every stack with a tick: without one, its metrics aren't sent. */
const StacksLeftOutModal = EasyModal.create(({ leftOut, visible, remove, resolve }: Props) => {
	const saving = useSaving();
	const stacks = useQuery({ queryKey: ["stacks", "choice"], queryFn: () => getStacks() });
	const [out, setOut] = useState(leftOut);

	const close = (saved = false) => {
		resolve(saved);
		remove();
	};
	const save = () =>
		saving.run(async () => {
			const known = (stacks.data || []).map((s) => s.id);
			await setStacksLeftOut(out.filter((id) => known.includes(id)));
			close(true);
		});

	return (
		<FormDialog
			visible={visible}
			title={<T id="observability.stacks.choose" />}
			saving={saving}
			complete={stacks.isSuccess}
			onClose={() => close()}
			onSave={save}
		>
			<p className="text-secondary">
				<T id="observability.stacks.help" />
			</p>
			{stacks.isError && <div className="text-danger">{(stacks.error as Error).message}</div>}
			<div className="border rounded p-2 overflow-auto" style={{ maxHeight: "20rem" }}>
				{(stacks.data || []).map((s) => (
					<label key={s.id} className="form-check mb-1">
						<input
							type="checkbox"
							className="form-check-input"
							checked={!out.includes(s.id)}
							disabled={saving.busy}
							onChange={(e) =>
								setOut((now) => (e.target.checked ? now.filter((x) => x !== s.id) : [...now, s.id]))
							}
						/>
						<span className="form-check-label">{s.name}</span>
					</label>
				))}
				{stacks.isSuccess && !stacks.data.length && (
					<span className="text-secondary small">
						<T id="stack-choice.none" />
					</span>
				)}
			</div>
		</FormDialog>
	);
});

export { showStacksLeftOutModal };
