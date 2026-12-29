import { IconAlertTriangle } from "@tabler/icons-react";
import type { ReactNode } from "react";
import { PEER_SCOPES, type Peer, type PeerScope } from "src/api/backend";
import { intl, T } from "src/locale";

/**
 * The permissions in four areas, in one order everywhere: the picker, the
 * summary on each paired server and the permissions dialog. Each permission
 * reads as "<who> may, on <where>: …", with who and where named around it.
 */
export const SCOPE_AREAS: { key: string; scopes: PeerScope[]; trust?: boolean }[] = [
	{ key: "fleet", scopes: ["fleet.view", "fleet.manage", "fleet.edit", "login"] },
	{ key: "stacks", scopes: ["stacks.receive", "standby"] },
	{ key: "settings", scopes: ["settings.read", "settings.write", "sync"], trust: true },
	{ key: "group", scopes: ["group"] },
];

/** Only given pairing by pairing: a group can't hand these to its members. */
export const PERSONAL_SCOPES: PeerScope[] = ["group", "fleet.edit"];

const describe = (s: PeerScope) => intl.formatMessage({ id: `peers.scope.${s}` });
const short = (s: PeerScope) => intl.formatMessage({ id: `peers.scope.short.${s}` });

/** An area's name, with the warning for the ones that hand over secrets. */
export function AreaName({ area }: { area: (typeof SCOPE_AREAS)[number] }) {
	return (
		<>
			<span className="text-uppercase fw-bold">
				<T id={`peers.area.${area.key}`} />
			</span>
			{area.trust && (
				<span className="ms-2">
					<IconAlertTriangle size={14} className="text-warning me-1" aria-hidden />
					<T id="peers.area.trust" />
				</span>
			)}
		</>
	);
}

/** What one permission allows, with a warning for the one that hands over the server. */
export function ScopeText({ scope }: { scope: PeerScope }) {
	return (
		<>
			<T id={`peers.scope.${scope}`} />
			{scope === "fleet.edit" && (
				<span className="form-check-description">
					<T id="peers.scope.fleet.edit.help" />
				</span>
			)}
		</>
	);
}

/** Checkboxes, by area, for what one server may do on another. */
export function ScopePicker({
	value,
	onChange,
	disabled,
	without = [],
	heading,
}: {
	value: PeerScope[];
	onChange: (next: PeerScope[]) => void;
	disabled?: boolean;
	without?: PeerScope[];
	/** "What … may do on …" */
	heading: ReactNode;
}) {
	return (
		<div>
			<div className="small fw-bold mb-2">{heading}</div>
			{SCOPE_AREAS.map((area) => {
				const scopes = area.scopes.filter((s) => !without.includes(s));
				if (!scopes.length) return null;
				return (
					<div
						key={area.key}
						className="mb-2"
						role="group"
						aria-label={intl.formatMessage({ id: `peers.area.${area.key}` })}
					>
						<div className="small text-secondary mb-1">
							<AreaName area={area} />
						</div>
						{scopes.map((s) => (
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
									<ScopeText scope={s} />
								</span>
							</label>
						))}
					</div>
				);
			})}
		</div>
	);
}

/**
 * Who may do what, both ways, by area: what the paired server may do here
 * (this server's admin decides) and what this server may do there (its admin
 * decides, as it last said).
 */
export function PermissionSummary({ self, peer, onChange }: { self: string; peer: Peer; onChange: () => void }) {
	const rows = [
		{ key: "theirs", from: peer.name, to: self, scopes: peer.scopes, mine: true },
		{ key: "ours", from: self, to: peer.name, scopes: peer.granted, mine: false },
	];
	return (
		<div className="table-responsive">
			<table className="table table-sm table-borderless small mb-0 peer-permissions">
				<colgroup>
					<col style={{ width: "28%" }} />
					{SCOPE_AREAS.map((a) => (
						<col key={a.key} style={{ width: "18%" }} />
					))}
				</colgroup>
				<thead>
					<tr>
						<th>
							<T id="peers.who-where" />
						</th>
						{SCOPE_AREAS.map((a) => (
							<th key={a.key}>
								<T id={`peers.area.${a.key}`} />
							</th>
						))}
					</tr>
				</thead>
				<tbody>
					{rows.map((r) => (
						<tr key={r.key}>
							<td>
								<div>
									<strong>{r.from}</strong> → {r.to}
								</div>
								<div className="text-secondary">
									{r.mine ? (
										<>
											<T id="peers.decides.you" />
											{" · "}
											<a
												href="#"
												onClick={(e) => {
													e.preventDefault();
													onChange();
												}}
											>
												<T id="peers.change" />
											</a>
										</>
									) : (
										<T id="peers.decides.them" data={{ name: peer.name }} />
									)}
								</div>
							</td>
							{r.scopes === null ? (
								<td colSpan={SCOPE_AREAS.length} className="text-secondary">
									<T id="peers.unknown" data={{ name: peer.name }} />
								</td>
							) : (
								SCOPE_AREAS.map((a) => {
									const on = a.scopes.filter((s) => r.scopes?.includes(s));
									return (
										<td key={a.key} title={on.map(describe).join("\n") || undefined}>
											{on.length ? (
												on.map(short).join(", ")
											) : (
												<span className="text-secondary">—</span>
											)}
										</td>
									);
								})
							)}
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}
