// A restic repository a paired instance writes to — /api/peer/repo/. The REST
// backend protocol (v1 and v2) as restic's own rest-server speaks it, for one
// repository per peer under /data/peer-repos/<peer id>. Mounted behind the peer
// authentication in routes/peer.js; restic sends the peer's id and key as HTTP
// Basic credentials.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import express from "express";
import { debug, express as logger } from "../logger.js";

export const PEER_REPOS_DIR = "/data/peer-repos";
const TYPES = new Set(["data", "keys", "locks", "snapshots", "index"]);
const NAME = /^[a-f0-9]{64}$/;
const V2 = "application/vnd.x.restic.rest.v2";

export const repoDirOf = (peerId) => path.join(PEER_REPOS_DIR, String(peerId));

/** restic's packs are 16 MB by default and 128 MB at most; nothing it stores is bigger. */
const MAX_OBJECT_BYTES = 160 * 1024 * 1024;
/** Uploads stop while less than this is free where /data lives. */
const MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024;
/** Optional cap per peer, in GB (COMPHOST_PEER_REPO_MAX_GB); none by default. */
const QUOTA_BYTES = Number(process.env.COMPHOST_PEER_REPO_MAX_GB || 0) * 1024 * 1024 * 1024;

class Refused extends Error {
	constructor(status, message) {
		super(message);
		this.status = status;
	}
}

/** Bytes each peer's repository holds, counted once, then kept up to date. */
const usage = new Map();

