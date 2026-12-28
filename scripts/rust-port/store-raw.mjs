#!/usr/bin/env node
// Raw access to a neo.db for scripts/rust-port/store-roundtrip.sh, through
// Node's own SQLite (node:sqlite), a third implementation next to Go's
// modernc.org/sqlite and Rust's rusqlite.
//
//   store-raw.mjs dump DB   prints the schema and every row of every table,
//                           each value with its storage class (null, int,
//                           real, text, blob), text and blobs as hex, rows in
//                           a stable order. Two dumps are equal only when the
//                           files hold the same data.
//   store-raw.mjs exec DB SQL   runs SQL (setting up a test case).
//
// NEO_RAW_NOW=lo,hi (Unix nanoseconds): an integer in [lo, hi] in a column
// a migration fills with the clock (users.last_used, guest_avatars.last_used)
// prints as NOW, so upgrades run at different moments compare equal.
import { DatabaseSync } from "node:sqlite";

const [cmd, path, sql] = process.argv.slice(2);
if (!cmd || !path || (cmd === "exec" && !sql) || !["dump", "exec"].includes(cmd)) {
	console.error("usage: store-raw.mjs dump DB | exec DB SQL");
	process.exit(2);
}

if (cmd === "exec") {
	const db = new DatabaseSync(path);
	db.exec(sql);
	db.close();
	process.exit(0);
}

const db = new DatabaseSync(path, { readOnly: true });
const now = (process.env.NEO_RAW_NOW || "").split(",").filter(Boolean).map(BigInt);
const clockColumns = new Set(["users.last_used", "guest_avatars.last_used"]);

const hex = (b) => Buffer.from(b).toString("hex");
function show(v, col) {
	if (v === null) return "null";
	if (typeof v === "bigint" || typeof v === "number") {
		if (typeof v === "number" && !Number.isInteger(v)) return `real:${v}`;
		const n = BigInt(v);
		if (now.length === 2 && clockColumns.has(col) && n >= now[0] && n <= now[1]) return "int:NOW";
		return `int:${n}`;
	}
	if (typeof v === "string") return `text:${hex(Buffer.from(v, "utf8"))}`;
	return `blob:${hex(v)}`;
}

const out = [];
const objects = db
	.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name")
	.all();
for (const o of objects) {
	out.push(`schema ${o.type} ${o.name} ${o.tbl_name} ${(o.sql || "").replace(/\s+/g, " ")}`);
}
for (const o of objects) {
	if (o.type !== "table") continue;
	const cols = db.prepare(`PRAGMA table_info("${o.name}")`).all().map((c) => c.name);
	const order = cols.map((_, i) => i + 1).join(", ");
	const st = db.prepare(`SELECT ${cols.map((c) => `"${c}"`).join(", ")} FROM "${o.name}" ORDER BY ${order}`);
	st.setReadBigInts(true);
	out.push(`table ${o.name} ${cols.join(",")}`);
	for (const r of st.all()) {
		out.push("  " + cols.map((c) => show(r[c], `${o.name}.${c}`)).join(" "));
	}
}
db.close();
process.stdout.write(out.join("\n") + "\n");
