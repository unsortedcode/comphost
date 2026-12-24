import { IconMail, IconPencil, IconPlugConnected, IconPlus, IconSend, IconTrash } from "@tabler/icons-react";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { Alert } from "react-bootstrap";
import { Link } from "react-router-dom";
import {
	deleteSmtpRoute,
	deleteSmtpUpstream,
	getSmtpRelay,
	type SmtpRelayConfig,
	type SmtpRoute,
	type SmtpUpstream,
	setSmtpRelay,
	testSmtpUpstream,
} from "src/api/backend";
import { Button, IconButton, ManagedNotice } from "src/components";
import { useLocaleState } from "src/context";
import { formatDateTime, T } from "src/locale";
import { showDeleteConfirmModal, showSmtpRouteModal, showSmtpTestModal, showSmtpUpstreamModal } from "src/modals";

/**
 * The SMTP relay hosted services reach as smtp:25 on the comphost network.
 * Mail goes to one of the upstream servers below, picked by sender address;
 * a route can rewrite the sender to one that upstream accepts. Servers and
 * routes are added and changed in dialogs.
 */
export default function SmtpSettings() {
	const { locale } = useLocaleState();
	const [cfg, setCfg] = useState<SmtpRelayConfig | null>(null);
	const [error, setError] = useState<ReactNode | null>(null);
	const [notice, setNotice] = useState<ReactNode | null>(null);
	const [busy, setBusy] = useState(false);

	const load = useCallback(
		() =>
			getSmtpRelay()
				.then(setCfg)
				.catch((e) => setError(e.message)),
		[],
	);
	useEffect(() => {
		load();
	}, [load]);

	// Every change returns the whole config; show it, or the server's message.
	const run = async (fn: () => Promise<SmtpRelayConfig | undefined>) => {
		setError(null);
		setNotice(null);
		setBusy(true);
		try {
			const next = await fn();
			if (next) setCfg(next);
		} catch (e: any) {
			setError(e.message);
		}
		setBusy(false);
	};

	if (!cfg) {
		return (
			<div className="card-body">
				{error ? (
					<Alert variant="danger">{error}</Alert>
				) : (
					<span className="spinner-border spinner-border-sm" />
				)}
			</div>
		);
	}

	const upstreamName = (id: number) => cfg.upstreams.find((u) => u.id === id)?.name ?? `#${id}`;
	/** A dialog that saved hands back the new settings. */
	const show = (saved: SmtpRelayConfig | null) => {
		if (!saved) return;
		setNotice(null);
		setError(null);
		setCfg(saved);
	};
	const editUpstream = (upstream?: SmtpUpstream) => showSmtpUpstreamModal({ upstream }).then(show);
	const editRoute = (route?: SmtpRoute) => showSmtpRouteModal({ upstreams: cfg.upstreams, route }).then(show);
	const removeUpstream = (u: SmtpUpstream) =>
		showDeleteConfirmModal({
			tTitle: "settings.smtp.remove-upstream",
			tAction: "action.remove",
			children: <T id="settings.smtp.remove-upstream.confirm" data={{ name: u.name }} />,
			onConfirm: async () => show(await deleteSmtpUpstream(u.id)),
		});
	const removeRoute = (r: SmtpRoute) =>
		showDeleteConfirmModal({
			tTitle: "settings.smtp.remove-route",
			tAction: "action.remove",
			children: <T id="settings.smtp.remove-route.confirm" data={{ match: r.match }} />,
			onConfirm: async () => show(await deleteSmtpRoute(r.id)),
		});
	const testUpstream = (id: number) =>
		run(async () => {
			const r = await testSmtpUpstream(id);
			if (r.ok) setNotice(<T id="settings.smtp.test-ok" data={{ name: upstreamName(id) }} />);
			else throw new Error(r.error);
		});
	const sendTest = () =>
		showSmtpTestModal().then((sent) => {
			if (!sent) return;
			setError(null);
			setNotice(<T id="settings.smtp.send-ok" data={{ upstream: sent.upstream, from: sent.from }} />);
			load();
		});

	const s = cfg.status;
	return (
		<div className="card-body">
			<h3 className="mb-3">
				<IconMail size={18} className="me-1" />
				<T id="settings.smtp" />
			</h3>
			<ManagedNotice category="mail-relay" />
			<Alert variant="danger" show={!!error} onClose={() => setError(null)} dismissible>
				{error}
			</Alert>
			<Alert variant="success" show={!!notice} onClose={() => setNotice(null)} dismissible>
				{notice}
			</Alert>
			<p className="text-secondary">
				<T id="settings.smtp.help" />
			</p>

			<label className="form-check form-switch mb-2">
				<input
					className="form-check-input"
					type="checkbox"
					checked={cfg.enabled}
					disabled={busy}
					onChange={(e) => run(() => setSmtpRelay({ enabled: e.target.checked }))}
				/>
				<span className="form-check-label">
					<T id="settings.smtp.enabled" />
				</span>
			</label>
			{cfg.enabled ? (
				<div className="d-flex flex-wrap align-items-center gap-2 mb-2">
					<label className="small text-secondary mb-0" htmlFor="systemFrom">
						<T id="settings.smtp.system-from" />
					</label>
					<input
						id="systemFrom"
						className="form-control form-control-sm w-auto"
						placeholder="comphost@example.com"
						defaultValue={cfg.systemFrom}
						onBlur={(e) => {
							if (e.target.value.trim() !== cfg.systemFrom) {
								run(() => setSmtpRelay({ systemFrom: e.target.value.trim() }));
							}
						}}
					/>
				</div>
			) : null}
			{cfg.enabled ? (
				<div className="small mb-4">
					{s.error ? (
						<div className="text-red">{s.error}</div>
					) : (
						<div className={s.listening ? "text-green" : "text-secondary"}>
							<T id={s.listening ? "settings.smtp.listening" : "settings.smtp.not-listening"} />
							{s.subnet ? (
								<span className="text-secondary">
									{" "}
									<T id="settings.smtp.subnet" data={{ subnet: s.subnet }} />
								</span>
							) : null}
						</div>
					)}
					{s.alias === "conflict" ? (
						<div className="text-orange">
							<T id="settings.smtp.alias-conflict" />
						</div>
					) : null}
					{s.alias === "unknown" ? (
						<div className="text-secondary">
							<T id="settings.smtp.alias-unknown" />
						</div>
					) : null}
				</div>
			) : (
				<div className="mb-4" />
			)}

			{cfg.enabled ? (
				<div className="mb-4">
					<h4>
						<T id="settings.smtp.who" />
					</h4>
					<p className="text-secondary small mb-2">
						<T id="settings.smtp.who-help" />
					</p>
					{cfg.stacks.length > 0 ? (
						<table className="table table-sm small mb-2">
							<tbody>
								{cfg.stacks.map((st) => (
									<tr key={st.stackId}>
										<td>
											<Link to={`/stacks/${st.stackId}`}>{st.name}</Link>
										</td>
										<td className="text-secondary">
											{st.senders.length ? (
												st.senders.join(", ")
											) : (
												<T id="settings.smtp.any-sender" />
											)}
										</td>
									</tr>
								))}
							</tbody>
						</table>
					) : (
						<div className="small text-secondary mb-2">
							<T id="settings.smtp.no-stacks" />
						</div>
					)}
					<label className="form-check form-switch mb-0">
						<input
							className="form-check-input"
							type="checkbox"
							checked={cfg.allowOtherContainers}
							disabled={busy}
							onChange={(e) => run(() => setSmtpRelay({ allowOtherContainers: e.target.checked }))}
						/>
						<span className="form-check-label">
							<T id="settings.smtp.other-containers" />
						</span>
					</label>
				</div>
			) : null}

			<div className="d-flex align-items-center mb-2">
				<h4 className="mb-0">
					<T id="settings.smtp.upstreams" />
				</h4>
				<Button size="sm" actionType="primary" className="ms-auto" onClick={() => editUpstream()}>
					<IconPlus size={16} className="me-1" />
					<T id="settings.smtp.add-upstream" />
				</Button>
			</div>
			{cfg.upstreams.length > 0 ? (
				<div className="table-responsive mb-4">
					<table className="table table-vcenter card-table">
						<thead>
							<tr>
								<th>
									<T id="settings.smtp.name" />
								</th>
								<th>
									<T id="settings.smtp.host" />
								</th>
								<th>
									<T id="settings.smtp.username" />
								</th>
								<th className="w-1" />
							</tr>
						</thead>
						<tbody>
							{cfg.upstreams.map((u) => (
								<tr key={u.id}>
									<td className="fw-medium">{u.name}</td>
									<td>
										{u.host}:{u.port}
										<div className="small text-secondary">
											<T id={`settings.smtp.security.${u.security}`} />
										</div>
									</td>
									<td className="text-secondary">{u.username || "—"}</td>
									<td className="text-nowrap">
										<div className="d-flex gap-1">
											<IconButton
												label="settings.smtp.test-upstream"
												icon={<IconPlugConnected size={18} />}
												onClick={() => testUpstream(u.id)}
												disabled={busy}
											/>
											<IconButton
												label="settings.smtp.edit-upstream"
												icon={<IconPencil size={18} />}
												onClick={() => editUpstream(u)}
												disabled={busy}
											/>
											<IconButton
												label="settings.smtp.remove-upstream"
												icon={<IconTrash size={18} />}
												onClick={() => removeUpstream(u)}
												disabled={busy}
											/>
										</div>
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			) : (
				<p className="text-secondary mb-4">
					<T id="settings.smtp.no-upstreams" />
				</p>
			)}

			<div className="d-flex align-items-center mb-2">
				<h4 className="mb-0">
					<T id="settings.smtp.routes" />
				</h4>
				{cfg.upstreams.length > 0 && (
					<Button size="sm" actionType="primary" className="ms-auto" onClick={() => editRoute()}>
						<IconPlus size={16} className="me-1" />
						<T id="settings.smtp.add-route" />
					</Button>
				)}
			</div>
			<p className="text-secondary small">
				<T id="settings.smtp.routes.help" />
			</p>
			{cfg.routes.length > 0 ? (
				<div className="table-responsive mb-4">
					<table className="table table-vcenter card-table">
						<thead>
							<tr>
								<th>
									<T id="settings.smtp.match" />
								</th>
								<th>
									<T id="settings.smtp.upstream" />
								</th>
								<th>
									<T id="settings.smtp.rewrite-from" />
								</th>
								<th className="w-1" />
							</tr>
						</thead>
						<tbody>
							{cfg.routes.map((r) => (
								<tr key={r.id}>
									<td className="fw-medium">{r.match}</td>
									<td>{upstreamName(r.upstreamId)}</td>
									<td className="text-secondary">
										{r.rewriteFrom ? (
											<T
												id={
													r.keepReplyTo
														? "settings.smtp.rewrites-keep"
														: "settings.smtp.rewrites"
												}
												data={{ address: r.rewriteFrom }}
											/>
										) : (
											"—"
										)}
									</td>
									<td className="text-nowrap">
										<div className="d-flex gap-1">
											<IconButton
												label="settings.smtp.edit-route"
												icon={<IconPencil size={18} />}
												onClick={() => editRoute(r)}
												disabled={busy}
											/>
											<IconButton
												label="settings.smtp.remove-route"
												icon={<IconTrash size={18} />}
												onClick={() => removeRoute(r)}
												disabled={busy}
											/>
										</div>
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			) : (
				<p className="text-secondary mb-4">
					<T id="settings.smtp.no-routes" />
				</p>
			)}

			{cfg.enabled && cfg.routes.length > 0 && (
				<Button className="mb-4" onClick={sendTest} disabled={busy}>
					<IconSend size={16} className="me-1" />
					<T id="settings.smtp.send-test" />
				</Button>
			)}

			{cfg.recent.length > 0 && (
				<>
					<h4>
						<T id="settings.smtp.recent" />
					</h4>
					<table className="table table-sm small">
						<tbody>
							{cfg.recent.map((m) => (
								<tr key={`${m.at}-${m.from}`}>
									<td className="text-secondary text-nowrap">{formatDateTime(m.at, locale)}</td>
									<td>
										{m.from || "<>"}
										{m.stack ? <span className="text-secondary"> ({m.stack})</span> : null}
									</td>
									<td className={m.ok ? "text-green" : "text-red"}>
										{m.ok ? `→ ${m.upstream} (${m.route})` : m.error}
										{m.test ? (
											<span className="badge bg-secondary-lt ms-1">
												<T id="settings.smtp.test" />
											</span>
										) : null}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</>
			)}
		</div>
	);
}
