// Prints the schema of every legacy SQLite store under a legacy root, as `test/fixtures/legacy-mini/schema.json`: the DDL
// only (tables and indexes), never a row, so `legacy-mini` is built from the real shapes at LEGACY_RELEASE with
// synthetic data. Dependency-free and stdout-only, so it runs read-only on the host itself:
//   ssh <host> 'cd ~/aidenhq && node --input-type=module-typescript - --root .' < core/scripts/build-legacy-fixture.ts > core/test/fixtures/legacy-mini/schema.json
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { root: { type: "string", default: "." } } });
const root = values.root ?? ".";
// Whole stores map.ts classifies by prefix (STORE_PREFIXES) carry no table rows the fixture needs.
const SKIP = ["data/paperclip/", "data/apps/", "data/modules/monitoring/", "data/modules/security/cache/"];

const files: string[] = [];
const walk = (dir: string) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p, { throwIfNoEntry: false });
    if (st?.isDirectory()) walk(p);
    else if (st?.isFile() && /\.(db|sqlite)$/.test(name)) files.push(relative(root, p));
  }
};
if (existsSync(join(root, "data"))) walk(join(root, "data"));

// A `.db` file that is not SQLite (no header) is not a store.
const isSqlite = (p: string) => {
  const fd = openSync(p, "r");
  const head = Buffer.alloc(16);
  readSync(fd, head, 0, 16, 0);
  closeSync(fd);
  return head.toString("latin1") === "SQLite format 3\0";
};

const sqlite: Record<string, string[]> = {};
for (const rel of files.sort()) {
  if (SKIP.some((s) => rel.startsWith(s)) || !isSqlite(join(root, rel))) continue;
  const db = new DatabaseSync(join(root, rel), { readOnly: true });
  // Tables first, so each index and trigger finds its table when the fixture replays the list.
  const rows = db.prepare("select sql from sqlite_master where sql is not null and name not like 'sqlite_%' order by case type when 'table' then 0 when 'view' then 1 else 2 end, name").all();
  sqlite[rel] = rows.map((r) => String(r["sql"]));
  db.close();
}
process.stdout.write(`${JSON.stringify({ sqlite }, null, 1)}\n`);
