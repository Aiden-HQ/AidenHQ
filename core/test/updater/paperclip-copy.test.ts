import { afterEach, beforeEach, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cutoverCore, exec, Paths, type CoreSideDeps, type Exec } from "../../src/updater/index.ts";
import { compose, devPgTest } from "./dev-pg.ts";

// Real Postgres 18 (CI job core-pg): Paperclip's dump, with an extension in `public` and an index on its operator class, copied into
// the core's `cutover_pc` by the cutover's own commands. The core's `docker compose -p aidenhq -f …` prefix is pointed at the dev
// container, and its database at this test's own.

let db = "";
let src = "";
const psql = async (sql: string, on: string) => {
  const r = await exec([...compose, "exec", "-T", "postgres", "psql", "-U", "postgres", "-d", on, "-v", "ON_ERROR_STOP=1", "-tAc", sql]);
  if (r.code !== 0) throw new Error(r.err);
  return r.out.trim();
};

beforeEach(async () => {
  const id = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
  db = `pcopy_t_${id}`;
  src = `pcopy_s_${id}`;
  await psql(`create database ${db}`, "postgres");
  await psql(`create database ${src}`, "postgres");
});
afterEach(async () => {
  for (const d of [db, src, "cutover_scratch"]) await psql(`drop database if exists ${d} with (force)`, "postgres");
});

devPgTest("Paperclip's schema reaches the core with the extensions its indexes use", async () => {
  await psql("create extension pg_trgm; create extension fuzzystrmatch; create table issues (title text); insert into issues values ('cutover rehearsal'); create index issues_title on issues using gin (title gin_trgm_ops)", src);
  const file = join(mkdtempSync(join(tmpdir(), "ahq-pcopy-")), "paperclip.dump");
  const dumped = await exec([...compose, "exec", "-T", "postgres", "pg_dump", "-U", "postgres", "-Fc", src], { stdoutFile: file });
  expect(dumped.code).toBe(0);
  // The cutover's compose prefix (`docker compose -p aidenhq -f <opt>/compose.yaml`) runs in the dev container, against this test's database.
  const run: Exec = async (argv, o) => {
    const at = argv.indexOf("exec");
    if (argv[0] !== "docker" || argv[1] !== "compose" || at < 0) throw new Error(`unexpected command ${argv.join(" ")}`);
    return exec([...compose, "exec", "-e", "POSTGRES_USER=postgres", "-e", `POSTGRES_DB=${db}`, ...argv.slice(at + 1)], o);
  };
  const paths: Paths = { ...Paths, opt: mkdtempSync(join(tmpdir(), "ahq-pcopy-opt-")) };
  const core = cutoverCore({ paths, exec: run } as unknown as CoreSideDeps);
  await core.restorePaperclip(file);
  expect(await psql("select title from cutover_pc.issues", db)).toBe("cutover rehearsal");
  expect(await psql("select string_agg(extname || ':' || extnamespace::regnamespace, ',' order by extname) from pg_extension where extname in ('pg_trgm', 'fuzzystrmatch')", db)).toBe("fuzzystrmatch:public,pg_trgm:public");
  expect(await psql("select indexdef from pg_indexes where schemaname = 'cutover_pc' and indexname = 'issues_title'", db)).toContain("gin_trgm_ops");
});
