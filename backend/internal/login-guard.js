/**
 * Failed sign-ins, counted in memory, so a password or 2FA code can't be
 * guessed at the rate nginx lets requests through.
 *
 * - One address gets 5 tries at an account, then waits 15 minutes.
 * - An account gets 30 failed tries in 15 minutes from anywhere, then waits 15
 *   minutes too — except from an address that signed in to it since the
 *   backend started, so someone guessing from many addresses can't lock the
 *   owner out of their usual place.
 * - A 2FA challenge allows 5 wrong codes; then sign in again.
 */
import errs from "../lib/error.js";
import { report } from "../lib/events.js";

const WINDOW_MS = 15 * 60 * 1000;
const PER_SOURCE = 5;
const PER_ACCOUNT = 30;
const MAX_ENTRIES = 20000;

/** key -> { count, since, lockedUntil } */
const failures = new Map();
/** account -> Set of addresses that signed in to it */
const knownSources = new Map();

const accountOf = (identity) =>
	String(identity || "")
		.trim()
		.toLowerCase();
const sourceKey = (account, source) => `s\u0000${account}\u0000${source || "?"}`;
const accountKey = (account) => `a\u0000${account}`;

const prune = (now) => {
	if (failures.size < MAX_ENTRIES) return;
	for (const [key, f] of failures) {
		if (now - f.since > WINDOW_MS && (f.lockedUntil || 0) < now) failures.delete(key);
	}
	// Still full (a flood of distinct names): drop the oldest half.
	if (failures.size >= MAX_ENTRIES) {
		let n = 0;
		for (const key of failures.keys()) {
			if (n++ > MAX_ENTRIES / 2) break;
			failures.delete(key);
		}
	}
};

const lockedFor = (key, now) => {
	const f = failures.get(key);
	return f?.lockedUntil && f.lockedUntil > now ? f.lockedUntil - now : 0;
};

const bump = (key, limit, now) => {
	let f = failures.get(key);
	if (!f || now - f.since > WINDOW_MS) {
		f = { count: 0, since: now, lockedUntil: 0 };
		failures.set(key, f);
	}
	f.count += 1;
	if (f.count >= limit) f.lockedUntil = now + WINDOW_MS;
};

/** Told to webhooks. People do type a password into the address field: that isn't passed on. */
const reported = (identity) => {
	const account = accountOf(identity);
	return account.length <= 200 && /^[^\s@]+@[^\s@]+$/.test(account) ? account : null;
};

const tooMany = (ms) =>
	new errs.AuthError(`Too many failed sign-ins. Try again in ${Math.max(1, Math.ceil(ms / 60000))} minute(s).`);

const loginGuard = {
	/** Throws while this address, or the account as a whole, is locked out. */
	check: (identity, source) => {
		const now = Date.now();
		const account = accountOf(identity);
		const bySource = lockedFor(sourceKey(account, source), now);
		if (bySource) throw tooMany(bySource);
		if (!knownSources.get(account)?.has(source)) {
			const byAccount = lockedFor(accountKey(account), now);
			if (byAccount) throw tooMany(byAccount);
		}
	},

	/** `method`: password, code or passkey */
	failed: (identity, source, method) => {
		const now = Date.now();
		prune(now);
		const account = accountOf(identity);
		bump(sourceKey(account, source), PER_SOURCE, now);
		bump(accountKey(account), PER_ACCOUNT, now);
		const locked = !!lockedFor(sourceKey(account, source), now) || !!lockedFor(accountKey(account), now);
		const who = reported(identity);
		report("login.failed", {
			message: `Failed sign-in${who ? ` as ${who}` : ""} from ${source || "an unknown address"}${locked ? "; now locked out for 15 minutes" : ""}`,
			data: { account: who, ip: source || null, method, locked_out: locked },
		});
	},

	succeeded: (identity, source, method) => {
		const account = accountOf(identity);
		report("login.succeeded", {
			message: `${account} signed in from ${source || "an unknown address"}`,
			data: { account, ip: source || null, method },
		});
		failures.delete(sourceKey(account, source));
		if (!source) return;
		let known = knownSources.get(account);
		if (!known) {
			if (knownSources.size >= MAX_ENTRIES) knownSources.clear();
			known = new Set();
			knownSources.set(account, known);
		}
		if (known.size < 50) known.add(source);
	},

	/** Wrong codes per 2FA challenge (by its signature), and whether it's spent. */
	challengeFailed: (challengeId) => {
		const now = Date.now();
		prune(now);
		bump(`c\u0000${challengeId}`, PER_SOURCE, now);
	},
	challengeSpent: (challengeId) => lockedFor(`c\u0000${challengeId}`, Date.now()) > 0,
};

export default loginGuard;
