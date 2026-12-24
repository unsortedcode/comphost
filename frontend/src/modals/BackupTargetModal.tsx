import EasyModal, { type InnerModalProps } from "ez-modal-react";
import { useState } from "react";
import Modal from "react-bootstrap/Modal";
import { type BackupTarget, createBackupTarget, updateBackupTarget } from "src/api/backend";
import { Button } from "src/components";
import { intl, T } from "src/locale";
import { noAutofill } from "src/modules/NoAutofill";
import { Field, FormDialog, useSaving } from "./FormDialog";

interface ShowProps {
	/** The target to edit; none adds one. */
	target?: BackupTarget;
}

interface Props extends InnerModalProps<boolean>, ShowProps {}

type Kind = BackupTarget["type"];

/** Its settings by name, as the server keeps them; the secrets come back masked and are left out. */
interface Setting {
	key: string;
	label: string;
	placeholder?: string;
	secret?: boolean;
	optional?: boolean;
	cols?: string;
}

const SETTINGS: Record<Kind, Setting[]> = {
	s3: [
		{ key: "endpoint", label: "endpoint", placeholder: "https://s3.amazonaws.com", cols: "col-md-8" },
		{ key: "region", label: "region", placeholder: "us-east-1", optional: true, cols: "col-md-4" },
		{ key: "bucket", label: "bucket" },
		{ key: "pathPrefix", label: "path-prefix", placeholder: "comphost", optional: true },
		{ key: "accessKeyId", label: "access-key-id" },
		{ key: "secretAccessKey", label: "secret-access-key", secret: true },
	],
	ssh: [
		{ key: "host", label: "host", cols: "col-md-8" },
		{ key: "port", label: "port", placeholder: "22", optional: true, cols: "col-md-4" },
		{ key: "user", label: "user" },
		{ key: "path", label: "path", placeholder: "comphost-backups", optional: true },
		{ key: "privateKey", label: "private-key", secret: true, optional: true, cols: "col-12" },
	],
};

/** Resolves true once something was saved. */
const showBackupTargetModal = (props: ShowProps = {}) => EasyModal.show(BackupTargetModal, props);

/** The public half of a target's key, for the other server's authorized_keys. */
const showBackupTargetKeyModal = (target: BackupTarget) => EasyModal.show(BackupTargetKeyModal, { target });

const PublicKey = ({ target }: { target: BackupTarget }) => (
	<>
		<p>
			<T id="settings.backup.public-key.help" data={{ user: target.config.user, host: target.config.host }} />
		</p>
		<textarea
			className="form-control font-monospace"
			aria-label={intl.formatMessage({ id: "settings.backup.public-key" })}
			rows={4}
			readOnly
			value={target.config.publicKey}
			onFocus={(e) => e.currentTarget.select()}
		/>
	</>
);

const BackupTargetKeyModal = EasyModal.create(
	({ target, visible, remove }: InnerModalProps & { target: BackupTarget }) => (
		<Modal show={visible} onHide={remove}>
			<Modal.Header closeButton>
				<Modal.Title>
					<T id="settings.backup.public-key" /> — {target.name}
				</Modal.Title>
			</Modal.Header>
			<Modal.Body>
				<PublicKey target={target} />
			</Modal.Body>
			<Modal.Footer>
				<Button actionType="primary" className="ms-auto" onClick={remove}>
					<T id="settings.backup.done" />
				</Button>
			</Modal.Footer>
		</Modal>
	),
);

/**
 * Add or edit where backups go: an S3 bucket, or a folder on another server.
 * A new SSH target without a key gets one made here; its public half is shown
 * before the dialog closes, since nothing works until the other server has it.
 */
