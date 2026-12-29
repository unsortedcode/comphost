import type { WebhookStatus } from "src/api/backend";
import { T } from "src/locale";

const COLOR = { ok: "bg-green-lt", pending: "bg-yellow-lt", failed: "bg-red-lt" };

/** How sending a message to a webhook went. */
export const WebhookStatusBadge = ({ status }: { status: WebhookStatus }) => (
	<span className={`badge ${COLOR[status]}`}>
		<T id={`webhooks.status.${status}`} />
	</span>
);
