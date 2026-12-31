// The OpenTelemetry protocol (OTLP), as much of it as CompHost sends: metrics
// and logs in protobuf. The messages are few and fixed, so they're written here by hand
// rather than through a library.
// https://github.com/open-telemetry/opentelemetry-proto

// --- protobuf ---------------------------------------------------------------------

const varint = (value) => {
	const out = [];
	let n = BigInt(value);
	do {
		const seven = Number(n & 127n);
		n >>= 7n;
		out.push(n ? seven | 128 : seven);
	} while (n);
	return Buffer.from(out);
};

const VARINT = 0;
const FIXED64 = 1;
const BYTES = 2;
const tag = (field, type) => varint((field << 3) | type);

/** A nested message, or a string. */
const bytes = (field, content) => {
	const body = typeof content === "string" ? Buffer.from(content, "utf8") : content;
	return Buffer.concat([tag(field, BYTES), varint(body.length), body]);
};
const message = (...fields) => Buffer.concat(fields.flat());
const number = (field, value) => Buffer.concat([tag(field, VARINT), varint(value)]);
const fixed64 = (field, value) => {
	const body = Buffer.alloc(8);
	body.writeBigUInt64LE(BigInt(value));
	return Buffer.concat([tag(field, FIXED64), body]);
};
const sfixed64 = (field, value) => {
	const body = Buffer.alloc(8);
	body.writeBigInt64LE(BigInt(value));
	return Buffer.concat([tag(field, FIXED64), body]);
};
const double = (field, value) => {
	const body = Buffer.alloc(8);
	body.writeDoubleLE(value);
	return Buffer.concat([tag(field, FIXED64), body]);
};

// --- metrics ------------------------------------------------------------------------

/** KeyValue { key, value: AnyValue { string_value } } */
const attribute = (field, [key, value]) => bytes(field, message(bytes(1, key), bytes(2, bytes(1, String(value)))));
const attributes = (field, all) =>
	Object.entries(all || {})
		.filter(([, value]) => value !== null && value !== undefined && value !== "")
		.map((entry) => attribute(field, entry));

/** NumberDataPoint */
const point = (time, decimal, { value, start, attributes: about }) =>
	message(
		start ? fixed64(2, start) : [],
		fixed64(3, time),
		decimal ? double(4, value) : sfixed64(6, Math.round(value)),
		attributes(7, about),
	);

const CUMULATIVE = 2;

/**
 * Metric. `kind`: "gauge" (a reading), "sum" (an amount that goes up and down,
 * and adds up) or "counter" (only goes up, since `start`). `decimal`: its
 * values aren't whole numbers.
 */
const metric = (time, { name, unit, kind, decimal, points }) => {
	const values = points.map((p) => bytes(1, point(time, decimal, p)));
	return message(
		bytes(1, name),
		bytes(3, unit),
		kind === "gauge"
			? bytes(5, message(values))
			: bytes(7, message(values, number(2, CUMULATIVE), kind === "counter" ? number(3, 1) : [])),
	);
};

/**
 * ExportMetricsServiceRequest: one resource with its metrics.
 * @param {Object} request
 * @param {Object<string, string>} request.resource  who sends: attributes
 * @param {{name: string, version: string}} request.scope
 * @param {bigint} request.time  nanoseconds since 1970
 * @param {Array<{name: string, unit: string, kind: "gauge"|"sum"|"counter", decimal?: boolean, points: Array<{value: number, start?: bigint, attributes?: Object}>}>} request.metrics
 * @returns {Buffer}
 */
export const encodeMetrics = ({ resource, scope, time, metrics }) =>
	bytes(
		1,
		message(
			bytes(1, message(attributes(1, resource))),
			bytes(
				2,
				message(
					bytes(1, message(bytes(1, scope.name), bytes(2, scope.version))),
					metrics.filter((m) => m.points.length).map((m) => bytes(2, metric(time, m))),
				),
			),
		),
	);

// --- logs -----------------------------------------------------------------------------

/** LogRecord: when, the line, and what's known of it. */
const record = ({ time, text, attributes: about }) =>
	message(fixed64(1, time), bytes(5, bytes(1, text)), attributes(6, about));

/**
 * ExportLogsServiceRequest: lines, grouped by who wrote them.
 * @param {Array<{resource: Object<string, string>, records: Array<{time: bigint, text: string, attributes?: Object}>}>} groups
 * @returns {Buffer}
 */
export const encodeLogs = (groups) =>
	message(
		groups.map(({ resource, records }) =>
			bytes(
				1,
				message(
					bytes(1, message(attributes(1, resource))),
					bytes(2, message(records.map((r) => bytes(2, record(r))))),
				),
			),
		),
	);

// --- answers --------------------------------------------------------------------------

/** The fields of a message: [number, value], where a value is a BigInt or bytes. */
const fieldsOf = (buffer) => {
	const out = [];
	let at = 0;
	const readVarint = () => {
		let value = 0n;
		for (let shift = 0n; at < buffer.length; shift += 7n) {
			const byte = buffer[at++];
			value |= BigInt(byte & 127) << shift;
			if (byte < 128) return value;
		}
		throw new Error("cut off");
	};
	while (at < buffer.length) {
		const key = Number(readVarint());
		const type = key & 7;
		if (type === VARINT) out.push([key >> 3, readVarint()]);
		else if (type === BYTES) {
			const size = Number(readVarint());
			out.push([key >> 3, buffer.subarray(at, at + size)]);
			at += size;
		} else if (type === FIXED64) at += 8;
		else if (type === 5) at += 4;
		else throw new Error("not protobuf");
	}
	return out;
};
const fieldOf = (buffer, field) => fieldsOf(buffer).find(([n]) => n === field)?.[1];

const isProtobuf = (headers) => /protobuf/i.test(headers["content-type"] || "");

/** What a refusal says: google.rpc.Status { message = 2 }, JSON or plain text. */
export const refusalText = ({ headers, body }) => {
	try {
		if (isProtobuf(headers)) return (fieldOf(body, 2) || "").toString("utf8").trim();
		const text = body.toString("utf8").trim();
		if (/json/i.test(headers["content-type"] || "")) {
			const json = JSON.parse(text);
			return String(json.message || json.error || "").trim();
		}
		return /^\s*</.test(text) ? "" : text.split("\n")[0].trim();
	} catch {
		return "";
	}
};

/**
 * What of an accepted request was still refused, metrics and logs alike:
 * Export…ServiceResponse { partial_success = 1 { rejected = 1, error_message = 2 } }.
 * @returns {{rejected: number, message: string}|null}
 */
export const partialSuccess = ({ headers, body }) => {
	try {
		if (!isProtobuf(headers) || !body.length) return null;
		const partial = fieldOf(body, 1);
		if (!partial) return null;
		const rejected = Number(fieldOf(partial, 1) || 0n);
		const text = (fieldOf(partial, 2) || "").toString("utf8").trim();
		return rejected || text ? { rejected, message: text } : null;
	} catch {
		return null;
	}
};
