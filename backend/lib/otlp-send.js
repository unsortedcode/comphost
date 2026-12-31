// Sending to an OTLP destination (a row of otlp_destination): the request, and
// what its answer means. What's in it: lib/otlp.js.
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import pjson from "../package.json" with { type: "json" };
import { partialSuccess, refusalText } from "./otlp.js";
import { checkUrl, post } from "./outbound.js";

const compress = promisify(gzip);

const TIMEOUT_MS = 15 * 1000;
const MAX_RETRY_AFTER = 15 * 60;
const KEEP_ANSWER = 4096;
/** Answers after which the same request may be sent again (OTLP specification). */
const RETRYABLE = new Set([408, 429, 502, 503, 504]);
export const EXAMPLE_URL = "https://otlp.example.com";

/** "Name: value" lines as pairs. */
export const headerPairs = (text) =>
	String(text || "")
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.map((line) => {
			const at = line.indexOf(":");
			return [line.slice(0, at).trim(), line.slice(at + 1).trim()];
		});

const authorization = (d) => {
	if (d.auth === "basic")
		return { Authorization: `Basic ${Buffer.from(`${d.username}:${d.secret}`, "utf8").toString("base64")}` };
	if (d.auth === "bearer") return { Authorization: `Bearer ${d.secret}` };
	return {};
};

/** Where one kind of data goes: "metrics" or "logs". */
const signalUrl = (url, signal) => {
	const u = new URL(url);
	u.pathname = `${u.pathname.replace(/\/+$/, "")}/v1/${signal}`;
	return u.toString();
};

const NOTHING_THERE = {
	metrics: "Prometheus's own address ends in /api/v1/otlp; Loki takes only logs",
	logs: "Loki's own address ends in /otlp; Prometheus takes only metrics",
};

/** What an answer that isn't a yes means. */
const explain = (d, signal, answer) => {
	const { status } = answer;
	const said = refusalText(answer).slice(0, 300);
	const why = (text) => `Answered ${status}${text ? `: ${text}` : ""}${said ? ` (${said})` : ""}`;
	if (status === 401 || status === 403) {
		return why(d.auth === "none" ? "it asks for a sign-in" : "the sign-in isn't accepted");
	}
	if (status === 404 || status === 405) {
		return why(`nothing takes ${signal} at ${signalUrl(d.url, signal)}. ${NOTHING_THERE[signal]}`);
	}
	if (status >= 300 && status < 400) return why("a redirect. Use the address it leads to");
	if (status === 413) return why("it takes no request this large");
	if (status === 429) return why("it takes no more for now");
	return said ? `Answered ${status}: ${said}` : `Answered ${status}`;
};

/**
 * One request. Gives `{ ok, note }`, or `{ ok: false, error, status, retry }`
 * where `retry` is false when it's no use sending the same again, else seconds
 * the destination asked to wait (0: it didn't say). No answer: status 0.
 * @param {Object} d
 * @param {"metrics"|"logs"} signal
 * @param {Buffer} body  compressed (pack)
 */
export const send = async (d, signal, body) => {
	let answer;
	try {
		answer = await post(checkUrl(signalUrl(d.url, signal), EXAMPLE_URL), {
			headers: {
				...Object.fromEntries(headerPairs(d.headers)),
				...authorization(d),
				"Content-Type": "application/x-protobuf",
				"Content-Encoding": "gzip",
				"User-Agent": `CompHost/${pjson.version}`,
			},
			body,
			timeoutMs: TIMEOUT_MS,
			keep: KEEP_ANSWER,
		});
	} catch (err) {
		return { ok: false, error: String(err.message || err.code || err).slice(0, 500), status: 0, retry: 0 };
	}
	const { status } = answer;
	if (status >= 200 && status < 300) {
		const partial = partialSuccess(answer);
		const what = signal === "logs" ? "lines" : "values";
		return {
			ok: true,
			note: partial
				? `It refused ${partial.rejected} of the ${what}${partial.message ? `: ${partial.message.slice(0, 300)}` : ""}`
				: null,
		};
	}
	const error = explain(d, signal, answer);
	if (!RETRYABLE.has(status)) return { ok: false, error, status, retry: false };
	const wait = answer.headers["retry-after"];
	const seconds = Number(wait) || (new Date(wait || 0).getTime() - Date.now()) / 1000;
	return { ok: false, error, status, retry: Math.min(Math.max(0, Math.ceil(seconds) || 0), MAX_RETRY_AFTER) };
};

/** A request's body as it's sent. */
export const pack = (body) => compress(body);
