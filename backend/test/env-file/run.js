// Checks the .env reader and writer against compose itself — inside a CompHost
// container (it needs the docker CLI with compose, not the socket):
//
//   node test/env-file/run.js
//
// Every sample is read by both; the names and values must agree. Every sample
// must also survive unchanged when nothing changes, and a changed value must
// come out of compose as it went in, with the rest of the file untouched.
// Exits 1 on any failure.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	envNames,
	envValueProblem,
	isEmptyEnvValue,
	parseEnvFile,
	readEnvFile,
	setEnvValues,
} from "../../lib/compose/env-file.js";

const PARALLEL = Math.min(6, os.availableParallelism());
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "envfile-"));
let failed = 0;
let count = 0;
const check = (name, ok, detail = "") => {
	count++;
	if (ok) return;
	failed++;
	console.log(`FAIL  ${name}${detail ? `: ${detail}` : ""}`);
};
const same = (name, got, want) =>
	check(
		name,
		JSON.stringify(got) === JSON.stringify(want),
		`got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`,
	);

let running = 0;
let runs = 0;
const waiting = [];
/** What compose makes of these names with this .env: values, or null when it refuses the file. */
const compose = async (env, names) => {
	if (running >= PARALLEL) await new Promise((resolve) => waiting.push(resolve));
	running++;
	const base = path.join(dir, String(runs++));
	const environment = Object.fromEntries(names.map((n, i) => [`V${i}`, `[$\{${n}-UNSET}]`]));
	fs.writeFileSync(`${base}.json`, JSON.stringify({ name: "x", services: { a: { image: "x", environment } } }));
	fs.writeFileSync(`${base}.env`, env);
	const out = await new Promise((resolve, reject) => {
		execFile(
			"docker",
			["compose", "-f", `${base}.json`, "--env-file", `${base}.env`, "config", "--format", "json"],
			{ cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir } },
			(err, stdout) => {
				if (err && typeof err.code !== "number") reject(err);
				else resolve(err ? null : stdout);
			},
		);
	});
	running--;
	waiting.shift()?.();
	if (out === null) return null;
	const got = JSON.parse(out).services.a.environment;
	return names.map((_n, i) => (got[`V${i}`] === "[UNSET]" ? undefined : got[`V${i}`].slice(1, -1)));
};

// --- the samples: [name, content, names to look at] -----------------------------

const SAMPLES = [
	["plain", "A=1\nB=two words\n", ["A", "B"]],
	["no newline at the end", "A=1\nB=2", ["A", "B"]],
	["empty values", "A=\nB=\"\"\nC=''\n", ["A", "B", "C"]],
	["comments", "# top\n\n# about A\nA=1 # inline\n#B=2\nC=3#not a comment\n", ["A", "B", "C"]],
	["hash right after the equals sign", "A=#x\nB= # y\n", ["A", "B"]],
	["tab before a hash", "A=x\t# note\n", ["A"]],
	["spaces around", "  A = 1  \n\tB\t=\t2\n", ["A", "B"]],
	["export", "export A=1\nexport\tB=2\n", ["A", "B"]],
	["colon", "A: 1\nB=http://x:1\n", ["A", "B"]],
	["windows line endings", '# c\r\nA=1\r\nB="x"\r\nC=3 # n\r\n', ["A", "B", "C"]],
	["byte order mark", "\ufeffA=1\nB=2\n", ["A", "B"]],
	["double quotes over lines", 'A="l1\nl2\nB=inside"\nC=3\n', ["A", "B", "C"]],
	["single quotes over lines", "A='l1\n# l2\n'\nC=3\n", ["A", "C"]],
	["quotes after a space", 'A= "l1\nl2"\nC=3\n', ["A", "C"]],
	["escaped quote", 'A="a\\"b"\nC=3\n', ["A", "C"]],
	["escaped quote before a line break", 'A="a\\"\nb"\nC=3\n', ["A", "C"]],
	["escaped backslash at the end", 'A="a\\\\"\nC=3\n', ["A", "C"]],
	["comment after quotes", "A=\"x\" # note\nB='y' # note\n", ["A", "B"]],
	["another setting behind quotes", 'A="x" B=2\n', ["A", "B"]],
	["another setting behind quotes over lines", 'A="\n# " B=2\nC=3\n', ["A", "B", "C"]],
	["quote in the middle", 'A=it\'s\nB=say "hi"\n', ["A", "B"]],
	["set twice", "A=1\nB=x\nA=2\n", ["A", "B"]],
	["bare name", "A\nB=2\n", ["A", "B"]],
	["dots and dashes in names", "A.B=1\nC-D=2\nE=3\n", ["E"]],
	["no-break space at the end", "A=1\u00a0\nB=2\n", ["A", "B"]],
];

