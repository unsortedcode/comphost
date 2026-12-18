import { IconLogin } from "@tabler/icons-react";
import { Field, Form, Formik } from "formik";
import { useEffect, useRef, useState } from "react";
import Alert from "react-bootstrap/Alert";
import { Button, LocalePicker, Page, ThemeSwitcher } from "src/components";
import { useAuthState } from "src/context";
import { useHealth, useSiteName } from "src/hooks";
import { intl, T } from "src/locale";
import { validateEmail, validateString } from "src/modules/Validations";
import styles from "./index.module.css";

function TwoFactorForm() {
	const codeRef = useRef<HTMLInputElement>(null);
	const [formErr, setFormErr] = useState("");
	const { verifyTwoFactor, verifyPasskey, cancelTwoFactor, twoFactorChallenge } = useAuthState();
	const methods = twoFactorChallenge?.methods || ["totp"];
	const [usingPasskey, setUsingPasskey] = useState(false);

	const withPasskey = async () => {
		setFormErr("");
		setUsingPasskey(true);
		try {
			await verifyPasskey();
		} catch (err) {
			if (err instanceof Error) {
				setFormErr(
					err.name === "NotAllowedError"
						? intl.formatMessage({ id: "login.passkey-cancelled" })
						: err.message,
				);
			}
		}
		setUsingPasskey(false);
	};

	const onSubmit = async (values: any, { setSubmitting }: any) => {
		setFormErr("");
		try {
			await verifyTwoFactor(values.code);
		} catch (err) {
			if (err instanceof Error) {
				setFormErr(err.message);
			}
		}
		setSubmitting(false);
	};

	useEffect(() => {
		codeRef.current?.focus();
	}, []);

	return (
		<>
			<h2 className="h2 text-center mb-4">
				<T id="login.2fa-title" />
			</h2>
			<p className="text-secondary text-center mb-4">
				<T id="login.2fa-description" />
			</p>
			{formErr !== "" && <Alert variant="danger">{formErr}</Alert>}
			{methods.includes("passkey") && (
				<div className="mb-3">
					<Button type="button" fullWidth color="azure" isLoading={usingPasskey} onClick={withPasskey}>
						<T id="login.passkey" />
					</Button>
					{methods.includes("totp") && (
						<div className="text-center text-secondary small mt-3">
							<T id="login.passkey-or-code" />
						</div>
					)}
				</div>
			)}
			{!methods.includes("totp") ? (
				<Button type="button" fullWidth onClick={cancelTwoFactor}>
					<T id="cancel" />
				</Button>
			) : (
				<Formik initialValues={{ code: "" }} onSubmit={onSubmit}>
					{({ isSubmitting }) => (
						<Form>
							<div className="mb-3">
								<Field name="code" validate={validateString(6, 20)}>
									{({ field, form }: any) => (
										<label className="form-label">
											<T id="login.2fa-code" />
											<input
												{...field}
												ref={codeRef}
												type="text"
												inputMode="numeric"
												autoComplete="one-time-code"
												required
												maxLength={20}
												className={`form-control ${form.errors.code && form.touched.code ? "is-invalid" : ""}`}
												placeholder={intl.formatMessage({ id: "login.2fa-code-placeholder" })}
											/>
											<div className="invalid-feedback">{form.errors.code}</div>
										</label>
									)}
								</Field>
							</div>
							<div className="form-footer d-flex gap-2">
								<Button type="button" fullWidth onClick={cancelTwoFactor} disabled={isSubmitting}>
									<T id="cancel" />
								</Button>
								<Button type="submit" fullWidth color="azure" isLoading={isSubmitting}>
									<T id="login.2fa-verify" />
								</Button>
							</div>
						</Form>
					)}
				</Formik>
			)}
		</>
	);
}

/** Why an SSO sign-in came back refused (/login?sso=code), read once from the address. */
const SSO_ERRORS = [
	"off",
	"busy",
	"unreachable",
	"expired",
	"denied",
	"failed",
	"no-email",
	"unverified",
	"no-user",
	"disabled",
];
function takeSsoError(): string | null {
	const params = new URLSearchParams(window.location.search);
	const code = params.get("sso");
	if (!code) return null;
	params.delete("sso");
	const rest = params.toString();
	window.history.replaceState(null, "", `${window.location.pathname}${rest ? `?${rest}` : ""}`);
	return SSO_ERRORS.includes(code) ? code : "failed";
}

