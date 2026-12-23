import { IconAlertTriangle } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import CodeEditor from "@uiw/react-textarea-code-editor";
import { Field, useFormikContext } from "formik";
import { useState } from "react";
import Select, { type ActionMeta } from "react-select";
import { type DNSProvider, getCloudflare } from "src/api/backend";
import { useDnsProviders } from "src/hooks";
import { intl, T } from "src/locale";
import { noAutofill } from "src/modules/NoAutofill";
import styles from "./DNSProviderFields.module.css";

interface DNSProviderOption {
	readonly value: string;
	readonly label: string;
	readonly credentials: string;
}

interface Props {
	showBoundaryBox?: boolean;
}
export function DNSProviderFields({ showBoundaryBox = false }: Props) {
	const { values, setFieldValue } = useFormikContext();
	const { data: dnsProviders, isLoading } = useDnsProviders();
	const [dnsProviderId, setDnsProviderId] = useState<string | null>(null);
	// Cloudflare with no credentials of its own uses the token from Settings
	const { data: cloudflare } = useQuery({
		queryKey: ["cloudflare-config"],
		queryFn: getCloudflare,
		staleTime: 60_000,
	});
	const [useSavedToken, setUseSavedToken] = useState(false);

	const v: any = values || {};

	const handleChange = (newValue: any, _actionMeta: ActionMeta<DNSProviderOption>) => {
		const saved = newValue?.value === "cloudflare" && !!cloudflare?.configured;
		setFieldValue("meta.dnsProvider", newValue?.value);
		setFieldValue("meta.dnsProviderCredentials", saved ? "" : newValue?.credentials);
		setDnsProviderId(newValue?.value);
		setUseSavedToken(saved);
	};

	const handleSavedTokenChange = (checked: boolean) => {
		const template = options.find((o) => o.value === dnsProviderId)?.credentials || "";
		setFieldValue("meta.dnsProviderCredentials", checked ? "" : template);
		setUseSavedToken(checked);
	};

	const options: DNSProviderOption[] =
		dnsProviders?.map((p: DNSProvider) => ({
			value: p.id,
			label: p.name,
			credentials: p.credentials,
		})) || [];

	return (
		<div className={showBoundaryBox ? styles.dnsChallengeWarning : undefined}>
			<p className="text-warning">
				<IconAlertTriangle size={16} className="me-1" />
				<T id="certificates.dns.warning" />
			</p>

			<Field name="meta.dnsProvider">
				{({ field }: any) => (
					<div className="row">
						<label htmlFor="dnsProvider" className="form-label">
							<T id="certificates.dns.provider" />
						</label>
						<Select
							className="react-select-container"
							classNamePrefix="react-select"
							name={field.name}
							id="dnsProvider"
							closeMenuOnSelect={true}
							isClearable={false}
							placeholder={intl.formatMessage({ id: "certificates.dns.provider.placeholder" })}
							isLoading={isLoading}
							isSearchable
							onChange={handleChange}
							options={options}
						/>
					</div>
				)}
			</Field>

			{dnsProviderId === "cloudflare" && cloudflare?.configured ? (
				<label className="form-check mt-3">
					<input
						className="form-check-input"
						type="checkbox"
						checked={useSavedToken}
						onChange={(e) => handleSavedTokenChange(e.target.checked)}
					/>
					<span className="form-check-label">
						<T id="certificates.dns.cloudflare-saved" />
					</span>
				</label>
			) : null}

			{dnsProviderId ? (
				<>
					{useSavedToken ? null : (
						<Field name="meta.dnsProviderCredentials">
							{({ field }: any) => (
								<div className="mt-3">
									<label htmlFor="dnsProviderCredentials" className="form-label">
										<T id="certificates.dns.credentials" />
									</label>
									<CodeEditor
										{...noAutofill}
										language="bash"
										id="dnsProviderCredentials"
										padding={15}
										data-color-mode="dark"
										minHeight={130}
										indentWidth={2}
										style={{
											fontFamily:
												"ui-monospace,SFMono-Regular,SF Mono,Consolas,Liberation Mono,Menlo,monospace",
											borderRadius: "0.3rem",
											minHeight: "130px",
											backgroundColor: "var(--tblr-bg-surface-dark)",
										}}
										value={v.meta.dnsProviderCredentials || ""}
										{...field}
									/>
									<div>
										<small className="text-muted">
											<T id="certificates.dns.credentials-note" />
										</small>
									</div>
									<div>
										<small className="text-danger">
											<T id="certificates.dns.credentials-warning" />
										</small>
									</div>
								</div>
							)}
						</Field>
					)}
					<Field name="meta.propagationSeconds">
						{({ field }: any) => (
							<div className="mt-3">
								<label htmlFor="propagationSeconds" className="form-label">
									<T id="certificates.dns.propagation-seconds" />
								</label>
								<input
									id="propagationSeconds"
									type="number"
									className="form-control"
									min={0}
									max={7200}
									{...field}
								/>
								<small className="text-muted">
									<T id="certificates.dns.propagation-seconds-note" />
								</small>
							</div>
						)}
					</Field>
				</>
			) : null}
		</div>
	);
}
