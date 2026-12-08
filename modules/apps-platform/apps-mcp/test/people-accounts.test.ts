import { expect, it } from "bun:test";
import { decideIdentity } from "../src/people.js";
import { setup } from "./people-kit.js";

// person_identity_decide's gate in code (people.ts decideIdentity) against real Postgres SQL (PGlite): a confirm re-reads
// every linked source user's current email instead of trusting the copy the proposal stored, and refuses a second approved
// account from the same source for one person — including when two confirms race, where the UPDATE's own condition decides.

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

it("a confirm that writes returns success and the approved row, whatever a later read on another connection says", async () => {
  const { pg, d, link, scripts } = await setup();
  await link("slack", "U5", 2, "proposed", "bob@example.com");
  // The live symptom: the write commits, and a read on the separate readonly pool still answers `proposed`. The call's answer
  // must come from the write; any read of the row after it is the stale one (there must be none).
  let wrote = false;
  const live = d.sql.bind(d)!;
  d.sql = async (script, vars) => { const out = await live(script, vars); if (/UPDATE src_meta\.person_identity/.test(script)) wrote = true; return out; };
  const reads: string[] = [];
  const query = d.pool.query.bind(d.pool)!;
  d.pool.query = (async (t: string, v?: unknown[]) => {
    if (wrote && /src_meta\.person_identity/.test(t)) reads.push(t);
    return query(t as never, v as never);
  }) as never;
  expect(await decideIdentity(d, "librarian", { source: "slack", source_user_id: "U5", decision: "confirm", reason: "same email" }))
    .toEqual({ source: "slack", source_user_id: "U5", status: "approved", decided_by: "librarian" });
  const row = (await pg.query<{ status: string; decided_by: string; decision_reason: string; decided_at: string | null }>(
    "SELECT status, decided_by, decision_reason, decided_at FROM src_meta.person_identity WHERE source = 'slack' AND source_user_id = 'U5'",
  )).rows[0];
  expect(row).toMatchObject({ status: "approved", decided_by: "librarian", decision_reason: "same email" });
  expect(row?.decided_at).not.toBeNull();
  expect(reads).toEqual([]);
  expect(scripts.at(-1)).toContain("WITH decided AS (UPDATE src_meta.person_identity");
});

it("a decision that writes nothing names the row's real status, and never invents a collision", async () => {
  const { d, link, scripts } = await setup();
  await link("jira", "J1", 1, "proposed", "ada@example.com");
  // Settle the row out from under the call, as a racing decision would: nothing is written, and the message says what the
  // row is now. No approved sibling exists, so it must not claim one.
  const sql = d.sql.bind(d)!;
  d.sql = async (script, vars) => {
    if (/UPDATE src_meta\.person_identity/.test(script))
      await d.pool.query("UPDATE src_meta.person_identity SET status = 'rejected', decision_reason = 'raced' WHERE source = 'jira' AND source_user_id = 'J1'");
    return sql(script, vars);
  };
  const err = await decideIdentity(d, "librarian", { source: "jira", source_user_id: "J1", decision: "confirm", reason: "same email" })
    .then(() => "no refusal", (e: Error) => e.message);
  expect(err).toContain("nothing was written");
  expect(err).toContain("rejected");
  expect(err).not.toMatch(/another jira|approved at the same time|stays proposed|can't be confirmed/);
  // The current status comes from a following statement, whose snapshot is fresh after a wait on a competing update.
  expect(scripts.at(-1)).toMatch(/RETURNING status\)[\s\S]*SELECT 'AHQ_IDENTITY=[\s\S]*SELECT 'AHQ_IDENTITY_NOW=/);

  // A reject that writes nothing reports the state it actually found, never "can't be confirmed … stays proposed".
  await d.pool.query("UPDATE src_meta.person_identity SET status = 'proposed', decision_reason = NULL WHERE source = 'jira' AND source_user_id = 'J1'");
  d.sql = async (script, vars) => {
    if (/UPDATE src_meta\.person_identity/.test(script) && vars.status === "rejected")
      await d.pool.query("UPDATE src_meta.person_identity SET status = 'approved' WHERE source = 'jira' AND source_user_id = 'J1'");
    return sql(script, vars);
  };
  const rerr = await decideIdentity(d, "librarian", { source: "jira", source_user_id: "J1", decision: "reject", reason: "second account" })
    .then(() => "no refusal", (e: Error) => e.message);
  expect(rerr).toContain("nothing was written");
  expect(rerr).toContain("approved");
  expect(rerr).not.toMatch(/stays proposed|can't be confirmed|another jira/);
});
