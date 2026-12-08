import { expect, test } from "bun:test";
import { FOLLOW_UP } from "../../src/loop/index.ts";

// The follow-up check reads the final only. Each form of a promise the rule names, and the status reports it must leave alone.

test("a final that promises a follow-up is caught, in each form the rule names", () => {
  for (const final of [
    // The agent commits to a later check or report.
    "The draft is filed. I'll check the review once it posts.",
    "Nothing moved yet; I will verify the fix when the build finishes.",
    "If the error comes back, I'll read the logs again and open an issue.",
    "I'll let you know when the vendor answers.",
    "I'll lift the freeze when your change is out.",
    "Will ping you tomorrow with the numbers.",
    "- Will recheck the image after the next scan.",
    // A watch in progress.
    "Holding the release; nothing else changed.",
    // An outcome awaited.
    "The note goes on the ticket once it merges.",
    // A hold kept until an event.
    "**Release hold stands** until #12 merges — nothing else is open.",
    "Still held: the billing area, until your fix lands.",
    // A check, reminder or wait said to stand.
    "The morning check on the import still stands.",
    "My wait on its deploy stands.",
  ])
    expect([final, FOLLOW_UP.test(final)]).toEqual([final, true]);
});

test("a final that only reports where things stand is not a follow-up", () => {
  for (const final of [
    // A hold reported with no event to end it.
    "**Release hold stands:** the billing area stays with its owners; no work there.",
    // Someone else's future action.
    "CI will post its results on the pull request.",
    "The vendor will report back tomorrow.",
    "CI will post its results once the build is deployed.",
    "The scan will verify the image tomorrow.",
    // An offer to flag something should it ever happen.
    "I'll flag only if a new request touches that area.",
    // Options put to the owner.
    "- **A:** ship the build now.\n- **B:** hold until the next release includes the fix.",
    // A description of code that mentions a wait.
    "A retry runs at once when no rate-limit wait stands.",
    "Nothing to catch up: no open tasks besides this check-in, and no reminders due.",
    "All three merged; the first is live and the others land with the next deploy.",
  ])
    expect([final, FOLLOW_UP.test(final)]).toEqual([final, false]);
});
