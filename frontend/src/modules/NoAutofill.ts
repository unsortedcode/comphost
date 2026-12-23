/**
 * For fields that hold a setting or another system's secret, not a CompHost
 * sign-in: asks browsers and password managers to leave them alone. There's no
 * standard for it, so each one gets its own attribute (1Password, LastPass,
 * Bitwarden, Dashlane, Proton Pass). Never put these on a form where someone
 * signs in to CompHost or changes their password.
 */
export const noAutofill = {
	autoComplete: "off",
	"data-1p-ignore": "true",
	"data-lpignore": "true",
	"data-bwignore": "true",
	"data-form-type": "other",
	"data-protonpass-ignore": "true",
};
