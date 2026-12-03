import { useQueryClient } from "@tanstack/react-query";
import cn from "classnames";
import EasyModal, { type InnerModalProps } from "ez-modal-react";
import { Field, Form, Formik } from "formik";
import { type ReactNode, useState } from "react";
import { Alert } from "react-bootstrap";
import Modal from "react-bootstrap/Modal";
import { setPermissions } from "src/api/backend";
import { Button, Loading } from "src/components";
import { useUser } from "src/hooks";
import { intl, T, TError } from "src/locale";
import styles from "./PermissionsModal.module.css";

const showPermissionsModal = (id: number) => {
	EasyModal.show(PermissionsModal, { id });
};

interface Props extends InnerModalProps {
	id: number;
}
const PermissionsModal = EasyModal.create(({ id, visible, remove }: Props) => {
	const queryClient = useQueryClient();
	const [errorMsg, setErrorMsg] = useState<ReactNode | null>(null);
	const { data, isLoading, error } = useUser(id);
	const [isSubmitting, setIsSubmitting] = useState(false);

	const onSubmit = async (values: any, { setSubmitting }: any) => {
		if (isSubmitting) return;
		setIsSubmitting(true);
		setErrorMsg(null);
		try {
			// An empty quota or cap means no limit
			const num = (v: unknown) => {
				const t = `${v ?? ""}`.trim();
				return t === "" ? null : Number(t);
			};
			await setPermissions(id, {
				...values,
				stackQuota: num(values.stackQuota),
				stackMaxMemoryMb: num(values.stackMaxMemoryMb),
				stackMaxCpus: num(values.stackMaxCpus),
				stackMaxContainers: num(values.stackMaxContainers),
				stackPorts: `${values.stackPorts ?? ""}`.trim(),
				stackRegistries: `${values.stackRegistries ?? ""}`.trim(),
			});
			remove();
			queryClient.invalidateQueries({ queryKey: ["users"] });
			queryClient.invalidateQueries({ queryKey: ["user"] });
		} catch (err: any) {
			setErrorMsg(<TError message={err.message} />);
		}
		setSubmitting(false);
		setIsSubmitting(false);
	};

	const getClasses = (active: boolean) => {
		return cn("btn", active ? styles.active : null, {
			active,
			"bg-orange-lt": active,
		});
	};

	// given the field and clicked permission, intelligently set the value, and
	// other values that depends on it.
	const handleChange = (form: any, field: any, perm: string) => {
		if (field.name === "proxyHosts" && perm !== "hidden" && form.values.accessLists === "hidden") {
			form.setFieldValue("accessLists", "view");
		}
		// certs are required for proxy and redirection hosts, and streams
		if (
			["proxyHosts", "redirectionHosts", "deadHosts", "streams"].includes(field.name) &&
			perm !== "hidden" &&
			form.values.certificates === "hidden"
		) {
			form.setFieldValue("certificates", "view");
		}

		form.setFieldValue(field.name, perm);
	};

	const getPermissionButtons = (field: any, form: any) => {
		const isManage = field.value === "manage";
		const isView = field.value === "view";
		const isHidden = field.value === "hidden";

		let hiddenDisabled = false;
		if (field.name === "accessLists") {
			hiddenDisabled = form.values.proxyHosts !== "hidden";
		}
		if (field.name === "certificates") {
			hiddenDisabled =
				form.values.proxyHosts !== "hidden" ||
				form.values.redirectionHosts !== "hidden" ||
				form.values.deadHosts !== "hidden" ||
				form.values.streams !== "hidden";
		}

		return (
			<div>
				<div className="btn-group w-100" role="group">
					<input
						type="radio"
						className="btn-check"
						name="btn-radio-basic"
						id={`${field.name}-manage`}
						autoComplete="off"
						value="manage"
						checked={field.value === "manage"}
						onChange={() => handleChange(form, field, "manage")}
					/>
					<label htmlFor={`${field.name}-manage`} className={getClasses(isManage)}>
						<T id="permissions.manage" />
					</label>
					<input
						type="radio"
						className="btn-check"
						name="btn-radio-basic"
						id={`${field.name}-view`}
						autoComplete="off"
						value="view"
						checked={field.value === "view"}
						onChange={() => handleChange(form, field, "view")}
					/>
					<label htmlFor={`${field.name}-view`} className={getClasses(isView)}>
						<T id="permissions.view" />
					</label>
					<input
						type="radio"
						className="btn-check"
						name="btn-radio-basic"
						id={`${field.name}-hidden`}
						autoComplete="off"
						value="hidden"
						checked={field.value === "hidden"}
						disabled={hiddenDisabled}
						onChange={() => handleChange(form, field, "hidden")}
					/>
					<label htmlFor={`${field.name}-hidden`} className={getClasses(isHidden)}>
						<T id="permissions.hidden" />
					</label>
				</div>
			</div>
		);
	};

	const isAdmin = data?.roles.indexOf("admin") !== -1;

	return (
		<Modal show={visible} onHide={remove}>
			{!isLoading && error && (
				<Alert variant="danger" className="m-3">
					{error?.message || "Unknown error"}
				</Alert>
			)}
			{isLoading && <Loading noLogo />}
			{!isLoading && data && (
				<Formik
					initialValues={
						{
							visibility: data.permissions?.visibility,
							accessLists: data.permissions?.accessLists,
							certificates: data.permissions?.certificates,
							deadHosts: data.permissions?.deadHosts,
							proxyHosts: data.permissions?.proxyHosts,
							redirectionHosts: data.permissions?.redirectionHosts,
							streams: data.permissions?.streams,
							stacks: data.permissions?.stacks,
							stackQuota: data.permissions?.stackQuota ?? "",
							stackConsole: data.permissions?.stackConsole ?? true,
							stackExpose: data.permissions?.stackExpose ?? true,
							stackTrusted: data.permissions?.stackTrusted ?? false,
							stackPorts: data.permissions?.stackPorts ?? "",
							stackBuild: data.permissions?.stackBuild ?? false,
							stackRegistries: data.permissions?.stackRegistries ?? "",
							stackMaxMemoryMb: data.permissions?.stackMaxMemoryMb ?? "",
							stackMaxCpus: data.permissions?.stackMaxCpus ?? "",
							stackMaxContainers: data.permissions?.stackMaxContainers ?? "",
						} as any
					}
					onSubmit={onSubmit}
				>
					{({ values }: any) => (
						<Form>
							<Modal.Header closeButton>
								<Modal.Title>
									<T id="user.set-permissions" data={{ name: data?.name }} />
								</Modal.Title>
							</Modal.Header>
							<Modal.Body>
								<Alert variant="danger" show={!!error} onClose={() => setErrorMsg(null)} dismissible>
									{errorMsg}
								</Alert>
								<div className="mb-3">
									<label htmlFor="asd" className="form-label">
										<T id="permissions.visibility.title" />
									</label>
									<Field name="visibility">
										{({ field, form }: any) => (
											<div className="btn-group w-100" role="group">
												<input
													type="radio"
													className="btn-check"
													name="btn-radio-basic"
													id={`${field.name}-user`}
													autoComplete="off"
													value="user"
													checked={field.value === "user"}
													onChange={() => form.setFieldValue(field.name, "user")}
												/>
												<label
													htmlFor={`${field.name}-user`}
													className={getClasses(field.value === "user")}
												>
													<T id="permissions.visibility.user" />
												</label>
												<input
													type="radio"
													className="btn-check"
													name="btn-radio-basic"
													id={`${field.name}-all`}
													autoComplete="off"
													value="all"
													checked={field.value === "all"}
													onChange={() => form.setFieldValue(field.name, "all")}
												/>
												<label
													htmlFor={`${field.name}-all`}
													className={getClasses(field.value === "all")}
												>
													<T id="permissions.visibility.all" />
												</label>
											</div>
										)}
									</Field>
								</div>
								{!isAdmin && (
									<>
										<div className="mb-3">
											<label htmlFor="ignored" className="form-label">
												<T id="proxy-hosts" />
											</label>
											<Field name="proxyHosts">
												{({ field, form }: any) => getPermissionButtons(field, form)}
											</Field>
										</div>
										<div className="mb-3">
											<label htmlFor="ignored" className="form-label">
												<T id="redirection-hosts" />
											</label>
											<Field name="redirectionHosts">
												{({ field, form }: any) => getPermissionButtons(field, form)}
											</Field>
										</div>
										<div className="mb-3">
											<label htmlFor="ignored" className="form-label">
												<T id="dead-hosts" />
											</label>
											<Field name="deadHosts">
												{({ field, form }: any) => getPermissionButtons(field, form)}
											</Field>
										</div>
										<div className="mb-3">
											<label htmlFor="ignored" className="form-label">
												<T id="streams" />
											</label>
											<Field name="streams">
												{({ field, form }: any) => getPermissionButtons(field, form)}
											</Field>
										</div>
										<div className="mb-3">
											<label htmlFor="ignored" className="form-label">
												<T id="access-lists" />
											</label>
											<Field name="accessLists">
												{({ field, form }: any) => getPermissionButtons(field, form)}
											</Field>
										</div>
										<div className="mb-3">
											<label htmlFor="ignored" className="form-label">
												<T id="certificates" />
											</label>
											<Field name="certificates">
												{({ field, form }: any) => getPermissionButtons(field, form)}
											</Field>
										</div>
										<div className="mb-3">
											<label htmlFor="ignored" className="form-label">
												<T id="stacks" />
											</label>
											<Field name="stacks">
												{({ field, form }: any) => getPermissionButtons(field, form)}
											</Field>
											<small className="form-hint">
												<T id="permissions.stacks.hint" />
											</small>
										</div>
										<div className="row g-2 align-items-center mb-3">
											<div className="col-auto">
												<label className="form-label mb-0" htmlFor="stackQuota">
													<T id="permissions.stacks.quota" />
												</label>
											</div>
											<div className="col-auto">
												<Field
													id="stackQuota"
													name="stackQuota"
													type="number"
													min={0}
													className="form-control form-control-sm"
													style={{ width: "6rem" }}
													placeholder={intl.formatMessage({
														id: "permissions.stacks.quota.none",
													})}
												/>
											</div>
										</div>
										<label className="form-check" htmlFor="stackConsole">
											<Field
												id="stackConsole"
												type="checkbox"
												name="stackConsole"
												className="form-check-input"
											/>
											<span className="form-check-label">
												<T id="permissions.stacks.console" />
											</span>
										</label>
										<label className="form-check" htmlFor="stackExpose">
											<Field
												id="stackExpose"
												type="checkbox"
												name="stackExpose"
												className="form-check-input"
											/>
											<span className="form-check-label">
												<T id="permissions.stacks.expose" />
											</span>
										</label>

										<h4 className="mt-4 mb-2">
											<T id="permissions.policy" />
										</h4>
										<label className="form-check" htmlFor="stackTrusted">
											<Field
												id="stackTrusted"
												type="checkbox"
												name="stackTrusted"
												className="form-check-input"
											/>
											<span className="form-check-label">
												<T id="permissions.policy.trusted" />
											</span>
										</label>
										<small className="form-hint mb-2">
											<T
												id={
													values.stackTrusted
														? "permissions.policy.trusted-hint"
														: "permissions.policy.restricted-hint"
												}
											/>
										</small>
										{!values.stackTrusted && (
											<>
												<div className="mb-2">
													<label className="form-label mb-1" htmlFor="stackPorts">
														<T id="permissions.policy.ports" />
													</label>
													<Field
														id="stackPorts"
														name="stackPorts"
														className="form-control form-control-sm"
														placeholder={intl.formatMessage({
															id: "permissions.policy.ports.none",
														})}
													/>
												</div>
												<label className="form-check" htmlFor="stackBuild">
													<Field
														id="stackBuild"
														type="checkbox"
														name="stackBuild"
														className="form-check-input"
													/>
													<span className="form-check-label">
														<T id="permissions.policy.build" />
													</span>
												</label>
												<div className="mb-2">
													<label className="form-label mb-1" htmlFor="stackRegistries">
														<T id="permissions.policy.registries" />
													</label>
													<Field
														id="stackRegistries"
														name="stackRegistries"
														className="form-control form-control-sm"
														placeholder={intl.formatMessage({
															id: "permissions.policy.registries.any",
														})}
													/>
												</div>
												<div className="row g-2">
													{(
														[
															["stackMaxMemoryMb", "permissions.policy.memory"],
															["stackMaxCpus", "permissions.policy.cpus"],
															["stackMaxContainers", "permissions.policy.containers"],
														] as const
													).map(([name, label]) => (
														<div className="col" key={name}>
															<label className="form-label mb-1 small" htmlFor={name}>
																<T id={label} />
															</label>
															<Field
																id={name}
																name={name}
																type="number"
																min={0}
																step={name === "stackMaxCpus" ? "0.1" : "1"}
																className="form-control form-control-sm"
																placeholder={intl.formatMessage({
																	id: "permissions.stacks.quota.none",
																})}
															/>
														</div>
													))}
												</div>
											</>
										)}
									</>
								)}
							</Modal.Body>
							<Modal.Footer>
								<Button data-bs-dismiss="modal" onClick={remove} disabled={isSubmitting}>
									<T id="cancel" />
								</Button>
								<Button
									type="submit"
									className="ms-auto btn-orange"
									data-bs-dismiss="modal"
									isLoading={isSubmitting}
									disabled={isSubmitting}
								>
									<T id="save" />
								</Button>
							</Modal.Footer>
						</Form>
					)}
				</Formik>
			)}
		</Modal>
	);
});

export { showPermissionsModal };
