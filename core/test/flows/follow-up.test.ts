import { expect, test } from "bun:test";
import { FOLLOW_UP } from "../../src/loop/chat.ts";

// The follow-up check reads the final only: these are real finals from the 12-08 Codex replay, each a promise that needs a wait
// armed, or a status report that needs none.

test("a final that promises a follow-up is caught, in the phrasings agents use", () => {
  for (const final of [
    "Hold recorded on Ship. If the timeouts outlive it, I'll read the state again and report the residue upstream.",
    "No duplicate issue filed while your fix is under way; I'll add the timeout evidence there once the PR is in.",
    "**Core hold stands** until #2942 merges — it's open (Postgres 18 skeleton, migrations, gate ladder).",
    "**Ship hold still stands** until #2941 merges; no fleet branch or task is on it.",
    "**Still held:** kernel write-outcome notes and Ship's enqueue handling until your PR merges.",
    "the `modules/github` enqueue hold stays until its PR merges — no merge has come through for it.",
    "I'll keep the hold until you post the models PR.",
    "Core hold stands: `core/` remains with the rebuild lanes.\n\nThe 10:30 PM Dubai check on the next core batch still stands.",
    "No action needed from you — I'll report the apply when it lands.",
    "I'll lift the holds when you post the merged PRs.",
    "Holding the merge; I'll check again at 3:00 PM Dubai.",
  ])
    expect([final, FOLLOW_UP.test(final)]).toEqual([final, true]);
});

test("a final that only reports where things stand is not a follow-up", () => {
  for (const final of [
    "**Core hold stands:** `core/` stays with the rebuild lanes; no fleet work there.",
    "Nothing to catch up: generation 1022 unchanged and healthy, no operator note on WOR-17982, no new input on WOR-21440.",
    "Retry: a failure whose backoff cannot fit the soft deadline gets one immediate attempt when no rate-limit admission wait stands.",
    "- **A:** deploy the pin now.\n- **B:** hold until the applied pin includes WOR-20279.",
    "**Held:** `core/` stays with the rebuild lanes; I'll flag only if a fleet task ever needs something inside it.",
    "Check-in: nothing to catch up — no open mockups, audits or reviews on my task list.",
    "All five merged; #2979 is already live, and the rest land on the next apply.",
  ])
    expect([final, FOLLOW_UP.test(final)]).toEqual([final, false]);
});
