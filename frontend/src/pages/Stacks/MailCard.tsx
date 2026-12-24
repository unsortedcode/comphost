import { IconMail, IconPencil, IconPlus, IconTrash } from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getStackMailRelay, setStackMailRelay } from "src/api/backend";
import { Button, IconButton } from "src/components";
import { useUser } from "src/hooks";
import { T } from "src/locale";
import { showDeleteConfirmModal, showStackMailModal } from "src/modals";
import { isAdmin } from "src/modules/Permissions";

/**
 * Whether this stack's containers may send mail through the relay (smtp:25 on
 * the comphost network), and as which senders. Admins decide, in a dialog;
 * everyone who sees the stack sees the answer.
 */
export default function MailCard({ stackId }: { stackId: number }) {
	const queryClient = useQueryClient();
	const { data: me } = useUser("me");
	const admin = isAdmin(me?.roles);
	const queryKey = ["stack", stackId, "mail-relay"];
	const relay = useQuery({ queryKey, queryFn: () => getStackMailRelay(stackId) });

	const r = relay.data;
	if (!r) return null;
	// Nothing to say while the relay is off, unless the stack already has access.
	if (!r.relayEnabled && !r.enabled) return null;

	const edit = () =>
		showStackMailModal({ stackId, senders: r.enabled ? r.senders : undefined }).then((saved) => {
			if (saved) queryClient.invalidateQueries({ queryKey });
		});

	const removeIt = () =>
		showDeleteConfirmModal({
			tTitle: "stack.mail.remove",
			tAction: "action.stop",
			children: <T id="stack.mail.remove-confirm" />,
			onConfirm: async () => {
				await setStackMailRelay(stackId, { enabled: false, senders: [] });
			},
			invalidations: [queryKey],
		});

	return (
		<div className="card mb-4">
			<div className="card-header">
				<h3 className="card-title">
					<IconMail size={18} className="me-1" />
					<T id="stack.mail.title" />
				</h3>
				{admin && !r.enabled && (
					<div className="card-actions">
						<Button size="sm" actionType="primary" onClick={edit}>
							<IconPlus size={14} className="me-1" />
							<T id="stack.mail.add" />
						</Button>
					</div>
				)}
			</div>
			{!r.enabled ? (
				<div className="card-body text-secondary">
					<T id={admin ? "stack.mail.none" : "stack.mail.ask-admin"} />
				</div>
			) : (
				<div className="table-responsive">
					<table className="table table-vcenter card-table">
						<thead>
							<tr>
								<th>
									<T id="stack.mail.sends-as" />
								</th>
								<th>
									<T id="stack.mail.through" />
								</th>
								<th className="w-1" />
							</tr>
						</thead>
						<tbody>
							<tr>
								<td style={{ overflowWrap: "anywhere" }}>
									{r.senders.length ? r.senders.join(", ") : <T id="stack.mail.any-sender" />}
								</td>
								<td>
									{r.relayEnabled ? (
										<code>smtp:25</code>
									) : (
										<span className="badge bg-yellow-lt">
											<T id="stack.mail.relay-off" />
										</span>
									)}
								</td>
								<td className="text-nowrap">
									{admin && (
										<div className="d-flex gap-1">
											<IconButton
												label="stack.mail.edit"
												icon={<IconPencil size={18} />}
												onClick={edit}
											/>
											<IconButton
												label="stack.mail.remove"
												icon={<IconTrash size={18} />}
												onClick={removeIt}
											/>
										</div>
									)}
								</td>
							</tr>
						</tbody>
					</table>
				</div>
			)}
		</div>
	);
}
