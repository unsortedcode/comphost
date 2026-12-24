import EasyModal, { type InnerModalProps } from "ez-modal-react";
import { useState } from "react";
import { type SmtpRelayConfig, type SmtpSecurity, type SmtpUpstream, saveSmtpUpstream } from "src/api/backend";
import { intl, T } from "src/locale";
import { noAutofill } from "src/modules/NoAutofill";
import { Field, FormDialog, useSaving } from "./FormDialog";

interface ShowProps {
	/** The server to edit; none adds one. */
	upstream?: SmtpUpstream;
}

interface Props extends InnerModalProps<SmtpRelayConfig | null>, ShowProps {}

const SECURITY: SmtpSecurity[] = ["starttls", "tls", "none"];
const DEFAULT_PORT: Record<SmtpSecurity, string> = { none: "25", starttls: "587", tls: "465" };

/** Resolves to the relay's settings once saved, else null. */
const showSmtpUpstreamModal = (props: ShowProps = {}) => EasyModal.show(SmtpUpstreamModal, props);

/** Add or edit a mail server the relay hands messages to. */
const SmtpUpstreamModal = EasyModal.create(({ upstream, visible, remove, resolve }: Props) => {
	const saving = useSaving();
	const [name, setName] = useState(upstream?.name || "");
	const [host, setHost] = useState(upstream?.host || "");
	const [security, setSecurity] = useState<SmtpSecurity>(upstream?.security || "starttls");
	const [port, setPort] = useState(String(upstream?.port || DEFAULT_PORT.starttls));
	const [username, setUsername] = useState(upstream?.username || "");
	const [password, setPassword] = useState("");

	const close = (saved: SmtpRelayConfig | null = null) => {
		resolve(saved);
		remove();
	};

	const save = () =>
		saving.run(async () =>
			close(
				await saveSmtpUpstream({
					id: upstream?.id,
					name,
					host,
					port: Number(port),
					security,
					username,
					password,
				}),
			),
		);

	return (
		<FormDialog
			visible={visible}
			title={<T id={upstream ? "settings.smtp.edit-upstream" : "settings.smtp.add-upstream"} />}
			saving={saving}
			complete={!!name.trim() && !!host.trim() && Number(port) > 0}
			onClose={() => close()}
			onSave={save}
		>
			<div className="row">
				<Field label="settings.smtp.name" cols="col-12">
					<input className="form-control" value={name} onChange={(e) => setName(e.target.value)} />
				</Field>
				<Field label="settings.smtp.host" cols="col-12">
					<input
						className="form-control"
						placeholder="smtp.example.com"
						value={host}
						onChange={(e) => setHost(e.target.value)}
					/>
				</Field>
				<Field label="settings.smtp.security" cols="col-7">
					<select
						className="form-select"
						value={security}
						onChange={(e) => {
							const next = e.target.value as SmtpSecurity;
							setSecurity(next);
							setPort(DEFAULT_PORT[next]);
						}}
					>
						{SECURITY.map((v) => (
							<option key={v} value={v}>
								{intl.formatMessage({ id: `settings.smtp.security.${v}` })}
							</option>
						))}
					</select>
				</Field>
				<Field label="settings.smtp.port" cols="col-5">
					<input
						type="number"
						min={1}
						max={65535}
						className="form-control"
						value={port}
						onChange={(e) => setPort(e.target.value)}
					/>
				</Field>
				<Field label="settings.smtp.username">
					<input
						{...noAutofill}
						className="form-control"
						value={username}
						onChange={(e) => setUsername(e.target.value)}
					/>
				</Field>
				<Field label="settings.smtp.password">
					<input
						{...noAutofill}
						type="password"
						autoComplete="new-password"
						className="form-control"
						placeholder={
							upstream?.hasPassword ? intl.formatMessage({ id: "settings.smtp.password-keep" }) : ""
						}
						value={password}
						onChange={(e) => setPassword(e.target.value)}
					/>
				</Field>
			</div>
		</FormDialog>
	);
});

export { showSmtpUpstreamModal };
