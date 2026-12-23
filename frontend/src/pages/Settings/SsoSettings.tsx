import { IconCopy, IconLogin } from "@tabler/icons-react";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { Alert } from "react-bootstrap";
import { getOidcConfig, type OidcConfig, setOidcConfig } from "src/api/backend";
import { Button } from "src/components";
import { intl, T } from "src/locale";
import { noAutofill } from "src/modules/NoAutofill";

/**
 * Sign-in through an OpenID Connect provider. Users who already have an
 * account here sign in with the provider, matched by their email address; the
 * provider's two-factor rules apply to them. Password sign-in stays.
 */
export default function SsoSettings() {
	const [cfg, setCfg] = useState<OidcConfig | null>(null);
	const [form, setForm] = useState({
		enabled: false,
		issuer: "",
		clientId: "",
		clientSecret: "",
		label: "",
		scopes: "openid email profile",
		baseUrl: "",
		acceptUnverified: false,
	});
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<ReactNode | null>(null);
	const [saved, setSaved] = useState(false);

	const take = useCallback((c: OidcConfig) => {
		setCfg(c);
		setForm({
			enabled: c.enabled,
			issuer: c.issuer,
			clientId: c.clientId,
			clientSecret: "",
			label: c.label,
			scopes: c.scopes,
			// Until it is set, suggest the address this page is open on.
			baseUrl: c.baseUrl || window.location.origin,
			acceptUnverified: c.acceptUnverified,
		});
	}, []);

	useEffect(() => {
		getOidcConfig()
			.then(take)
			.catch((e) => setError(e.message));
	}, [take]);

	const set = (k: keyof typeof form, v: string | boolean) => setForm((f) => ({ ...f, [k]: v }));

	const save = async () => {
		setBusy(true);
		setError(null);
		setSaved(false);
		try {
			take(await setOidcConfig(form));
			setSaved(true);
		} catch (e: any) {
			setError(e.message);
		}
		setBusy(false);
	};

	const base = form.baseUrl.replace(/\/+$/, "");
	const copyable = (label: string, value: string) => (
		<div className="mb-2">
			<div className="small text-secondary">
				<T id={label} />
			</div>
			<div className="input-group input-group-sm">
				<input
					className="form-control font-monospace"
					readOnly
					value={value}
					onFocus={(e) => e.target.select()}
				/>
				<button
					type="button"
					className="btn"
					aria-label={intl.formatMessage({ id: "api-keys.copy" })}
					onClick={() => navigator.clipboard?.writeText(value).catch(() => null)}
				>
					<IconCopy size={16} />
				</button>
			</div>
		</div>
	);

	const field = (
		key: "issuer" | "clientId" | "label" | "scopes" | "baseUrl",
		label: string,
		placeholder?: string,
	) => (
		<div className="mb-3">
			<label className="form-label" htmlFor={`sso-${key}`}>
				<T id={label} />
			</label>
			<input
				id={`sso-${key}`}
				className="form-control"
				value={form[key]}
				disabled={busy}
				placeholder={placeholder}
				onChange={(e) => set(key, e.target.value)}
			/>
		</div>
	);

	return (
		<div className="card-body">
			<h3 className="mb-3">
				<IconLogin size={18} className="me-1" />
				<T id="settings.sso" />
			</h3>
			<Alert variant="danger" show={!!error} onClose={() => setError(null)} dismissible>
				{error}
			</Alert>
			{saved && (
				<Alert variant="success" onClose={() => setSaved(false)} dismissible>
					<T id="sso.saved" />
				</Alert>
			)}
			<p className="text-secondary">
				<T id="sso.help" />
			</p>
			{cfg && (
				<>
					<div className="card bg-surface-secondary mb-3">
						<div className="card-body py-3">
							<div className="mb-2">
								<T id="sso.at-provider" />
							</div>
							{copyable("sso.redirect-uri", `${base}/api/oidc/callback`)}
							{copyable("sso.logo-url", `${base}/logo.svg`)}
						</div>
					</div>
					<label className="form-check form-switch mb-3">
						<input
							type="checkbox"
							className="form-check-input"
							checked={form.enabled}
							disabled={busy}
							onChange={(e) => set("enabled", e.target.checked)}
						/>
						<span className="form-check-label">
							<T id="sso.enabled" />
						</span>
					</label>
					{field("issuer", "sso.issuer", "https://auth.example.com/application/o/comphost")}
					{field("clientId", "sso.client-id")}
					<div className="mb-3">
						<label className="form-label" htmlFor="sso-secret">
							<T id="sso.client-secret" />
						</label>
						<input
							id="sso-secret"
							type="password"
							{...noAutofill}
							autoComplete="new-password"
							className="form-control"
							value={form.clientSecret}
							disabled={busy}
							placeholder={cfg.secretSet ? intl.formatMessage({ id: "sso.client-secret.kept" }) : ""}
							onChange={(e) => set("clientSecret", e.target.value)}
						/>
					</div>
					{field("baseUrl", "sso.base-url")}
					<small className="form-hint mb-3 d-block mt-n2">
						<T id="sso.base-url.help" />
					</small>
					{field("label", "sso.label", intl.formatMessage({ id: "login.sso.default-label" }))}
					{field("scopes", "sso.scopes")}
					<label className="form-check mb-1">
						<input
							type="checkbox"
							className="form-check-input"
							checked={form.acceptUnverified}
							disabled={busy}
							onChange={(e) => set("acceptUnverified", e.target.checked)}
						/>
						<span className="form-check-label">
							<T id="sso.accept-unverified" />
						</span>
					</label>
					<small className="form-hint mb-3 d-block">
						<T id="sso.accept-unverified.help" />
					</small>
					<p className="small text-secondary">
						<T id="sso.two-factor" />
					</p>
					<Button actionType="primary" onClick={save} isLoading={busy} disabled={busy}>
						<T id="save" />
					</Button>
				</>
			)}
		</div>
	);
}
