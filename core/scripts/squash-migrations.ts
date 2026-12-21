// `bun scripts/squash-migrations.ts <release>`: squashes the core migrations that core release `<release>` packaged into the next
// baseline (ADR 0042). Run it from a checkout whose main holds that release's files unedited, with core/compose.dev.yaml's Postgres up (`bun run db` where Docker is).
// It writes `migrations/<NNNN>_baseline.sql`, moves the squashed files to `test/fixtures/squashed-migrations/` (the equivalence
// test's old chain), and names the new file in `BASELINE_MIGRATION`. The release that ships it is cut as a required stop whose
// `min_from` is `<release>` ([R:core.migrations-forward]).
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";
import { BASELINE_MIGRATION } from "../src/kinds/index.ts";
import { migrate, MIGRATION_FILE, openStore } from "../src/store/index.ts";

const core = fileURLToPath(new URL("..", import.meta.url));
const dir = join(core, "migrations");
const fixtures = join(core, "test", "fixtures", "squashed-migrations");
const compose = ["docker", "compose", "-f", join(core, "compose.dev.yaml")];
// The compose service itself (its pg_dump reads the database this script builds), never another DATABASE_URL.
const adminUrl = "postgres://postgres:postgres@127.0.0.1:54318/postgres";
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

function run(argv: string[]): string {
  const r = spawnSync(argv[0]!, argv.slice(1), { cwd: core, encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`${argv.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

// What the baseline adds that pg_dump leaves out: the cluster roles (other databases in the cluster may make them at the same
// time), the role granted to the migrating login, and PUBLIC's CONNECT revoked on this database.
const PREAMBLE = `-- pg_dump orders functions before the tables they read: off for this file only (set back at its end).
set local check_function_bodies = false;

-- The kernel's non-bypass role. Roles are cluster-wide and other databases in the cluster may migrate at the same time.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'aidenhq_app') then
    create role aidenhq_app nologin nobypassrls;
  end if;
exception when duplicate_object or unique_violation then null;
end $$;
do $$ begin execute format('grant aidenhq_app to %I', current_user); end $$;
-- The role is shared by every database in the cluster, so only this database's own logins may connect to it.
do $$ begin execute format('revoke connect on database %I from public', current_database()); end $$;

-- Readers of source views (agents' warehouse reads). Roles are cluster-wide, so another database may have made it.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'agents_open') then
    create role agents_open nologin nobypassrls;
  end if;
exception when duplicate_object or unique_violation then null;
end $$;
`;

// pg_dump's session settings, `\restrict` keys and comment headers go; the runner creates `core_meta` before any file runs.
function clean(dump: string): string {
  return dump
    .replace(/^--\n-- (Name|Data for Name): .*\n--\n/gm, "")
    .replace(/^-- (PostgreSQL database dump( complete)?|Dumped (from|by) .*)$/gm, "")
    .replace(/^\\(un)?restrict .*$/gm, "")
    .replace(/^SET \w+ = .*;$/gm, "")
    // An extension supplies its own comment; commenting needs its ownership, which a preinstalled one denies the migrating login.
    .replace(/^COMMENT ON EXTENSION .*;$/gm, "")
    .replace(/^SELECT pg_catalog\.set_config\('search_path', '', false\);$/gm, "")
    .replace(/^CREATE SCHEMA core_meta;$/m, "CREATE SCHEMA IF NOT EXISTS core_meta;")
    // Default grants apply to whichever login migrates, never to the role that built the dump.
    .replace(/^ALTER DEFAULT PRIVILEGES FOR ROLE \S+ /gm, "ALTER DEFAULT PRIVILEGES ")
    .replace(/^--\n/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// A test that replays one squashed file reads it from the fixture now (`"../../migrations/<name>"` and the like).
function repointTests(names: string[]) {
  const roots = [join(core, "test"), ...readdirSync(join(core, "modules")).map((m) => join(core, "modules", m, "test")).filter((d) => existsSync(d))];
  for (const root of roots) {
    for (const f of readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith(".ts"))) {
      const file = join(f.parentPath, f.name);
      const was = readFileSync(file, "utf8");
      const now = was.replace(/"((?:\.\.\/)+)migrations\/([^"]+\.sql)"/g, (all, _up: string, name: string) =>
        names.includes(name) ? JSON.stringify(relative(dirname(file), join(fixtures, name))) : all,
      );
      if (now !== was) writeFileSync(file, now);
    }
  }
}

async function main(release: string) {
  if (!/^core-\d{4}\.\d{1,2}\.\d{1,2}(\.\d+)?$/.test(release)) throw new Error(`${release} is not a core release tag`);
  const at = run(["git", "ls-tree", "--name-only", "--full-tree", `${release}:core/migrations`]).split("\n").filter((f) => MIGRATION_FILE.test(f)).sort();
  if (!at.includes(BASELINE_MIGRATION)) throw new Error(`${release} does not hold ${BASELINE_MIGRATION}: squash from the release after the last squash`);
  // Every squashed file is still here unedited: the ledger a host on the release holds is these names and digests.
  const replaced = at.map((name) => {
    const sql = run(["git", "show", `${release}:core/migrations/${name}`]);
    if (readFileSync(join(dir, name), "utf8") !== sql) throw new Error(`${name} differs from ${release}'s`);
    return { name, sql };
  });
  const ledger = sha256(replaced.map((m) => `${m.name} ${sha256(m.sql)}\n`).join(""));

  const db = `core_squash_${randomBytes(4).toString("hex")}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`create database ${db}`);
  try {
    const built = mkdtempSync(join(tmpdir(), "squash-"));
    for (const m of replaced) writeFileSync(join(built, m.name), m.sql);
    const url = new URL(adminUrl);
    url.pathname = `/${db}`;
    const store = openStore(url.toString(), { role: "owner" });
    try {
      await migrate(store, pathToFileURL(`${built}/`));
    } finally {
      await store.close();
    }
    const dump = (...what: string[]) => clean(run([...compose, "exec", "-T", "postgres", "pg_dump", "-U", "postgres", "-d", db, ...what, "--no-owner", "--exclude-table=core_meta.migrations"]));
    const n = Number(BASELINE_MIGRATION.slice(0, 4)) + 1;
    const name = `${String(n).padStart(4, "0")}_baseline.sql`;
    const out = [
      `-- replaces: ${ledger} through ${release}`,
      `-- The core schema as of ${release}: its ${replaced.length} migrations squashed into one file (ADR 0042). Generated by`,
      "-- core/scripts/squash-migrations.ts from pg_dump of a database those files built, plus what pg_dump leaves out (the roles and",
      "-- the database's CONNECT grant below). Never edit it: a later change is a new YYYYMMDDHHMM_ file.",
      "",
      PREAMBLE,
      dump("--schema-only"),
      "",
      "-- The rows those migrations wrote (the engine queue's among them).",
      dump("--data-only", "--column-inserts"),
      "",
      "set local check_function_bodies to default;",
      "",
    ].join("\n");
    writeFileSync(join(dir, name), out);
    mkdirSync(fixtures, { recursive: true });
    for (const f of readdirSync(fixtures)) rmSync(join(fixtures, f));
    for (const m of replaced) renameSync(join(dir, m.name), join(fixtures, m.name));
    // A squashed file's `.accepted` has nothing left to accept: every host takes the baseline in its place.
    for (const m of replaced) rmSync(join(dir, `${m.name}.accepted`), { force: true });
    repointTests(replaced.map((m) => m.name));
    const kinds = join(core, "src", "kinds", "index.ts");
    writeFileSync(kinds, readFileSync(kinds, "utf8").replace(`export const BASELINE_MIGRATION = "${BASELINE_MIGRATION}";`, `export const BASELINE_MIGRATION = "${name}";`));
    console.log(`${name}: replaces ${replaced.length} files through ${release} (${ledger})`);
  } finally {
    await admin.query(`drop database if exists ${db} with (force)`);
    await admin.end();
  }
}

await main(process.argv[2] ?? "");
