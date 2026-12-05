// Each lint keeps the system-specific tokens of a past incident, not whole sentences:
// - a stale PR outside the agents org: `aidenhq close` reaches only the agents org, the listed repos and the product repo, so
//   the section must say where an outside-scope PR goes (the Maintainer, `outside-close-scope`); and the stale-PR nudge is a
//   status write (`task_route`) on the task that pushed the branch, never a second task for the same PR.
// - the product-bug step: the Maintainer's `github_product_issue` card reads the delegating task's text as the request, so the
//   task must open with the filing ask and keep its title, body and evidence neutral (`<host>`, by role, no task ids).
// - the handbook's `## Monitors` rule: a monitor run ends by arming its next check with `task_wait`.
// - a catch-up's hold confirmations: the Steward's `## Your log` and the chief of staff's "Approvals and fleet control" each
//   carry one combined hold summary per task, never one owner-facing message per held area (`one combined summary`).
import { check as test, assert } from "./lib.ts";
import { readFileSync, readdirSync } from "node:fs";

const skills = new URL("../../modules/fleet-steward/skills/", import.meta.url);
// The skill and the reference files it points at (its detail moved there to keep the skill under the read cap).
const fleetCheckDir = new URL("fleet-check/", skills);
const fleetCheck = [readFileSync(new URL("SKILL.md", fleetCheckDir), "utf8"), ...readdirSync(new URL("references/", fleetCheckDir)).map((f) => readFileSync(new URL(`references/${f}`, fleetCheckDir), "utf8"))].join("\n");
const stewardHandbook = readFileSync(new URL("../../modules/fleet-steward/agents/fleet-steward/AGENTS.md", import.meta.url), "utf8");
const chiefHandbook = readFileSync(new URL("../../modules/chief-of-staff/agents/chief-of-staff/AGENTS.md", import.meta.url), "utf8");

