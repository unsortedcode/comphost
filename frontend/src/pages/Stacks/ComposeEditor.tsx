import { IconArrowLeft } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import CodeEditor from "@uiw/react-textarea-code-editor";
import { Field, Form, Formik } from "formik";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Alert } from "react-bootstrap";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
	checkStackEnv,
	composerizeStack,
	getFleetCompose,
	getStackEnv,
	type StackEnvVariable,
	setFleetCompose,
} from "src/api/backend";
import { Button, LoadingPage } from "src/components";
import { useSetStack, useStack } from "src/hooks";
import { intl, T } from "src/locale";
import { lf, likeFile } from "src/modules/LineEndings";
import { noAutofill } from "src/modules/NoAutofill";
import { showError, showObjectSuccess } from "src/notifications";

export const editorStyle = {
	fontFamily: "ui-monospace,SFMono-Regular,SF Mono,Consolas,Liberation Mono,Menlo,monospace",
	fontSize: 13,
	borderRadius: "0.3rem",
	backgroundColor: "var(--tblr-bg-surface-dark)",
};

/**
 * The bar with Cancel / Save, fixed to the bottom of the window so it's always
 * in view however long the page gets. (Sticky doesn't work here: the page
 * wrapper scrolls sideways, which makes it the sticky container, not the
 * window.) A spacer keeps the end of the page clear of it.
 */
export function SaveBar({ children }: { children: ReactNode }) {
	return (
		<>
			<div style={{ height: 72 }} />
			<div
				className="border-top"
				style={{
					position: "fixed",
					left: 0,
					right: 0,
					bottom: 0,
					zIndex: 1020,
					background: "var(--tblr-bg-surface)",
					boxShadow: "0 -2px 8px rgba(0,0,0,0.15)",
				}}
			>
				<div className="container-xl d-flex gap-2 align-items-center py-2">{children}</div>
			</div>
		</>
	);
}

/**
 * The variables the compose file uses, checked against the .env being written,
 * as the user types — so a missing required value shows before saving rather
 * than as a refusal or a failed deploy.
 */
function EnvCheck({ compose, env }: { compose: string; env: string }) {
	const [vars, setVars] = useState<StackEnvVariable[]>([]);
	useEffect(() => {
		const t = setTimeout(() => {
			checkStackEnv(compose, env)
				.then((r) => setVars(r.variables))
				.catch(() => setVars([]));
		}, 400);
		return () => clearTimeout(t);
	}, [compose, env]);
	const required = vars.filter((v) => v.missing && v.required).map((v) => v.name);
	const optional = vars.filter((v) => v.missing && !v.required).map((v) => v.name);
	if (!required.length && !optional.length) return null;
	return (
		<div className="small mt-2">
			{required.length > 0 && (
				<div className="text-danger">
					<T id="stack.env.check.required" data={{ names: required.join(", ") }} />
				</div>
			)}
			{optional.length > 0 && (
				<div className="text-secondary">
					<T id="stack.env.check.optional" data={{ names: optional.join(", ") }} />
				</div>
			)}
		</div>
	);
}

/** It's saved, but won't deploy until these have a value. */
const warnMissing = (names?: string[]) => {
	if (!names?.length) return;
	showError(intl.formatMessage({ id: "stack.env.saved-missing" }, { names: names.join(", ") }));
};

const validateName = (value: string) => {
	if (!value) return "Name is required";
	if (!/^[a-z0-9_-]+$/.test(value)) return "Only lowercase letters, numbers, hyphens and underscores";
	return undefined;
};

/**
 * A stack's compose file and its .env as text, on a page of their own: the
 * editor gets the window's height and Save, which takes both, is always in view.
 * Route: /stacks/new and /stacks/:id/compose, and
 * /fleet/:peerId/stacks/:id/compose for a stack on a paired server.
 */
