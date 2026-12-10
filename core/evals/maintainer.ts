import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { maintainerWorld } from "../modules/maintainer/test/world.ts";
import { STORE_DIR } from "./run.ts";
import { batches, share, storeLines, windowDays } from "./store-lines.ts";

// The Maintainer's own decisions on recorded traffic, with no model call: the window's recorded GitHub issue events are delivered
// in order to the real maintainer module (its test world), and the tasks it files (a fix, a build, a triage, a decision, by
// issue) are compared with the tasks legacy's Maintainer worked in the window, by their titles (the core files the same ones).
//
//   bun run evals/maintainer.ts --from 2026-12-06 --to 2026-12-07 [--repos a/b,c/d] [--dump <detail.json>]
//
// Trust is not recorded: a label the issue carries counts as a trusted collaborator's (legacy filed the fleet's own labels too),
// and a decision comment counts when its author is a member (`author_kind: owner`). An issue's labels are tracked from the
// window's own events (a label added before the window is unknown and taken as absent). A legacy task counts only when its first
// run is in the window, after an event of its issue (an older task resuming is out of scope). The triage cap's day is the
// replay's clock, not the events'. The maintained repos default to legacy's list, every repo on the defaults (fixes on, triage
// `new`, agent-fix). Counts only on stdout.