/** A raw value the way compose reads it (without ${} and escapes, which the samples avoid). */
const unquoted = (raw) => {
	const q = raw[0];
	if (raw.length < 2 || (q !== '"' && q !== "'") || raw.at(-1) !== q) return raw;
	const inner = raw.slice(1, -1);
	return q === '"' ? inner.replace(/\\(["\\])/g, "$1") : inner;
};

const lf = (values) => values?.map((v) => v?.replace(/\r\n/g, "\n"));
const comments = (text) =>
	parseEnvFile(text)
		.filter((t) => t.kind === "comment" || t.inline)
		.map((t) => (t.inline || text.slice(t.start, t.end)).trim());

const checkSample = async ([name, content, names]) => {
	const pieces = parseEnvFile(content).map((t) => content.slice(t.start, t.end));
	same(`${name}: tokens are the whole file`, pieces.join(""), content);
	const { variables } = readEnvFile(content);
	same(`${name}: unchanged when nothing changes`, setEnvValues(content, variables), content);
	const before = lf(await compose(content, names));
	const ours = names.map((n) => {
		const v = variables.find((x) => x.name === n);
		return v && unquoted(v.value);
	});
	same(`${name}: same as compose`, ours, before);

	// Change each value in turn: compose must see it, and the others as before.
	const changes = variables
		.filter((v) => names.includes(v.name))
		.flatMap((v) => ["new-1", "'it is \"new\"'", '"two\nlines"', ""].map((value) => ({ name: v.name, value })));
	await Promise.all(
		changes.map(async (change) => {
			const label = `${name}: ${change.name} set to ${JSON.stringify(change.value)}`;
			const changed = setEnvValues(content, [change]);
			const want = names.map((n, i) => (n === change.name ? unquoted(change.value) : before?.[i]));
			same(label, lf(await compose(changed, names)), want);
			same(`${label}, comments`, comments(changed), comments(content));
		}),
	);
};
await Promise.all(SAMPLES.map(checkSample));

// --- order and comments -----------------------------------------------------------

const FILE = `# My app
# second line

# --- Database ---

# The password
DB_PASS=secret # rotate yearly
DB_USER=app

# Z before A on purpose
ZED=1
#OLD=1
ALPHA=2

# the end
`;
const read = readEnvFile(FILE);
same(
	"file order",
	read.variables.map((v) => v.name),
	["DB_PASS", "DB_USER", "ZED", "ALPHA"],
);
same("section", read.variables[0].section, "# My app\n# second line\n\n# --- Database ---");
same("comment", read.variables[0].comment, "# The password");
same("inline comment", read.variables[0].inlineComment, "# rotate yearly");
same("commented-out line stays visible", read.variables[3].comment, "#OLD=1");
same("trailing comment", read.trailingComment, "# the end");

const edited = setEnvValues(FILE, [
	{ name: "DB_PASS", value: "new" },
	{ name: "DB_USER", value: "app" },
	{ name: "NEW", value: "x" },
	{ name: "NOT_SET", value: "" },
]);
same("only what changed is written", edited, `${FILE.replace("DB_PASS=secret #", "DB_PASS=new #")}NEW=x\n`);
same("windows line endings stay", setEnvValues("A=1\r\nB=2\r\n", [{ name: "C", value: "3" }]), "A=1\r\nB=2\r\nC=3\r\n");
same("added after a last line without a newline", setEnvValues("A=1", [{ name: "B", value: "2" }]), "A=1\nB=2\n");
same("added to an empty file", setEnvValues("", [{ name: "B", value: "2" }]), "B=2\n");

// --- what can't be written ----------------------------------------------------------

for (const bad of ["a\nB=1", '"x" B=1', '"open', "'open", '"x"\nB=1', "a\rb\n", "a # b\nc"]) {
	check(`refuses ${JSON.stringify(bad)}`, !!envValueProblem(bad));
}
for (const good of ["", "a", "a b", "a#b", '"a\nb"', "'a\nb'", '"a\\"b"', "it's", "pa$$w", '"x" # note']) {
	check(`accepts ${JSON.stringify(good)}`, envValueProblem(good) === null, envValueProblem(good));
	same(`one setting from ${JSON.stringify(good)}`, envNames(`X=${good}\n`), ["X"]);
}
for (const v of ["", '""', "''", " "]) check(`empty: ${JSON.stringify(v)}`, isEmptyEnvValue(v));
for (const v of ["0", '" "', "''''"]) check(`not empty: ${JSON.stringify(v)}`, !isEmptyEnvValue(v));

// --- hostile input is read in reasonable time -----------------------------------------

for (const [name, text] of [
	["many spaces", `A${" ".repeat(500_000)}B`],
	["many quoted values on a line", 'A="x" '.repeat(50_000)],
	["many open quotes", 'A="x\\"\n'.repeat(20_000)],
]) {
	const started = Date.now();
	parseEnvFile(text);
	const ms = Date.now() - started;
	check(`${name} (${ms} ms)`, ms < 3000);
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(`${count - failed}/${count} checks passed`);
process.exit(failed ? 1 : 0);
