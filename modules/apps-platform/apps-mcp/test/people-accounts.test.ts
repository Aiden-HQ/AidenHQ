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
