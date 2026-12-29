import { useQuery } from "@tanstack/react-query";
import { getStacks } from "src/api/backend";
import { T } from "src/locale";

interface Props {
	/** Tells this form's radio buttons from another's. */
	name: string;
	/** Chosen stacks, or null for all of them, future ones included. */
	value: number[] | null;
	disabled?: boolean;
	onChange: (value: number[] | null) => void;
}

/** All stacks, or the ones ticked in a list. */
export function StackChoice({ name, value, disabled, onChange }: Props) {
	const stacks = useQuery({ queryKey: ["stacks", "choice"], queryFn: () => getStacks() });
	const chosen = value || [];
	const toggle = (id: number) => onChange(chosen.includes(id) ? chosen.filter((x) => x !== id) : [...chosen, id]);

	const option = (all: boolean) => (
		<label className="form-check">
			<input
				type="radio"
				name={name}
				className="form-check-input"
				checked={all === (value === null)}
				disabled={disabled}
				onChange={() => onChange(all ? null : [])}
			/>
			<span className="form-check-label">
				<T id={all ? "stack-choice.all" : "stack-choice.chosen"} />
			</span>
			{all && (
				<span className="form-check-description">
					<T id="stack-choice.all.help" />
				</span>
			)}
		</label>
	);

	return (
		<>
			{option(true)}
			{option(false)}
			{value !== null && (
				<div className="border rounded p-2 ms-4 overflow-auto" style={{ maxHeight: "12rem" }}>
					{(stacks.data || []).map((s) => (
						<label key={s.id} className="form-check mb-1">
							<input
								type="checkbox"
								className="form-check-input"
								checked={chosen.includes(s.id)}
								disabled={disabled}
								onChange={() => toggle(s.id)}
							/>
							<span className="form-check-label">{s.name}</span>
						</label>
					))}
					{stacks.isSuccess && !stacks.data?.length && (
						<span className="text-secondary small">
							<T id="stack-choice.none" />
						</span>
					)}
				</div>
			)}
		</>
	);
}
