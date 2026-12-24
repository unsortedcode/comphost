import EasyModal, { type InnerModalProps } from "ez-modal-react";
import { useState } from "react";
import { type SmtpRelayConfig, type SmtpRoute, type SmtpUpstream, saveSmtpRoute } from "src/api/backend";
import { intl, T } from "src/locale";
import { Check, Field, FormDialog, useSaving } from "./FormDialog";

interface ShowProps {
	upstreams: SmtpUpstream[];
	/** The route to edit; none adds one. */
	route?: SmtpRoute;
}

interface Props extends InnerModalProps<SmtpRelayConfig | null>, ShowProps {}

/** Resolves to the relay's settings once saved, else null. */
const showSmtpRouteModal = (props: ShowProps) => EasyModal.show(SmtpRouteModal, props);

/** Add or edit a rule: mail from this sender goes through that server. */
const SmtpRouteModal = EasyModal.create(({ upstreams, route, visible, remove, resolve }: Props) => {
	const saving = useSaving();
	const [match, setMatch] = useState(route?.match || "");
	const [upstreamId, setUpstreamId] = useState(route?.upstreamId || upstreams[0]?.id || 0);
	const [rewriteFrom, setRewriteFrom] = useState(route?.rewriteFrom || "");
	const [keepReplyTo, setKeepReplyTo] = useState(route?.keepReplyTo ?? true);

	const close = (saved: SmtpRelayConfig | null = null) => {
		resolve(saved);
		remove();
	};

	const save = () =>
		saving.run(async () =>
			close(await saveSmtpRoute({ id: route?.id, match, upstreamId, rewriteFrom, keepReplyTo })),
		);

	return (
		<FormDialog
			visible={visible}
			title={<T id={route ? "settings.smtp.edit-route" : "settings.smtp.add-route"} />}
			saving={saving}
			complete={!!match.trim() && !!upstreamId}
			onClose={() => close()}
			onSave={save}
		>
			<div className="row">
				<Field label="settings.smtp.match" cols="col-12" hint={<T id="settings.smtp.match.hint" />}>
					<input
						className="form-control"
						placeholder="app@example.com, @example.com, *"
						value={match}
						onChange={(e) => setMatch(e.target.value)}
					/>
				</Field>
				<Field label="settings.smtp.upstream" cols="col-12">
					<select
						className="form-select"
						value={upstreamId}
						onChange={(e) => setUpstreamId(Number(e.target.value))}
					>
						{upstreams.map((u) => (
							<option key={u.id} value={u.id}>
								{u.name}
							</option>
						))}
					</select>
				</Field>
				<Field
					label="settings.smtp.rewrite-from"
					cols="col-12"
					hint={<T id="settings.smtp.rewrite-from.hint" />}
				>
					<input
						className="form-control"
						placeholder={intl.formatMessage({ id: "settings.smtp.rewrite-from.placeholder" })}
						value={rewriteFrom}
						onChange={(e) => setRewriteFrom(e.target.value)}
					/>
				</Field>
			</div>
			{rewriteFrom && (
				<Check label="settings.smtp.keep-reply-to" checked={keepReplyTo} onChange={setKeepReplyTo} />
			)}
		</FormDialog>
	);
});

export { showSmtpRouteModal };
