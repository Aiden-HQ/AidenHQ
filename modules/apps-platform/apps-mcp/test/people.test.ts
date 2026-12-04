import { expect, it } from "bun:test";
import { decideIdentity } from "../src/people.js";
import { setup } from "./people-kit.js";

// person_identity_decide's gate in code (people.ts decideIdentity) against real Postgres SQL (PGlite): a confirm re-reads
// every linked source user's current email instead of trusting the copy the proposal stored, and refuses a second approved
// account from the same source for one person — including when two confirms race, where the UPDATE's own condition decides.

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