const walk = async (d, out) => {
	let entries = [];
	try {
		entries = await fsp.readdir(d, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const e of entries) {
		const full = path.join(d, e.name);
		if (e.isDirectory()) await walk(full, out);
		else if (e.isFile()) out.push({ name: e.name, size: (await fsp.stat(full)).size });
	}
	return out;
};

const usageOf = async (peerId) => {
	if (!usage.has(peerId)) {
		const files = await walk(repoDirOf(peerId), []);
		usage.set(
			peerId,
			files.reduce((n, f) => n + f.size, 0),
		);
	}
	return usage.get(peerId);
};

const assertRoom = async (peerId, incoming) => {
	if (incoming > MAX_OBJECT_BYTES) throw new Refused(413, "too large for a repository object");
	const fsStat = await fsp.statfs(PEER_REPOS_DIR).catch(() => fsp.statfs("/data"));
	const free = Number(fsStat.bavail) * Number(fsStat.bsize);
	if (free - incoming < MIN_FREE_BYTES) throw new Refused(507, "not enough free disk space on this server");
	if (QUOTA_BYTES > 0 && (await usageOf(peerId)) + incoming > QUOTA_BYTES) {
		throw new Refused(507, "this server's space for your backups is full");
	}
};

const router = express.Router({ caseSensitive: true, strict: false, mergeParams: true });

const fileOf = (dir, type, name) =>
	type === "data" ? path.join(dir, "data", name.slice(0, 2), name) : path.join(dir, type, name);

const sendFile = async (req, res, file) => {
	let stat;
	try {
		stat = await fsp.stat(file);
	} catch {
		res.sendStatus(404);
		return;
	}
	// Byte ranges must reach restic as stored, not recompressed.
	res.setHeader("Cache-Control", "no-transform");
	res.setHeader("Content-Type", "application/octet-stream");
	res.setHeader("Accept-Ranges", "bytes");
	const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
	let start = 0;
	let end = stat.size - 1;
	if (range && (range[1] || range[2])) {
		if (range[1]) {
			start = Number(range[1]);
			if (range[2]) end = Math.min(Number(range[2]), stat.size - 1);
		} else {
			start = Math.max(0, stat.size - Number(range[2]));
		}
		if (start > end || start >= stat.size) {
			res.setHeader("Content-Range", `bytes */${stat.size}`);
			res.sendStatus(416);
			return;
		}
		res.status(206);
		res.setHeader("Content-Range", `bytes ${start}-${end}/${stat.size}`);
	} else {
		res.status(200);
	}
	res.setHeader("Content-Length", end - start + 1);
	if (req.method === "HEAD") {
		res.end();
		return;
	}
	// The file may go while it's being sent (restic prunes), or the caller hang up.
	await pipeline(fs.createReadStream(file, { start, end }), res).catch((err) => {
		debug(logger, `peer repo ${req.path}: ${err.message}`);
		res.destroy();
	});
};

/** Write the request body to `file`, atomically (temp file + rename), within the limits. */
const receive = async (req, file, peerId) => {
	const declared = Number(req.headers["content-length"] || 0);
	await assertRoom(peerId, declared);
	await fsp.mkdir(path.dirname(file), { recursive: true });
	const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
	let size = 0;
	const counter = new Transform({
		transform(chunk, _enc, done) {
			size += chunk.length;
			if (size > MAX_OBJECT_BYTES) {
				done(new Refused(413, "too large for a repository object"));
				return;
			}
			done(null, chunk);
		},
	});
	try {
		const before = await fsp.stat(file).then(
			(st) => st.size,
			() => 0,
		);
		await pipeline(req, counter, fs.createWriteStream(tmp, { mode: 0o600 }));
		await fsp.rename(tmp, file);
		if (usage.has(peerId)) usage.set(peerId, usage.get(peerId) + size - before);
	} catch (err) {
		await fsp.rm(tmp, { force: true });
		throw err;
	}
};

router.use(async (req, res) => {
	const dir = repoDirOf(res.locals.peer.id);
	const parts = req.path.split("/").filter(Boolean);
	try {
		// POST /?create=true — make the repository's folders.
		if (parts.length === 0) {
			if (req.method === "POST" && req.query.create === "true") {
				for (const t of TYPES) await fsp.mkdir(path.join(dir, t), { recursive: true });
				res.sendStatus(200);
				return;
			}
			res.sendStatus(405);
			return;
		}
		if (parts.length === 1 && parts[0] === "config") {
			const file = path.join(dir, "config");
			if (req.method === "GET" || req.method === "HEAD") return sendFile(req, res, file);
			if (req.method === "POST") {
				await receive(req, file, res.locals.peer.id);
				res.sendStatus(200);
				return;
			}
			res.sendStatus(405);
			return;
		}
		const [type, name] = parts;
		if (!TYPES.has(type) || parts.length > 2 || (name !== undefined && !NAME.test(name))) {
			res.sendStatus(404);
			return;
		}
		if (name === undefined) {
			if (req.method !== "GET") {
				res.sendStatus(405);
				return;
			}
			// List: v2 wants names with sizes.
			const files = (await walk(path.join(dir, type), [])).filter((f) => NAME.test(f.name));
			const v2 = String(req.headers.accept || "").includes(V2);
			res.setHeader("Content-Type", v2 ? V2 : "application/vnd.x.restic.rest.v1");
			// end(), not send(): send() appends "; charset=utf-8", and restic matches the type exactly.
			res.status(200).end(JSON.stringify(v2 ? files : files.map((f) => f.name)));
			return;
		}
		const file = fileOf(dir, type, name);
		if (req.method === "GET" || req.method === "HEAD") return sendFile(req, res, file);
		if (req.method === "POST") {
			await receive(req, file, res.locals.peer.id);
			res.sendStatus(200);
			return;
		}
		if (req.method === "DELETE") {
			const size = await fsp.stat(file).then(
				(st) => st.size,
				() => 0,
			);
			await fsp.rm(file, { force: true });
			const peerId = res.locals.peer.id;
			if (usage.has(peerId)) usage.set(peerId, Math.max(0, usage.get(peerId) - size));
			res.sendStatus(200);
			return;
		}
		res.sendStatus(405);
	} catch (err) {
		debug(logger, `peer repo ${req.method} ${req.path}: ${err.message}`);
		if (!res.headersSent) {
			if (err instanceof Refused) res.status(err.status).type("text/plain").end(err.message);
			else res.sendStatus(500);
		} else res.end();
		// A refused upload may still be streaming in: stop reading it.
		if (err instanceof Refused && !req.complete) req.destroy();
	}
});

export default router;
