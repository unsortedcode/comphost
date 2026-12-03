import { IconAlertTriangle, IconArrowLeft } from "@tabler/icons-react";
import { type ReactNode, useEffect, useState } from "react";
import { Alert } from "react-bootstrap";
import { Link, useNavigate, useParams } from "react-router-dom";
import { getStackEnv, type StackEnvVariable, setStackEnv } from "src/api/backend";
import { Button, Loading } from "src/components";
import { useStack } from "src/hooks";
import { T } from "src/locale";
import { showObjectSuccess } from "src/notifications";
import { SaveBar } from "./ComposeEditor";
import EnvGenerate, { type Generated } from "./EnvGenerate";

/**
 * A stack's .env on a page of its own. Rather than a blank text box, it lists
 * the variables the compose file actually references (with their inline
 * defaults) and flags any compose expects but .env doesn't define.
 * Route: /stacks/:id/env.
 */
export default function EnvEditor() {
	const id = Number(useParams().id);
	const navigate = useNavigate();
	const { data: stack } = useStack(id);
	const [vars, setVars] = useState<StackEnvVariable[] | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<ReactNode | null>(null);
	const back = `/stacks/${id}`;

	useEffect(() => {
		getStackEnv(id)
			.then((r) => setVars(r.variables))
			.catch((e) => {
				setError(e.message);
				setVars([]);
			});
	}, [id]);

	const patch = (name: string, value: string) =>
		setVars((vs) => (vs || []).map((v) => (v.name === name ? { ...v, value } : v)));

	/** A generated value; an SSH key pair's public half goes into NAME_PUB (added if new). */
	const fill = (name: string, g: Generated) =>
		setVars((vs) => {
			let next = (vs || []).map((v) => (v.name === name ? { ...v, value: g.value } : v));
			if (g.extra) {
				const extraName = `${name}${g.extra.suffix}`;
				const extraValue = g.extra.value;
				next = next.some((v) => v.name === extraName)
					? next.map((v) => (v.name === extraName ? { ...v, value: extraValue } : v))
					: [
							...next,
							{
								name: extraName,
								value: extraValue,
								usedInCompose: false,
								missing: false,
								required: false,
								defaultValue: "",
							},
						];
			}
			return next;
		});

	const save = async () => {
		if (!vars) return;
		setBusy(true);
		setError(null);
		try {
			const res = await setStackEnv(id, { variables: vars.map((v) => ({ name: v.name, value: v.value })) });
			setVars(res.variables);
			showObjectSuccess("stack", "saved");
		} catch (e: any) {
			setError(e.message || "Save failed");
		}
		setBusy(false);
	};

	const missing = (vars || []).filter((v) => v.missing).length;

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

					{vars === null && <Loading noLogo />}
					{vars?.length === 0 && (
						<p className="text-secondary">
							<T id="stack.env.none" />
						</p>
					)}

					{!!vars?.length && (
						<table className="table table-sm align-middle">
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
								{vars.map((v) => (
									<tr key={v.name}>
										<td style={{ width: "40%" }}>
											<code className="small">{v.name}</code>
											{!v.usedInCompose && (
												<span
													className="badge bg-secondary text-white ms-2"
													title="only in .env"
												>
													<T id="stack.env.unused" />
												</span>
											)}
											{v.missing && (
												<div className={`small ${v.required ? "text-danger" : "text-warning"}`}>
													<T
														id={
															v.required
																? "stack.env.missing-required"
																: "stack.env.missing"
														}
													/>
													{v.defaultValue ? ` (default: ${v.defaultValue})` : ""}
												</div>
											)}
										</td>
										<td>
											<div className="d-flex gap-1">
												<input
													className="form-control form-control-sm font-monospace"
													value={v.value}
													placeholder={v.defaultValue || ""}
													onChange={(e) => patch(v.name, e.target.value)}
												/>
												<EnvGenerate
													stackId={id}
													disabled={busy}
													onGenerated={(g) => fill(v.name, g)}
													onError={(m) => setError(m)}
												/>
											</div>
										</td>
									</tr>
								))}
							</tbody>
						</table>
					)}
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
						disabled={busy || !vars?.length}
					>
						<T id="save" />
					</Button>
				</SaveBar>
			</div>
		</div>
	);
}
