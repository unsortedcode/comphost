import type { FleetInstance } from "src/api/backend";
import { T } from "src/locale";
import { allows, allowsEdit } from "./util";

/** Why some buttons are disabled or missing: what the servers they're on don't let this one do. */
export default function ViewOnly({ instances }: { instances: FleetInstance[] }) {
	const there = instances.filter((i) => i.ok && !i.self);
	const noManage = there.filter((i) => !allows(i, "fleet.manage"));
	const noEdit = there.filter((i) => allows(i, "fleet.manage") && !allowsEdit(i));
	if (!noManage.length && !noEdit.length) return null;
	return (
		<div className="card-footer small text-secondary">
			{noManage.map((i) => (
				<div key={i.peerId}>
					<T id="fleet.view-only" data={{ name: i.name }} />
				</div>
			))}
			{noEdit.map((i) => (
				<div key={i.peerId}>
					<T id="fleet.no-edit" data={{ name: i.name }} />
				</div>
			))}
		</div>
	);
}
