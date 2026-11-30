import { expect, it } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { decideIdentity, proposals } from "../src/people.js";
import type { WarehouseDeps } from "../src/sources.js";

// person_identity_decide's gate in code (people.ts decideIdentity) against real Postgres SQL (PGlite): a confirm re-reads
// the source's current email instead of trusting the copy the proposal stored, and refuses a second approved account from
// the same source for one person.
async function setup() {
  const pg = new PGlite();
  await pg.exec(`CREATE SCHEMA src_meta;
    CREATE SCHEMA src_slack;
    CREATE SCHEMA src_jira;
    CREATE TABLE src_meta.person (person_id bigserial PRIMARY KEY, display_name text, email text UNIQUE);
    CREATE TABLE src_meta.person_identity (
      source text NOT NULL, source_user_id text NOT NULL, person_id bigint NOT NULL REFERENCES src_meta.person,
      confidence real NOT NULL, status text NOT NULL, evidence text NOT NULL, display_name text, email text,
      decided_by text, decision_reason text, PRIMARY KEY (source, source_user_id));
    CREATE TABLE src_slack.users (user_id text PRIMARY KEY, email text, handle text, display_name text, is_bot boolean);
    CREATE TABLE src_jira.users (user_id text PRIMARY KEY, email text, handle text, display_name text, is_bot boolean);
    INSERT INTO src_meta.person (person_id, email) VALUES (1, 'ada@example.com'), (2, 'bob@example.com');
    INSERT INTO src_slack.users (user_id, email) VALUES ('U1', 'ada@example.com'), ('U2', 'bob@example.com'), ('U3', 'ada@example.com');
    INSERT INTO src_jira.users (user_id, email) VALUES ('J1', 'ada@example.com');`);
  // src_meta.person_identity write: d.sql runs psql with :'name' variables; here the one statement decideIdentity sends.
  const d: WarehouseDeps = {
    pool: { connect: async () => { throw new Error("unused"); }, query: ((t: string, v?: unknown[]) => pg.query(t, v as never[])) as never },
    sql: async (script: string, vars: Record<string, string>) => {
      expect(script).toContain("status = 'proposed'");
      const r = await pg.query(
        "UPDATE src_meta.person_identity SET status = $1, decided_by = $2, decision_reason = $3 WHERE source = $4 AND source_user_id = $5 AND status = 'proposed'",
        [vars.status, vars.by, vars.reason, vars.source, vars.uid],
      );
      return `${r.affectedRows ?? 1}`;
    },
  };
  const link = (source: string, id: string, person: number, status: string, email: string) =>
    pg.query("INSERT INTO src_meta.person_identity (source, source_user_id, person_id, confidence, status, evidence, email) VALUES ($1,$2,$3,1,$4,'match',$5)", [source, id, person, status, email]);
  return { pg, d, link };
}

it("a confirm re-reads the source's email: a source that corrected it after the proposal refuses the stale link", async () => {
  const { pg, d, link } = await setup();
  await link("slack", "U1", 1, "proposed", "ada@example.com");
  await pg.query("UPDATE src_slack.users SET email = 'ada.new@example.com' WHERE user_id = 'U1'");
  await expect(decideIdentity(d, "librarian", { source: "slack", source_user_id: "U1", decision: "confirm", reason: "same email" }))
    .rejects.toThrow(/slack now shows email ada\.new@example\.com/);
  expect((await pg.query("SELECT status FROM src_meta.person_identity WHERE source_user_id = 'U1'")).rows[0]).toEqual({ status: "proposed" });
  // A source user that vanished refuses too.
  await expect(decideIdentity(d, "librarian", { source: "jira", source_user_id: "J9", decision: "confirm", reason: "same email" })).rejects.toThrow(/no identity link/);
});

it("one person keeps one approved account per source; a second account from that source stays proposed", async () => {
  const { pg, d, link } = await setup();
  await link("slack", "U1", 1, "approved", "ada@example.com");
  await link("jira", "J1", 1, "proposed", "ada@example.com");
  await link("slack", "U3", 1, "proposed", "ada@example.com"); // the second Slack account on the same email, added to the same person
  await expect(decideIdentity(d, "librarian", { source: "slack", source_user_id: "U3", decision: "confirm", reason: "same email" }))
    .rejects.toThrow(/already has slack\/U1 approved/);
  expect((await pg.query("SELECT status FROM src_meta.person_identity WHERE source_user_id = 'U3'")).rows[0]).toEqual({ status: "proposed" });
  // Another source for the same person is fine, and rejecting is never gated.
  expect(await decideIdentity(d, "librarian", { source: "jira", source_user_id: "J1", decision: "confirm", reason: "same email" }))
    .toMatchObject({ status: "approved" });
  expect(await decideIdentity(d, "librarian", { source: "slack", source_user_id: "U3", decision: "reject", reason: "second account" }))
    .toMatchObject({ status: "rejected" });
});

it("proposals still link a second account from the same source to the person; the decide gate is what refuses it", async () => {
  const out = proposals(
    [
      { source: "slack", user_id: "U1", email: "ada@example.com", display_name: "Ada", is_bot: false },
      { source: "slack", user_id: "U3", email: "ada@example.com", display_name: "Ada L", is_bot: false },
      { source: "jira", user_id: "J1", email: "ada@example.com", display_name: "A. Lovelace", is_bot: false },
    ],
    [{ source: "slack", source_user_id: "U1", person_id: 1 }],
  );
  expect(out).toHaveLength(1);
  expect(out[0]!.members.map((m) => `${m.source}/${m.user_id}`)).toEqual(["slack/U3", "jira/J1"]);
});