const BackupTargetModal = EasyModal.create(({ target, visible, remove, resolve }: Props) => {
	const saving = useSaving();
	const [name, setName] = useState(target?.name || "");
	const [type, setType] = useState<Kind>(target?.type || "s3");
	const [config, setConfig] = useState<Record<string, string>>(() =>
		Object.fromEntries(
			SETTINGS[target?.type || "s3"]
				.filter((s) => target && !s.secret)
				.map((s) => [s.key, String(target?.config[s.key] ?? "")]),
		),
	);
	const [made, setMade] = useState<BackupTarget | null>(null);

	const close = (saved = false) => {
		resolve(saved);
		remove();
	};

	const settings = SETTINGS[type];
	const missing = settings.filter((s) => !s.optional && !(s.secret && target) && !config[s.key]?.trim());

	const save = () =>
		saving.run(async () => {
			const values: Record<string, unknown> = {};
			for (const s of settings) {
				const value = config[s.key]?.trim() || "";
				// Left empty, a stored secret stays (and a new SSH target gets a key of its own).
				if (s.secret && !value) continue;
				values[s.key] = value;
			}
			if (type === "s3") values.region = values.region || "us-east-1";
			else values.port = Number(values.port) || 22;
			if (target) {
				// A key pasted in replaces the one made here, public half included.
				if (values.privateKey) values.publicKey = "";
				await updateBackupTarget(target.id, { name, config: values });
				close(true);
				return;
			}
			const created = await createBackupTarget({ name, type, config: values });
			if (created.config.publicKey) setMade(created);
			else close(true);
		});

	if (made) {
		return (
			<Modal show={visible} onHide={() => close(true)}>
				<Modal.Header closeButton>
					<Modal.Title>
						<T id="settings.backup.public-key.title" />
					</Modal.Title>
				</Modal.Header>
				<Modal.Body>
					<PublicKey target={made} />
				</Modal.Body>
				<Modal.Footer>
					<Button actionType="primary" className="ms-auto" onClick={() => close(true)}>
						<T id="settings.backup.done" />
					</Button>
				</Modal.Footer>
			</Modal>
		);
	}

	const input = (s: Setting) => {
		const props = {
			...noAutofill,
			className: "form-control",
			placeholder: s.secret && target ? intl.formatMessage({ id: "settings.backup.secret-keep" }) : s.placeholder,
			value: config[s.key] || "",
			onChange: (e: { target: { value: string } }) => setConfig((c) => ({ ...c, [s.key]: e.target.value })),
		};
		if (s.key === "privateKey") return <textarea {...props} className="form-control font-monospace" rows={3} />;
		return <input {...props} type={s.secret ? "password" : "text"} />;
	};

	return (
		<FormDialog
			visible={visible}
			size="lg"
			title={<T id={target ? "settings.backup.edit-target" : "settings.backup.add-target"} />}
			saving={saving}
			complete={!!name.trim() && !missing.length}
			onClose={() => close()}
			onSave={save}
		>
			<div className="row">
				<Field label="settings.backup.name">
					<input
						className="form-control"
						placeholder="my-backups"
						value={name}
						onChange={(e) => setName(e.target.value)}
					/>
				</Field>
				<Field label="settings.backup.type">
					{/* Its backups belong to it: another kind of target is a new one. */}
					<select
						className="form-select"
						value={type}
						disabled={!!target}
						onChange={(e) => setType(e.target.value as Kind)}
					>
						<option value="s3">{intl.formatMessage({ id: "settings.backup.type.s3" })}</option>
						<option value="ssh">{intl.formatMessage({ id: "settings.backup.type.ssh" })}</option>
					</select>
				</Field>
				{settings.map((s) => (
					<Field
						key={s.key}
						label={`settings.backup.field.${s.label}`}
						cols={s.cols}
						hint={
							s.key === "privateKey" && !target ? (
								<T id="settings.backup.field.private-key.hint" />
							) : undefined
						}
					>
						{input(s)}
					</Field>
				))}
			</div>
			{target && (
				<p className="small text-secondary mb-0">
					<T id="settings.backup.edit-target.help" />
				</p>
			)}
		</FormDialog>
	);
});

export { showBackupTargetKeyModal, showBackupTargetModal };
