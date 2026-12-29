import { IconHistory, IconPencil, IconPlus, IconSend, IconTrash, IconWebhook } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Alert } from "react-bootstrap";
import { deleteWebhook, getWebhooks, testWebhook, type Webhook } from "src/api/backend";
import { Button, IconButton, WebhookStatusBadge } from "src/components";
import { useLocaleState } from "src/context";
import { formatDateTime, intl, T } from "src/locale";
import { showDeleteConfirmModal, showWebhookDeliveriesModal, showWebhookModal } from "src/modals";

const queryKey = ["webhooks"];
const DOCS = "https://github.com/unsortedcode/comphost/blob/develop/comphost-docs/WEBHOOKS.md";

const hostOf = (url: string) => {
	try {
		return new URL(url).host;
	} catch {
		return url;
	}
};

/**
 * Webhooks: URLs that get a signed message when something happens, on the
 * server or in a stack. Added and changed in a dialog, tried from the list.
 */
export default function WebhooksSettings() {
	const { locale } = useLocaleState();
	const hooks = useQuery({ queryKey, queryFn: getWebhooks, refetchInterval: 30 * 1000 });
	const [testing, setTesting] = useState<number | null>(null);
	const [result, setResult] = useState<{ name: string; error: string | null } | null>(null);

	const edit = (webhook?: Webhook) =>
		showWebhookModal({ webhook }).then((saved) => {
			if (!saved) return;
			setResult(null);
			hooks.refetch();
		});

	const test = async (h: Webhook) => {
		setTesting(h.id);
		setResult(null);
		try {
			const d = await testWebhook(h.id);
			setResult({ name: h.name, error: d.status === "ok" ? null : d.error });
			hooks.refetch();
		} catch (e: any) {
			setResult({ name: h.name, error: e.message });
		}
		setTesting(null);
	};

	const removeIt = (h: Webhook) =>
		showDeleteConfirmModal({
			tTitle: "webhooks.delete",
			tAction: "action.delete",
			children: <T id="webhooks.delete.confirm" data={{ name: h.name }} />,
			onConfirm: async () => {
				await deleteWebhook(h.id);
				setResult(null);
			},
			invalidations: [queryKey],
		});

	return (
		<div className="card-body">
			<div className="d-flex align-items-center mb-3">
				<h3 className="mb-0">
					<IconWebhook size={18} className="me-1" />
					<T id="settings.webhooks" />
				</h3>
				<Button size="sm" actionType="primary" className="ms-auto" onClick={() => edit()}>
					<IconPlus size={16} className="me-1" />
					<T id="webhooks.add" />
				</Button>
			</div>
			<p className="text-secondary">
				<T id="webhooks.help" />{" "}
				<a href={DOCS} target="_blank" rel="noopener noreferrer">
					<T id="webhooks.docs" />
				</a>
			</p>
			{result && (
				<Alert variant={result.error ? "danger" : "success"} onClose={() => setResult(null)} dismissible>
					<div style={{ overflowWrap: "anywhere" }}>
						<strong>{result.name}:</strong> {result.error || <T id="webhooks.test.ok" />}
					</div>
				</Alert>
			)}
			{hooks.isError && <div className="text-danger">{(hooks.error as Error).message}</div>}
			{hooks.isSuccess && !hooks.data.length && (
				<p className="text-secondary mb-0">
					<T id="webhooks.none" />
				</p>
			)}
			{!!hooks.data?.length && (
				<div className="table-responsive">
					<table className="table table-vcenter card-table">
						<thead>
							<tr>
								<th>
									<T id="webhooks.name" />
								</th>
								<th>
									<T id="webhooks.events" />
								</th>
								<th>
									<T id="webhooks.stacks" />
								</th>
								<th>
									<T id="webhooks.last" />
								</th>
								<th className="w-1" />
							</tr>
						</thead>
						<tbody>
							{hooks.data.map((h) => (
								<tr key={h.id}>
									<td>
										<span className="fw-medium">{h.name}</span>
										{!h.enabled && (
											<span className="badge bg-secondary-lt ms-2">
												<T id="webhooks.off" />
											</span>
										)}
										<div className="small text-secondary" style={{ overflowWrap: "anywhere" }}>
											{hostOf(h.url)}
										</div>
										{h.problem && (
											<span
												className="badge bg-red-lt"
												title={intl.formatMessage({ id: "webhooks.problem.help" })}
											>
												<T id={`webhooks.problem.${h.problem}`} />
											</span>
										)}
										{h.apiKey && (
											<div className="small text-secondary">
												<T id="webhooks.by-key" data={{ name: h.apiKey }} />
											</div>
										)}
									</td>
									<td className="small">
										{h.events.map((e) => (
											<div key={e}>
												<T id={`webhooks.event.${e}`} />
											</div>
										))}
									</td>
									<td>
										{!h.events.some((e) => e.startsWith("stack.")) ? (
											"—"
										) : h.stacks ? (
											<T id="api-keys.stacks.count" data={{ count: h.stacks.length }} />
										) : (
											<T id="stack-choice.all" />
										)}
									</td>
									<td>
										{h.lastDelivery ? (
											<>
												<WebhookStatusBadge status={h.lastDelivery.status} />
												<div className="small text-secondary">
													{formatDateTime(h.lastDelivery.createdOn, locale)}
												</div>
											</>
										) : (
											<span className="text-secondary">
												<T id="webhooks.last.none" />
											</span>
										)}
									</td>
									<td className="text-nowrap">
										<div className="d-flex gap-1 justify-content-end">
											{testing === h.id ? (
												<span className="btn btn-icon disabled">
													<span className="spinner-border spinner-border-sm" role="status" />
												</span>
											) : (
												<IconButton
													label="webhooks.test"
													icon={<IconSend size={18} />}
													onClick={() => test(h)}
													disabled={testing !== null}
												/>
											)}
											<IconButton
												label="webhooks.deliveries"
												icon={<IconHistory size={18} />}
												onClick={() => showWebhookDeliveriesModal(h)}
											/>
											<IconButton
												label="webhooks.edit"
												icon={<IconPencil size={18} />}
												onClick={() => edit(h)}
											/>
											<IconButton
												label="webhooks.delete"
												icon={<IconTrash size={18} />}
												onClick={() => removeIt(h)}
											/>
										</div>
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
		</div>
	);
}
