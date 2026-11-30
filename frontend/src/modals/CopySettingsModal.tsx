import { useQuery } from "@tanstack/react-query";
import EasyModal, { type InnerModalProps } from "ez-modal-react";
import { type ReactNode, useEffect, useState } from "react";
import { Alert } from "react-bootstrap";
import Modal from "react-bootstrap/Modal";
import {
	getTransferCategories,
	type Peer,
	type TransferChoice,
	type TransferPreview,
	type TransferResult,
	transferSettings,
} from "src/api/backend";
import { Button } from "src/components";
import { intl, T } from "src/locale";

type Props = InnerModalProps & { peer: Peer };

/**
 * Copy settings to or from a paired instance: choose what, see how each item
 * compares on the receiving side, choose per item, apply.
 */
const showCopySettingsModal = (peer: Peer) => EasyModal.show(CopySettingsModal, { peer });

const STATUS_BADGE: Record<string, string> = { new: "bg-green-lt", same: "bg-secondary-lt", differs: "bg-yellow-lt" };

const CopySettingsModal = EasyModal.create(({ visible, remove, resolve, peer }: Props) => {
	const categories = useQuery({ queryKey: ["transfer-categories"], queryFn: getTransferCategories });
	const [direction, setDirection] = useState<"send" | "fetch">("fetch");
	const [chosen, setChosen] = useState<string[]>([]);
	const [preview, setPreview] = useState<TransferPreview | null>(null);
	const [choices, setChoices] = useState<Record<string, TransferChoice>>({});
	const [result, setResult] = useState<TransferResult | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<ReactNode | null>(null);

	useEffect(() => {
		if (categories.data && !chosen.length) {
			setChosen(categories.data.filter((c) => c.key !== "users").map((c) => c.key));
		}
	}, [categories.data, chosen.length]);

	const close = () => {
		resolve();
		remove();
	};

	const step = async (which: "preview" | "apply") => {
		setError(null);
		setBusy(true);
		try {
			if (which === "preview") {
				const p = (await transferSettings(peer.id, direction, "preview", chosen)) as TransferPreview;
				// New items are created unless unticked; differing ones are left alone unless chosen.
				const initial: Record<string, TransferChoice> = {};
				for (const c of p.categories) {
					for (const i of c.items) {
						if (i.status !== "same") initial[`${c.key}:${i.key}`] = i.status === "new" ? "replace" : "skip";
					}
				}
				setChoices(initial);
				setPreview(p);
			} else {
				setResult((await transferSettings(peer.id, direction, "apply", chosen, choices)) as TransferResult);
			}
		} catch (e: any) {
			setError(e.message);
		}
		setBusy(false);
	};

	const counts = preview
		? preview.categories
				.flatMap((c) => c.items)
				.reduce<Record<string, number>>((acc, i) => {
					acc[i.status] = (acc[i.status] || 0) + 1;
					return acc;
				}, {})
		: {};
	const anything = Object.values(choices).some((c) => c !== "skip");

	return (
		<Modal show={visible} onHide={busy ? undefined : close} size="lg">
			<Modal.Header closeButton={!busy}>
				<Modal.Title>
					<T id="peers.copy.title" data={{ name: peer.name }} />
				</Modal.Title>
			</Modal.Header>
			<Modal.Body>
				<Alert variant="danger" show={!!error} onClose={() => setError(null)} dismissible>
					{error}
				</Alert>

				{!preview && !result && (
					<>
						<div className="btn-group w-100 mb-3">
							{(["fetch", "send"] as const).map((d) => (
								<button
									key={d}
									type="button"
									className={`btn ${direction === d ? "btn-primary" : "btn-outline-primary"}`}
									onClick={() => setDirection(d)}
								>
									<T id={`peers.copy.${d}`} data={{ name: peer.name }} />
								</button>
							))}
						</div>
						{(categories.data || []).map((c) => (
							<label key={c.key} className="form-check">
								<input
									type="checkbox"
									className="form-check-input"
									checked={chosen.includes(c.key)}
									onChange={(e) =>
										setChosen((cur) =>
											e.target.checked ? [...cur, c.key] : cur.filter((k) => k !== c.key),
										)
									}
								/>
								<span className="form-check-label">
									<strong>
										<T id={`peers.category.${c.key}`} />
									</strong>
									<span className="d-block small text-secondary">{c.help}</span>
								</span>
							</label>
						))}
					</>
				)}

				{preview && !result && (
					<>
						<p className="small text-secondary">
							<T
								id="peers.copy.summary"
								data={{ new: counts.new || 0, differs: counts.differs || 0, same: counts.same || 0 }}
							/>
						</p>
						{preview.notes.map((n) => (
							<Alert key={n} variant="info" className="py-2">
								{n}
							</Alert>
						))}
						{preview.categories.map((c) => (
							<div key={c.key} className="mb-3">
								<h4 className="mb-1">
									<T id={`peers.category.${c.key}`} />
								</h4>
								{c.items.length ? (
									<table className="table table-sm small mb-0">
										<tbody>
											{c.items.map((i) => {
												const k = `${c.key}:${i.key}`;
												return (
													<tr key={k}>
														<td>
															{i.name}
															{i.detail && <div className="text-warning">{i.detail}</div>}
														</td>
														<td>
															<span className={`badge ${STATUS_BADGE[i.status]}`}>
																<T id={`peers.status.${i.status}`} />
															</span>
														</td>
														<td className="text-end" style={{ width: 200 }}>
															{i.status === "new" && (
																<label className="form-check form-check-inline m-0">
																	<input
																		type="checkbox"
																		className="form-check-input"
																		checked={choices[k] !== "skip"}
																		onChange={(e) =>
																			setChoices((cur) => ({
																				...cur,
																				[k]: e.target.checked
																					? "replace"
																					: "skip",
																			}))
																		}
																	/>
																	<span className="form-check-label">
																		<T id="peers.choice.create" />
																	</span>
																</label>
															)}
															{i.status === "differs" && (
																<select
																	className="form-select form-select-sm"
																	value={choices[k] || "skip"}
																	onChange={(e) =>
																		setChoices((cur) => ({
																			...cur,
																			[k]: e.target.value as TransferChoice,
																		}))
																	}
																>
																	<option value="skip">
																		{intl.formatMessage({
																			id: "peers.choice.keep",
																		})}
																	</option>
																	<option value="replace">
																		{intl.formatMessage({
																			id: "peers.choice.replace",
																		})}
																	</option>
																	{c.rename && (
																		<option value="rename">
																			{intl.formatMessage({
																				id: "peers.choice.rename",
																			})}
																		</option>
																	)}
																</select>
															)}
														</td>
													</tr>
												);
											})}
										</tbody>
									</table>
								) : (
									<p className="small text-secondary mb-0">
										<T id="peers.copy.empty" />
									</p>
								)}
							</div>
						))}
					</>
				)}

				{result && (
					<>
						<table className="table table-sm small">
							<tbody>
								{result.applied
									.filter((a) => a.action !== "kept" || a.note)
									.map((a) => (
										<tr key={`${a.category}:${a.key}`}>
											<td>
												<T id={`peers.category.${a.category}`} />
											</td>
											<td>{a.name}</td>
											<td className={a.action === "failed" ? "text-red" : ""}>
												{a.action}
												{a.note ? ` — ${a.note}` : ""}
											</td>
										</tr>
									))}
							</tbody>
						</table>
						{result.users.length > 0 && (
							<Alert variant="warning">
								<T id="peers.copy.users-created" />
								<ul className="mb-0 mt-2 font-monospace small">
									{result.users.map((u) => (
										<li key={u.email}>
											{u.email}: {u.password}
										</li>
									))}
								</ul>
							</Alert>
						)}
					</>
				)}
			</Modal.Body>
			<Modal.Footer>
				{result ? (
					<Button actionType="primary" onClick={close}>
						<T id="action.close" />
					</Button>
				) : preview ? (
					<>
						<Button disabled={busy} onClick={() => setPreview(null)}>
							<T id="peers.copy.back" />
						</Button>
						<Button
							actionType="primary"
							disabled={busy || !anything}
							isLoading={busy}
							onClick={() => step("apply")}
						>
							<T id="peers.copy.apply" />
						</Button>
					</>
				) : (
					<>
						<Button disabled={busy} onClick={close}>
							<T id="cancel" />
						</Button>
						<Button
							actionType="primary"
							disabled={busy || !chosen.length}
							isLoading={busy}
							onClick={() => step("preview")}
						>
							<T id="peers.copy.preview" />
						</Button>
					</>
				)}
			</Modal.Footer>
		</Modal>
	);
});

export { showCopySettingsModal };
