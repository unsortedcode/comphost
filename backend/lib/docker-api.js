// The Docker Engine API, for reading what the docker command only gives
// rounded, or one container at a time. Changes to Docker go through the
// command (lib/compose/orchestrator.js).
import http from "node:http";

/** Where Docker listens: DOCKER_HOST as the docker command reads it, or the socket. */
const target = () => {
	const host = process.env.DOCKER_HOST || "";
	if (host.startsWith("tcp://") || host.startsWith("http://")) {
		const url = new URL(host.replace(/^tcp:/, "http:"));
		return { host: url.hostname, port: url.port || 2375 };
	}
	return { socketPath: host.startsWith("unix://") ? host.slice("unix://".length) : "/var/run/docker.sock" };
};

/**
 * GET an answer that goes on, such as a log that's followed. There's no time
 * limit, not even for the first byte: older Docker answers once there's a line.
 * @param {string} path
 * @param {{onData: (chunk: Buffer) => void, onEnd: (err: Error|null) => void}} on
 *        `onEnd` comes once, without an error when Docker had no more to say
 * @returns {{pause: () => void, resume: () => void, close: () => void}}  after `close` nothing comes any more
 */
export const dockerStream = (path, { onData, onEnd }) => {
	let answer = null;
	let paused = false;
	let over = false;
	const end = (err) => {
		if (over) return;
		over = true;
		onEnd(err);
	};
	const req = http.get({ ...target(), path, agent: false }, (res) => {
		res.on("error", end);
		res.on("close", () => end(new Error("Docker broke off")));
		if (res.statusCode !== 200) {
			const parts = [];
			res.on("data", (part) => parts.push(part));
			res.on("end", () => {
				const text = Buffer.concat(parts).toString("utf8").slice(0, 300);
				end(Object.assign(new Error(`Docker answered ${res.statusCode}: ${text}`), { status: res.statusCode }));
			});
			return;
		}
		answer = res;
		if (paused) res.pause();
		res.on("data", (chunk) => {
			if (!over) onData(chunk);
		});
		res.on("end", () => end(null));
	});
	req.on("socket", (socket) => socket.setKeepAlive(true, 60 * 1000));
	req.on("error", end);
	return {
		pause: () => {
			paused = true;
			answer?.pause();
		},
		resume: () => {
			paused = false;
			answer?.resume();
		},
		close: () => {
			over = true;
			req.destroy();
		},
	};
};

/** GET a JSON answer. */
export const dockerGet = (path, { timeoutMs = 15 * 1000 } = {}) =>
	new Promise((resolve, reject) => {
		const req = http.get({ ...target(), path, signal: AbortSignal.timeout(timeoutMs) }, (res) => {
			const parts = [];
			res.on("data", (part) => parts.push(part));
			res.on("error", reject);
			res.on("end", () => {
				const text = Buffer.concat(parts).toString("utf8");
				let json;
				try {
					json = JSON.parse(text);
				} catch {
					return reject(new Error(`Docker answered ${res.statusCode}: ${text.slice(0, 200)}`));
				}
				if (res.statusCode !== 200)
					return reject(new Error(json?.message || `Docker answered ${res.statusCode}`));
				return resolve(json);
			});
		});
		req.on("error", (err) =>
			reject(err.name === "TimeoutError" || err.code === "ABORT_ERR" ? new Error("Docker didn't answer") : err),
		);
	});
