// SQLite keeps the dates of a row as this server's local time without saying
// so: "2026-12-31 10:00:00". Whoever reads that in another time zone takes it
// for their own. So on their way out these get their zone, as MySQL's and
// PostgreSQL's have it already.

/** Every DATETIME column (migrations/). API keys' are UTC, and say so. */
const COLUMNS = new Set([
	"created_on",
	"modified_on",
	"expires_on",
	"finished_on",
	"last_run",
	"last_seen",
	"last_sync",
	"last_update",
	"last_used_on",
	"primary_last_ok",
]);
const LOCAL = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/;

/** For JSON.stringify: "2026-12-31 10:00:00" of such a column becomes "2026-12-31T09:00:00.000Z". */
export const zonedDates = (key, value) => {
	if (typeof value !== "string" || !COLUMNS.has(key) || !LOCAL.test(value)) return value;
	const date = new Date(value.replace(" ", "T"));
	return Number.isNaN(date.getTime()) ? value : date.toISOString();
};
