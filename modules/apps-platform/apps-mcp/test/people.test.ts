import { expect, it } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { decideIdentity, proposals } from "../src/people.js";
import type { WarehouseDeps } from "../src/sources.js";

// person_identity_decide's gate in code (people.ts decideIdentity) against real Postgres SQL (PGlite): a confirm re-reads
// every linked source user's current email instead of trusting the copy the proposal stored, and refuses a second approved
// account from the same source for one person — including when two confirms race, where the UPDATE's own condition decides.
async function setup() {
  const pg = new PGlite();
  await pg.exec(`CREATE SCHEMA src_meta;
    CREATE SCHEMA src_slack;
    CREATE SCHEMA src_jira;
    CREATE TABLE src_meta.person (person_id bigserial PRIMARY KEY, display_name text, email text UNIQUE, updated_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE src_meta.person_identity (
      source text NOT NULL, source_user_id text NOT NULL, person_id bigint NOT NULL REFERENCES src_meta.person,
      confidence real NOT NULL, status text NOT NULL, evidence text NOT NULL, display_name text, email text,
      decided_at timestamptz, decided_by text, decision_reason text, PRIMARY KEY (source, source_user_id));
    CREATE TABLE src_slack.users (user_id text PRIMARY KEY, email text, handle text, display_name text, is_bot boolean);
    CREATE TABLE src_jira.users (user_id text PRIMARY KEY, email text, handle text, display_name text, is_bot boolean);
    INSERT INTO src_meta.person (person_id, email) VALUES (1, 'ada@example.com'), (2, 'bob@example.com');
    INSERT INTO src_slack.users (user_id, email) VALUES ('U1', 'ada@example.com'), ('U3', 'ada@example.com'), ('U4', 'bob@example.com'), ('U5', 'bob@example.com');
    INSERT INTO src_jira.users (user_id, email) VALUES ('J1', 'ada@example.com');`);
  // d.sql is psql with :'name' variables; here the script runs on PGlite with the values as literals.
  const scripts: string[] = [];
  const lit = (v: string) => `'${v.replaceAll("'", "''")}'`;
  const d: WarehouseDeps = {
    pool: { connect: async () => { throw new Error("unused"); }, query: ((t: string, v?: unknown[]) => pg.query(t, v as never[])) as never },
    sql: async (script: string, vars: Record<string, string>) => {
      scripts.push(script);
      const text = script.replace(/:'(\w+)'/g, (_m, k: string) => lit(vars[k] ?? ""));
      await pg.exec(text);
      return "";
    },
  };
  const link = (source: string, id: string, person: number, status: string, email: string) =>
    pg.query("INSERT INTO src_meta.person_identity (source, source_user_id, person_id, confidence, status, evidence, email) VALUES ($1,$2,$3,1,$4,'match',$5)", [source, id, person, status, email]);
  const status = async (source: string, id: string) =>
    (await pg.query<{ status: string }>("SELECT status FROM src_meta.person_identity WHERE source = $1 AND source_user_id = $2", [source, id])).rows[0]?.status;
  return { pg, d, link, status, scripts };
}

it("a confirm re-reads the source's email: a source that corrected it after the proposal refuses the stale link", async () => {
  const { pg, d, link, status } = await setup();
  await link("slack", "U1", 1, "proposed", "ada@example.com");
  await link("jira", "J1", 1, "proposed", "ada@example.com");
  await pg.query("UPDATE src_slack.users SET email = 'ada.new@example.com' WHERE user_id = 'U1'");
  await expect(decideIdentity(d, "librarian", { source: "slack", source_user_id: "U1", decision: "confirm", reason: "same email" }))
    .rejects.toThrow(/slack now shows email ada\.new@example\.com/);
  expect(await status("slack", "U1")).toBe("proposed");
  // The other direction: confirming an untouched link is refused when another linked source of that person changed.
  await pg.query("UPDATE src_slack.users SET email = 'ada@example.com' WHERE user_id = 'U1'");
  await pg.query("UPDATE src_jira.users SET email = 'ada.jira@example.com' WHERE user_id = 'J1'");
  await expect(decideIdentity(d, "librarian", { source: "slack", source_user_id: "U1", decision: "confirm", reason: "same email" }))
    .rejects.toThrow(/jira now shows email ada\.jira@example\.com for J1/);
  expect(await status("slack", "U1")).toBe("proposed");
  // A linked source user that vanished refuses too.
  await pg.query("DELETE FROM src_jira.users WHERE user_id = 'J1'");
  await expect(decideIdentity(d, "librarian", { source: "slack", source_user_id: "U1", decision: "confirm", reason: "same email" }))
    .rejects.toThrow(/no longer in src_jira\.users/);
});

