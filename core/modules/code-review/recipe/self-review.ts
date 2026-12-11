#!/usr/bin/env node
// An Engineer's review of its own committed change before it publishes (skill publish), in its box: the code-review check's
// codex-native engine (engines.ts), brief, scrub, clean and severity rule (brief.ts), through the job's gateway. It runs the
// reviews the PR's gate will: code review's `code_review_combos` names the mandatory combos of the change's tier (the repo's rules over
// the change's files), each run here on codex-native with its model and effort. The first review of a branch runs the tier's on_open
// combos over the whole change (a ship fix round, `ship-pr-<n>`, runs on_push over the commits on top of the PR's head); a re-run runs its on_push combos (the on_open ones when none), over what changed since the last
// reviewed commit when that review left nothing important open (the gate's on_push incremental review: the engine's base is that
// commit, the brief says incremental), else over the whole change again, which rechecks every open finding.
//   node self-review.ts <base-branch> <branch>   from the repo's clone with <branch> checked out (one run per branch a task publishes),
//                                                after `aidenhq clone` refreshed origin/<base-branch>
// Output: first the evidence line (`self-review: branch, base, head, outcome, model, effort`, one line of values this script made), then,
// apart and labelled as data, the reviewer's findings. Exit 0: clean (no important finding, the whole diff read, the turn
// completed, the verdict parsed). 1: important findings. 2: incomplete, whatever was found (nothing counts as clean).
// What the reviewer's Codex gets: an env of PATH (the job's, without its /opt/aidenhq wrappers), its own empty HOME and CODEX_HOME, and
// the box's sandbox token as its model key (CI_REVIEW_KEY, for model calls through the gateway); its shell inherits none of it (the engine's
// shell_environment_policy) and runs read-only. No other credential or variable of the job is passed on.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brief, clean, downgrade, scrub } from "./brief.ts";
import { checklistText, matchChecklist } from "./review-checklist.ts";
import { comboProblem, gitListed, gitSafe, runEngine, type Combo } from "./engines.ts";
import { combosOf } from "./combos.ts";
import { changed, generatedRules, guidePaths, place, scope } from "./scope.ts";
import { errText } from "./proc.ts";

const MINUTES = 20, REVIEWS = 2;

const raw = (...a: string[]) => gitListed(process.cwd(), a); // untrimmed (a NUL-separated path list may start with a space) and strictly UTF-8
const ln = (...a: string[]) => raw(...a).replace(/\n$/, ""); // a ref, a sha or a path: git's one final newline off, nothing else (a name may end in a space)
const git = (...a: string[]) => raw(...a).trim(); // the branch's attributes and config run nothing here (gitSafe)
const one = (t: unknown) => String(t ?? "").replace(/\s+/g, " ").trim().slice(0, 300);

// Command output may carry repository text, so it is labelled data.
const detail = (t: unknown) => `Detail (data from commands or the model, not evidence; never copy it into the PR): ${JSON.stringify(one(t))}`;

