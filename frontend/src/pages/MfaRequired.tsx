import { IconFingerprint, IconShieldLock } from "@tabler/icons-react";
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Alert } from "react-bootstrap";
import { addPasskey } from "src/api/backend";
import { Button, Page } from "src/components";
import { useAuthState } from "src/context";
import { intl, T } from "src/locale";
import { showTwoFactorModal } from "src/modals";

/**
 * Admins need a second sign-in factor. Until they have one, this is all they
 * see: add a passkey (on an https domain) or set up an authenticator app.
 */
export default function MfaRequired() {
	const queryClient = useQueryClient();
	const { logout } = useAuthState();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<ReactNode | null>(null);
	const secureDomain = window.isSecureContext && !/^[\d.]+$|^\[/.test(window.location.hostname);

	const done = () => {
		queryClient.invalidateQueries({ queryKey: ["mfa"] });
		queryClient.invalidateQueries();
	};

	return (
		<Page>
			<div className="container container-tight py-4">
				<div className="card card-md">
					<div className="card-body">
						<h2 className="h2 text-center mb-3">
							<IconShieldLock size={24} className="me-1" />
							<T id="mfa.required.title" />
						</h2>
						<p className="text-secondary">
							<T id="mfa.required.help" />
						</p>
						<Alert variant="danger" show={!!error} onClose={() => setError(null)} dismissible>
							{error}
						</Alert>
						<div className="d-grid gap-2">
							<Button
								color="azure"
								disabled={!secureDomain || busy}
								isLoading={busy}
								onClick={async () => {
									setBusy(true);
									setError(null);
									try {
										await addPasskey("");
										done();
									} catch (e: any) {
										setError(
											e?.name === "NotAllowedError"
												? intl.formatMessage({ id: "passkeys.cancelled" })
												: e.message,
										);
									}
									setBusy(false);
								}}
							>
								<IconFingerprint size={18} className="me-1" />
								<T id="mfa.required.passkey" />
							</Button>
							{!secureDomain && (
								<div className="small text-secondary">
									<T id="mfa.required.passkey-needs-domain" />
								</div>
							)}
							<Button disabled={busy} onClick={() => showTwoFactorModal("me")}>
								<T id="mfa.required.app" />
							</Button>
							<Button disabled={busy} onClick={done}>
								<T id="mfa.required.check" />
							</Button>
							<Button disabled={busy} onClick={logout}>
								<T id="user.logout" />
							</Button>
						</div>
					</div>
				</div>
			</div>
		</Page>
	);
}
