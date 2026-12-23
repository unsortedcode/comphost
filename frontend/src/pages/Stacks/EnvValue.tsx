import type { KeyboardEvent } from "react";
import { noAutofill } from "src/modules/NoAutofill";

const isQuoted = (value: string) => /^\s*["']/.test(value);

/**
 * One .env value. A text area even for a single line: an input drops line
 * breaks without a word, which would ruin a key quoted over several lines.
 * Outside quotes a line break can't be part of the value, so Enter does nothing
 * and one pasted at the end is left off.
 */
export default function EnvValue({
	name,
	value,
	disabled,
	onChange,
}: {
	name: string;
	value: string;
	disabled?: boolean;
	onChange: (value: string) => void;
}) {
	const lines = value.split("\n").length;
	const keyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
		if (e.key === "Enter" && !isQuoted(value)) e.preventDefault();
	};
	return (
		<textarea
			{...noAutofill}
			className="form-control form-control-sm font-monospace"
			aria-label={name}
			rows={Math.min(lines, 10)}
			wrap="off"
			spellCheck={false}
			autoCapitalize="off"
			autoCorrect="off"
			style={{ resize: lines > 1 ? "vertical" : "none", overflow: lines > 1 ? "auto" : "hidden" }}
			value={value}
			disabled={disabled}
			onKeyDown={keyDown}
			onChange={(e) => {
				const next = e.target.value;
				onChange(isQuoted(next) ? next : next.replace(/\n+$/, ""));
			}}
		/>
	);
}
