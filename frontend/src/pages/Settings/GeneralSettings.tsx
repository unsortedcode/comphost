import { IconServer2 } from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import { Alert } from "react-bootstrap";
import { getPeers, setInstanceName } from "src/api/backend";
import { Button } from "src/components";
import { T } from "src/locale";
import SecretKey from "./SecretKey";

/**
 * What this server is called: shown in the header, the browser tab and on the
 * login page instead of "CompHost", and to paired servers.
 */
export default function GeneralSettings() {
	const queryClient = useQueryClient();
	const peers = useQuery({ queryKey: ["peers"], queryFn: getPeers });
	const [name, setName] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<ReactNode | null>(null);
	const [saved, setSaved] = useState(false);

	useEffect(() => {
		if (peers.data) setName(peers.data.self);
	}, [peers.data]);

	const save = async () => {
		setBusy(true);
		setError(null);
		setSaved(false);
		try {
			await setInstanceName(name);
			setSaved(true);
			queryClient.invalidateQueries({ queryKey: ["health"] });
			queryClient.invalidateQueries({ queryKey: ["peers"] });
		} catch (e: any) {
			setError(e.message);
		}
		setBusy(false);
	};

	return (
		<div className="card-body">
			<h3 className="mb-3">
				<IconServer2 size={18} className="me-1" />
				<T id="settings.general" />
			</h3>
			<Alert variant="danger" show={!!error} onClose={() => setError(null)} dismissible>
				{error}
			</Alert>
			<Alert variant="success" show={saved} onClose={() => setSaved(false)} dismissible>
				<T id="settings.general.saved" />
			</Alert>
			<label className="form-label" htmlFor="server-name">
				<T id="settings.general.name" />
			</label>
			<div className="d-flex gap-2" style={{ maxWidth: 520 }}>
				<input
					id="server-name"
					className="form-control"
					value={name}
					maxLength={100}
					placeholder={window.location.hostname}
					onChange={(e) => setName(e.target.value)}
				/>
				<Button
					actionType="primary"
					disabled={busy || name === peers.data?.self}
					isLoading={busy}
					onClick={save}
				>
					<T id="save" />
				</Button>
			</div>
			<small className="form-hint">
				<T id="settings.general.name-help" />
			</small>
			<SecretKey />
		</div>
	);
}
