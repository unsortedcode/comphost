import {
	IconCopy,
	IconLink,
	IconPlugConnected,
	IconRefresh,
	IconRefreshOff,
	IconTransfer,
	IconTrash,
} from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import { Alert } from "react-bootstrap";
import {
	createPairingCode,
	getPeers,
	type Peer,
	type PeerScope,
	pairWith,
	refreshPeers,
	setInstanceName,
	stopFollowing,
	testPeer,
	unpair,
} from "src/api/backend";
import { Button, IconButton } from "src/components";
import { useLocaleState } from "src/context";
import { formatDateTime, intl, T } from "src/locale";
import { showCopySettingsModal, showDeleteConfirmModal, showPeerScopesModal, showPeerSyncModal } from "src/modals";
import PeerGroup from "./PeerGroup";
import { PermissionSummary, ScopePicker } from "./PeerScopes";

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
	const [busy, setBusy] = useState("");
	const [error, setError] = useState<ReactNode | null>(null);
	const [notice, setNotice] = useState<ReactNode | null>(null);

	useEffect(() => {
		if (peers.data) setName(peers.data.self);
	}, [peers.data]);

	// What's stored shows at once; what they say of themselves by now follows.
	useEffect(() => {
		refreshPeers()
			.then(() => queryClient.invalidateQueries({ queryKey: ["peers"] }))
			.catch(() => null);
	}, [queryClient]);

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
	const self = peers.data?.self || window.location.hostname;

	const changeScopes = (p: Peer) =>
		showPeerScopesModal({ self, peer: p }).then((saved) => {
			if (!saved) return;
			setError(null);
			setNotice(
				<T id={saved.told ? "peers.scopes-saved" : "peers.scopes-saved-untold"} data={{ name: p.name }} />,
			);
			queryClient.invalidateQueries({ queryKey: ["peers"] });
		});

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
				<div className="mb-4">
					{peers.data.peers.map((p) => (
						<div key={p.id} className="border rounded p-3 mb-3">
							<div className="d-flex align-items-start gap-2 mb-2">
								<div className="flex-fill">
									<div className="fw-bold">{p.name}</div>
									<div className="small text-secondary">
										{p.url}
										{p.meta?.version ? ` · ${p.meta.version}` : ""}
										{" · "}
										<T
											id="settings.peers.seen"
											data={{ at: p.lastSeen ? formatDateTime(p.lastSeen, locale) : "—" }}
										/>
										{p.pinned && (
											<span className="badge bg-yellow-lt ms-1">
												<T id="settings.peers.pinned" />
											</span>
										)}
									</div>
									{p.meta?.introducedBy ? (
										<div className="small text-secondary">
											<T id="peers.introduced" />
										</div>
									) : null}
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
											{p.meta?.sync && !p.meta.sync.ok && (
												<div className="text-red" style={{ overflowWrap: "anywhere" }}>
													{p.meta.sync.error || p.meta.sync.failed?.join("; ")}
												</div>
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
								</div>
								<div className="d-flex gap-1" role="toolbar">
									<IconButton
										label="settings.peers.test"
										icon={<IconPlugConnected size={18} />}
										disabled={!!busy}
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
									/>
									<IconButton
										label="settings.peers.copy-settings"
										icon={<IconTransfer size={18} />}
										disabled={!!busy}
										onClick={() => showCopySettingsModal(p)}
									/>
									{p.role === "follower" ? (
										<IconButton
											label="sync.stop-following"
											icon={<IconRefreshOff size={18} />}
											disabled={!!busy}
											onClick={() =>
												showDeleteConfirmModal({
													title: <T id="sync.stop-following" />,
													onConfirm: () => stopFollowing(p.id).then(() => undefined),
													invalidations: [["peers"]],
													children: (
														<T id="sync.stop-following-confirm" data={{ name: p.name }} />
													),
												})
											}
										/>
									) : (
										<IconButton
											label="sync.action"
											icon={<IconRefresh size={18} />}
											disabled={!!busy}
											onClick={() =>
												showPeerSyncModal(p).then(() =>
													queryClient.invalidateQueries({ queryKey: ["peers"] }),
												)
											}
										/>
									)}
									<IconButton
										label="settings.peers.unpair"
										icon={<IconTrash size={18} />}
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
									/>
								</div>
							</div>
							<PermissionSummary self={self} peer={p} onChange={() => changeScopes(p)} />
						</div>
					))}
				</div>
			) : peers.data ? (
				<p className="text-secondary small mb-4">
					<T id="settings.peers.none" />
				</p>
			) : null}

			{peers.data?.peers.length ? <PeerGroup self={self} peers={peers.data.peers} run={run} busy={busy} /> : null}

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
							<ScopePicker
								heading={<T id="peers.pair-scopes" data={{ self }} />}
								value={inviteScopes}
								onChange={setInviteScopes}
								disabled={!!busy}
							/>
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
						<ScopePicker
							heading={<T id="peers.pair-scopes" data={{ self }} />}
							value={pairScopes}
							onChange={setPairScopes}
							disabled={!!busy}
						/>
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
