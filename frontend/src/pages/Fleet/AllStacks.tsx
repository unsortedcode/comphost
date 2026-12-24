import { useState } from "react";
import Alert from "react-bootstrap/Alert";
import type { FleetInstance } from "src/api/backend";
import { intl, T } from "src/locale";
import StackTable from "./StackTable";
import { allows, needsAttention } from "./util";

/** Every stack on every server in one list, each with the server it's on. */
export default function AllStacks({ instances }: { instances: FleetInstance[] }) {
	const [search, setSearch] = useState("");
	const [attention, setAttention] = useState(false);

	const all = instances.flatMap((instance) => (instance.stacks || []).map((stack) => ({ instance, stack })));
	const waiting = all.filter((r) => needsAttention(r.stack)).length;
	const q = search.trim().toLowerCase();
	const rows = all.filter(
		({ instance, stack }) =>
			(!attention || needsAttention(stack)) &&
			(!q || [stack.name, instance.name, stack.owner || ""].some((v) => v.toLowerCase().includes(q))),
	);
	// Their stacks would otherwise be missing without a word.
	const missing = instances.filter((i) => !i.ok);
	const viewOnly = instances.filter((i) => i.ok && !allows(i, "fleet.manage"));

	return (
		<>
			{missing.map((i) => (
				<Alert key={i.peerId} variant="warning">
					<T id="fleet.not-listed" data={{ name: i.name, error: i.error || "" }} />
				</Alert>
			))}
			<div className="card">
				<div className="card-header d-flex flex-wrap gap-2">
					<div className="btn-group">
						{[false, true].map((v) => (
							<button
								key={`${v}`}
								type="button"
								className={`btn btn-sm ${attention === v ? "btn-primary" : ""}`}
								aria-pressed={attention === v}
								onClick={() => setAttention(v)}
							>
								<T
									id={v ? "fleet.filter.attention" : "fleet.filter.all"}
									data={{ count: v ? waiting : all.length }}
								/>
							</button>
						))}
					</div>
					<input
						type="search"
						className="form-control form-control-sm ms-auto"
						style={{ maxWidth: 260 }}
						placeholder={intl.formatMessage({ id: "fleet.search" })}
						aria-label={intl.formatMessage({ id: "fleet.search" })}
						value={search}
						onChange={(e) => setSearch(e.target.value)}
					/>
				</div>
				{/* Stays while nothing matches, so the chosen order does too. */}
				<StackTable rows={rows} showServer />
				{!rows.length && (
					<div className="card-body text-secondary">
						<T id="fleet.no-match" />
					</div>
				)}
				{viewOnly.length > 0 && (
					<div className="card-footer small text-secondary">
						{viewOnly.map((i) => (
							<div key={i.peerId}>
								<T id="fleet.view-only" data={{ name: i.name }} />
							</div>
						))}
					</div>
				)}
			</div>
		</>
	);
}
