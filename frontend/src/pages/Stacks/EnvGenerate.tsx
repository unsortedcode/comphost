import { IconWand } from "@tabler/icons-react";
import { useState } from "react";
import { T } from "src/locale";

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** Random bytes from the browser's CSPRNG (available on plain http too, unlike randomUUID). */
const bytes = (n: number) => crypto.getRandomValues(new Uint8Array(n));

const hex = (n: number) => Array.from(bytes(n), (b) => b.toString(16).padStart(2, "0")).join("");

const base64 = (n: number) => btoa(String.fromCharCode(...bytes(n)));

/** Letters and digits only, so it needs no quoting anywhere; rejection sampling keeps it uniform. */
const password = (length: number) => {
	let out = "";
	while (out.length < length) {
		for (const b of bytes(length * 2)) {
			if (b < 248 && out.length < length) out += LETTERS[b % LETTERS.length];
		}
	}
	return out;
};

const uuid = () => {
	const b = bytes(16);
	b[6] = (b[6] & 0x0f) | 0x40;
	b[8] = (b[8] & 0x3f) | 0x80;
	const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

/**
 * A multi-line value on one .env line: compose expands \n inside double
 * quotes, so a PEM key fits without a line break.
 */
const oneLine = (text: string) => `"${text.trim().replace(/\r?\n/g, "\\n")}\\n"`;

export type Generated = { value: string; extra?: { suffix: string; value: string } };

/** Makes a key pair on the server the stack is on. */
type MakeSshKey = (type: "ed25519" | "rsa") => Promise<{ privateKey: string; publicKey: string }>;

const KINDS: { id: string; make: (sshKey: MakeSshKey) => Promise<Generated> | Generated }[] = [
	{ id: "password", make: () => ({ value: password(32) }) },
	{ id: "hex32", make: () => ({ value: hex(32) }) },
	{ id: "hex64", make: () => ({ value: hex(64) }) },
	{ id: "base64", make: () => ({ value: base64(32) }) },
	{ id: "uuid", make: () => ({ value: uuid() }) },
	{
		id: "ssh-ed25519",
		make: async (sshKey) => {
			const key = await sshKey("ed25519");
			return { value: oneLine(key.privateKey), extra: { suffix: "_PUB", value: key.publicKey } };
		},
	},
	{
		id: "ssh-rsa",
		make: async (sshKey) => {
			const key = await sshKey("rsa");
			return { value: oneLine(key.privateKey), extra: { suffix: "_PUB", value: key.publicKey } };
		},
	},
];

/**
 * "Generate" next to a .env value: random passwords, hex and base64 secrets,
 * UUIDs, or an SSH key pair (made on the server with ssh-keygen; the public
 * key goes into NAME_PUB).
 */
export default function EnvGenerate({
	sshKey,
	disabled,
	onGenerated,
	onError,
}: {
	sshKey: MakeSshKey;
	disabled?: boolean;
	onGenerated: (g: Generated) => void;
	onError: (message: string) => void;
}) {
	const [busy, setBusy] = useState(false);
	const pick = async (make: (typeof KINDS)[number]["make"]) => {
		setBusy(true);
		try {
			onGenerated(await make(sshKey));
		} catch (e: any) {
			onError(e.message || "Couldn't generate a value");
		}
		setBusy(false);
	};
	// The same Bootstrap dropdown markup as the app's other row menus.
	return (
		<span className="dropdown">
			<button
				type="button"
				className="btn btn-sm btn-outline-secondary dropdown-toggle text-nowrap"
				data-bs-boundary="viewport"
				data-bs-toggle="dropdown"
				disabled={disabled || busy}
			>
				<IconWand size={14} className="me-1" />
				<T id="stack.env.generate" />
			</button>
			<div className="dropdown-menu dropdown-menu-end">
				{KINDS.map((k) => (
					<button key={k.id} type="button" className="dropdown-item" onClick={() => pick(k.make)}>
						<T id={`stack.env.generate.${k.id}`} />
					</button>
				))}
			</div>
		</span>
	);
}
