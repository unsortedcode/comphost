import { IconLock } from "@tabler/icons-react";
import { useManaged } from "src/hooks";
import { T } from "src/locale";

/** "managed by <master>" on a row a master server keeps in sync. */
export function ManagedBadge({ category, id }: { category: string; id: number | string | undefined | null }) {
	const { managedBy } = useManaged();
	const master = managedBy(category, id);
	if (!master) return null;
	return (
		<span className="badge bg-purple-lt ms-2" title={master}>
			<IconLock size={11} className="me-1" />
			<T id="sync.managed-by" data={{ master }} />
		</span>
	);
}

/** One line above a settings section when a master manages (some of) it. */
export function ManagedNotice({ category }: { category: string }) {
	const { anyManaged } = useManaged();
	const master = anyManaged(category);
	if (!master) return null;
	return (
		<div className="alert alert-info py-2 small">
			<IconLock size={14} className="me-1" />
			<T id="sync.managed-notice" data={{ master }} />
		</div>
	);
}
