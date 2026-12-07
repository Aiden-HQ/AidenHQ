// The report: a status comment on an adopted PR, a new one each time the status changes (an earlier one is never edited), in plain words, written by code. Only for what a person has to do (a hold, hand-back, code owner's or required review, approval, a merge Ship may not make) and the line acknowledging a member's hand-off; an unchanged status posts nothing. Nothing internal reaches it (no generation, hash, rule, counter, finding or agent instruction). Posted through the code host's `comment` op, which adds the footer.
/** Each status is its own comment, found again by its sequence number when a lost answer is retried (never an earlier status's comment: those are never edited). */
export const marker = (seq: number) => `<!-- aidenhq-ship:${seq} -->`;

export const ACK = "Ship has this PR: it will merge the base branch in when needed, fix CI and review comments, and merge when ready.";

const FIXED = {
  active: ACK,
  conflict: "Resolving a conflict with the base branch.",
  fixing_ci: "Fixing a failing required check.",
  findings: "Waiting for review findings to be fixed or answered.",
  review: "Waiting for a required review.",
  checks_running: "Waiting for checks to finish.",
  base: "Ship merges only into the default branch. A person merges this PR.",
  stacked: "Waiting for the PR below it in the stack to merge.",
  queued: "In the merge queue.",
  paused: "Paused.",
  approval: "Waiting for an approval on the latest commit.",
  person_merge: "Ready to merge. Merge is off for this PR, so a person merges it.",
  checks: "A required check never reported on the latest commit. A person reruns it or fixes the workflow.",
  requeue: "Ship won't queue this PR again. A person queues it again, or pushes a fix.",
  owner_card: "Ship's merge is waiting for the owner's approval on the board.",
  merged: "Merged.",
};
const ACT = new Set<Kind>(["base", "review", "approval", "checks", "requeue", "owner_card", "person_merge", "owner", "hold"]);

export type Kind = keyof typeof FIXED | "owner" | "hold";
export interface Facts { kind: Kind; text?: string }

export function say(f: Facts): { text: string; act: boolean } {
  return { text: f.text ?? FIXED[f.kind as keyof typeof FIXED], act: ACT.has(f.kind) };
}

/** Why Ship merged the base branch into a PR's branch: said in the status comment where it exists, never as a comment of its own. */
export const UPDATED = {
  behind: (base: string) => `Bringing \`${base}\` into this branch: it was behind the base branch, and Ship keeps it up to date so it can merge.`,
  red: (base: string) => `Bringing \`${base}\` into this branch: a required check failed while the branch was behind the base branch, so the base's changes may fix it. Checks run again on the new commit.`,
  stacked: (base: string) => `Bringing \`${base}\` into this branch: this PR now targets \`${base}\`. Checks run again on the new commit.`,
};

/** What a hold says in plain words, with what a person can do; the hold's own reason stays on the adoption. */
export const HOLD = {
  cap: "Ship stopped: it reached its limit of tries on this PR. A new commit lets it continue; otherwise a person takes it from here.",
  settings: (what: string) => `Ship can't ${what} here: this repo's Ship settings don't allow it. A person does it, or changes the repo's Ship settings.`,
  noEdits: "Ship can't push to this fork's branch. The contributor can allow edits by maintainers, or merge the base branch in and fix it themselves.",
  github: "GitHub refused to update this branch. A person updates or fixes it.",
  pushPartial: "Only part of Ship's fix for this PR went through, so the branch holds only part of it. A person finishes or reverts it.",
  pushRefused: (why: string) => `Ship's fix for this PR didn't go through (${why.replace(/[\r\n]+/g, " ")}). A person pushes the fix, or changes the rule that refused it.`,
  repair: "Ship couldn't repair this PR on its own. A person needs to resolve it.",
  repairStalled: (minutes: number) => `Ship's repair made no progress for ${minutes} minutes and gave up. A person takes it from here.`,
  steps: "A step the repo asks Ship to run before merging didn't pass. A person needs to look at it.",
  ciRegen: (check: string) => `Ship resolved a conflict by taking the base side of generated files, and the repo's ${check.replace(/[\r\n`]+/g, " ")} workflow, which regenerates them, didn't pass on that commit. A person checks the generated files.`,
  failed: "Ship's merge or approval for the latest commit was refused or didn't go through. A person decides what happens next.",
  refused: (why: string) => `GitHub refused to queue this PR (${why.replace(/[\r\n]+/g, " ")}). A person clears it, or pushes a fix.`,
  stall: "GitHub blocks the merge on a rule Ship doesn't handle, such as review threads to resolve. A person clears it.",
  closed: "Ship stopped: its task was closed. A person decides what happens to this PR.",
  handedBack: "Ship handed this PR back. A person takes it from here; handing it over again restarts Ship.",
};

/** What a wait from the merge gate means for a person (its own text is for agents and is never printed). */
export function waitFacts(why = ""): Facts {
  const owner = /^waiting on code owner @(\S+)/.exec(why)?.[1];
  if (owner) return { kind: "owner", text: `Waiting for a review from code owner @${owner}.` };
  if (/^waiting for required review/.test(why)) return { kind: "review" };
  if (/^its approval is on an earlier commit/.test(why)) return { kind: "approval" };
  if (/^required check\(s\) never reported/.test(why)) return { kind: "checks" };
  // Code review's own wait for findings to fix; any other code review wait (still running, not in yet, an outage) needs no one and reads as checks running.
  if (/^code review: \d+ important finding/.test(why)) return { kind: "findings" };
  if (/^code review/.test(why)) return { kind: "checks_running" };
  const stacked = /^waiting on #(\d+)/.exec(why)?.[1];
  if (stacked) return { kind: "stacked", text: `Waiting for #${stacked}, the PR below it in the stack, to merge.` };
  if (/^non-default base unsupported/.test(why)) return { kind: "base" };
  if (/^in the merge queue/.test(why)) return { kind: "queued" };
  if (/checks are still running|no checks on its head yet|title check the edit re-ran/.test(why)) return { kind: "checks_running" };
  return { kind: "active" };
}

export const renderReport = (text: string, seq: number) => `${marker(seq)}\n**Ship:** ${text}`;
