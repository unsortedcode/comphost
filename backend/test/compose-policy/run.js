// Runs the compose policy fixtures against the real sandbox — inside a
// CompHost container with the Docker socket:
//
//   node test/compose-policy/run.js
//
// Each fixture gets a stack folder of its own under the stacks folder (the
// sandbox mounts it by its host path), is resolved and evaluated as a
// restricted user, and must be refused by its rule; its fixed version must be
// accepted. Exits 1 on any failure.
import fs from "node:fs";
import path from "node:path";
import internalComposePolicy from "../../internal/compose-policy.js";
import orchestrator from "../../lib/compose/orchestrator.js";
import fixtures from "./fixtures.js";

const BASE_POLICY = {
	userId: 0,
	ports: [],
	build: false,
	registries: [],
	maxMemoryMb: null,
	maxCpus: null,
	maxContainers: null,
};
const LIVE = {
	ports: new Set(["80/tcp", "81/tcp", "443/tcp", "25/tcp", "587/tcp"]),
	names: new Set(["smtp", "comphost", "taken-name"]),
};
const NONE = { memoryMb: 0, cpus: 0, containers: 0 };

const stacksDir = orchestrator.getStacksDir();
const run = Date.now().toString(36);
const outside = path.join(stacksDir, `policyout${run}`);
fs.mkdirSync(outside, { recursive: true });

const check = async (dir, project, fx, compose) => {
	for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { recursive: true, force: true });
	fs.writeFileSync(path.join(dir, "compose.yaml"), compose.replaceAll("${OUTSIDE}", outside));
	for (const [name, content] of Object.entries(fx.files || {})) fs.writeFileSync(path.join(dir, name), content);
	for (const [name, target] of Object.entries(fx.symlinks || {})) fs.symlinkSync(target, path.join(dir, name));
	const env = fx.env || "";
	fs.writeFileSync(path.join(dir, ".env"), env);
	const violations = internalComposePolicy._envViolations(env);
	const r = await internalComposePolicy._resolveModel(dir);
	if (r.error) violations.push({ rule: "resolve", where: "compose", message: r.error });
	else {
		const policy = { ...BASE_POLICY, ...(fx.policy || {}) };
		violations.push(
			...internalComposePolicy._evaluate(r.model, { dir, project, policy, live: LIVE, others: NONE }),
		);
	}
	return violations;
};

let failed = 0;
const started = Date.now();
for (const [i, fx] of fixtures.entries()) {
	const project = `policyfx${run}${i}`;
	const dir = path.join(stacksDir, project);
	fs.mkdirSync(dir, { recursive: true });
	for (const [name, content] of Object.entries(fx.outside || {})) fs.writeFileSync(path.join(outside, name), content);
	try {
		const got = await check(dir, project, fx, fx.compose);
		const rules = [...new Set(got.map((v) => v.rule))];
		const ok = fx.rule ? rules.includes(fx.rule) : got.length === 0;
		let fixedOk = true;
		let fixedRules = [];
		if (ok && fx.fixed) {
			const again = await check(dir, project, fx, fx.fixed);
			fixedRules = [...new Set(again.map((v) => v.rule))];
			fixedOk = again.length === 0;
		}
		if (ok && fixedOk) {
			console.log(`ok    ${fx.name}${fx.rule ? ` → ${fx.rule}` : ""}${fx.fixed ? " (fixed: accepted)" : ""}`);
		} else {
			failed++;
			console.log(
				`FAIL  ${fx.name}: expected ${fx.rule || "no violations"}, got [${rules.join(", ")}]${
					fx.fixed && !fixedOk ? `; fixed version still refused by [${fixedRules.join(", ")}]` : ""
				}`,
			);
			for (const v of got.slice(0, 4)) console.log(`        ${v.where} ${v.message} (${v.rule})`);
		}
	} catch (err) {
		failed++;
		console.log(`FAIL  ${fx.name}: ${err.message}`);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}
fs.rmSync(outside, { recursive: true, force: true });
console.log(
	`\n${fixtures.length - failed}/${fixtures.length} passed in ${Math.round((Date.now() - started) / 1000)} s`,
);
process.exit(failed ? 1 : 0);
