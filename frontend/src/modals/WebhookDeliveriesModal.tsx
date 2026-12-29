import { IconRefresh, IconSend } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import EasyModal, { type InnerModalProps } from "ez-modal-react";
import { type ReactNode, useState } from "react";
import { Alert } from "react-bootstrap";
import Modal from "react-bootstrap/Modal";
import { getWebhookDeliveries, resendWebhookDelivery, type Webhook, type WebhookDelivery } from "src/api/backend";
import { Button, IconButton, WebhookStatusBadge } from "src/components";
import { useLocaleState } from "src/context";
import { formatDateTime, T } from "src/locale";

interface Props extends InnerModalProps {
	webhook: Webhook;
}

const showWebhookDeliveriesModal = (webhook: Webhook) => EasyModal.show(WebhookDeliveriesModal, { webhook });

/** The JSON to read, and the sentence in it. */
const read = (body: string) => {
	try {
		const json = JSON.parse(body);
		return { sentence: String(json.message || ""), text: JSON.stringify(json, null, 2) };
	} catch {
		return { sentence: "", text: body };
	}
};

/** What was sent to a webhook lately, how that went, and sending one again. */
const WebhookDeliveriesModal = EasyModal.create(({ webhook, visible, remove }: Props) => {
	const { locale } = useLocaleState();
	const list = useQuery({
		queryKey: ["webhooks", webhook.id, "deliveries"],
		queryFn: () => getWebhookDeliveries(webhook.id),
		refetchInterval: 15 * 1000,
	});
	const [busy, setBusy] = useState<number | null>(null);
	const [error, setError] = useState<ReactNode | null>(null);

	const resend = async (d: WebhookDelivery) => {
		setBusy(d.id);
		setError(null);
		try {
			await resendWebhookDelivery(webhook.id, d.id);
			await list.refetch();
		} catch (e: any) {
			setError(e.message);
		}
		setBusy(null);
	};

	return (
		<Modal show={visible} onHide={remove} size="lg" scrollable>
			<Modal.Header closeButton>
				<Modal.Title>
					<T id="webhooks.deliveries" /> — {webhook.name}
				</Modal.Title>
			</Modal.Header>
			<Modal.Body>
				<Alert variant="danger" show={!!error} onClose={() => setError(null)} dismissible>
					{error}
				</Alert>
				{list.isError && <div className="text-danger">{(list.error as Error).message}</div>}
				{list.isSuccess && !list.data.length && (
					<p className="text-secondary mb-0">
						<T id="webhooks.deliveries.none" />
					</p>
				)}
				{list.data?.map((d) => (
					<div key={d.id} className="border-bottom py-2">
						<div className="d-flex align-items-start gap-3">
							<div className="flex-fill" style={{ minWidth: 0 }}>
								<div>
									<WebhookStatusBadge status={d.status} />{" "}
									<span className="fw-medium">
										<T id={`webhooks.event.${d.event}`} />
									</span>
								</div>
								<div style={{ overflowWrap: "anywhere" }}>{read(d.body).sentence}</div>
								<div className="small text-secondary" style={{ overflowWrap: "anywhere" }}>
									{formatDateTime(d.createdOn, locale)}
									{d.error && ` · ${d.error}`}
									{d.attempts > 1 && (
										<>
											{" · "}
											<T id="webhooks.attempts" data={{ count: d.attempts }} />
										</>
									)}
									{d.nextAttempt && (
										<>
											{" · "}
											<T
												id="webhooks.next-attempt"
												data={{ date: formatDateTime(d.nextAttempt, locale) }}
											/>
										</>
									)}
								</div>
								<details className="small mt-1">
									<summary>
										<T id="webhooks.message" />
									</summary>
									<pre className="mt-1 mb-0">{read(d.body).text}</pre>
								</details>
							</div>
							<IconButton
								label="webhooks.resend"
								icon={<IconSend size={18} />}
								disabled={busy !== null}
								onClick={() => resend(d)}
							/>
						</div>
					</div>
				))}
			</Modal.Body>
			<Modal.Footer>
				<Button onClick={() => list.refetch()} disabled={list.isFetching}>
					<IconRefresh size={16} className="me-1" />
					<T id="webhooks.refresh" />
				</Button>
				<Button actionType="primary" className="ms-auto" onClick={remove}>
					<T id="action.close" />
				</Button>
			</Modal.Footer>
		</Modal>
	);
});

export { showWebhookDeliveriesModal };
