import { IconShieldCheck } from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import Alert from "react-bootstrap/Alert";
import {
	getStackStandby,
	type MoveTarget,
	removeStackStandby,
	saveStackStandby,
	syncStackStandby,
} from "src/api/backend";
import { Button } from "src/components";
import { T } from "src/locale";

/**
 * A warm standby of this stack on a paired server: refreshed every few
 * minutes, watched from there, started there by hand if this server fails.
 */
export default function StandbyCard({ stackId, peers }: { stackId: number; peers: MoveTarget[] }) {
	const queryClient = useQueryClient();
	const standby = useQuery({ queryKey: ["stack", stackId, "standby"], queryFn: () => getStackStandby(stackId) });
	const [peerId, setPeerId] = useState(peers[0]?.id || 0);
	const [interval, setIntervalMinutes] = useState(15);
	const [enabled, setEnabled] = useState(true);
	const [exposures, setExposures] = useState(true);
	const [cloudflare, setCloudflare] = useState(false);
	const [busy, setBusy] = useState(false);
	const [progress, setProgress] = useState<string[]>([]);
	const [error, setError] = useState<ReactNode | null>(null);
	const [notice, setNotice] = useState<ReactNode | null>(null);

	useEffect(() => {
		const s = standby.data;
		if (!s) return;
		setPeerId(s.peerId);
		setIntervalMinutes(s.intervalMinutes);
		setEnabled(!!s.enabled);
		setExposures(!!s.exposures);
		setCloudflare(!!s.cloudflare);
	}, [standby.data]);

	const run = async (fn: () => Promise<unknown>, done?: ReactNode) => {
		setError(null);
		setNotice(null);
		setBusy(true);
		try {
			await fn();
			if (done) setNotice(done);
		} catch (e: any) {
			setError(e.message);
		}
		setBusy(false);
		queryClient.invalidateQueries({ queryKey: ["stack", stackId, "standby"] });
	};

	const s = standby.data;
	return (
		<div className="card mb-4">
			<div className="card-header">
				<h3 className="card-title">
					<IconShieldCheck size={18} className="me-1" />
					<T id="standby.title" />
				</h3>
				{s && (
					<div className="card-actions small">
						{s.lastStatus === "failed" ? (
							<span className="badge bg-red-lt">
								<T id="standby.status.failed" data={{ at: s.lastSync ?? "" }} />
							</span>
						) : s.lastSync ? (
							<span className="text-secondary">
								<T id="standby.status.ok" data={{ at: s.lastSync ?? "", peer: s.peerName ?? "" }} />
							</span>
						) : null}
					</div>
				)}
			</div>
			<div className="card-body">
				<Alert variant="danger" show={!!error} onClose={() => setError(null)} dismissible>
					{error}
				</Alert>
				<Alert variant="success" show={!!notice} onClose={() => setNotice(null)} dismissible>
					{notice}
				</Alert>
				{s?.error && s.lastStatus === "failed" && <div className="text-red small mb-2">{s.error}</div>}
				<p className="text-secondary small">
					<T id="standby.help" />
				</p>
				<div className="row g-2 align-items-end mb-2">
					<div className="col-md-5">
						<label className="form-label" htmlFor="standby-peer">
							<T id="standby.on" />
						</label>
						<select
							id="standby-peer"
							className="form-select"
							value={peerId}
							disabled={busy}
							onChange={(e) => setPeerId(Number(e.target.value))}
						>
							{peers.map((p) => (
								<option key={p.id} value={p.id}>
									{p.name}
								</option>
							))}
						</select>
					</div>
					<div className="col-md-3">
						<label className="form-label" htmlFor="standby-interval">
							<T id="standby.every" />
						</label>
						<div className="input-group">
							<input
								id="standby-interval"
								type="number"
								min={1}
								max={1440}
								className="form-control"
								value={interval}
								disabled={busy}
								onChange={(e) => setIntervalMinutes(Number(e.target.value) || 15)}
							/>
							<span className="input-group-text">
								<T id="standby.minutes" />
							</span>
						</div>
					</div>
				</div>
				{[
					["standby.enabled", enabled, setEnabled],
					["standby.exposures", exposures, setExposures],
					["standby.cloudflare", cloudflare, setCloudflare],
				].map(([label, value, set]) => (
					<label key={label as string} className="form-check">
						<input
							type="checkbox"
							className="form-check-input"
							checked={value as boolean}
							disabled={busy}
							onChange={(e) => (set as (v: boolean) => void)(e.target.checked)}
						/>
						<span className="form-check-label">
							<T id={label as string} />
						</span>
					</label>
				))}
				<p className="small text-secondary mt-2">
					<T id="standby.loss" data={{ minutes: interval }} />
				</p>
				<div className="d-flex gap-2">
					<Button
						size="sm"
						actionType="primary"
						disabled={busy || !peerId}
						onClick={() =>
							run(
								() =>
									saveStackStandby(stackId, {
										peerId,
										intervalMinutes: interval,
										enabled,
										exposures,
										cloudflare,
									}),
								<T id="standby.saved" />,
							)
						}
					>
						<T id="save" />
					</Button>
					{s && (
						<>
							<Button
								size="sm"
								disabled={busy}
								isLoading={busy && progress.length > 0}
								onClick={() =>
									run(
										async () => {
											setProgress([]);
											await syncStackStandby(stackId, (line) => setProgress((p) => [...p, line]));
										},
										<T id="standby.synced" />,
									)
								}
							>
								<T id="standby.sync-now" />
							</Button>
							<Button size="sm" disabled={busy} onClick={() => run(() => removeStackStandby(stackId))}>
								<T id="standby.remove" />
							</Button>
						</>
					)}
				</div>
				{progress.length > 0 && (
					<pre
						className="small bg-dark text-light p-2 mt-3 mb-0"
						style={{ maxHeight: 200, overflow: "auto" }}
					>
						{progress.join("\n")}
					</pre>
				)}
			</div>
		</div>
	);
}
