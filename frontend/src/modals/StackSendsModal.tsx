import EasyModal, { type InnerModalProps } from "ez-modal-react";
import { useState } from "react";
import { type ObservedStack, STACK_SENDS, type StackSends, setStackSends } from "src/api/backend";
import { intl, T } from "src/locale";
import { FormDialog, useSaving } from "./FormDialog";

interface ShowProps {
	/** Every stack, with what it sends so far. */
	stacks: ObservedStack[];
}

interface Props extends InnerModalProps<boolean>, ShowProps {}

/** Resolves true once something was saved. */
const showStackSendsModal = (props: ShowProps) => EasyModal.show(StackSendsModal, props);

/** Every stack with what it sends: metrics and logs, metrics only, or nothing. */
const StackSendsModal = EasyModal.create(({ stacks, visible, remove, resolve }: Props) => {
	const saving = useSaving();
	const [chosen, setChosen] = useState<Record<number, StackSends>>({});
	const changes = stacks.filter((s) => chosen[s.id] && chosen[s.id] !== s.sends);

	const close = (saved = false) => {
		resolve(saved);
		remove();
	};
	const save = () =>
		saving.run(async () => {
			await setStackSends(changes.map((s) => ({ id: s.id, sends: chosen[s.id] })));
			close(true);
		});

	return (
		<FormDialog
			visible={visible}
			title={<T id="observability.stacks.choose" />}
			saving={saving}
			complete={changes.length > 0}
			onClose={() => close()}
			onSave={save}
		>
			<p className="text-secondary">
				<T id="observability.stacks.help" />
			</p>
			<div className="border rounded overflow-auto" style={{ maxHeight: "24rem" }}>
				<table className="table table-vcenter card-table mb-0">
					<tbody>
						{stacks.map((s) => (
							<tr key={s.id}>
								<td style={{ overflowWrap: "anywhere" }}>
									{s.name}
									{s.receivesLogs && (
										<div className="small text-secondary">
											<T id="observability.receives" />
										</div>
									)}
								</td>
								<td className="w-1">
									<select
										className="form-select form-select-sm w-auto"
										aria-label={s.name}
										value={chosen[s.id] || s.sends}
										disabled={saving.busy}
										onChange={(e) =>
											setChosen((now) => ({ ...now, [s.id]: e.target.value as StackSends }))
										}
									>
										{STACK_SENDS.map((sends) => (
											<option key={sends} value={sends}>
												{intl.formatMessage({ id: `observability.sends.${sends}` })}
											</option>
										))}
									</select>
								</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
		</FormDialog>
	);
});

export { showStackSendsModal };
