// Paperclip's read-only reset on real Postgres 18 files (CI job core-pg has Docker): the rollback runs it with Paperclip stopped,
// because read-only Paperclip exits as it boots (drill 2026-12-08: the reset through the crash-looping app failed and left legacy
// down). The dev Postgres image stands in for Paperclip's: its own postgres binary, the database files under PAPERCLIP_HOME.
import { expect } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { exec, PC_RESET_SH } from "../../src/updater/index.ts";
import { devPgTest } from "./dev-pg.ts";

const image = /image:\s*(\S+)/.exec(readFileSync(fileURLToPath(new URL("../../compose.dev.yaml", import.meta.url)), "utf8"))?.[1] ?? "";
const DB = "/pc/instances/default/db";
const asPg = (sql: string) => `su postgres -c "pg_ctl -s -w -l /tmp/pg.log -D ${DB} -o '-k /tmp -c listen_addresses=' start && psql -h /tmp -d paperclip -Atc \\"${sql}\\"; pg_ctl -s -w -D ${DB} stop -m fast"`;

devPgTest("the reset clears Paperclip's read-only default on its stopped files, and fails loudly on a missing database", async () => {
  const script = [
    `mkdir -p ${DB} && chown postgres ${DB}`,
    `su postgres -c "initdb -A trust -U postgres -D ${DB}" >/dev/null`,
    `su postgres -c "pg_ctl -s -w -l /tmp/pg.log -D ${DB} -o '-k /tmp -c listen_addresses=' start && psql -h /tmp -U postgres -qc 'create database paperclip' && psql -h /tmp -U postgres -qc 'alter database paperclip set default_transaction_read_only = on'; pg_ctl -s -w -D ${DB} stop -m fast"`,
    `echo "before: $(${asPg("show default_transaction_read_only")})"`,
    `sh -c '${PC_RESET_SH.replaceAll("'", "'\\''")}' && echo reset-ok`,
    `sh -c '${PC_RESET_SH.replaceAll("'", "'\\''")}' && echo again-ok`,
    `echo "after: $(${asPg("show default_transaction_read_only")})"`,
    `su postgres -c "pg_ctl -s -w -l /tmp/pg.log -D ${DB} -o '-k /tmp -c listen_addresses=' start && psql -h /tmp -U postgres -qc 'drop database paperclip'; pg_ctl -s -w -D ${DB} stop -m fast"`,
    `sh -c '${PC_RESET_SH.replaceAll("'", "'\\''")}' && echo missing-ok || echo missing-failed`,
  ].join("\n");
  const r = await exec(["docker", "run", "--rm", "--network", "none", "-e", "PAPERCLIP_HOME=/pc", "-e", "PAPERCLIP_INSTANCE_ID=default", "-e", "PGUSER=postgres", "--entrypoint", "sh", image, "-c", script]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("before: on");
  expect(r.out).toContain("reset-ok");
  // Repeated, as a resumed rollback would run it.
  expect(r.out).toContain("again-ok");
  expect(r.out).toContain("after: off");
  expect(r.out).toContain("missing-failed");
}, 120_000);