it("a settled link stops blocking: rejected and approved identities are not re-read", async () => {
  const { pg, d, link, status } = await setup();
  // A rejected link that has gone stale since.
  await link("slack", "U1", 1, "rejected", "ada@example.com");
  await link("jira", "J1", 1, "proposed", "ada@example.com");
  await pg.query("UPDATE src_slack.users SET email = 'ada.new@example.com' WHERE user_id = 'U1'");
  expect(await decideIdentity(d, "librarian", { source: "jira", source_user_id: "J1", decision: "confirm", reason: "same email" }))
    .toMatchObject({ status: "approved" });
  expect(await status("jira", "J1")).toBe("approved");
  // An approved link that later drifted must not lock the person out of a new source: approved can't be rejected, so it
  // is not re-read either.
  await pg.query("INSERT INTO src_meta.person (person_id, email) VALUES (3, 'grace@example.com')");
  await pg.query("INSERT INTO src_jira.users (user_id, email) VALUES ('J2', 'grace@example.com')");
  await link("slack", "U2", 3, "approved", "grace@example.com");
  await link("jira", "J2", 3, "proposed", "grace@example.com");
  await pg.query("UPDATE src_slack.users SET email = 'bob@example.com' WHERE user_id = 'U2'");
  expect(await decideIdentity(d, "librarian", { source: "jira", source_user_id: "J2", decision: "confirm", reason: "same email" }))
    .toMatchObject({ status: "approved" });
});

it("one person keeps one approved account per source; a second account from that source stays proposed", async () => {
  const { d, link, status } = await setup();
  await link("slack", "U1", 1, "approved", "ada@example.com");
  await link("jira", "J1", 1, "proposed", "ada@example.com");
  await link("slack", "U3", 1, "proposed", "ada@example.com"); // the second Slack account on the same email
  await expect(decideIdentity(d, "librarian", { source: "slack", source_user_id: "U3", decision: "confirm", reason: "same email" }))
    .rejects.toThrow(/already has slack\/U1 approved/);
  expect(await status("slack", "U3")).toBe("proposed");
  // Another source for the same person is fine, and rejecting is never gated.
  expect(await decideIdentity(d, "librarian", { source: "jira", source_user_id: "J1", decision: "confirm", reason: "same email" }))
    .toMatchObject({ status: "approved" });
  expect(await decideIdentity(d, "librarian", { source: "slack", source_user_id: "U3", decision: "reject", reason: "second account" }))
    .toMatchObject({ status: "rejected" });
});

it("a confirm's own statement refuses a second account on the same person and source (what the person lock then serializes)", async () => {
  const { pg, d, link, status, scripts } = await setup();
  await link("slack", "U4", 2, "proposed", "bob@example.com");
  await link("slack", "U5", 2, "proposed", "bob@example.com");
  const val = (v: string) => `'${v}'`;
  // Each confirm's statement, as decideIdentity sends it: the psql variable forms with this call's values.
  const stmt = (uid: string) => scripts.at(-1)!.replace(/:'(\w+)'/g, (_m, k: string) =>
    val({ source: "slack", uid, status: "approved", by: "librarian", reason: "same email", pid: "2" }[k] ?? ""));
  await decideIdentity(d, "librarian", { source: "slack", source_user_id: "U4", decision: "confirm", reason: "same email" });
  expect(stmt("U4")).toContain("UPDATE src_meta.person SET updated_at = updated_at");
  // Back to proposed with no approved row: the state both racers read. Run each statement on its own: the first approves
  // (U4); the second, run after it, re-evaluates its NOT EXISTS on a fresh snapshot and writes nothing. In production the
  // transaction's UPDATE of the person row makes a concurrent second confirm wait for exactly this order.
  await pg.query("UPDATE src_meta.person_identity SET status = 'proposed' WHERE source_user_id = 'U4'");
  await pg.exec(stmt("U4"));
  await pg.exec(stmt("U5"));
  expect((await pg.query("SELECT 1 FROM src_meta.person_identity WHERE person_id = 2 AND status = 'approved'")).rows.length).toBe(1);
  expect(await status("slack", "U5")).toBe("proposed");
});
