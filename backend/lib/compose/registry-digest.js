// The digest a registry currently serves for an image tag — what `docker pull`
// would record in the image's RepoDigests. That's the top-level digest: for a
// multi-platform image, the index (manifest list), not one platform's manifest.
//
// Asked with a HEAD request on the manifest (Docker Hub doesn't count those
// against pull limits), authenticating the way registries expect: anonymous
// bearer tokens for public images, the logins in DOCKER_CONFIG (Settings →
// Registries) for private ones.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const TIMEOUT_MS = 15 * 1000;
const ACCEPT = [
	"application/vnd.oci.image.index.v1+json",
	"application/vnd.docker.distribution.manifest.list.v2+json",
	"application/vnd.oci.image.manifest.v1+json",
	"application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

const HUB = "registry-1.docker.io";

/**
 * Split an image reference into registry, repository and tag.
 * "gitea/gitea:1.22" → { registry: "registry-1.docker.io", repo: "gitea/gitea", tag: "1.22" }
 * @param   {string} image
 * @returns {{registry: string, repo: string, tag: string|null, digest: string|null, name: string}}
 */
export const parseImage = (image) => {
	let rest = String(image).trim();
	let digest = null;
	const at = rest.indexOf("@");
	if (at !== -1) {
		digest = rest.slice(at + 1);
		rest = rest.slice(0, at);
	}
	let tag = null;
	const lastSlash = rest.lastIndexOf("/");
	const colon = rest.lastIndexOf(":");
	if (colon > lastSlash) {
		tag = rest.slice(colon + 1);
		rest = rest.slice(0, colon);
	}
	const first = rest.split("/")[0];
	let registry = HUB;
	let repo = rest;
	if (rest.includes("/") && (first.includes(".") || first.includes(":") || first === "localhost")) {
		registry = first;
		repo = rest.slice(first.length + 1);
	}
	if (registry === "docker.io" || registry === "index.docker.io") registry = HUB;
	if (registry === HUB && !repo.includes("/")) repo = `library/${repo}`;
	// How the repository appears in RepoDigests ("postgres", "ghcr.io/x/y").
	const name = registry === HUB ? repo.replace(/^library\//, "") : `${registry}/${repo}`;
	return { registry, repo, tag: tag || (digest ? null : "latest"), digest, name };
};

/** user:password for a registry from DOCKER_CONFIG's config.json, if logged in. */
const credentialsFor = (registry) => {
	const dir = process.env.DOCKER_CONFIG || "/data/.docker";
	let auths = {};
	try {
		auths = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")).auths || {};
	} catch {
		return null;
	}
	const keys =
		registry === HUB
			? ["https://index.docker.io/v1/", "index.docker.io", "docker.io", HUB]
			: [registry, `https://${registry}`, `https://${registry}/v1/`, `https://${registry}/v2/`];
	for (const k of keys) {
		const entry = auths[k];
		if (entry?.auth) return Buffer.from(entry.auth, "base64").toString();
		if (entry?.username) return `${entry.username}:${entry.password || ""}`;
	}
	return null;
};

/** Parse `Bearer realm="…",service="…",scope="…"` into its parts. */
const parseChallenge = (header) => {
	const scheme = String(header || "")
		.split(" ")[0]
		.toLowerCase();
	const params = {};
	for (const m of String(header || "").matchAll(/(\w+)="([^"]*)"/g)) params[m[1]] = m[2];
	return { scheme, params };
};

const request = (url, method, headers) =>
	fetch(url, { method, headers, redirect: "follow", signal: AbortSignal.timeout(TIMEOUT_MS) });

/**
 * The digest the registry serves for `image` right now.
 * @param   {string} image
 * @returns {Promise<string>} "sha256:…"
 */
export const remoteDigest = async (image) => {
	const ref = parseImage(image);
	if (!ref.tag) return ref.digest; // pinned by digest: it is what it is
	const url = `https://${ref.registry}/v2/${ref.repo}/manifests/${ref.tag}`;
	const creds = credentialsFor(ref.registry);
	const base = { Accept: ACCEPT };

	let res = await request(url, "HEAD", base);
	let auth = null;
	if (res.status === 401) {
		const { scheme, params } = parseChallenge(res.headers.get("www-authenticate"));
		if (scheme === "bearer" && params.realm) {
			const tokenUrl = new URL(params.realm);
			if (params.service) tokenUrl.searchParams.set("service", params.service);
			tokenUrl.searchParams.set("scope", params.scope || `repository:${ref.repo}:pull`);
			const tokenRes = await request(tokenUrl, "GET", {
				...(creds ? { Authorization: `Basic ${Buffer.from(creds).toString("base64")}` } : {}),
			});
			if (!tokenRes.ok) throw new Error(`${ref.registry} refused a token (HTTP ${tokenRes.status})`);
			const body = await tokenRes.json();
			auth = `Bearer ${body.token || body.access_token}`;
		} else if (scheme === "basic" && creds) {
			auth = `Basic ${Buffer.from(creds).toString("base64")}`;
		} else {
			throw new Error(`${ref.registry} needs a login (Settings → Registries)`);
		}
		res = await request(url, "HEAD", { ...base, Authorization: auth });
	}
	if (res.status === 404) throw new Error(`${ref.name}:${ref.tag} not found in the registry`);
	if (!res.ok) throw new Error(`${ref.registry} answered HTTP ${res.status}`);
	const header = res.headers.get("docker-content-digest");
	if (header) return header;

	// Some registries leave the header off HEAD: the digest is the hash of the
	// manifest exactly as served.
	const full = await request(url, "GET", { ...base, ...(auth ? { Authorization: auth } : {}) });
	if (!full.ok) throw new Error(`${ref.registry} answered HTTP ${full.status}`);
	return `sha256:${createHash("sha256")
		.update(Buffer.from(await full.arrayBuffer()))
		.digest("hex")}`;
};
