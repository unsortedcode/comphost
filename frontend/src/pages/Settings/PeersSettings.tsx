import { IconCopy, IconLink, IconPlugConnected, IconRefresh, IconTransfer, IconTrash } from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import { Alert } from "react-bootstrap";
import {
	createPairingCode,
	getPeers,
	type PeerScope,
	pairWith,
	setInstanceName,
	setPeerScopes,
	stopFollowing,
	testPeer,
	unpair,
} from "src/api/backend";
import { Button } from "src/components";
import { useLocaleState } from "src/context";
import { formatDateTime, intl, T } from "src/locale";
import { showCopySettingsModal, showDeleteConfirmModal, showPeerSyncModal } from "src/modals";
import PeerGroup from "./PeerGroup";
import { ScopeBadges, ScopePicker } from "./PeerScopes";

/**
 * Pairing with other CompHost instances: one makes a code, the other pastes
 * it. Paired instances can copy settings between them (and move stacks, from
 * a stack's page).
 */
export default function PeersSettings() {
	const { locale } = useLocaleState();
	const queryClient = useQueryClient();
	const peers = useQuery({ queryKey: ["peers"], queryFn: getPeers });
	const [name, setName] = useState("");
	const [code, setCode] = useState<{ code: string; minutes: number } | null>(null);
	const [paste, setPaste] = useState("");
	const [untrusted, setUntrusted] = useState(false);
	// What the other server may do here: for a code this server makes, and for one it uses.
	const [inviteScopes, setInviteScopes] = useState<PeerScope[]>(["fleet.view"]);
	const [pairScopes, setPairScopes] = useState<PeerScope[]>(["fleet.view"]);
	const [editing, setEditing] = useState(0);
	const [editScopes, setEditScopes] = useState<PeerScope[]>([]);
	const [busy, setBusy] = useState("");
	const [error, setError] = useState<ReactNode | null>(null);
	const [notice, setNotice] = useState<ReactNode | null>(null);

	useEffect(() => {
		if (peers.data) setName(peers.data.self);
	}, [peers.data]);

	const run = async (key: string, fn: () => Promise<ReactNode | undefined>) => {
		setError(null);
		setNotice(null);
		setBusy(key);
		try {
			const msg = await fn();
			if (msg) setNotice(msg);
			queryClient.invalidateQueries({ queryKey: ["peers"] });
		} catch (e: any) {
			setError(e.message);
		}
		setBusy("");
	};

	const origin = window.location.origin;

	return (
		<div className="card-body">
			<h3 className="mb-3">
				<IconLink size={18} className="me-1" />
				<T id="settings.peers" />
			</h3>
			<Alert variant="danger" show={!!error} onClose={() => setError(null)} dismissible>
				{error}
			</Alert>
			<Alert variant="success" show={!!notice} onClose={() => setNotice(null)} dismissible>
				{notice}
			</Alert>
			<p className="text-secondary">
				<T id="settings.peers.help" />
			</p>

			<div className="row g-2 align-items-end mb-4">
				<div className="col">
					<label className="form-label" htmlFor="instance-name">
						<T id="settings.peers.self-name" />
					</label>
					<input
						id="instance-name"
						className="form-control"
						value={name}
						placeholder={window.location.hostname}
						onChange={(e) => setName(e.target.value)}
					/>
				</div>
				<div className="col-auto">
					<Button
						disabled={!!busy || name === peers.data?.self}
						onClick={() =>
							run("name", async () => {
								await setInstanceName(name);
								return undefined;
							})
						}
					>
						<T id="save" />
					</Button>
				</div>
			</div>

			{peers.data?.peers.length ? (
				<table className="table table-sm mb-4">
					<thead>
						<tr>
							<th>
								<T id="settings.peers.instance" />
							</th>
							<th>
								<T id="settings.peers.last-seen" />
							</th>
							<th />
						</tr>
					</thead>
					<tbody>
						{peers.data.peers.map((p) => (
							<tr key={p.id}>
								<td>
									<div>{p.name}</div>
									<div className="small text-secondary">
										{p.url}
										{p.meta?.version ? ` · ${p.meta.version}` : ""}
										{p.pinned && (
											<span className="badge bg-yellow-lt ms-1">
												<T id="settings.peers.pinned" />
											</span>
										)}
									</div>
									{p.role !== "independent" && (
										<div className="small mt-1">
											<span className="badge bg-purple-lt me-1">
												<T id={`sync.role.${p.role}`} data={{ name: p.name }} />
											</span>
											<span className="text-secondary">
												{p.syncCategories
													.map((c) => intl.formatMessage({ id: `peers.category.${c}` }))
													.join(", ")}
											</span>
											{p.meta?.sync && (
												<span
													className={`ms-2 ${p.meta.sync.ok ? "text-secondary" : "text-red"}`}
												>
													<T
														id={p.meta.sync.ok ? "sync.last-ok" : "sync.last-failed"}
														data={{ at: p.meta.sync.at }}
													/>
												</span>
											)}
											{!!p.meta?.sync?.skipped?.length && (
												<span
													className="ms-2 text-secondary"
													title={p.meta.sync.skipped.join(", ")}
												>
													<T id="sync.skipped" data={{ count: p.meta.sync.skipped.length }} />
												</span>
											)}
										</div>
									)}
									<div className="small mt-1">
										<span className="text-secondary me-1">
											<T id="peers.may-here" data={{ name: p.name }} />
										</span>
										<ScopeBadges scopes={p.scopes} />
										<a
											href="#"
											className="ms-1"
											onClick={(e) => {
												e.preventDefault();
												setEditing(editing === p.id ? 0 : p.id);
												setEditScopes(p.scopes);
											}}
										>
											<T id="peers.change" />
										</a>
									</div>
									<div className="small mt-1">
										<span className="text-secondary me-1">
											<T id="peers.may-there" data={{ name: p.name }} />
										</span>
										{p.granted ? (
											<ScopeBadges scopes={p.granted} />
										) : (
											<span className="text-secondary">
												<T id="peers.may-there.unknown" />
											</span>
										)}
									</div>
									{p.meta?.introducedBy ? (
										<div className="small text-secondary mt-1">
											<T id="peers.introduced" />
										</div>
									) : null}
									{editing === p.id && (
										<div className="border rounded p-2 mt-2">
											<div className="small fw-bold mb-1">
												<T id="peers.may-here" data={{ name: p.name }} />
											</div>
											<ScopePicker
												value={editScopes}
												onChange={setEditScopes}
												disabled={!!busy}
											/>
											<div className="d-flex gap-2 mt-1">
												<Button
													size="sm"
													actionType="primary"
													disabled={!!busy}
													isLoading={busy === `scopes-${p.id}`}
													onClick={() =>
														run(`scopes-${p.id}`, async () => {
															const r = await setPeerScopes(p.id, editScopes);
															setEditing(0);
															return (
																<T
																	id={
																		r.told
																			? "peers.scopes-saved"
																			: "peers.scopes-saved-untold"
																	}
																	data={{ name: p.name }}
																/>
															);
														})
													}
												>
													<T id="save" />
												</Button>
												<Button size="sm" disabled={!!busy} onClick={() => setEditing(0)}>
													<T id="cancel" />
												</Button>
											</div>
										</div>
									)}
								</td>
								<td className="small text-nowrap">
									{p.lastSeen ? formatDateTime(p.lastSeen, locale) : "—"}
								</td>
								<td className="text-end text-nowrap">
									<Button
										size="sm"
										disabled={!!busy}
										isLoading={busy === `test-${p.id}`}
										onClick={() =>
											run(`test-${p.id}`, async () => {
												const r = await testPeer(p.id);
												return (
													<T
														id="settings.peers.test-ok"
														data={{ name: r.name || p.name, version: r.version, ms: r.ms }}
													/>
												);
											})
										}
									>
										<IconPlugConnected size={14} className="me-1" />
										<T id="settings.peers.test" />
									</Button>{" "}
									<Button size="sm" disabled={!!busy} onClick={() => showCopySettingsModal(p)}>
										<IconTransfer size={14} className="me-1" />
										<T id="settings.peers.copy-settings" />
									</Button>{" "}
									{p.role === "follower" && (
										<>
											<Button
												size="sm"
												disabled={!!busy}
												onClick={() =>
													showDeleteConfirmModal({
														title: <T id="sync.stop-following" />,
														onConfirm: () => stopFollowing(p.id).then(() => undefined),
														invalidations: [["peers"]],
														children: (
															<T
																id="sync.stop-following-confirm"
																data={{ name: p.name }}
															/>
														),
													})
												}
											>
												<T id="sync.stop-following" />
											</Button>{" "}
										</>
									)}
									{p.role !== "follower" && (
										<>
											<Button
												size="sm"
												disabled={!!busy}
												onClick={() =>
													showPeerSyncModal(p).then(() =>
														queryClient.invalidateQueries({ queryKey: ["peers"] }),
													)
												}
											>
												<IconRefresh size={14} className="me-1" />
												<T id="sync.action" />
											</Button>{" "}
										</>
									)}
									<Button
										size="sm"
										disabled={!!busy}
										onClick={() =>
											showDeleteConfirmModal({
												title: <T id="settings.peers.unpair" />,
												onConfirm: () => unpair(p.id).then(() => undefined),
												invalidations: [["peers"]],
												children: (
													<T id="settings.peers.unpair-confirm" data={{ name: p.name }} />
												),
											})
										}
									>
										<IconTrash size={14} />
									</Button>
								</td>
							</tr>
						))}
					</tbody>
				</table>
			) : peers.data ? (
				<p className="text-secondary small mb-4">
					<T id="settings.peers.none" />
				</p>
			) : null}

			{peers.data?.peers.length ? <PeerGroup peers={peers.data.peers} run={run} busy={busy} /> : null}

			<div className="row g-4">
				<div className="col-md-6">
					<h4>
						<T id="settings.peers.make-code" />
					</h4>
					<p className="text-secondary small">
						<T id="settings.peers.make-code-help" data={{ url: origin }} />
					</p>
					{!code && (
						<div className="mb-2">
							<div className="small fw-bold mb-1">
								<T id="peers.pair-scopes" />
							</div>
							<ScopePicker value={inviteScopes} onChange={setInviteScopes} disabled={!!busy} />
						</div>
					)}
					{code ? (
						<>
							<textarea
								className="form-control font-monospace small mb-2"
								rows={4}
								readOnly
								value={code.code}
							/>
							<div className="d-flex gap-2 align-items-center">
								<Button size="sm" onClick={() => navigator.clipboard?.writeText(code.code)}>
									<IconCopy size={14} className="me-1" />
									<T id="settings.peers.copy" />
								</Button>
								<span className="small text-secondary">
									<T id="settings.peers.code-valid" data={{ minutes: code.minutes }} />
								</span>
							</div>
						</>
					) : (
						<Button
							disabled={!!busy}
							isLoading={busy === "code"}
							onClick={() =>
								run("code", async () => {
									setCode(await createPairingCode(origin, inviteScopes));
									return undefined;
								})
							}
						>
							<T id="settings.peers.make-code" />
						</Button>
					)}
				</div>
				<div className="col-md-6">
					<h4>
						<T id="settings.peers.use-code" />
					</h4>
					<textarea
						className="form-control font-monospace small mb-2"
						rows={4}
						value={paste}
						placeholder="eyJ2Ijox…"
						onChange={(e) => setPaste(e.target.value.trim())}
					/>
					<div className="mb-2">
						<div className="small fw-bold mb-1">
							<T id="peers.pair-scopes" />
						</div>
						<ScopePicker value={pairScopes} onChange={setPairScopes} disabled={!!busy} />
					</div>
					<label className="form-check mb-2">
						<input
							type="checkbox"
							className="form-check-input"
							checked={untrusted}
							onChange={(e) => setUntrusted(e.target.checked)}
						/>
						<span className="form-check-label small">
							<T id="settings.peers.untrusted" />
						</span>
					</label>
					<Button
						actionType="primary"
						disabled={!paste || !!busy}
						isLoading={busy === "pair"}
						onClick={() =>
							run("pair", async () => {
								const p = await pairWith(paste, origin, untrusted, pairScopes);
								setPaste("");
								return <T id="settings.peers.paired" data={{ name: p.name }} />;
							})
						}
					>
						<T id="settings.peers.pair" />
					</Button>
				</div>
			</div>
		</div>
	);
}
