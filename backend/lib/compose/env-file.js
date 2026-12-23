// Reading and changing a stack's .env without losing anything in it.
//
// The file is split into tokens that together are the file, byte for byte:
// comments, blank lines, order, `export`, quoting and line endings all stay.
// Changing a value replaces that value and nothing else.
//
// The grammar is compose's own (compose-go's dotenv), checked against it by
// test/env-file/run.js:
//   - NAME=value or NAME: value, with `export` and spaces allowed around it
//   - a value that starts with ' or " runs to the closing quote, across lines;
//     what follows the quote on that line is read as the next statement
//   - an unquoted value ends at the line's end or at " #" (space, hash)
//   - the last of several lines for one name counts

/** Compose's idea of a space inside a line (a line break isn't one). */
const SP = "[\\t\\v\\f\\r \\u0085\\u00a0]";
const EXPORT = new RegExp(`^export${SP}+`);
const LEADING = new RegExp(`^${SP}*`);
const NAME = /^[\p{L}\p{N}_.\-[\]]+$/u;

/** Where the quote opened at `from` closes, or -1. A backslash escapes the next character. */
const closingQuote = (text, from) => {
	const quote = text[from];
	for (let i = from + 1; i < text.length; i++) {
		if (text[i] === "\\") i++;
		else if (text[i] === quote) return i;
	}
	return -1;
};

/**
 * @param   {string} content
 * @returns {Array<Object>} tokens { kind: blank | comment | other | var, start, end };
 *          a var also has { name, value, valueStart, valueEnd, inline, hash,
 *          sharesLine, unterminated }
 */
export const parseEnvFile = (content) => {
	const text = String(content ?? "");
	const tokens = [];
	const lineEnd = (from) => {
		const newline = text.indexOf("\n", from);
		return newline === -1 ? text.length : newline;
	};
	let pos = 0;
	let newline = -1;
	while (pos < text.length) {
		const start = pos;
		// Several statements can share a line: look for its end once.
		if (newline < pos) newline = lineEnd(pos);
		const end = Math.min(newline + 1, text.length);
		// The line without its ending (\n or \r\n).
		const stop = newline > pos && text[newline - 1] === "\r" ? newline - 1 : newline;
		const line = text.slice(pos, stop).trim();
		pos = end;

		if (!line || line.startsWith("#")) {
			tokens.push({ kind: line ? "comment" : "blank", start, end });
			continue;
		}
		const separator = text.slice(start, stop).search(/[=:]/);
		// (trim() also takes a byte order mark off the first name.)
		const name = text
			.slice(start, start + Math.max(separator, 0))
			.trim()
			.replace(EXPORT, "");
		if (!NAME.test(name)) {
			// A bare name (compose takes it from its environment) or something
			// compose refuses: kept and shown as it is.
			tokens.push({ kind: "other", start, end });
			continue;
		}

		const after = start + separator + 1;
		const valueStart = after + LEADING.exec(text.slice(after, stop))[0].length;
		const token = { kind: "var", start, end, name, valueStart, inline: "", hash: -1 };
		const quoted = text[valueStart] === '"' || text[valueStart] === "'";
		const close = quoted ? closingQuote(text, valueStart) : -1;
		if (close !== -1) {
			token.valueEnd = close + 1;
			if (newline < token.valueEnd) newline = lineEnd(token.valueEnd);
			const rest = text.slice(token.valueEnd, newline);
			if (!rest.trim() || rest.trimStart().startsWith("#")) {
				token.end = Math.min(newline + 1, text.length);
				token.inline = rest.trim();
				if (token.inline) token.hash = token.valueEnd + rest.indexOf("#");
			} else {
				// More on the same line: compose reads on from here.
				token.end = token.valueEnd;
				token.sharesLine = true;
			}
			pos = token.end;
		} else {
			if (quoted) token.unterminated = true;
			const body = text.slice(valueStart, stop);
			const cut = body.indexOf(" #");
			token.valueEnd = valueStart + (cut === -1 ? body : body.slice(0, cut)).trimEnd().length;
			if (cut !== -1) {
				token.inline = body.slice(cut).trim();
				token.hash = valueStart + cut + 1;
			}
		}
		token.value = text.slice(token.valueStart, token.valueEnd).replace(/\r\n/g, "\n");
		tokens.push(token);
	}
	return tokens;
};

