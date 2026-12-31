import EasyModal, { type InnerModalProps } from "ez-modal-react";
import { useState } from "react";
import {
	createOtlpDestination,
	OTLP_AUTHS,
	type OtlpAuth,
	type OtlpDestination,
	updateOtlpDestination,
} from "src/api/backend";
import { intl, T } from "src/locale";
import { noAutofill } from "src/modules/NoAutofill";
import { Check, Field, FormDialog, useSaving } from "./FormDialog";

interface ShowProps {
	/** The destination to edit; none adds one. */
	destination?: OtlpDestination;
}

interface Props extends InnerModalProps<boolean>, ShowProps {}

/** Resolves true once something was saved. */
const showOtlpDestinationModal = (props: ShowProps = {}) => EasyModal.show(OtlpDestinationModal, props);

/** Add or edit where metrics and logs are pushed: the address, the sign-in, and what goes there. */
const OtlpDestinationModal = EasyModal.create(({ destination: d, visible, remove, resolve }: Props) => {
	const saving = useSaving();
	const [name, setName] = useState(d?.name || "");
	const [url, setUrl] = useState(d?.url || "");
	const [auth, setAuth] = useState<OtlpAuth>(d?.auth || "basic");
	const [username, setUsername] = useState(d?.username || "");
	const [secret, setSecret] = useState("");
	const [headers, setHeaders] = useState(d?.headers || "");
	const [sendHost, setSendHost] = useState(d?.sendHost ?? true);
	const [sendStacks, setSendStacks] = useState(d?.sendStacks ?? true);
	const [sendLogs, setSendLogs] = useState(d?.sendLogs ?? false);
	const [enabled, setEnabled] = useState(d?.enabled ?? true);

	const close = (saved = false) => {
		resolve(saved);
		remove();
	};

	const stored = !!d?.hasSecret && d.auth === auth;
	const signInOk = auth === "none" || ((stored || !!secret) && (auth !== "basic" || !!username.trim()));

	const save = () =>
		saving.run(async () => {
			const input = {
				name: name.trim(),
				url: url.trim(),
				auth,
				username: auth === "basic" ? username.trim() : "",
				secret,
				headers,
				sendHost,
				sendStacks,
				sendLogs,
				enabled,
			};
			if (d) await updateOtlpDestination(d.id, input);
			else await createOtlpDestination(input);
			close(true);
		});

	return (
		<FormDialog
			visible={visible}
			size="lg"
			title={<T id={d ? "observability.edit" : "observability.add"} />}
			saving={saving}
			complete={!!name.trim() && !!url.trim() && signInOk && (sendHost || sendStacks || sendLogs)}
			onClose={() => close()}
			onSave={save}
		>
			<div className="row">
				<Field label="observability.name" cols="col-md-4">
					<input
						className="form-control"
						maxLength={100}
						value={name}
						placeholder="Grafana"
						onChange={(e) => setName(e.target.value)}
					/>
				</Field>
				<Field label="observability.url" cols="col-md-8" hint={<T id="observability.url.help" />}>
					<input
						className="form-control"
						value={url}
						placeholder="https://prometheus.example.com/api/v1/otlp"
						spellCheck={false}
						onChange={(e) => setUrl(e.target.value)}
						{...noAutofill}
					/>
				</Field>
				<Field label="observability.auth" cols="col-md-4">
					<select
						className="form-select"
						value={auth}
						onChange={(e) => {
							setAuth(e.target.value as OtlpAuth);
							setSecret("");
						}}
					>
						{OTLP_AUTHS.map((a) => (
							<option key={a} value={a}>
								{intl.formatMessage({ id: `observability.auth.${a}` })}
							</option>
						))}
					</select>
				</Field>
				{auth === "basic" && (
					<Field label="observability.username" cols="col-md-4">
						<input
							className="form-control"
							value={username}
							spellCheck={false}
							onChange={(e) => setUsername(e.target.value)}
							{...noAutofill}
						/>
					</Field>
				)}
				{auth !== "none" && (
					<Field
						label={auth === "basic" ? "observability.password" : "observability.token"}
						cols={auth === "basic" ? "col-md-4" : "col-md-8"}
					>
						<input
							type="password"
							className="form-control"
							value={secret}
							placeholder={stored ? intl.formatMessage({ id: "settings.backup.secret-keep" }) : ""}
							onChange={(e) => setSecret(e.target.value)}
							{...noAutofill}
						/>
					</Field>
				)}
			</div>
			{(auth !== "none" || sendLogs) && /^http:/i.test(url.trim()) && (
				<div className="alert alert-warning py-2 small">
					<T id="observability.unencrypted" />
				</div>
			)}
			<Field label="observability.headers" cols="d-block" hint={<T id="observability.headers.help" />}>
				<textarea
					className="form-control font-monospace"
					rows={2}
					value={headers}
					placeholder="X-Scope-OrgID: my-team"
					spellCheck={false}
					onChange={(e) => setHeaders(e.target.value)}
					{...noAutofill}
				/>
			</Field>
			<div className="form-label">
				<T id="observability.sends" />
			</div>
			<Check
				label="observability.host-metrics"
				hint="observability.host-metrics.help"
				checked={sendHost}
				disabled={saving.busy}
				onChange={setSendHost}
			/>
			<Check
				label="observability.stack-metrics"
				hint="observability.stack-metrics.help"
				checked={sendStacks}
				disabled={saving.busy}
				onChange={setSendStacks}
			/>
			<Check
				label="observability.stack-logs"
				hint="observability.stack-logs.help"
				checked={sendLogs}
				disabled={saving.busy}
				onChange={setSendLogs}
			/>
			{sendLogs && !d?.sendLogs && (
				<div className="alert alert-warning py-2 small">
					<T id="observability.stack-logs.private" />
				</div>
			)}
			<div className="mt-3">
				<Check
					label="observability.enabled"
					checked={enabled}
					disabled={saving.busy}
					onChange={setEnabled}
					isSwitch
				/>
			</div>
		</FormDialog>
	);
});

export { showOtlpDestinationModal };
