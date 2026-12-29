import { IconAlertTriangle, IconArrowLeft, IconPlus, IconUpload, IconX } from "@tabler/icons-react";
import CodeEditor from "@uiw/react-textarea-code-editor";
import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
import { Alert } from "react-bootstrap";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
	generateStackSshKey,
	getStackEnv,
	previewStackEnv,
	type StackEnv,
	type StackEnvEdit,
	type StackEnvVariable,
	setStackEnv,
} from "src/api/backend";
import { Button, IconButton, Loading } from "src/components";
import { intl, T } from "src/locale";
import { lf, likeFile } from "src/modules/LineEndings";
import { noAutofill } from "src/modules/NoAutofill";
import { showObjectSuccess } from "src/notifications";
import { editorStyle, SaveBar } from "./ComposeEditor";
import EnvGenerate, { type Generated } from "./EnvGenerate";
import EnvValue from "./EnvValue";

type Order = "file" | "name";
type View = "list" | "text";

/** A .env is a few KB; the server takes requests up to 100 KB. */
const MAX_UPLOAD = 90 * 1000;

/** A variable being added in the list. It goes to the end of the file. */
interface NewVariable {
	key: number;
	name: string;
	value: string;
}

/** The names the server takes for a new variable. */
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** What a draft adds, changes and removes, by name. */
const compare = (before: StackEnvVariable[], after: { name: string; value: string }[]) => {
	const old = new Map(before.filter((v) => v.inFile).map((v) => [v.name, v.value]));
	const names = new Set(after.map((v) => v.name));
	return {
		added: after.filter((v) => !old.has(v.name)).map((v) => v.name),
		changed: after.filter((v) => old.has(v.name) && old.get(v.name) !== v.value).map((v) => v.name),
		removed: [...old.keys()].filter((name) => !names.has(name)),
	};
};

/** Two or three choices as joined buttons. */
function Choice<V extends string>({
	label,
	prefix,
	options,
	value,
	disabled,
	onChange,
}: {
	label: string;
	prefix: string;
	options: readonly V[];
	value: V;
	disabled?: boolean;
	onChange: (v: V) => void;
}) {
	return (
		<div className="btn-group btn-group-sm" role="group" aria-label={intl.formatMessage({ id: label })}>
			{options.map((o) => (
				<button
					key={o}
					type="button"
					className={`btn btn-sm ${value === o ? "btn-primary" : "btn-outline-primary"}`}
					aria-pressed={value === o}
					disabled={disabled}
					onClick={() => value !== o && onChange(o)}
				>
					<T id={`${prefix}.${o}`} />
				</button>
			))}
		</div>
	);
}

/** Comment lines as they are in the file, "#" and all, so a commented-out setting reads as one. */
function Comment({ text }: { text: string }) {
	return (
		<div
			className="small text-secondary font-monospace"
			style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
		>
			{text}
		</div>
	);
}

/** A row across the table, above the variable it belongs to. */
function Above({ children }: { children: ReactNode }) {
	return (
		<tr>
			<td colSpan={2} className="border-0 pt-3 pb-0">
				{children}
			</td>
		</tr>
	);
}

/**
 * A stack's .env on a page of its own, as a list or as text. The list has its
 * variables in file order with their comments, then the ones the compose file
 * uses and .env doesn't set (with their inline defaults); saving it sends only
 * changed values, which the server sets in place, so the rest of the file
 * survives. The text is the whole file. An uploaded file becomes the draft and
 * says what it would change; nothing is written until Save.
 * Route: /stacks/:id/env, and /fleet/:peerId/stacks/:id/env for a stack on a
 * paired server.
 */
