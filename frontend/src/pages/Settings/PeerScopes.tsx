import { PEER_SCOPES, type PeerScope } from "src/api/backend";
import { T } from "src/locale";

/** Checkboxes for what a paired server may do (here, or on each other for a group). */
export function ScopePicker({
	value,
	onChange,
	disabled,
	without = [],
}: {
	value: PeerScope[];
	onChange: (next: PeerScope[]) => void;
	disabled?: boolean;
	without?: PeerScope[];
}) {
	return (
		<div>
			{PEER_SCOPES.filter((s) => !without.includes(s)).map((s) => (
				<label key={s} className="form-check mb-1">
					<input
						type="checkbox"
						className="form-check-input"
						checked={value.includes(s)}
						disabled={disabled}
						onChange={(e) =>
							onChange(
								e.target.checked
									? PEER_SCOPES.filter((x) => x === s || value.includes(x))
									: value.filter((x) => x !== s),
							)
						}
					/>
					<span className="form-check-label small">
						<T id={`peers.scope.${s}`} />
					</span>
				</label>
			))}
		</div>
	);
}

/** A short list of scopes as badges. */
export function ScopeBadges({ scopes }: { scopes: PeerScope[] }) {
	if (!scopes.length) {
		return (
			<span className="text-secondary">
				<T id="peers.scope.none" />
			</span>
		);
	}
	return (
		<>
			{scopes.map((s) => (
				<span key={s} className="badge bg-secondary-lt me-1">
					<T id={`peers.scope.short.${s}`} />
				</span>
			))}
		</>
	);
}
