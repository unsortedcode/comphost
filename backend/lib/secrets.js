// Secrets at rest: passwords, tokens and keys in the database are sealed with
// AES-256-GCM, so a copy of the database (or of /data's backups) alone doesn't
// give them away.
//
// The key comes from COMPHOST_SECRET_KEY (any string; set in .env) or, when
// that isn't set, from /data/secret.key, made on first start. Keeping it in
// .env, outside /data, is the point: Settings → General shows how to move it.
//
// Sealed values look like "enc:v1:<base64>". Anything else is read as it is,
// so values stored before 0.25 keep working and are sealed on the next start.
import crypto from "node:crypto";
import fs from "node:fs";
import { global as logger } from "../logger.js";

const PREFIX = "enc:v1:";
export const KEY_FILE = process.env.COMPHOST_SECRET_KEY_FILE || "/data/secret.key";
/** Sealed with the key in use; tells at start which key opens what's stored. */
const CHECK_TEXT = "comphost-secret-check";

let current = null;
/** env | file, and whether a stored check said the env key is the wrong one. */
const status = { source: null, mismatch: false, failures: 0 };

const derive = (text) => crypto.createHash("sha256").update(String(text).trim()).digest();

const sealWith = (key, plain) => {
	const iv = crypto.randomBytes(12);
	const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
	const body = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
	return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
};

const openWith = (key, sealed) => {
	const raw = Buffer.from(sealed.slice(PREFIX.length), "base64");
	const decipher = crypto.createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
	decipher.setAuthTag(raw.subarray(12, 28));
	return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
};

const tryOpen = (key, sealed) => {
	try {
		return openWith(key, sealed);
	} catch {
		return null;
	}
};

export const isSealed = (value) => typeof value === "string" && value.startsWith(PREFIX);

/**
 * Choose the key. `check` is the sealed check value stored earlier (if any):
 * the key that opens it is the one the stored secrets need, wherever it comes
 * from. Without a key anywhere, /data/secret.key is made.
 * @returns {{ check: string|null, created: boolean }} a check value to store (null: keep the stored one)
 */
export const initKey = (check) => {
	const candidates = [];
	if (process.env.COMPHOST_SECRET_KEY) {
		candidates.push({ key: derive(process.env.COMPHOST_SECRET_KEY), source: "env" });
	}
	if (fs.existsSync(KEY_FILE)) {
		candidates.push({ key: derive(fs.readFileSync(KEY_FILE, "utf8")), source: "file" });
	}
	let created = false;
	if (!candidates.length) {
		const fresh = crypto.randomBytes(32).toString("base64url");
		fs.writeFileSync(KEY_FILE, `${fresh}\n`, { mode: 0o600 });
		candidates.push({ key: derive(fresh), source: "file" });
		created = true;
		logger.warn(
			`Secrets are encrypted with a new key in ${KEY_FILE}. Move it to COMPHOST_SECRET_KEY in .env (Settings → General shows how), so /data alone can't decrypt them.`,
		);
	}
	let chosen = candidates[0];
	if (check) {
		const opens = candidates.find((c) => tryOpen(c.key, check) === CHECK_TEXT);
		if (opens) {
			if (opens !== candidates[0]) {
				status.mismatch = true;
				logger.error(
					`COMPHOST_SECRET_KEY doesn't open the secrets stored here; using ${KEY_FILE}, which does. Set COMPHOST_SECRET_KEY to that file's content.`,
				);
			}
			chosen = opens;
		} else {
			status.mismatch = true;
			logger.error(
				"None of the available keys opens the secrets stored here (COMPHOST_SECRET_KEY or /data/secret.key changed). Stored passwords and tokens can't be read until the right key is back.",
			);
		}
	}
	current = chosen.key;
	status.source = chosen.source;
	// A new check only where there was none: a check no key opens stays, so the
	// problem keeps being reported until the right key is back.
	return { check: check ? null : sealWith(current, CHECK_TEXT), created };
};

/** Seal a string; empty values and values sealed already stay as they are. */
export const seal = (value) => {
	if (typeof value !== "string" || value === "" || isSealed(value)) return value;
	if (!current) throw new Error("Secrets can't be sealed before the key is loaded");
	return sealWith(current, value);
};

/** Open a sealed string; anything else comes back as it is. */
export const open = (value) => {
	if (!isSealed(value)) return value;
	if (!current) throw new Error("Secrets can't be opened before the key is loaded");
	const plain = tryOpen(current, value);
	if (plain === null) {
		status.failures += 1;
		if (status.failures <= 3) logger.error("A stored secret couldn't be decrypted with the current key");
		return "";
	}
	return plain;
};

const parentOf = (obj, path) => {
	const parts = path.split(".");
	let node = obj;
	for (const p of parts.slice(0, -1)) {
		if (!node || typeof node !== "object") return [null, null];
		node = node[p];
	}
	return [node && typeof node === "object" ? node : null, parts[parts.length - 1]];
};

/**
 * Seal (or open) the strings at dotted `paths` in a copy of `obj`; a JSON
 * string column is parsed first and given back as a string.
 */
const mapPaths = (obj, paths, fn) => {
	if (obj === null || obj === undefined) return obj;
	const wasString = typeof obj === "string";
	let copy;
	try {
		copy = wasString ? JSON.parse(obj) : structuredClone(obj);
	} catch {
		return obj;
	}
	for (const path of paths) {
		const [parent, key] = parentOf(copy, path);
		if (parent && typeof parent[key] === "string") parent[key] = fn(parent[key]);
	}
	return wasString ? JSON.stringify(copy) : copy;
};

export const sealPaths = (obj, paths) => mapPaths(obj, paths, seal);
export const openPaths = (obj, paths) => mapPaths(obj, paths, open);

/**
 * A copy of a database row with its secret columns and JSON paths sealed —
 * for a model's $formatDatabaseJson. `paths`: { meta: ["repo_password"] }.
 */
export const sealRow = (json, columns = [], paths = {}) => {
	const row = { ...json };
	for (const c of columns) if (typeof row[c] === "string") row[c] = seal(row[c]);
	for (const [attr, list] of Object.entries(paths)) if (row[attr] != null) row[attr] = sealPaths(row[attr], list);
	return row;
};

/** The same, opened — for a model's $parseDatabaseJson. */
export const openRow = (json, columns = [], paths = {}) => {
	const row = json;
	for (const c of columns) if (typeof row[c] === "string") row[c] = open(row[c]);
	for (const [attr, list] of Object.entries(paths)) if (row[attr] != null) row[attr] = openPaths(row[attr], list);
	return row;
};

/** Where the key comes from, for Settings → General. */
export const keyStatus = () => ({
	source: status.source,
	mismatch: status.mismatch,
	file: KEY_FILE,
	file_exists: fs.existsSync(KEY_FILE),
	unreadable: status.failures,
});

/** The key file's content, to copy into .env. */
export const keyFileContent = () => (fs.existsSync(KEY_FILE) ? fs.readFileSync(KEY_FILE, "utf8").trim() : null);

/**
 * Whether COMPHOST_SECRET_KEY is set and is the same key as the file, so the
 * file can go.
 */
export const envMatchesFile = () => {
	const file = keyFileContent();
	return !!(process.env.COMPHOST_SECRET_KEY && file && derive(process.env.COMPHOST_SECRET_KEY).equals(derive(file)));
};
