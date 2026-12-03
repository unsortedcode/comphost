import { IconKey } from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Alert } from "react-bootstrap";
import { getSecretKeyStatus, removeSecretKeyFile, revealSecretKey } from "src/api/backend";
import { Button } from "src/components";
import { T } from "src/locale";

/**
 * The key stored secrets are sealed with. While it lives in /data/secret.key,
 * a copy of /data opens them; this walks the admin through moving it to
 * COMPHOST_SECRET_KEY in .env, then removing the file.
 */
export default function SecretKey() {
	const queryClient = useQueryClient();
	const status = useQuery({ queryKey: ["secret-key"], queryFn: getSecretKeyStatus });
	const [password, setPassword] = useState("");
	const [line, setLine] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<ReactNode | null>(null);

	const s = status.data;
	if (!s) return null;

	const run = async (fn: () => Promise<void>) => {
		setBusy(true);
		setError(null);
		try {
			await fn();
		} catch (e: any) {
			setError(e.message);
		}
		setBusy(false);
	};

	return (
		<div className="mt-5">
			<h3 className="mb-3">
				<IconKey size={18} className="me-1" />
				<T id="settings.secret-key" />
			</h3>
			<Alert variant="danger" show={!!error} onClose={() => setError(null)} dismissible>
				{error}
			</Alert>
			{s.mismatch && (
				<Alert variant="danger">
					<T id="settings.secret-key.mismatch" />
				</Alert>
			)}
			<p className="text-secondary small">
				<T id="settings.secret-key.help" />
			</p>
			{s.source === "env" ? (
				<p className="small text-green mb-2">
					<T id="settings.secret-key.in-env" />
				</p>
			) : (
				<Alert variant="warning" className="small">
					<T id="settings.secret-key.in-file" data={{ file: s.file }} />
				</Alert>
			)}

			{s.source === "file" &&
				(line ? (
					<div className="mb-2">
						<div className="small mb-1">
							<T id="settings.secret-key.put-in-env" />
						</div>
						<pre className="small user-select-all mb-1">{line}</pre>
						<div className="small text-secondary">
							<T id="settings.secret-key.then" />
						</div>
					</div>
				) : (
					<div className="d-flex flex-wrap gap-2 align-items-center mb-2">
						<input
							type="password"
							className="form-control form-control-sm w-auto"
							autoComplete="current-password"
							placeholder="Your password"
							value={password}
							disabled={busy}
							onChange={(e) => setPassword(e.target.value)}
						/>
						<Button
							size="sm"
							disabled={busy || !password}
							isLoading={busy}
							onClick={() =>
								run(async () => {
									setLine((await revealSecretKey(password)).line);
									setPassword("");
								})
							}
						>
							<T id="settings.secret-key.show" />
						</Button>
					</div>
				))}

			{s.source === "env" && s.fileExists && (
				<div className="d-flex flex-wrap gap-2 align-items-center">
					<span className="small">
						<T
							id={s.envMatchesFile ? "settings.secret-key.file-left" : "settings.secret-key.file-differs"}
							data={{ file: s.file }}
						/>
					</span>
					{s.envMatchesFile && (
						<Button
							size="sm"
							disabled={busy}
							isLoading={busy}
							onClick={() =>
								run(async () => {
									await removeSecretKeyFile();
									queryClient.invalidateQueries({ queryKey: ["secret-key"] });
								})
							}
						>
							<T id="settings.secret-key.remove-file" />
						</Button>
					)}
				</div>
			)}
		</div>
	);
}
