// Requests CompHost makes to addresses an admin entered: webhooks, and metrics
// sent to an observability stack.
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { ProxyAgent } from "proxy-agent";
import errs from "./error.js";

/**
 * This container itself, link-local (cloud metadata) and multicast. Other
 * private addresses are fine: receivers often live on the same network.
 */
const blocked = new net.BlockList();
blocked.addSubnet("0.0.0.0", 8);
blocked.addSubnet("127.0.0.0", 8);
blocked.addSubnet("169.254.0.0", 16);
blocked.addSubnet("224.0.0.0", 4);
blocked.addAddress("::", "ipv6");
blocked.addAddress("::1", "ipv6");
blocked.addSubnet("fe80::", 10, "ipv6");
blocked.addSubnet("ff00::", 8, "ipv6");
const isBlocked = (ip) => blocked.check(ip, net.isIPv6(ip) ? "ipv6" : "ipv4");

/** dns.lookup that refuses those addresses, so a name can't lead there either. */
const safeLookup = (host, options, done) => {
	dns.lookup(host, { ...options, all: true }, (err, list) => {
		if (err) return done(err);
		const bad = list.find((a) => isBlocked(a.address));
		if (bad) return done(new Error(`${host} leads to ${bad.address}, which isn't another machine or container`));
		return options.all ? done(null, list) : done(null, list[0].address, list[0].family);
	});
};

/**
 * The URL an admin entered, checked.
 * @param {string} value
 * @param {string} example  shown when it isn't one
 */
export const checkUrl = (value, example) => {
	const text = String(value || "").trim();
	let url;
	try {
		url = new URL(text);
	} catch {
		throw new errs.ValidationError(`Enter the whole URL, like ${example}`);
	}
	if (!["https:", "http:"].includes(url.protocol)) {
		throw new errs.ValidationError("The URL must start with https:// or http://");
	}
	if (text.length > 2000) throw new errs.ValidationError("The URL is too long");
	const host = url.hostname.replace(/^\[|\]$/g, "");
	if (host === "localhost" || (net.isIP(host) && isBlocked(host))) {
		throw new errs.ValidationError(
			`${host} is CompHost's own container. Use an address other machines or containers can reach`,
		);
	}
	return text;
};

const behindProxy = () =>
	["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY"].some((n) => process.env[n] || process.env[n.toLowerCase()]);

/**
 * POST to a checked URL. Redirects aren't followed. `keep`: how many bytes of
 * the answer to read; the rest is dropped.
 * @returns {Promise<{status: number, headers: Object, body: Buffer}>}
 */
export const post = (url, { headers, body, timeoutMs, keep = 0 }) =>
	new Promise((resolve, reject) => {
		const target = new URL(url);
		const failed = (err) =>
			reject(
				err.name === "TimeoutError" || err.code === "ABORT_ERR"
					? new Error(`No answer in ${Math.round(timeoutMs / 1000)} seconds`)
					: err,
			);
		const req = (target.protocol === "https:" ? https : http).request(
			target,
			{
				method: "POST",
				headers: { ...headers, "Content-Length": Buffer.byteLength(body) },
				lookup: safeLookup,
				agent: behindProxy() ? new ProxyAgent() : false,
				signal: AbortSignal.timeout(timeoutMs),
			},
			(res) => {
				const parts = [];
				let size = 0;
				const finish = () => {
					resolve({
						status: res.statusCode,
						headers: res.headers,
						body: Buffer.concat(parts).subarray(0, keep),
					});
					res.destroy();
				};
				// The answer's status is what counts: losing its text isn't a failure.
				res.on("error", finish);
				if (!keep) return finish();
				res.on("data", (part) => {
					parts.push(part);
					size += part.length;
					if (size >= keep) finish();
				});
				res.on("end", finish);
			},
		);
		req.on("error", failed);
		req.end(body);
	});
