// Paperclip's read-only reset on real Postgres 18 files (CI job core-pg has Docker): the rollback runs it with Paperclip stopped,
// because read-only Paperclip exits as it boots (drill 2026-12-08: the reset through the crash-looping app failed and left legacy
// down). A stopped container of the dev Postgres image stands in for Paperclip's: its own postgres binary, the database files under
// the home and instance its container (not its image) names.
import { expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { exec, legacyHost, PC_RESET_SH, type LegacyRecord } from "../../src/updater/index.ts";
import { compose, pgTest } from "../gates.ts";

const HOME = "/other";
const DB = `${HOME}/instances/inst/db`;
const pgCtl = (then: string) => `su postgres -c "pg_ctl -s -w -l /tmp/pg.log -D ${DB} -o '-k /tmp -c listen_addresses=' start && ${then}; pg_ctl -s -w -D ${DB} stop -m fast"`;
const psql = (sql: string, db = "postgres") => `psql -h /tmp -U postgres -d ${db} -Atqc \\"${sql}\\"`;

pgTest("the rollback's reset clears Paperclip's read-only default on its stopped files, and fails loudly without its database", async () => {
  const name = `pc-reset-${randomBytes(4).toString("hex")}`;
  // The running dev Postgres's image by id: CI starts it from the ghcr mirror, so its compose reference may not exist locally (a pull from Docker Hub).
  const cid = (await exec([...compose, "ps", "-q", "postgres"])).out.trim();
  const image = (await exec(["docker", "inspect", "-f", "{{.Image}}", cid])).out.trim();
  const inPc = async (script: string) => {
    const r = await exec(["docker", "run", "--rm", "--network", "none", "--volumes-from", name, "--entrypoint", "sh", image, "-c", script]);
    if (r.code !== 0) throw new Error(r.err || r.out);
    return r.out.trim();
  };
  const created = await exec(["docker", "create", "--name", name, "-e", `PAPERCLIP_HOME=${HOME}`, "-e", "PAPERCLIP_INSTANCE_ID=inst", "-v", HOME, "--entrypoint", "true", image]);
  if (created.code !== 0) throw new Error(created.err);
  try {
    await inPc([`mkdir -p ${DB} && chown postgres ${DB}`, `su postgres -c "initdb -A trust -U postgres -D ${DB}" >/dev/null`, pgCtl(`${psql("create database paperclip")} && ${psql("alter database paperclip set default_transaction_read_only = on")}`)].join("\n"));
    const readOnly = () => inPc(pgCtl(psql("show default_transaction_read_only", "paperclip")));
    expect(await readOnly()).toBe("on");

    const rec: LegacyRecord = { units: [], containers: [{ id: name, name: "aidenhq-paperclip-1", project: "aidenhq", service: "paperclip", running: false, restart: "unless-stopped" }] };
    const host = legacyHost({ root: "/nonexistent", exec, sleep: async () => undefined });
    // Twice, as a resumed rollback would run it.
    await host.resetPaperclip(rec);
    await host.resetPaperclip(rec);
    expect(await readOnly()).toBe("off");

    await inPc(pgCtl(psql("drop database paperclip")));
    const missing = await exec(["docker", "run", "--rm", "--network", "none", "--volumes-from", name, "-e", `PAPERCLIP_HOME=${HOME}`, "-e", "PAPERCLIP_INSTANCE_ID=inst", "--entrypoint", "sh", image, "-c", PC_RESET_SH]);
    expect(missing.code).not.toBe(0);
  } finally {
    await exec(["docker", "rm", "-f", "-v", name]);
  }
}, 120_000);
