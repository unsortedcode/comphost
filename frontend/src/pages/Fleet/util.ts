import { type FleetInstance, type FleetStack, openPeer } from "src/api/backend";
import { showError } from "src/notifications";

/** A stack and the server it runs on. */
export interface FleetRow {
	instance: FleetInstance;
	stack: FleetStack;
}

/** May this server do `scope` on that instance? This one, and older servers that don't say, yes. */
export const allows = (i: FleetInstance, scope: string) =>
	i.self || !Array.isArray(i.granted) || i.granted.includes(scope);

/** Change compose files and .env there? Servers that don't say are too old to have it. */
export const allowsEdit = (i: FleetInstance) => i.self || !!i.granted?.includes("fleet.edit");

/** Exited or partly running; drafts and stacks moved elsewhere don't count. */
export const isDown = (s: FleetStack) => (s.status === 4 || s.status === 5) && !s.movedTo;

export const needsAttention = (s: FleetStack) =>
	isDown(s) || s.backupStatus === "failed" || s.driftCount > 0 || (s.updateCount ?? 0) > 0;

/** Sign in on a paired server and show `path` there, in a new tab. */
export const openThere = async (instance: FleetInstance, path = "/") => {
	// Open the tab now (in the click) so it isn't blocked as a popup.
	const tab = window.open("about:blank", "_blank");
	try {
		const r = await openPeer(instance.peerId, path);
		if (tab) tab.location.href = r.url;
		else window.location.href = r.url;
	} catch (e: any) {
		tab?.close();
		showError(e.message);
	}
};
