import { IconAlertTriangle, IconArrowLeft } from "@tabler/icons-react";
import { Fragment, type ReactNode, useEffect, useState } from "react";
import { Alert } from "react-bootstrap";
import { Link, useNavigate, useParams } from "react-router-dom";
import { getStackEnv, type StackEnv, type StackEnvVariable, setStackEnv } from "src/api/backend";
import { Button, Loading } from "src/components";
import { useStack } from "src/hooks";
import { intl, T } from "src/locale";
import { showObjectSuccess } from "src/notifications";
import { SaveBar } from "./ComposeEditor";
import EnvGenerate, { type Generated } from "./EnvGenerate";
import EnvValue from "./EnvValue";

type Order = "file" | "name";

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
 * A stack's .env on a page of its own: its variables in file order with their
 * comments, then the ones the compose file uses and .env doesn't set (with
 * their inline defaults). Only changed values are sent, and the server sets
 * them in place, so the rest of the file survives a save.
 * Route: /stacks/:id/env.
 */
export default function EnvEditor() {
	const id = Number(useParams().id);
	const navigate = useNavigate();
	const { data: stack } = useStack(id);
	const [env, setEnv] = useState<StackEnv | null>(null);
	/** What was edited, by name; the rest is as loaded. */
	const [edits, setEdits] = useState<ReadonlyMap<string, string>>(new Map());
	/** Names a generated key pair added. */
	const [added, setAdded] = useState<string[]>([]);
	const [order, setOrder] = useState<Order>("file");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<ReactNode | null>(null);
	const back = `/stacks/${id}`;

	const show = (r: StackEnv) => {
		setEnv(r);
		setEdits(new Map());
		setAdded([]);
	};

	// biome-ignore lint/correctness/useExhaustiveDependencies: load once per stack
	useEffect(() => {
		setEnv(null);
		getStackEnv(id)
			.then(show)
			.catch((e) => {
				setError(e.message);
				show({ content: "", variables: [], trailingComment: "" });
			});
	}, [id]);

	const loaded: StackEnvVariable[] = [
		...(env?.variables || []),
		...added.map((name) => ({
			name,
			value: "",
			usedInCompose: false,
			missing: false,
			required: false,
			defaultValue: "",
			inFile: false,
			comment: "",
			section: "",
			inlineComment: "",
		})),
	];
	const current = (v: StackEnvVariable) => edits.get(v.name) ?? v.value;
	const changes = loaded.filter((v) => current(v) !== v.value).map((v) => ({ name: v.name, value: current(v) }));
	const missing = loaded.filter((v) => v.missing).length;

	const patch = (name: string, value: string) => setEdits((e) => new Map(e).set(name, value));

	/** A generated value; an SSH key pair's public half goes into NAME_PUB (added if new). */
	const fill = (name: string, g: Generated) => {
		patch(name, g.value);
		if (!g.extra) return;
		const extraName = `${name}${g.extra.suffix}`;
		if (!loaded.some((v) => v.name === extraName)) setAdded((a) => [...a, extraName]);
		patch(extraName, g.extra.value);
	};

	const save = async () => {
		setBusy(true);
		setError(null);
		try {
			show(await setStackEnv(id, { variables: changes }));
			showObjectSuccess("stack", "saved");
		} catch (e: any) {
			setError(e.message || "Save failed");
		}
		setBusy(false);
	};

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
						stackId={id}
						disabled={busy}
						onGenerated={(g) => fill(v.name, g)}
						onError={(m) => setError(m)}
					/>
				</div>
				{v.inlineComment && <Comment text={v.inlineComment} />}
			</td>
		</tr>
	);

	const inFile = loaded.filter((v) => v.inFile);
	const notInFile = loaded.filter((v) => !v.inFile);
	const byName = [...loaded].sort((a, b) => a.name.localeCompare(b.name, "en"));

	return (
		<div className="mt-4">
			<div className="mb-3">
				<Link to={back} className="text-secondary">
					<IconArrowLeft size={16} className="me-1" />
					{stack?.name || <T id="stacks" />}
				</Link>
			</div>
			<div className="card">
				<div className="card-header">
					<h3 className="card-title">
						<T id="stack.env.title" />
						{stack?.name ? ` — ${stack.name}` : ""}
					</h3>
					{loaded.length > 1 && (
						<div
							className="btn-group btn-group-sm ms-auto"
							role="group"
							aria-label={intl.formatMessage({ id: "stack.env.order" })}
						>
							{(["file", "name"] as const).map((o) => (
								<button
									key={o}
									type="button"
									className={`btn btn-sm ${order === o ? "btn-primary" : "btn-outline-primary"}`}
									aria-pressed={order === o}
									onClick={() => setOrder(o)}
								>
									<T id={`stack.env.order.${o}`} />
								</button>
							))}
						</div>
					)}
				</div>
				<div className="card-body">
					<Alert variant="danger" show={!!error} onClose={() => setError(null)} dismissible>
						{error}
					</Alert>
					<p className="text-secondary">
						<T id="stack.env.help" />
					</p>
					{missing > 0 && (
						<Alert variant="warning">
							<IconAlertTriangle size={16} className="me-1" />
							<T id="stack.env.missing-warning" data={{ count: missing }} />
						</Alert>
					)}

					{env === null && <Loading noLogo />}
					{env && !loaded.length && (
						<p className="text-secondary">
							<T id="stack.env.none" />
						</p>
					)}

					{!!loaded.length && (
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
							</tbody>
						</table>
					)}
					{env && !loaded.length && env.trailingComment && <Comment text={env.trailingComment} />}
					<small className="form-hint">
						<T id="stack.env.redeploy-hint" />
					</small>
				</div>
				<SaveBar>
					<Button onClick={() => navigate(back)} disabled={busy}>
						<T id="stack.back" />
					</Button>
					<Button
						actionType="primary"
						className="ms-auto"
						onClick={save}
						isLoading={busy}
						disabled={busy || !changes.length}
					>
						<T id="save" />
					</Button>
				</SaveBar>
			</div>
		</div>
	);
}