function SsoButton({ label, start }: { label: string; start: string }) {
	// Back to this page's path after signing in (the provider sends the browser to /api/oidc/callback).
	const to = window.location.pathname.startsWith("/login") ? "/" : window.location.pathname;
	return (
		<>
			<a className="btn btn-azure w-100" href={`${start}?to=${encodeURIComponent(to)}`}>
				<IconLogin size={18} className="me-2" />
				{label ? <T id="login.sso" data={{ provider: label }} /> : <T id="login.sso.default-label" />}
			</a>
			<div className="hr-text my-4">
				<T id="login.sso.or" />
			</div>
		</>
	);
}

function LoginForm() {
	const emailRef = useRef<HTMLInputElement>(null);
	const [formErr, setFormErr] = useState("");
	const [ssoErr] = useState(takeSsoError);
	const { login } = useAuthState();
	const sso = useHealth().data?.sso;

	const onSubmit = async (values: any, { setSubmitting }: any) => {
		setFormErr("");
		try {
			await login(values.email, values.password);
		} catch (err) {
			if (err instanceof Error) {
				setFormErr(err.message);
			}
		}
		setSubmitting(false);
	};

	useEffect(() => {
		// With SSO, the provider's button comes first: don't jump past it.
		if (!sso) emailRef.current?.focus();
	}, [sso]);

	return (
		<>
			<h2 className="h2 text-center mb-4">
				<T id="login.title" />
			</h2>
			{ssoErr && (
				<Alert variant="danger">
					<T id={`login.sso-error.${ssoErr}`} />
				</Alert>
			)}
			{formErr !== "" && <Alert variant="danger">{formErr}</Alert>}
			{sso && <SsoButton label={sso.label} start={sso.start} />}
			<Formik
				initialValues={
					{
						email: "",
						password: "",
					} as any
				}
				onSubmit={onSubmit}
			>
				{({ isSubmitting }) => (
					<Form>
						<div className="mb-3">
							<Field name="email" validate={validateEmail()}>
								{({ field, form }: any) => (
									<label className="form-label">
										<T id="email-address" />
										<input
											{...field}
											ref={emailRef}
											type="email"
											required
											className={`form-control ${form.errors.email && form.touched.email ? " is-invalid" : ""}`}
											placeholder={intl.formatMessage({ id: "email-address" })}
										/>
										<div className="invalid-feedback">{form.errors.email}</div>
									</label>
								)}
							</Field>
						</div>
						<div className="mb-2">
							<Field name="password" validate={validateString(8, 255)}>
								{({ field, form }: any) => (
									<>
										<label className="form-label">
											<T id="password" />
											<input
												{...field}
												type="password"
												autoComplete="current-password"
												required
												maxLength={255}
												className={`form-control ${form.errors.password && form.touched.password ? " is-invalid" : ""}`}
												placeholder={intl.formatMessage({ id: "password" })}
											/>
											<div className="invalid-feedback">{form.errors.password}</div>
										</label>
									</>
								)}
							</Field>
						</div>
						<div className="form-footer">
							<Button type="submit" fullWidth color="azure" isLoading={isSubmitting}>
								<T id="sign-in" />
							</Button>
						</div>
					</Form>
				)}
			</Formik>
		</>
	);
}

export default function Login() {
	const { twoFactorChallenge } = useAuthState();
	const health = useHealth();
	const siteName = useSiteName();

	const getVersion = () => {
		if (!health.data) {
			return "";
		}
		const v = health.data.version;
		return `v${v.major}.${v.minor}.${v.revision}`;
	};

	return (
		<Page className="page page-center">
			<div className="container container-tight py-4">
				<div className="d-flex justify-content-between align-items-center mb-4 ps-4 pe-3">
					<div className="d-flex align-items-center gap-2" title="Nginx Proxy Manager + Compose Stacks">
						<img className={styles.logo} src="/images/logo-no-text.svg" alt={siteName} />
						<span className="h1 mb-0">{siteName}</span>
					</div>
					<div className="d-flex align-items-center gap-1">
						<LocalePicker />
						<ThemeSwitcher />
					</div>
				</div>
				<div className="card card-md">
					<div className="card-body">{twoFactorChallenge ? <TwoFactorForm /> : <LoginForm />}</div>
				</div>
				<div className="text-center text-secondary mt-3">{getVersion()}</div>
			</div>
		</Page>
	);
}