export default function EnvEditor() {
	const params = useParams();
	const id = Number(params.id);
	/** The paired server the stack is on; 0 for this one. */
	const peerId = Number(params.peerId || 0);
	const navigate = useNavigate();
	/** The file on the server. */
	const [saved, setSaved] = useState<StackEnv | null>(null);
	/** What the list shows and its edits apply to: the saved file, or a draft from the text or an upload. */
	const [env, setEnv] = useState<StackEnv | null>(null);
	/** What was edited in the list, by name; the rest is as in `env`. */
	const [edits, setEdits] = useState<ReadonlyMap<string, string>>(new Map());
	const [fresh, setFresh] = useState<NewVariable[]>([]);
	const lastKey = useRef(0);
	const [view, setView] = useState<View>("list");
	/** The draft in the text view, with plain line breaks as a text area has them. */
	const [text, setText] = useState("");
	const [order, setOrder] = useState<Order>("file");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<ReactNode | null>(null);
	const upload = useRef<HTMLInputElement>(null);
	/** Only the last check of the text counts. */
	const check = useRef(0);
	const back = peerId ? "/fleet" : `/stacks/${id}`;

	/** Start over from this draft. */
	const show = (draft: StackEnv) => {
		check.current++;
		setEnv(draft);
		setText(lf(draft.content));
		setEdits(new Map());
		setFresh([]);
	};

	// biome-ignore lint/correctness/useExhaustiveDependencies: load once per stack
	useEffect(() => {
		setEnv(null);
		setSaved(null);
		getStackEnv(id, peerId)
			.then((r) => {
				setSaved(r);
				show(r);
			})
			.catch((e) => setError(e.message));
	}, [id, peerId]);

	const loaded: StackEnvVariable[] = env?.variables || [];
	const current = (v: StackEnvVariable) => edits.get(v.name) ?? v.value;
	const changes = loaded.filter((v) => current(v) !== v.value).map((v) => ({ name: v.name, value: current(v) }));
	const missing = loaded.filter((v) => v.missing).length;

	/** Why a new variable can't be saved like this; a row left blank is ignored. */
	const problem = (v: NewVariable) => {
		if (!v.name) return v.value ? "stack.env.add.unnamed" : null;
		if (!NAME.test(v.name)) return "stack.env.add.invalid";
		const taken = loaded.some((l) => l.name === v.name) || fresh.some((f) => f.key !== v.key && f.name === v.name);
		return taken ? "stack.env.add.exists" : null;
	};
	const blocked = view === "list" && fresh.some(problem);
	// Without a value it's added as an empty one: a bare name would be left out as "not set".
	const additions = fresh.filter((v) => v.name).map((v) => ({ name: v.name, value: v.value || '""' }));

	/** The text as it goes into the file: with the line endings the draft has. */
	const asFile = (value: string) => likeFile(value, env?.content ?? "");
	const draft: StackEnvEdit =
		view === "text"
			? { content: asFile(text) }
			: { content: env?.content ?? "", variables: [...changes, ...additions] };
	/** The draft came from the text or an upload, so saving writes the whole file. */
	const whole = !!saved && draft.content !== saved.content;
	const dirty = whole || !!draft.variables?.length;
	const diff =
		whole && env
			? compare(saved.variables, [
					...loaded
						.filter((v) => v.inFile || current(v) !== "")
						.map((v) => ({ name: v.name, value: current(v) })),
					...additions,
				])
			: null;

	/** The text is checked while typing: what it sets, and what the compose file still misses. */
	const type = (value: string) => {
		setText(value);
		const mine = ++check.current;
		const content = asFile(value);
		setTimeout(() => {
			if (mine !== check.current) return;
			previewStackEnv(id, { content }, peerId)
				.then((r) => mine === check.current && setEnv(r))
				.catch((e) => mine === check.current && setError(e.message));
		}, 400);
	};

	/** Run something that ends in a new draft; the old one stays when it fails. */
	const redraft = async (make: () => Promise<StackEnv>) => {
		setBusy(true);
		setError(null);
		let done = false;
		try {
			show(await make());
			done = true;
		} catch (e: any) {
			setError(e.message);
		}
		setBusy(false);
		return done;
	};

	const change = async (next: View) => {
		const pending = view === "text" ? draft.content !== env?.content : !!draft.variables?.length;
		if (!pending || (await redraft(() => previewStackEnv(id, draft, peerId)))) setView(next);
	};

	const takeFile = (file: File) =>
		redraft(async () => {
			if (file.size > MAX_UPLOAD) throw new Error(intl.formatMessage({ id: "stack.env.upload.too-large" }));
			return await previewStackEnv(id, { content: await file.text() }, peerId);
		});

	const patch = (name: string, value: string) => setEdits((e) => new Map(e).set(name, value));

	const add = (name = "", value = "") => setFresh((f) => [...f, { key: ++lastKey.current, name, value }]);
	const setNew = (key: number, to: Partial<NewVariable>) =>
		setFresh((f) => f.map((v) => (v.key === key ? { ...v, ...to } : v)));

	/** The name as typed; NAME=value, typed or pasted into it, fills in both. */
	const rename = (key: number, field: HTMLInputElement) => {
		const typed = field.value;
		const at = typed.indexOf("=");
		if (at < 0) return setNew(key, { name: typed.trim() });
		const value = typed.slice(at + 1).trim();
		setNew(key, {
			name: typed
				.slice(0, at)
				.replace(/^\s*export\s+/, "")
				.trim(),
			...(value ? { value } : {}),
		});
		field.closest("tr")?.querySelector("textarea")?.focus();
	};

	/** Set a variable wherever it is in the list, or add it. */
	const put = (name: string, value: string) => {
		if (loaded.some((v) => v.name === name)) return patch(name, value);
		const there = fresh.find((v) => v.name === name);
		if (there) setNew(there.key, { value });
		else add(name, value);
	};

	/** A generated value; an SSH key pair's public half goes into NAME_PUB (added if new). */
	const fill = (name: string, g: Generated) => {
		put(name, g.value);
		if (g.extra) put(`${name}${g.extra.suffix}`, g.extra.value);
	};

	const save = () =>
		redraft(async () => {
			const r = await setStackEnv(
				id,
				whole ? { ...draft, previous: saved?.version } : { variables: draft.variables },
				peerId,
			);
			setSaved(r);
			showObjectSuccess("stack", "saved");
			return r;
		});

	const row = (v: StackEnvVariable) => (
		<tr>
			<td style={{ width: "40%", overflowWrap: "anywhere" }} className="align-top">
				<code className="small">{v.name}</code>
				{v.inFile && !v.usedInCompose && (
					<span
						className="badge bg-secondary text-white ms-2"
						title={intl.formatMessage({ id: "stack.env.unused.help" })}
					>
						<T id="stack.env.unused" />
					</span>
				)}
				{v.missing && (
					<div className={`small ${v.required ? "text-danger" : "text-warning"}`}>
						<T id={v.required ? "stack.env.missing-required" : "stack.env.missing"} />
					</div>
				)}
				{v.inFile && v.usedInCompose && !v.missing && v.value === "" && (
					<div className="small text-secondary">
						<T id="stack.env.empty" />
					</div>
				)}
				{v.defaultValue && (
					<div className="small text-secondary">
						<T id="stack.env.default" data={{ value: v.defaultValue }} />
					</div>
				)}
			</td>
			<td className="align-top">
				<div className="d-flex gap-1 align-items-start">
					<EnvValue
						name={v.name}
						value={current(v)}
						disabled={busy}
						onChange={(value) => patch(v.name, value)}
					/>
					<EnvGenerate
						sshKey={(type) => generateStackSshKey(id, type, peerId)}
						disabled={busy}
						onGenerated={(g) => fill(v.name, g)}
						onError={(m) => setError(m)}
					/>
				</div>
				{v.inlineComment && <Comment text={v.inlineComment} />}
			</td>
		</tr>
	);

	const newRow = (v: NewVariable) => {
		const why = problem(v);
		return (
			<tr key={v.key}>
				<td style={{ width: "40%" }} className="align-top">
					<input
						{...noAutofill}
						type="text"
						className={`form-control form-control-sm font-monospace ${why ? "is-invalid" : ""}`}
						aria-label={intl.formatMessage({ id: "stack.env.add.name" })}
						placeholder="NAME"
						spellCheck={false}
						autoCapitalize="off"
						// biome-ignore lint/a11y/noAutofocus: the user just asked for this row
						autoFocus={!v.name}
						value={v.name}
						disabled={busy}
						onChange={(e) => rename(v.key, e.target)}
					/>
					{why && (
						<div className="invalid-feedback d-block">
							<T id={why} />
						</div>
					)}
				</td>
				<td className="align-top">
					<div className="d-flex gap-1 align-items-start">
						<EnvValue
							name={v.name || intl.formatMessage({ id: "stack.env.value" })}
							value={v.value}
							disabled={busy}
							onChange={(value) => setNew(v.key, { value })}
						/>
						<EnvGenerate
							sshKey={(type) => generateStackSshKey(id, type, peerId)}
							disabled={busy || !v.name || !!why}
							onGenerated={(g) => fill(v.name, g)}
							onError={(m) => setError(m)}
						/>
						<IconButton
							label="stack.env.add.remove"
							icon={<IconX size={14} />}
							className="btn-sm"
							disabled={busy}
							onClick={() => setFresh((f) => f.filter((x) => x.key !== v.key))}
						/>
					</div>
				</td>
			</tr>
		);
	};

	const inFile = loaded.filter((v) => v.inFile);
	const notInFile = loaded.filter((v) => !v.inFile);
	const byName = [...loaded].sort((a, b) => a.name.localeCompare(b.name, "en"));

	return (
		<div className="mt-4">
			<div className="mb-3">
				<Link to={back} className="text-secondary">
					<IconArrowLeft size={16} className="me-1" />
					{peerId ? <T id="fleet" /> : saved?.name || <T id="stacks" />}
				</Link>
			</div>
			<div className="card">
				<div className="card-header">
					<h3 className="card-title">
						<T id="stack.env.title" />
						{saved?.name ? ` — ${saved.name}` : ""}
						{saved?.server && (
							<span className="text-secondary ms-2">
								<T id="fleet.on-server" data={{ server: saved.server }} />
							</span>
						)}
					</h3>
					{saved && (
						<div className="card-actions d-flex flex-wrap gap-2">
							<input
								ref={upload}
								type="file"
								className="d-none"
								onChange={(e) => {
									const file = e.target.files?.[0];
									if (file) takeFile(file);
									e.target.value = "";
								}}
							/>
							<Button size="sm" onClick={() => upload.current?.click()} disabled={busy}>
								<IconUpload size={14} className="me-1" />
								<T id="stack.env.upload" />
							</Button>
							{view === "list" && loaded.length > 1 && (
								<Choice
									label="stack.env.order"
									prefix="stack.env.order"
									options={["file", "name"] as const}
									value={order}
									onChange={setOrder}
								/>
							)}
							<Choice
								label="stack.env.view"
								prefix="stack.env.view"
								options={["list", "text"] as const}
								value={view}
								disabled={busy || blocked}
								onChange={change}
							/>
						</div>
					)}
				</div>
				<div className="card-body">
					<Alert variant="danger" show={!!error} onClose={() => setError(null)} dismissible>
						{error}
					</Alert>
					<p className="text-secondary">
						<T id={view === "text" ? "stack.env.help.text" : "stack.env.help"} />
					</p>
					{diff && saved && (
						<Alert variant="info">
							<div className="d-flex align-items-start gap-3 w-100">
								<div className="me-auto">
									<strong>
										<T id="stack.env.draft" />
									</strong>
									{(["added", "changed", "removed"] as const).map(
										(kind) =>
											!!diff[kind].length && (
												<div key={kind} style={{ overflowWrap: "anywhere" }}>
													<T
														id={`stack.env.draft.${kind}`}
														data={{
															count: diff[kind].length,
															names: diff[kind].join(", "),
														}}
													/>
												</div>
											),
									)}
									{!diff.added.length && !diff.changed.length && !diff.removed.length && (
										<div>
											<T id="stack.env.draft.layout" />
										</div>
									)}
								</div>
								<Button size="sm" onClick={() => show(saved)} disabled={busy}>
									<T id="stack.env.draft.discard" />
								</Button>
							</div>
						</Alert>
					)}
					{missing > 0 && (
						<Alert variant="warning">
							<IconAlertTriangle size={16} className="me-1" />
							<T id="stack.env.missing-warning" data={{ count: missing }} />
						</Alert>
					)}

					{env === null && !error && <Loading noLogo />}
					{env && view === "text" && (
						<div style={{ maxHeight: "calc(100vh - 300px)", minHeight: 320, overflowY: "auto" }}>
							<CodeEditor
								{...noAutofill}
								aria-label=".env"
								language="bash"
								padding={15}
								data-color-mode="dark"
								minHeight={320}
								placeholder="DB_PASSWORD=..."
								style={{ ...editorStyle, minHeight: "320px" }}
								value={text}
								disabled={busy}
								onChange={(e) => type(e.target.value)}
							/>
						</div>
					)}
					{env && view === "list" && !loaded.length && !fresh.length && (
						<p className="text-secondary">
							<T id="stack.env.none" />
						</p>
					)}

					{view === "list" && !!(loaded.length || fresh.length) && (
						<table className="table table-sm">
							<thead>
								<tr>
									<th>
										<T id="stack.env.variable" />
									</th>
									<th>
										<T id="stack.env.value" />
									</th>
								</tr>
							</thead>
							<tbody>
								{order === "name" &&
									byName.map((v) => (
										<Fragment key={v.name}>
											{v.comment && (
												<Above>
													<Comment text={v.comment} />
												</Above>
											)}
											{row(v)}
										</Fragment>
									))}
								{order === "file" &&
									inFile.map((v) => (
										<Fragment key={v.name}>
											{(v.section || v.comment) && (
												<Above>
													{v.section && (
														<div className={v.comment ? "mb-3" : "mb-2"}>
															<Comment text={v.section} />
														</div>
													)}
													{v.comment && <Comment text={v.comment} />}
												</Above>
											)}
											{row(v)}
										</Fragment>
									))}
								{order === "file" && env?.trailingComment && (
									<Above>
										<Comment text={env.trailingComment} />
									</Above>
								)}
								{order === "file" && !!notInFile.length && !!inFile.length && (
									<tr>
										<td colSpan={2} className="border-0 pt-4 pb-1">
											<strong>
												<T id="stack.env.not-in-file" />
											</strong>
											<div className="small text-secondary">
												<T id="stack.env.not-in-file.help" />
											</div>
										</td>
									</tr>
								)}
								{order === "file" && notInFile.map((v) => <Fragment key={v.name}>{row(v)}</Fragment>)}
								{fresh.map(newRow)}
							</tbody>
						</table>
					)}
					{env && view === "list" && !loaded.length && env.trailingComment && (
						<Comment text={env.trailingComment} />
					)}
					{env && view === "list" && (
						<div className="mb-3">
							<Button size="sm" onClick={() => add()} disabled={busy}>
								<IconPlus size={14} className="me-1" />
								<T id="stack.env.add" />
							</Button>
						</div>
					)}
					<small className="form-hint">
						<T id="stack.env.redeploy-hint" />
					</small>
				</div>
				<SaveBar>
					<Button onClick={() => navigate(back)} disabled={busy}>
						<T id={peerId ? "fleet.back" : "stack.back"} />
					</Button>
					<Button
						actionType="primary"
						className="ms-auto"
						onClick={save}
						isLoading={busy}
						disabled={busy || !dirty || blocked}
					>
						<T id="save" />
					</Button>
				</SaveBar>
			</div>
		</div>
	);
}