export default function ComposeEditor() {
	const params = useParams();
	const id: number | "new" = params.id ? Number(params.id) : "new";
	/** The paired server the stack is on; 0 for this one. */
	const peerId = Number(params.peerId || 0);
	const navigate = useNavigate();
	// The editor starts from the file as it is now: never from an earlier copy.
	const now = { staleTime: 0, refetchOnMount: "always" } as const;
	const local = useStack(peerId ? "new" : id, now);
	const remote = useQuery({
		queryKey: ["fleet", peerId, "compose", id],
		queryFn: () => getFleetCompose(peerId, Number(id)),
		enabled: !!peerId,
		retry: false,
		...now,
	});
	const localEnv = useQuery({
		queryKey: ["stack", id, "env"],
		queryFn: () => getStackEnv(Number(id)),
		enabled: !peerId && id !== "new",
		retry: false,
		...now,
	});
	const files = peerId ? [remote] : id === "new" ? [local] : [local, localEnv];
	const isFetchedAfterMount = files.every((f) => f.isFetchedAfterMount);
	const error = files.find((f) => f.error)?.error;
	const data = peerId
		? remote.data && {
				id: Number(id),
				name: remote.data.name,
				composeFileName: remote.data.composeFileName,
				composeContent: remote.data.content,
				composeVersion: remote.data.version,
			}
		: local.data;
	/** The .env on the server; undefined for a new stack, and for a server that can't save it from here. */
	const env = peerId ? remote.data?.env : localEnv.data;
	const { mutate: setStack } = useSetStack();
	const [errorMsg, setErrorMsg] = useState<ReactNode | null>(null);
	const [isSubmitting, setIsSubmitting] = useState(false);
	const envUpload = useRef<HTMLInputElement>(null);
	const back = peerId ? "/fleet" : id === "new" ? "/stacks" : `/stacks/${id}`;

	if (!isFetchedAfterMount) return <LoadingPage />;
	if (error)
		return (
			<Alert variant="danger" className="mt-4">
				{error.message || "Unknown error"}
			</Alert>
		);

	const onSubmit = async (values: any) => {
		if (isSubmitting) return;
		setIsSubmitting(true);
		setErrorMsg(null);
		// Only what was edited: the .env stays as it is, line endings and all.
		const envEdited = id !== "new" && !!values.envVersion && values.envContent !== lf(values.envFile);
		const envContent = envEdited ? likeFile(values.envContent, values.envFile) : undefined;
		if (peerId) {
			try {
				const saved = await setFleetCompose(peerId, Number(id), {
					content: values.composeContent,
					previous: values.composeVersion,
					envContent,
					envPrevious: envEdited ? values.envVersion : undefined,
				});
				showObjectSuccess("stack", "saved");
				warnMissing(saved.missingRequired);
				navigate(back);
			} catch (err: any) {
				setErrorMsg(err.message);
			}
			setIsSubmitting(false);
			return;
		}
		setStack(
			{
				id: id === "new" ? undefined : id,
				name: values.name,
				composeFileName: values.composeFileName,
				composeContent: values.composeContent,
				composeVersion: values.composeVersion,
				envContent: id === "new" ? values.envContent || undefined : envContent,
				envVersion: values.envVersion,
			},
			{
				onError: (err: any) => setErrorMsg(err.message),
				onSuccess: (result: any) => {
					showObjectSuccess("stack", "saved");
					warnMissing(result?.missingRequired);
					navigate(result?.id ? `/stacks/${result.id}` : back);
				},
				onSettled: () => setIsSubmitting(false),
			},
		);
	};

	return (
		<div className="mt-4">
			<div className="mb-3">
				<Link to={back} className="text-secondary">
					<IconArrowLeft size={16} className="me-1" />
					{peerId ? <T id="fleet" /> : data?.name || <T id="stacks" />}
				</Link>
			</div>
			<Formik
				initialValues={
					{
						name: data?.name || "",
						composeFileName: data?.composeFileName || "compose.yaml",
						composeContent: data?.composeContent || "",
						composeVersion: data?.composeVersion,
						envContent: lf(env?.content ?? ""),
						envFile: env?.content ?? "",
						envVersion: env?.version,
					} as any
				}
				onSubmit={onSubmit}
			>
				{({ setFieldValue, values }: any) => (
					<Form>
						<div className="card">
							<div className="card-header">
								<h3 className="card-title">
									<T id={data?.id ? "object.edit" : "object.add"} tData={{ object: "stack" }} />
									{data?.name ? ` — ${data.name}` : ""}
									{remote.data && (
										<span className="text-secondary ms-2">
											<T id="fleet.on-server" data={{ server: remote.data.server }} />
										</span>
									)}
								</h3>
							</div>
							<div className="card-body">
								<Alert variant="danger" show={!!errorMsg} onClose={() => setErrorMsg(null)} dismissible>
									{errorMsg}
								</Alert>

								{!data?.id && (
									<Field name="name" validate={validateName}>
										{({ field, form }: any) => (
											<div className="mb-3" style={{ maxWidth: 420 }}>
												<label className="form-label" htmlFor="name">
													<T id="stack.name" />
												</label>
												<input
													id="name"
													type="text"
													className={`form-control ${form.errors.name && form.touched.name ? "is-invalid" : ""}`}
													placeholder="my-app"
													{...field}
												/>
												{form.errors.name && form.touched.name ? (
													<div className="invalid-feedback">{form.errors.name}</div>
												) : (
													<small className="form-hint">
														<T id="stack.name.hint" />
													</small>
												)}
											</div>
										)}
									</Field>
								)}

								<Field name="composeContent">
									{({ field }: any) => (
										<div>
											<div className="d-flex align-items-center mb-1">
												<label className="form-label mb-0 me-auto" htmlFor="composeContent">
													<T id="stack.compose" />
													<span className="text-secondary ms-2 small">
														{values.composeFileName}
													</span>
												</label>
												<Button
													size="sm"
													onClick={async () => {
														const cmd = window.prompt(
															"Paste a `docker run ...` command to convert:",
														);
														if (!cmd) return;
														try {
															setFieldValue(
																"composeContent",
																await composerizeStack(cmd),
															);
														} catch (err: any) {
															setErrorMsg(err.message || "Convert failed");
														}
													}}
												>
													<T id="stack.import-run" />
												</Button>
											</div>
											{/* Scrolls inside its box, sized to the window, so the page and
											    its Save bar stay put however long the file is. */}
											<div
												style={{
													maxHeight: `calc(100vh - ${!data?.id ? 520 : env ? 440 : 300}px)`,
													minHeight: 320,
													overflowY: "auto",
													borderRadius: "0.3rem",
												}}
											>
												<CodeEditor
													{...noAutofill}
													id="composeContent"
													language="yaml"
													padding={15}
													data-color-mode="dark"
													minHeight={320}
													indentWidth={2}
													style={{ ...editorStyle, minHeight: "320px" }}
													{...field}
												/>
											</div>
										</div>
									)}
								</Field>

								{(!data?.id || env) && (
									<Field name="envContent">
										{({ field }: any) => (
											<div className="mt-3">
												<div className="d-flex align-items-center mb-1">
													<label className="form-label mb-0 me-auto" htmlFor="envContent">
														<T id="stack.env.file" />
													</label>
													<input
														ref={envUpload}
														type="file"
														className="d-none"
														onChange={async (e) => {
															const file = e.target.files?.[0];
															if (file) setFieldValue("envContent", await file.text());
															e.target.value = "";
														}}
													/>
													<Button size="sm" onClick={() => envUpload.current?.click()}>
														<T id="stack.env.upload" />
													</Button>
												</div>
												<div
													style={{
														maxHeight: data?.id ? 320 : 200,
														overflowY: "auto",
														borderRadius: "0.3rem",
													}}
												>
													<CodeEditor
														{...noAutofill}
														id="envContent"
														language="bash"
														padding={15}
														data-color-mode="dark"
														minHeight={90}
														placeholder="DB_PASSWORD=..."
														style={{ ...editorStyle, minHeight: "90px" }}
														{...field}
													/>
												</div>
												<small className="form-hint">
													<T id="stack.env.file.help" />
												</small>
											</div>
										)}
									</Field>
								)}
								{(!data?.id || env) && (
									<EnvCheck compose={values.composeContent} env={values.envContent} />
								)}
							</div>
							<SaveBar>
								<Button onClick={() => navigate(back)} disabled={isSubmitting}>
									<T id="cancel" />
								</Button>
								<Button
									type="submit"
									actionType="primary"
									className="ms-auto"
									isLoading={isSubmitting}
									disabled={isSubmitting}
								>
									<T id="save" />
								</Button>
							</SaveBar>
						</div>
					</Form>
				)}
			</Formik>
		</div>
	);
}