// The work passes' own event positions, past any recorded feed position.
const PASS_POSITION = 9_000_000_000_000;
const KINDS = new Set(["issues.opened", "issues.labeled", "issues.unlabeled", "issues.closed", "issues.reopened", "issue_comment.created"]);
const REPOS = ["aiden-hq/aidenhq", "aiden-hq/aidenhq-distro", "0xpolygon/omsx", "0xpolygon/bpn-api"];
// The core's task titles (subscriber.ts), as `<kind> <repo>#<n>`: legacy's tasks carry the same titles.
const TITLES: [RegExp, string][] = [
  [/^Maintainer: (\S+#\d+) is labelled for a fix$/, "fix"],
  [/^Maintainer: build (\S+#\d+) \(agent-build\)$/, "build"],
  [/^Maintainer: triage (\S+#\d+)$/, "triage"],
  [/^Maintainer: decision on (\S+#\d+)$/, "decision"],
];
const kindOf = (title: string) => {
  for (const [re, k] of TITLES) {
    const m = re.exec(title);
    if (m) return `${k} ${(m[1] ?? "").toLowerCase()}`;
  }
  return undefined;
};

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
type Ev = { at: number; position: string; kind: string; body: Record<string, unknown>; member: boolean; ref: string; label?: string; labels: string[]; comment: number };

// The stand-in answers from a file the replay rewrites before each batch: each issue's labels now, and each comment's trust.
const maintained = (repos: string[]) => repos.map((repo) => ({ repo, fixes: true, triage: "new", features: false, fix_label: "agent-fix", triage_cap_per_author_day: 5 }));
const github = (repos: string[], stateFile: string) => `import { readFileSync } from "node:fs";
const repos = ${JSON.stringify(maintained(repos))};
const state = () => JSON.parse(readFileSync(${JSON.stringify(stateFile)}, "utf8"));
export default {
  tools: { github: {
    github_maintained_repos: () => ({ set: repos, repos, defaults: {} }),
    github_label_events: (a) => ({ repo: a.repo, number: a.number, events: (state().labels[String(a.repo).toLowerCase() + "#" + a.number] ?? []).includes(a.label) ? [{ label: a.label, action: "labeled", trusted: true }] : [] }),
    github_decision_comment: (a) => ({ trusted: state().members.includes(a.comment) }),
    // No fix in flight is recorded: the replay's open tasks are the module's own filings.
    github_issue_fixes: (a) => ({ repo: a.repo, number: a.number, state: "open", labels: state().labels[String(a.repo).toLowerCase() + "#" + a.number] ?? [], updated_at: "", last: null, ...(a.prs ? { open_prs: [] } : {}) }),
  } },
  hooks: { validate: () => ({ ok: true }) },
};`;

async function maintainerEval(o: { from: string; to: string; repos?: string[]; log?: (m: string) => void }) {
  const repos = new Set((o.repos ?? REPOS).map((r) => r.toLowerCase()));
  const events: Ev[] = [];
  // Each legacy task by its id: its kind and issue, and its first run. Two tasks with one title (two decisions) count twice.
  const legacy = new Map<string, { key: string; at: number }>();
  await storeLines(STORE_DIR, windowDays(o.from, o.to), ['"flow":"source_event"', '"agent":"maintainer"'], (day, r) => {
    // Jobs are read from the day before too, so a task first run before the window is known as such.
    if (day > o.to || !isMap(r.input)) return;
    const i = r.input;
    if (r.flow === "source_event" && day >= o.from && typeof i.kind === "string" && KINDS.has(i.kind) && isMap(i.body) && repos.has(String(i.resource).toLowerCase())) {
      const d = isMap(i.body.data) ? i.body.data : {};
      if (typeof d.number !== "number") return;
      const labels = [...(Array.isArray(i.body.labels) ? i.body.labels : []), ...(Array.isArray(d.labels) ? d.labels : [])].map(String);
      events.push({ at: Number(r.at), position: String(i.seq), kind: i.kind, body: i.body, member: d.author_kind === "owner", ref: `${String(i.resource).toLowerCase()}#${d.number}`, ...(typeof d.label === "string" ? { label: d.label } : {}), labels, comment: Number(/^comment:(\d+)$/.exec(String(i.body.id ?? ""))?.[1] ?? 0) });
    } else if (r.flow === "job" && i.agent === "maintainer" && typeof i.prompt === "string") {
      const k = kindOf(/^Title: (.*)$/m.exec(i.prompt)?.[1] ?? "");
      const id = String(i.task ?? "");
      if (k && id) legacy.set(id, { key: k, at: Math.min(legacy.get(id)?.at ?? Infinity, Number(r.at)) });
    }
  });
  events.sort((a, b) => a.at - b.at || Number(a.position) - Number(b.position));
  if (!events.length) throw new Error("no issue event in the window on a maintained repo: nothing to compare");
  const refs = new Set(events.map((e) => e.ref));
  const firstEvent = new Map<string, number>();
  for (const e of events) if (!firstEvent.has(e.ref)) firstEvent.set(e.ref, e.at);
  const dir = mkdtempSync(join(tmpdir(), "ahq-maint-eval-"));
  const stateFile = join(dir, "state.json");
  const labels: Record<string, string[]> = {};
  // The Maintainer reads its repos from the setting.
  const h = await maintainerWorld(github([...repos], stateFile), maintained([...repos]));
  o.log?.(`delivering ${events.length} issue events on ${refs.size} issues`);
  // Each task filed, as its kind and issue (a build relabelled after an edit is filed again, and counts again).
  const filed: string[] = [];
  let passes = 0;
  try {
    for (const batch of batches(events)) {
      // The issue's labels as of the batch: what it opened with and every label change up to it.
      for (const e of batch) {
        const now = new Set(labels[e.ref] ?? []);
        for (const l of e.labels) now.add(l);
        if (e.kind === "issues.labeled" && e.label) now.add(e.label);
        if (e.kind === "issues.unlabeled" && e.label) now.delete(e.label);
        labels[e.ref] = [...now];
      }
      writeFileSync(stateFile, JSON.stringify({ labels, members: batch.filter((e) => e.member && e.comment).map((e) => e.comment) }));
      const r = await h.host.workers.invoke("maintainer", "subscriber:maintainer.on_github", { events: batch.map((e) => ({ position: e.position, kind: e.kind, body: e.body })) }, 60_000, {});
      if (!("ok" in r)) throw new Error(`delivery ${batch[0]?.position}: ${r.why}`);
      // The handlers record what needs GitHub; the work pass, run on its own event as the kernel would, reads it and files.
      const p = await h.host.workers.invoke("maintainer", "subscriber:maintainer.on_own", { events: [{ position: String(PASS_POSITION + passes++), kind: "maintainer.due", body: {} }] }, 60_000, {});
      if (!("ok" in p)) throw new Error(`work pass after ${batch[0]?.position}: ${p.why}`);
      for (const x of [...(Array.isArray(r.value) ? r.value : []), ...(Array.isArray(p.value) ? p.value : [])]) {
        const k = isMap(x) && typeof x.title === "string" ? kindOf(x.title) : undefined;
        if (k) filed.push(k);
      }
    }
  } finally {
    await h.close();
  }
  // Only legacy tasks on an issue with an event in the window are comparable (an older task's trigger is not replayed).
  // Per kind and issue, how many tasks each side filed; the smaller count agrees, the rest is one side's alone.
  const tally = (keys: string[]) => keys.reduce((m, k) => m.set(k, (m.get(k) ?? 0) + 1), new Map<string, number>());
  const was = tally([...legacy.values()].filter((l) => l.at >= (firstEvent.get(l.key.split(" ")[1] ?? "") ?? Infinity)).map((l) => l.key));
  const now = tally(filed);
  const keys = [...new Set([...was.keys(), ...now.keys()])];
  const rep = (k: string, n: number) => Array.from({ length: Math.max(0, n) }, () => k);
  const both = keys.flatMap((k) => rep(k, Math.min(was.get(k) ?? 0, now.get(k) ?? 0)));
  const coreOnly = keys.flatMap((k) => rep(k, (now.get(k) ?? 0) - (was.get(k) ?? 0)));
  const legacyOnly = keys.flatMap((k) => rep(k, (was.get(k) ?? 0) - (now.get(k) ?? 0)));
  const total = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);
  const byKind = (list: string[]) => Object.fromEntries(["fix", "build", "triage", "decision"].map((k) => [k, list.filter((x) => x.startsWith(`${k} `)).length]));
  const report = {
    workload: "maintainer-decisions",
    window: { from: o.from, to: o.to },
    events: events.length,
    issues: refs.size,
    tasks: { legacy: total(was), core: total(now), agree: both.length, core_only: coreOnly.length, legacy_only: legacyOnly.length, agreement: share(2 * both.length, total(was) + total(now)) },
    by_kind: { agree: byKind(both), core_only: byKind(coreOnly), legacy_only: byKind(legacyOnly) },
  };
  return { report, detail: { coreOnly, legacyOnly } };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { from: { type: "string" }, to: { type: "string" }, repos: { type: "string" }, dump: { type: "string" } } });
  if (!values.from || !values.to) throw new Error("--from YYYY-MM-DD --to YYYY-MM-DD");
  const { report, detail } = await maintainerEval({ from: values.from, to: values.to, ...(values.repos ? { repos: values.repos.split(",") } : {}), log: (m) => console.error(m) });
  if (values.dump) writeFileSync(values.dump, `${JSON.stringify(detail, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  console.log(JSON.stringify(report));
  process.exit(0);
}