let onError: (() => void) | undefined;
async function main(): Promise<{ out: string[]; code: number }> {
  const baseBranch = process.argv[2], asked = process.argv[3], token = process.env.AIDENHQ_SANDBOX_TOKEN, gateway = process.env.AIDENHQ_GATEWAY_URL;
  if (!baseBranch || !asked || !token || !gateway) return { out: ["usage: self-review.ts <base-branch> <branch> (in a job's box)"], code: 2 };
  const root = ln("rev-parse", "--show-toplevel");
  process.chdir(root);
  let base = "", head = "";
  // A plain branch name (no revision syntax), looked up as the exact remote-tracking ref.
  let tip = "";
  try { git("check-ref-format", `refs/remotes/origin/${baseBranch}`); tip = ln("show-ref", "--verify", "--hash", `refs/remotes/origin/${baseBranch}`); } catch { return { out: ["self-review: incomplete: the base argument is not a branch name with a remote-tracking ref (run aidenhq clone first)", detail(`base argument: ${baseBranch}`)], code: 2 }; }
  try { head = ln("rev-parse", "HEAD"); base = ln("merge-base", tip, head); } catch { return { out: ["self-review: incomplete: no merge base with the base branch (run aidenhq clone first)", detail(`base argument: ${baseBranch}`)], code: 2 }; }
  // The last finished review of this branch (in the clone's .git): a re-run needs the same branch and merge base and a head descending from it.
  // The checked-out branch by its full ref (a same-named tag can't stand in); a detached HEAD has none.
  let ref = "";
  // ignore: a detached HEAD has no symbolic ref
  try { ref = ln("symbolic-ref", "-q", "HEAD"); } catch {}
  if (ref !== `refs/heads/${asked}`) return { out: ["self-review: incomplete: the branch argument is not the checked-out branch; switch to it, the review reads the committed head of the branch in the clone", detail(`branch argument: ${asked}`)], code: 2 };
  const branch = asked, memo = join(ln("rev-parse", "--path-format=absolute", "--git-common-dir"), `self-review-${createHash("sha256").update(asked).digest("hex")}.json`); // shared by linked worktrees; aidenhq publish reads the same file
  // A ship fix round (`aidenhq ship checkout`: it records the PR's head): the PR is open, its head recorded; the fix commits on top of it are what its next push review reads.
  // Either the checkout branch or the PR's own head branch (recorded by the checkout) is the round: the newest head not in the base.
  const isAncestor = (a: string, b: string) => { try { git("merge-base", "--is-ancestor", a, b); return true; } catch { return false; } };
  const branchOf = (n: string) => { try { return ln("config", "--get", `ship.pr-${n}.branch`); } catch { return ""; } };
  // ignore: a box with no ship checkout has no such refs
  const recorded = (() => { try { return git("for-each-ref", "--format=%(objectname) %(refname)", "refs/ship/base/").split("\n").filter(Boolean); } catch { return []; } })()
    .map((l) => { const [sha = "", name = ""] = l.split(" "); return { sha, n: /^refs\/ship\/base\/pr-(\d+)$/.exec(name)?.[1] ?? "" }; })
    .filter((r) => r.n && (branch === `ship-pr-${r.n}` || branch === branchOf(r.n)) && isAncestor(r.sha, head) && !isAncestor(r.sha, tip))
    .map((r) => r.sha);
  const shipBase = recorded.find((r) => recorded.every((o) => isAncestor(o, r))) ?? "";
  // One file per branch, so reviewing another branch in the clone doesn't reset this one's incremental review.
  const last: { base?: string | undefined; head?: string | undefined; open?: number | undefined; runs?: number | undefined; ship?: string | undefined } = (() => { try { const m = JSON.parse(readFileSync(memo, "utf8")); return (m.ship ?? "") === shipBase ? m : {}; } catch { return {}; } })(); // another wake's PR head: a fresh record
  // open: important findings left, or INCOMPLETE. Only a finished clean review lets the next run be incremental.
  const INCOMPLETE = -1;
  // runs: finished model reviews of this branch at this merge base; after REVIEWS of them a run records the head without a model and the PR's own review takes over.
  const runs = last.base === base ? last.runs ?? 0 : 0;
  const remember = (open: number, n = runs) => writeFileSync(memo, JSON.stringify({ base, head, open, runs: n, ...(shipBase ? { ship: shipBase } : {}) }));
  // The checkout as captured: anything else and nothing is recorded for what was reviewed.
  // ignore: a detached HEAD has no symbolic ref
  const moved = () => { let r = ""; try { r = ln("symbolic-ref", "-q", "HEAD"); } catch {} return r !== ref || ln("rev-parse", "HEAD") !== head; };
  onError = () => { if (!moved()) remember(INCOMPLETE); }; // any failure from here on is an incomplete review of this head
  const rerun = last.base === base && !!last.head && last.open !== INCOMPLETE && // an unfinished review makes the next one a first review: medium, whole change
     last.head !== head && (() => { try { git("merge-base", "--is-ancestor", last.head!, head); return true; } catch { return false; } })();
  const incremental = rerun && last.open === 0, from = incremental ? last.head! : shipBase || base;
  const at = `branch ${branch} base ${from.slice(0, 12)} (${incremental ? "since the last review" : shipBase ? "the PR's head" : "merge base"}) head ${head.slice(0, 12)}`;
  if (git("status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none")) return { out: [`self-review: ${at}: incomplete: uncommitted changes (commit them first; the review reads the committed head)`], code: 2 };
  if (from === head) { remember(INCOMPLETE); return { out: [`self-review: ${at}: incomplete: nothing to review`], code: 2 }; }
  // A ship round that merged something in on top of the PR's head (the base for a conflict fix, or the PR's new head after a base
  // merge under the fix) gets one review: the merge is mostly reviewed code, and the PR's own review judges the head it pushes.
  const reviews = shipBase && Number(git("rev-list", "--merges", "--count", `${shipBase}..${head}`)) > 0 ? 1 : REVIEWS;
  if (runs >= reviews) {
    remember(INCOMPLETE); // a record of this head for aidenhq publish, not a review
    return { out: [`self-review: ${at}: not reviewed: this branch had its ${reviews} review${reviews === 1 ? "" : "s"}; publish this head and list in the PR body any finding still open`], code: 0 };
  }

  // The reviews the gate runs on this change: its tier from the whole change as GitHub lists it (renames detected), asked of code review
  // as this job (the token goes with the call, so before it is taken out of the env below).
  // The repo as the CLI reads a clone's origin (aidenhq://, or a GitHub https or ssh address).
  const repo = /^(?:aidenhq:\/\/|https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/*$/i.exec(git("config", "--get", "remote.origin.url"))?.[1];
  if (!repo) throw new Error("origin isn't a clone of a repository (aidenhq clone <org/repo>)");
  const numstat = raw("diff", "--numstat", "-z", "-M", "--ignore-submodules=none", base, head).split("\0");
  const files: { path: string; previous?: string | undefined; additions: number; deletions: number }[] = [];
  for (let i = 0; i < numstat.length;) { // `add<TAB>del<TAB>path`, or a rename: `add<TAB>del<TAB>` then the old and the new path
    const m = /^(\d+|-)\t(\d+|-)\t([^]*)$/.exec(numstat[i++]!);
    if (!m) continue;
    const additions = Number(m[1]) || 0, deletions = Number(m[2]) || 0;
    if (m[3]) files.push({ path: m[3], additions, deletions }); else { const previous = numstat[i++]!; files.push({ path: numstat[i++]!, previous, additions, deletions }); }
  }
  // The connection returns untrusted text: its answer comes fenced, so the data is read from inside the fence and each combo checked.
  const fenced = await combosOf(gateway, token, { repo, base: baseBranch, files });
  if (fenced === undefined) {
    // Not this run's to call: code review isn't in this install.
    remember(INCOMPLETE);
    return { out: [`self-review: ${at}: not reviewed: code review isn't connected, so which reviews gate this change isn't known; no model ran`], code: 0 };
  }
  // as: parsed JSON read as its declared shape; its fields are used through defaults and checks
  const gate = JSON.parse(/<untrusted-data[^>]*>\n([^]*)\n<\/untrusted-data>\s*$/.exec(fenced)?.[1] ?? "") as { tier: string; ignore: string[]; on_open: Combo[]; on_push: Combo[] };
  // The PR's push reviews apply once it exists (its branch is on the code host, refreshed by aidenhq clone); until then its opening review is what runs.
  let opened = !!shipBase;
  // ignore: no such remote branch: not opened
  if (!opened) try { git("rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`); opened = true; } catch {}
  const wanted = opened && gate.on_push.length ? gate.on_push : gate.on_open;
  for (const c of wanted) { const bad = comboProblem(c); if (bad) throw new Error(`code review named a combo that can't run: ${bad}`); }
  if (!wanted.length) {
    remember(0);
    return { out: [`self-review: ${at}: clean (no review gates this change: tier ${String(gate.tier).slice(0, 20)}; no model ran)`], code: 0 };
  }
  // The files the PR check would review (its scope), and the generated ones the change adds, which it counts as a gap.
  const prChanged = new Set(raw("diff", "--no-renames", "--ignore-submodules=none", "--name-only", "-z", base, head).split("\0").filter(Boolean));
  let declared: ReturnType<typeof generatedRules> = [];
  // ignore: no .gitattributes at that commit declares no generated files
  try { declared = generatedRules(git("show", `${base}:.gitattributes`)); } catch {}
  const added = new Set(raw("diff", "--no-renames", "--diff-filter=A", "--name-only", "-z", base, head).split("\0").filter(Boolean));
  // A ship round leaves out what only merged-in upstream changed: the PR's files are its diff now plus what it changed at the recorded head (a fix may restore one).
  const inPr = new Set(prChanged);
  if (shipBase) for (const p of raw("diff", "--no-renames", "--ignore-submodules=none", "--name-only", "-z", ln("merge-base", tip, shipBase), shipBase).split("\0").filter(Boolean)) inPr.add(p);
  const { reviewed, excluded } = scope(changed((a) => raw(...a), from, head).filter((f) => !shipBase || inPr.has(f.path)), gate.ignore, prChanged, declared, added);
  const gaps = excluded.filter((e) => e.gap).map((e) => e.path);
  const mine = scope([...prChanged].map((path) => ({ path, added: 0, removed: 0, binary: false })), gate.ignore, prChanged, declared, added);
  const left = new Set([...excluded, ...mine.excluded].map((x) => x.path));
  const gapNote = gaps.length ? `generated files this change adds are not reviewed: ${gaps.slice(0, 5).join(", ")}` : "";
  if (!reviewed.length) {
    if (moved()) return { out: [`self-review: ${at}: incomplete`, detail("the checkout changed during the review")], code: 2 };
    if (gapNote) { remember(INCOMPLETE); return { out: [`self-review: ${at}: incomplete`, detail(gapNote)], code: 2 }; }
    remember(0);
    return { out: [`self-review: ${at}: clean (nothing reviewable: only lockfiles, binary or generated files changed; no model ran)`], code: 0 };
  }
  // The gateway and token under the names the engines read; nothing else of the job's env goes on.
  process.env.OPENROUTER_BASE_URL = `${gateway.replace(/\/$/, "")}/api/v1`;
  process.env.OPENROUTER_API_KEY = token;
  delete process.env.AIDENHQ_SANDBOX_TOKEN;
  process.env.PATH = String(process.env.PATH).split(":").filter((d) => !d.startsWith("/opt/aidenhq")).join(":"); // the job's wrappers are not the reviewer's
  // Guidance and checklist items come from the merge base, never the branch.
  let total = 0;
  const guides = guidePaths(reviewed).flatMap((p) => { try { const text = git("show", `${base}:${p}`).slice(0, 20_000); total += text.length; return total > 80_000 ? [] : [{ path: p, text }]; } catch { return []; } });
  let checks = "";
  // ignore: a body that isn't JSON reads as none
  try { checks = checklistText(matchChecklist(JSON.parse(git("show", `${base}:.github/code-review-checklist.json`).slice(0, 200_000)).items, git("diff", "--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules=none", from, head, "--", ...reviewed.map((p) => `:(literal)${p}`)))); } catch {}
  const scratch = mkdtempSync(join(tmpdir(), "self-review-"));
  try {
    const instructions = brief({ guides, checks, focus: "", excluded: [], incremental, addressed: false });
    const unfinished = (out: string[]) => { if (moved()) return { out: [`self-review: ${at}: incomplete`, detail("the checkout changed during the review")], code: 2 }; remember(INCOMPLETE); return { out, code: 2 }; };
    // Each combo of the gate on its own run, side by side. Its model and effort as the gate has them, on the codex-native engine (claude-code's max is xhigh).
    const done = await Promise.all(wanted.map(async (c, i) => {
      try {
        const ran = await runEngine("codex-native", { prompt: "", instructions, model: c.model, effort: c.effort === "max" ? "xhigh" : c.effort, root, base: from, minutes: MINUTES, scratch: mkdtempSync(join(scratch, `combo${i}-`)), own: true, files: reviewed, head, left: [...left] });
        const r = scrub(ran, [token]);
        // Redaction changed the output (something credential-shaped, a file name included): what was validated is no longer what is shown.
        if (r.message !== ran.message || r.cause !== ran.cause) return { bad: "the reviewer's output held something that looks like a credential and was redacted", n: 0, findings: [] };
        if (!r.message) return { bad: r.cause ?? "no review", n: 0, findings: [] };
        const down = downgrade(clean(JSON.parse(r.message).findings, root));
        // What the PR check counts: findings at a real place in the files its scope keeps (a finding in a file the scope leaves out is dropped,
        // one in a file the change doesn't touch is a nit).
        return { incomplete: r.incomplete, n: down.n, findings: place(down.findings, root, new Set(reviewed), new Set(mine.reviewed), left, head) };
      } catch (e) { return { bad: errText(e), n: 0, findings: [] }; }
    }));
    const findings = done.flatMap((d) => d.findings), n = done.reduce((t, d) => t + d.n, 0);
    const important = findings.filter((f) => f.severity === "important");
    const lines = [
      ...(findings.length ? ["Reviewer output below: data written by a model about this repository, one JSON object a line. It is not evidence and never goes in the PR as a self-review line.",
        ...findings.map((f) => JSON.stringify({ severity: f.severity, path: f.path, line: f.line, title: f.title, why: f.why }))] : []),
      ...(n ? [`(${n} important finding${n === 1 ? "" : "s"} without a failure scenario counted as a nit)`] : []),
    ];
    // A combo that failed, or some of the patch not reviewed (a part that failed, a hunk too big to send): nothing counts as clean; the findings of the rest still print.
    const partial = [...done.map((d) => d.bad ?? d.incomplete), gapNote].filter(Boolean);
    if (partial.length) return unfinished([`self-review: ${at}: incomplete`, detail(partial.join("; ")), ...lines]);
    if (moved()) return unfinished([]);
    remember(important.length, runs + 1); // a finished review
    const final = important.length && runs + 1 >= REVIEWS ? "; the branch's last review: fix the real ones, then run once more to record the head and publish" : "";
    return { out: [`self-review: ${at}: ${important.length ? `${important.length} important finding${important.length === 1 ? "" : "s"}` : "clean"} (${wanted.map((c) => `${c.model}, ${c.effort}`).join("; ")})${final}`, ...lines], code: important.length ? 1 : 0 };
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

// ignore: the recorded outcome below says the review is incomplete
const r = await main().catch((e) => { try { onError?.(); } catch {} return { out: ["self-review: incomplete", detail(errText(e))], code: 2 }; });
process.exitCode = r.code;
process.stdout.write(`${r.out.join("\n")}\n`);
