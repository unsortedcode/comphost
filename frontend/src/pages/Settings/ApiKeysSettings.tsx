import { IconKey, IconPlus, IconTrash } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { type ApiKey, getApiKeys, revokeApiKey } from "src/api/backend";
import { Button, IconButton } from "src/components";
import { useLocaleState } from "src/context";
import { formatDateTime, intl, T } from "src/locale";
import { showApiKeyModal, showDeleteConfirmModal } from "src/modals";

const queryKey = ["api-keys"];
const DOCS = "https://github.com/unsortedcode/comphost/blob/develop/comphost-docs/API.md";

/**
 * Keys for scripts and dashboards on /api/v1: each reads, or also operates,
 * all stacks or chosen ones. Made in a dialog that shows the key once.
 */
export default function ApiKeysSettings() {
	const { locale } = useLocaleState();
	const keys = useQuery({ queryKey, queryFn: getApiKeys });

	const add = () =>
		showApiKeyModal().then((made) => {
			if (made) keys.refetch();
		});

	const revoke = (k: ApiKey) =>
		showDeleteConfirmModal({
			tTitle: "api-keys.revoke",
			tAction: "api-keys.revoke",
			children: <T id="api-keys.revoke-confirm" data={{ name: k.name }} />,
			onConfirm: async () => {
				await revokeApiKey(k.id);
			},
			invalidations: [queryKey],
		});

	const when = (v: string | null) => (v ? formatDateTime(v, locale) : null);

	return (
		<div className="card-body">
			<div className="d-flex align-items-center mb-3">
				<h3 className="mb-0">
					<IconKey size={18} className="me-1" />
					<T id="settings.api-keys" />
				</h3>
				<Button size="sm" actionType="primary" className="ms-auto" onClick={add}>
					<IconPlus size={16} className="me-1" />
					<T id="api-keys.add" />
				</Button>
			</div>
			<p className="text-secondary">
				<T id="api-keys.help" />{" "}
				<a href={DOCS} target="_blank" rel="noopener noreferrer">
					<T id="api-keys.docs" />
				</a>
			</p>
			{keys.isError && <div className="text-danger">{(keys.error as Error).message}</div>}
			{keys.isSuccess && !keys.data.length && (
				<p className="text-secondary mb-0">
					<T id="api-keys.none" />
				</p>
			)}
			{!!keys.data?.length && (
				<div className="table-responsive">
					<table className="table table-vcenter card-table">
						<thead>
							<tr>
								<th>
									<T id="api-keys.name" />
								</th>
								<th>
									<T id="api-keys.owner" />
								</th>
								<th>
									<T id="api-keys.level" />
								</th>
								<th>
									<T id="api-keys.stacks" />
								</th>
								<th>
									<T id="api-keys.expires" />
								</th>
								<th>
									<T id="api-keys.last-used" />
								</th>
								<th />
							</tr>
						</thead>
						<tbody>
							{keys.data.map((k) => (
								<tr key={k.id}>
									<td>
										{k.name}
										<div className="small text-secondary font-monospace">{k.prefix}…</div>
									</td>
									<td>
										{k.owner}
										{k.ownerProblem && (
											<div>
												<span
													className="badge bg-red-lt"
													title={intl.formatMessage({ id: "api-keys.off.help" })}
												>
													<T id={`api-keys.off.${k.ownerProblem}`} />
												</span>
											</div>
										)}
									</td>
									<td>
										<span
											className={`badge ${k.level === "operate" ? "bg-orange-lt" : "bg-azure-lt"}`}
										>
											<T id={`api-keys.level.${k.level}`} />
										</span>
										{k.webhooks && (
											<span className="badge bg-purple-lt ms-1">
												<T id="settings.webhooks" />
											</span>
										)}
									</td>
									<td>
										{k.stacks ? (
											<T id="api-keys.stacks.count" data={{ count: k.stacks.length }} />
										) : (
											<T id="stack-choice.all" />
										)}
									</td>
									<td>
										{k.expired ? (
											<span className="badge bg-red-lt">
												<T id="api-keys.expired" />
											</span>
										) : k.expiresOn ? (
											when(k.expiresOn)
										) : (
											<T id="api-keys.expires.never" />
										)}
									</td>
									<td>
										{k.lastUsedOn ? (
											<>
												{when(k.lastUsedOn)}
												{k.lastUsedIp && (
													<div className="small text-secondary">{k.lastUsedIp}</div>
												)}
											</>
										) : (
											<span className="text-secondary">
												<T id="api-keys.never-used" />
											</span>
										)}
									</td>
									<td className="text-end">
										<IconButton
											label="api-keys.revoke"
											icon={<IconTrash size={18} />}
											className="btn-ghost-danger"
											onClick={() => revoke(k)}
										/>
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
