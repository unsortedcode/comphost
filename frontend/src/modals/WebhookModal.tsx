import EasyModal, { type InnerModalProps } from "ez-modal-react";
import { useState } from "react";
import {
	createWebhook,
	renewWebhookSecret,
	SERVER_EVENTS,
	STACK_EVENTS,
	updateWebhook,
	type Webhook,
	type WebhookEvent,
} from "src/api/backend";
import { Button } from "src/components";
import { intl, T } from "src/locale";
import { noAutofill } from "src/modules/NoAutofill";
import { Check, Field, FormDialog, useSaving } from "./FormDialog";
import { ShownOnceModal } from "./ShownOnceModal";
import { StackChoice } from "./StackChoice";

interface ShowProps {
	/** The webhook to edit; none adds one. */
	webhook?: Webhook;
}

interface Props extends InnerModalProps<boolean>, ShowProps {}

/** Resolves true once something was saved. */
const showWebhookModal = (props: ShowProps = {}) => EasyModal.show(WebhookModal, props);

/** Add or edit a webhook: where to send, which events, for which stacks. A new one's secret is shown once. */
const WebhookModal = EasyModal.create(({ webhook, visible, remove, resolve }: Props) => {
	const saving = useSaving();
	const [name, setName] = useState(webhook?.name || "");
	const [url, setUrl] = useState(webhook?.url || "");
	const [events, setEvents] = useState<WebhookEvent[]>(webhook?.events || []);
	const [stacks, setStacks] = useState<number[] | null>(webhook?.stacks ?? null);
	const [percent, setPercent] = useState(String(webhook?.storagePercent ?? 10));
	const [enabled, setEnabled] = useState(webhook?.enabled ?? true);
	const [secret, setSecret] = useState<string | null>(null);

	const close = (saved = false) => {
		resolve(saved);
		remove();
	};

	const forStacks = STACK_EVENTS.some((e) => events.includes(e));
	const forStorage = events.includes("storage.low");
	const percentOk = !forStorage || (/^\d+$/.test(percent) && Number(percent) >= 1 && Number(percent) <= 50);

	const save = () =>
		saving.run(async () => {
			const input = {
				name: name.trim(),
				url: url.trim(),
				events,
				stacks: forStacks ? stacks : null,
				storagePercent: forStorage ? Number(percent) : (webhook?.storagePercent ?? 10),
				enabled,
			};
			if (webhook) {
				await updateWebhook(webhook.id, input);
				close(true);
			} else {
				setSecret((await createWebhook(input)).secret);
			}
		});

	const renew = () => saving.run(async () => setSecret((await renewWebhookSecret(webhook?.id || 0)).secret));

	if (secret) {
		return (
			<ShownOnceModal
				visible={visible}
				title={webhook ? "webhooks.secret.renewed" : "webhooks.created"}
				label="webhooks.secret"
				value={secret}
				intro={<T id="webhooks.secret.copy-now" />}
				usage={<T id="webhooks.secret.usage" />}
				onClose={() => close(true)}
			/>
		);
	}

	const group = (title: string, list: readonly WebhookEvent[]) => (
		<div className="col-md-6 mb-3">
			<div className="form-label">
				<T id={title} />
			</div>
			{list.map((e) => (
				<Check
					key={e}
					label={`webhooks.event.${e}`}
					hint={`webhooks.event.${e}.help`}
					checked={events.includes(e)}
					disabled={saving.busy}
					onChange={(on) => setEvents((now) => (on ? [...now, e] : now.filter((x) => x !== e)))}
				/>
			))}
		</div>
	);

	return (
		<FormDialog
			visible={visible}
			size="lg"
			title={<T id={webhook ? "webhooks.edit" : "webhooks.add"} />}
			saving={saving}
			complete={
				!!name.trim() && !!url.trim() && !!events.length && percentOk && (!forStacks || stacks?.length !== 0)
			}
			onClose={() => close()}
			onSave={save}
		>
			<div className="row">
				<Field label="webhooks.name" cols="col-md-4">
					<input
						className="form-control"
						maxLength={100}
						value={name}
						placeholder={intl.formatMessage({ id: "webhooks.name.placeholder" })}
						onChange={(e) => setName(e.target.value)}
					/>
				</Field>
				<Field label="webhooks.url" cols="col-md-8" hint={<T id="webhooks.url.help" />}>
					<input
						className="form-control"
						value={url}
						placeholder="https://example.com/hook"
						spellCheck={false}
						onChange={(e) => setUrl(e.target.value)}
						{...noAutofill}
					/>
				</Field>
				{group("webhooks.for-server", SERVER_EVENTS)}
				{group("webhooks.for-stacks", STACK_EVENTS)}
			</div>
			{forStorage && (
				<Field label="webhooks.storage-percent" cols="d-block">
					<div className="input-group" style={{ maxWidth: "9rem" }}>
						<input
							type="number"
							min={1}
							max={50}
							className="form-control"
							value={percent}
							onChange={(e) => setPercent(e.target.value)}
						/>
						<span className="input-group-text">%</span>
					</div>
				</Field>
			)}
			{forStacks && (
				<div className="mb-3">
					<div className="form-label">
						<T id="webhooks.stacks" />
					</div>
					<StackChoice name="webhook-stacks" value={stacks} disabled={saving.busy} onChange={setStacks} />
				</div>
			)}
			<Check label="webhooks.enabled" checked={enabled} disabled={saving.busy} onChange={setEnabled} isSwitch />
			{webhook && (
				<div className="mt-3">
					<Button size="sm" onClick={renew} disabled={saving.busy}>
						<T id="webhooks.secret.renew" />
					</Button>
					<div className="form-hint mt-1">
						<T id="webhooks.secret.renew.help" />
					</div>
				</div>
			)}
		</FormDialog>
	);
});

export { showWebhookModal };