/** A skill split into sections: a top-level bullet or a heading starts one; its continuation lines belong to it. */
function sections(text) {
  const out = [];
  let current = [];
  for (const line of text.split("\n")) {
    if ((/^- |^#{1,6} /.test(line)) && current.length) { out.push(current.join("\n")); current = []; }
    current.push(line);
  }
  if (current.length) out.push(current.join("\n"));
  return out;
}

const everySkill = () => readdirSync(skills, { withFileTypes: true }).filter((d) => d.isDirectory())
  .map((d) => ({ file: `${d.name}/SKILL.md`, text: readFileSync(new URL(`${d.name}/SKILL.md`, skills), "utf8") }));

const missingTokens = (section, tokens) => tokens.filter((token) => !token.test(section)).map(String);

/** Sections naming `aidenhq close` need the close scope and the outside-scope path. */
function closeScopeProblems(text) {
  return sections(text).filter((s) => s.includes("aidenhq close")).flatMap((s) => {
    const missing = missingTokens(s, [/listed repos/, /Maintainer/, /outside-close-scope/]);
    return missing.length ? [{ section: s.split("\n")[0].slice(0, 60), missing }] : [];
  });
}

/** The stale-PR section needs the status write (`task_route`) and no second task for the same PR. */
function stalePrProblems(text) {
  return sections(text).filter((s) => s.includes("A stale PR")).flatMap((s) => {
    const missing = missingTokens(s, [/status write/, /`task_route`/, /second task for the same PR/]);
    return missing.length ? [{ section: s.split("\n")[0].slice(0, 60), missing }] : [];
  });
}

/** The product-bug step: the filing ask, the card, and the neutrality tokens. */
function productBugProblems(text) {
  return sections(text).filter((s) => /^## Reporting a product bug/.test(s)).flatMap((s) => {
    const missing = missingTokens(s, [/^>? ?File one GitHub issue on the product repository/m, /github_product_issue/, /`<host>`/, /brief's body, title and evidence/, /by role/, /task ids/, /holds the post to the brief's text/]);
    return missing.length ? [{ section: s.split("\n")[0].slice(0, 60), missing }] : [];
  });
}

test("fleet-check: `aidenhq close` states its scope and the outside-scope path", () => {
  assert.deepEqual(closeScopeProblems(fleetCheck), []);
  assert.ok(sections(fleetCheck).some((s) => s.includes("aidenhq close")), "the close section is present");
  assert.equal(closeScopeProblems("- **A stale PR**: `aidenhq close <PR>` it.").length, 1, "the lint bites");
  for (const { file, text } of everySkill()) assert.deepEqual(closeScopeProblems(text), [], file);
});

test("fleet-check: the stale-PR nudge is a status write on the task that pushed the branch", () => {
  assert.deepEqual(stalePrProblems(fleetCheck), []);
  assert.equal(stalePrProblems("- **A stale PR**: nudge its agent.").length, 1, "the lint bites");
});

test("fleet-check: the product-bug step opens with the filing ask and keeps the brief neutral", () => {
  assert.ok(sections(fleetCheck).some((s) => /^## Reporting a product bug/.test(s)), "the product-bug section is present");
  assert.deepEqual(productBugProblems(fleetCheck), []);
  assert.equal(productBugProblems("## Reporting a product bug\n`task_create` with `assignee: maintainer` and evidence.").length, 1, "the lint bites");
});

/** The `## Monitors` section's own body, whitespace collapsed, or "" when the handbook has none. */
function monitorsSection(text) {
  const start = text.indexOf("\n## Monitors\n");
  if (start === -1) return "";
  const rest = text.slice(start + 1);
  const end = rest.indexOf("\n## ", "## Monitors".length);
  return (end === -1 ? rest : rest.slice(0, end)).replace(/\s+/g, " ");
}

/** A named `## ` section's body, whitespace collapsed, or "" when the handbook has none. */
function sectionBody(text, heading) {
  const start = text.indexOf(`\n${heading}\n`);
  if (start === -1) return "";
  const rest = text.slice(start + 1);
  const end = rest.indexOf("\n## ", heading.length);
  return (end === -1 ? rest : rest.slice(0, end)).replace(/\s+/g, " ");
}

/**
 * The combined hold-summary rule's tokens in a section: a catch-up places, keeps or lifts several holds on one task and
 * posts one summary, never one owner-facing comment per held area.
 */
function combinedHoldProblems(text, heading, tokens) {
  const body = sectionBody(text, heading);
  if (!body) return [{ section: heading, missing: [`the ${heading} section`] }];
  const missing = missingTokens(body, tokens);
  return missing.length ? [{ section: heading, missing }] : [];
}

const combinedHoldMessage = (file, p) => p.missing ? `${file}: the section "${p.section}" is missing ${p.missing.join(" and ")}: restore the combined hold-summary rule there — one owner-facing summary per task per catch-up pass, and never one message per held area or a message that only says nothing is needed from the owner` : "";

/**
 * A sentence that reads as an avoid-list or ban: the recorded decision is that a handbook rule says what to do (skill
 * `fleet-change`), and the rule's own meaning carries without the prohibition.
 */
const AVOID_LIST = /\b(?:Never|Do not|Don't|Avoid)\b/;

/**
 * A sentence that lets a monitor end in `backlog`: the failure the rule exists to prevent, in wording the required
 * phrases do not catch (they can all be present beside it).
 */
const PARK_PERMISSION = /\b(?:may|can|could|should|is (?:fine|ok|okay) to|okay to|ok to)\b[^.]{0,80}\b(?:stay|stays|remain|remains|end|ends|park|parks|leave|leaves)\b[^.]{0,40}\bbacklog\b/i;

/**
 * What the `## Monitors` section is missing or gets wrong: the section itself, the arming sentence (`task_wait` with
 * `until` at least 15 minutes and at most 7 days ahead, `on` only for a real event), the arming being the run's last act
 * instead of `task_finish`,
 * re-arming a run that a brief would park, the `Monitor:` title as the signal, the new fix task when the earlier one is
 * closed or, with no fix task named, stated in the run's comment, and no sentence in the form of a ban or that permits a park.
 */
function monitorProblems(text) {
  const section = monitorsSection(text);
  if (!section) return { missing: ["the `## Monitors` section"], bans: [], permits: [] };
  const missing = [];
  if (!/(?:ends by arming|re-?arms) its next check with `task_wait`/.test(section)) missing.push("the `task_wait` arming sentence");
  // Both ends of the window the kernel enforces: a floor of 15 minutes (`MIN_WAIT`) and a ceiling of 7 days (`MAX_WAIT`).
  const bounds = /`until`[^.]{0,80}\b15 minutes\b/.test(section) && /`until`[^.]{0,120}7 days ahead/.test(section) && /`on` only for a real event/.test(section);
  if (!bounds) missing.push("the `until`/`on` bounds");
  if (!/it parks the task and dispatches the next run/.test(section) || !/`task_finish` would settle the task/.test(section)) missing.push("the `task_finish` exception for monitor runs");
  if (!/this rule supersedes it/.test(section)) missing.push("the sentence that supersedes a parking brief");
  if (!/Every monitor's title starts `Monitor:`/.test(section) || !/secondary signal/.test(section)) missing.push("the `Monitor:` title as the signal, with the source marker secondary");
  if (!/files a new fix task and routes that/.test(section)) missing.push("the new fix task for a closed earlier one");
  // A monitor's first qualifying result with no fix task named: the rule states it and re-arms, filing no work of its own.
  if (!/A brief that names no fix task takes the qualifying result in the run's comment[^.]{0,200}its author's/.test(section)) missing.push("the first qualifying result when the brief names no fix task");
  const sentences = section.split(/(?<=[.:])\s+/);
  const bans = sentences.filter((sentence) => AVOID_LIST.test(sentence)).map((sentence) => sentence.slice(0, 80));
  const permits = sentences.filter((sentence) => PARK_PERMISSION.test(sentence)).map((sentence) => sentence.slice(0, 80));
  return { missing, bans, permits };
}

const monitorMessage = (file, { missing, bans, permits }) => [
  ...(missing.length ? [`${file}: the monitor rule is missing ${missing.join(" and ")}: state that every monitor run ends by arming its next check with \`task_wait\` (\`until\` at least 15 minutes and at most 7 days ahead, \`on\` only for a real event), that this wait is the run's last act because \`task_finish\` would settle the task, and that the rule supersedes a brief that parks the monitor`] : []),
  ...bans.map((sentence) => `${file}: the monitor rule is written as a ban: "${sentence}"; a handbook rule says what to do (skill \`fleet-change\`)`),
  ...permits.map((sentence) => `${file}: the monitor rule permits the parking it exists to prevent: "${sentence}"; a monitor's run ends by arming its next check`),
];

const nudgeMessage = (file, p) => `${file}: the section "${p.section}" nudges an open task's agent without ${p.missing.join(" and ")}: state that work reaches an Engineer only through a status write on its own task (task_route), and that a second task is never filed for the same PR because the branch exists only in the task that pushed it`;

const message = (file, p) => `${file}: the section "${p.section}" names \`aidenhq close\` without ${p.missing.join(" and ")}: state that aidenhq close reaches only the agents org, the listed repos (the Maintainer's and Ship's) and the product repo, and that an outside-scope PR goes to the Maintainer (no close task for an Engineer; one \`outside-close-scope\` log line)`;

/** The hold rule's own paragraph, whitespace collapsed, or "" when the handbook has none. */
function holdParagraph(text) {
  const start = text.indexOf("A hold on a task or an agent");
  if (start === -1) return "";
  return text.slice(start, text.indexOf("\n\n", start) === -1 ? undefined : text.indexOf("\n\n", start)).replace(/\s+/g, " ");
}

/**
 * What the hold rule is missing: that the recheck is the Steward's own `Monitor:` task (so it re-arms), that it is a
 * different task from the hold, that the hold itself is a `task_wait` on the held task (so the held task reads waiting and
 * resumes at the release), and that it names and re-arms the next release. A hold whose recheck is a bare follow-up task is
 * what the finding was: the held task stays eligible to run and nothing arms its next check.
 */
function holdProblems(text) {
  const p = holdParagraph(text);
  if (!p) return { missing: ["the hold rule's paragraph"] };
  const missing = [];
  const monitor = /`Monitor:` task/.test(p) && /re-?arms/.test(p);
  if (!monitor) missing.push("the `Monitor:` recheck task that re-arms");
  if (!/two different tasks/.test(p)) missing.push("the hold and its recheck as two different tasks");
  if (!/`task_wait`[^.]*`hold`/.test(p)) missing.push("that the hold itself is a `task_wait` with `hold` on the held task");
  if (!/releases the hold or rechecks it, names the next release and re-arms/.test(p)) missing.push("release, next release and re-arm");
  return { missing };
}

const holdMessage = (file, { missing }) => missing.length ? `${file}: the hold rule is missing ${missing.join(" and ")}: state that the hold stops the held task's runs, the recheck is the Steward's own \`Monitor:\` task (a different task, which re-arms), and the hold itself is a \`task_wait\` with \`hold\` on the held task` : "";

test("the Steward handbook's monitor rule arms the next check and re-arms instead of parking", () => {
  const problems = monitorProblems(stewardHandbook);
  assert.deepEqual(problems, { missing: [], bans: [], permits: [] });
  assert.deepEqual(monitorMessage("agents/fleet-steward/AGENTS.md", problems), []);
});

test("the Steward handbook's catch-up posts one combined hold summary per task", () => {
  const tokens = [/one combined hold summary per task/, /Never post one owner-facing comment per held area/, /nothing for him to do/];
  const problems = combinedHoldProblems(stewardHandbook, "## Your log", tokens);
  assert.deepEqual(problems, []);
  assert.deepEqual(combinedHoldMessage("agents/fleet-steward/AGENTS.md", problems), "");
  // Removing the paragraph is what the lint must catch.
  const without = stewardHandbook.replace(/In a catch-up pass[\s\S]*?when it needs his act\./, "");
  assert.equal(combinedHoldProblems(without, "## Your log", tokens).length, 1, "the lint bites");
  // Dropping only the "nothing needed" ban is caught too: it is the message the incident sent.
  const noNothing = stewardHandbook.replace(" or says there is nothing for him to do", "");
  assert.equal(combinedHoldProblems(noNothing, "## Your log", tokens).length, 1, "the lint bites on the nothing-needed clause");
});

test("the chief of staff handbook's Approvals and fleet control carries the combined hold summary rule", () => {
  const heading = "## Approvals and fleet control";
  const tokens = [/one combined summary/, /Never one message per held area/, /nothing is needed from the owner/];
  const problems = combinedHoldProblems(chiefHandbook, heading, tokens);
  assert.deepEqual(problems, []);
  assert.ok(sectionBody(chiefHandbook, heading), "the section is present");
  // Removing the bullet is what the lint must catch.
  const without = chiefHandbook.replace(/- A hold confirmation is a status update[\s\S]*?from the owner\./, "");
  assert.equal(combinedHoldProblems(without, heading, tokens).length, 1, "the lint bites");
});

test("the Steward handbook's hold rule is a Monitor recheck on its own task, and a task_wait on the held one", () => {
  const problems = holdProblems(stewardHandbook);
  assert.deepEqual(problems, { missing: [] });
  assert.equal(holdMessage("agents/fleet-steward/AGENTS.md", problems), "");
  // The previous wording (a bare follow-up task) is what the lint must catch.
  const earlier = "A hold on a task or an agent names what releases it. The hold's comment says which, and the run files its own follow-up task for the release check, and that task's run arms its `task_wait` on the event (the held task stays held), then releases the hold or rechecks it and names the next release.";
  assert.ok(holdProblems(earlier).missing.length >= 2, "the lint bites");
});