/** Every name the file sets, in the order they appear. */
export const envNames = (content) =>
	parseEnvFile(content)
		.filter((t) => t.kind === "var")
		.map((t) => t.name);

/**
 * The variables in file order, each with the comments that belong to it. For a
 * name set more than once, the line that counts (the last).
 * @param   {string} content
 * @returns {{variables: Array<{name: string, value: string, comment: string, section: string, inlineComment: string}>, trailingComment: string}}
 *          comment: the lines right above; section: earlier ones, set off by a
 *          blank line; trailingComment: what follows the last variable
 */
export const readEnvFile = (content) => {
	const text = String(content ?? "");
	const tokens = parseEnvFile(text);
	const counts = new Map(tokens.filter((t) => t.kind === "var").map((t) => [t.name, t]));
	const variables = [];
	let blocks = [];
	let block = [];
	const close = () => {
		if (block.length) blocks.push(block.join("\n"));
		block = [];
	};
	for (const t of tokens) {
		if (t.kind === "blank") close();
		else if (t.kind !== "var") block.push(text.slice(t.start, t.end).trim());
		else if (counts.get(t.name) !== t) close();
		else {
			variables.push({
				name: t.name,
				value: t.value,
				comment: block.join("\n"),
				section: blocks.join("\n\n"),
				inlineComment: t.inline,
			});
			blocks = [];
			block = [];
		}
	}
	close();
	return { variables, trailingComment: blocks.join("\n\n") };
};

/** Does compose take this value for an empty one? */
export const isEmptyEnvValue = (value) => /^(""|'')?$/.test(String(value ?? "").trim());

/**
 * Why a value can't be written after NAME= as it is, or null. It has to stay
 * one value: a stray line break or quote would turn into other settings.
 * @param   {string} value
 * @returns {string|null}
 */
export const envValueProblem = (value) => {
	const text = String(value ?? "");
	const [t] = parseEnvFile(`X=${text}`);
	if (t.unterminated) return "starts with a quote that isn't closed";
	if (t.sharesLine) return "has text after its closing quote";
	if (/[\r\n]/.test(`X=${text}`.slice(t.valueEnd))) return "must not contain line breaks outside quotes";
	return null;
};

/**
 * The file with these values set, everything else untouched. A name the file
 * doesn't have yet is added at the end, unless its value is empty.
 * @param   {string} content
 * @param   {Array<{name: string, value?: string}>} changes
 * @returns {string}
 */
export const setEnvValues = (content, changes) => {
	let text = String(content ?? "");
	const eol = text.includes("\r\n") ? "\r\n" : "\n";
	const wanted = new Map(changes.map((c) => [c.name, String(c.value ?? "").replace(/\r\n/g, "\n")]));
	const present = new Map();
	for (const t of parseEnvFile(text)) if (t.kind === "var") present.set(t.name, t);

	// From the end, so earlier positions stay right.
	for (const t of [...present.values()].sort((a, b) => b.start - a.start)) {
		const value = wanted.get(t.name);
		if (value === undefined || value === t.value) continue;
		let next = value.replace(/\n/g, eol);
		let upTo = t.valueEnd;
		if (t.hash !== -1) {
			// The comment behind it stays one: compose wants a space before the
			// hash, and reads a hash right after "=" as the value.
			const gap = text.slice(t.valueEnd, t.hash);
			next = `${next || '""'}${gap.endsWith(" ") ? gap : `${gap} `}`;
			upTo = t.hash;
		} else if (t.sharesLine) next += eol;
		text = text.slice(0, t.valueStart) + next + text.slice(upTo);
	}

	for (const [name, value] of wanted) {
		if (present.has(name) || value === "") continue;
		if (text && !text.endsWith("\n")) text += eol;
		text += `${name}=${value.replace(/\n/g, eol)}${eol}`;
	}
	return text;
};
