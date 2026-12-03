import { IconMail } from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import Alert from "react-bootstrap/Alert";
import { getStackMailRelay, setStackMailRelay } from "src/api/backend";
import { Button } from "src/components";
import { useUser } from "src/hooks";
import { T } from "src/locale";
import { isAdmin } from "src/modules/Permissions";

/**
 * Whether this stack's containers may send mail through the relay (smtp:25 on
 * the comphost network), and as which senders. Admins decide; everyone who
 * sees the stack sees the answer.
 */
export default function MailCard({ stackId }: { stackId: number }) {
	const queryClient = useQueryClient();
	const { data: me } = useUser("me");
	const admin = isAdmin(me?.roles);
	const relay = useQuery({ queryKey: ["stack", stackId, "mail-relay"], queryFn: () => getStackMailRelay(stackId) });
	const [enabled, setEnabled] = useState(false);
	const [senders, setSenders] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<ReactNode | null>(null);
	const [saved, setSaved] = useState(false);

	useEffect(() => {
		if (!relay.data) return;
		setEnabled(relay.data.enabled);
		setSenders(relay.data.senders.join("\n"));
	}, [relay.data]);

	const r = relay.data;
	if (!r) return null;
	// Nothing to say while the relay is off, unless the stack already has access.
	if (!r.relayEnabled && !r.enabled) return null;

	const save = async () => {
		setError(null);
		setSaved(false);
		setBusy(true);
		try {
			await setStackMailRelay(stackId, {
				enabled,
				senders: senders
					.split(/[\s,]+/)
					.map((x) => x.trim())
					.filter(Boolean),
			});
			setSaved(true);
			queryClient.invalidateQueries({ queryKey: ["stack", stackId, "mail-relay"] });
		} catch (e: any) {
			setError(e.message);
		}
		setBusy(false);
	};

	return (
		<div className="card mb-4">
			<div className="card-header">
				<h3 className="card-title">
					<IconMail size={18} className="me-1" />
					<T id="stack.mail.title" />
				</h3>
				<div className="card-actions small">
					<span className={`badge ${r.enabled ? "bg-green-lt" : "bg-secondary-lt"}`}>
						<T id={r.enabled ? "stack.mail.allowed" : "stack.mail.not-allowed"} />
					</span>
				</div>
			</div>
			<div className="card-body">
				<Alert variant="danger" show={!!error} onClose={() => setError(null)} dismissible>
					{error}
				</Alert>
				<p className="text-secondary small">
					<T id="stack.mail.help" />
				</p>
				{!admin ? (
					<div className="small">
						{r.enabled ? (
							r.senders.length ? (
								<T id="stack.mail.senders-are" data={{ senders: r.senders.join(", ") }} />
							) : (
								<T id="stack.mail.any-sender" />
							)
						) : (
							<T id="stack.mail.ask-admin" />
						)}
					</div>
				) : (
					<>
						<label className="form-check form-switch mb-2">
							<input
								className="form-check-input"
								type="checkbox"
								checked={enabled}
								disabled={busy}
								onChange={(e) => setEnabled(e.target.checked)}
							/>
							<span className="form-check-label">
								<T id="stack.mail.allow" />
							</span>
						</label>
						<label className="form-label small text-secondary mb-1" htmlFor={`mail-senders-${stackId}`}>
							<T id="stack.mail.senders" />
						</label>
						<textarea
							id={`mail-senders-${stackId}`}
							className="form-control form-control-sm mb-2"
							rows={2}
							placeholder={"noreply@example.com\n@example.org"}
							value={senders}
							disabled={busy || !enabled}
							onChange={(e) => setSenders(e.target.value)}
						/>
						<div className="d-flex align-items-center gap-2">
							<Button size="sm" actionType="primary" disabled={busy} isLoading={busy} onClick={save}>
								<T id="stack.mail.save" />
							</Button>
							{saved && (
								<span className="small text-green">
									<T id="stack.mail.saved" />
								</span>
							)}
						</div>
					</>
				)}
			</div>
		</div>
	);
}
