import { z } from "zod";
import type { BuildResult, CheckResult, EvidenceName, RunView, SandboxKind, SessionResult } from "../../launcher/protocol.ts";

// A sandbox's lifecycle as pure reducers. The reconciler loads the row, observes the launcher, applies one event and
// writes the result back with its effects. The row in `core.sandboxes` is the only record [R:core.sandbox-one-record].

export type StopReason = "deadline" | "stopped" | "superseded" | "reassigned" | "disabled" | "closed" | "progress" | "fault" | null;
type RowState = "launching" | "running" | "stopping" | "exited" | "collected";

// A result the runner never wrote, built from the row and the latest checkpoint manifest.
export type Synthesized =
  | { exit: "lost"; why: "missing" | "no_result" | "no_computer" | "no_snapshot" | "unobserved" | "claude_signed_out" | "untrusted" | "invalid_spec"; checkpoint: number | null }
  | { exit: "harness_failed"; why: "oom"; checkpoint: number | null; top?: string[] | undefined }
  | { exit: "stopped"; checkpoint: number | null };
export type Completion = SessionResult | Synthesized | CheckResult | BuildResult;

export type SandboxState = {
  kind: SandboxKind;
  state: RowState;
  gen: number;
  relaunches: number;
  stopReason: StopReason;
  queuedAt: Date;
  deadlineAt: Date | null;
};

export type SandboxEvent =
  // `result` is what the launcher's result route returned for this generation (a session's `result.json`, or a check's
  // or build's completion record); `checkpoint` is the latest checkpoint the run left.
  | { kind: "observed"; view: RunView | undefined; result?: Completion | null; checkpoint?: number | null }
  | { kind: "desired"; run: boolean; why: StopReason }
  | { kind: "deadline" }
  | { kind: "queued_expired" }
  | { kind: "collected" };

export type SandboxEffect =
  | { kind: "ensure"; gen: number }
  | { kind: "stop"; gen: number }
  | { kind: "relaunch"; gen: number }
  | { kind: "exited"; result: Completion }
  | { kind: "remove"; gen: number }
  | { kind: "event"; event: string };

const MAX_RELAUNCHES = 3;
export const queuedExpiryMs = 2 * 60 * 60 * 1000;
const stopGraceMs = 15 * 60 * 1000;

type Step = { state: SandboxState; effects: SandboxEffect[] };
const none = (s: SandboxState): Step => ({ state: s, effects: [] });
const exit = (s: SandboxState, result: Completion): Step => ({
  state: { ...s, state: "exited" },
  effects: [{ kind: "exited", result }, { kind: "event", event: "sandbox.exited" }],
});

export function sandboxStep(s: SandboxState, e: SandboxEvent): Step {
  if (s.state === "exited" || s.state === "collected") {
    return e.kind === "collected" ? { state: { ...s, state: "collected" }, effects: [{ kind: "remove", gen: s.gen }] } : none(s);
  }
  switch (e.kind) {
    case "collected":
      return none(s);
    case "queued_expired":
      return s.state === "launching" ? exit(s, { exit: "lost", why: "no_computer", checkpoint: null }) : none(s);
    case "deadline":
      return stopping(s, "deadline");
    case "desired":
      return e.run ? none(s) : stopping(s, e.why ?? "stopped");
    case "observed":
      // Another generation's view, and whatever result came with it, says nothing about this one; neither does "missing".
      if (e.view && (e.view.gen !== s.gen || e.view.state === "missing")) return observed(s, undefined, null, e.view.gen === s.gen ? (e.checkpoint ?? null) : null);
      return observed(s, e.view, e.result ?? null, e.checkpoint ?? null);
  }
}

function stopping(s: SandboxState, why: Exclude<StopReason, null>): Step {
  if (s.state === "stopping") return none(s);
  return { state: { ...s, state: "stopping", stopReason: s.stopReason ?? why }, effects: [{ kind: "stop", gen: s.gen }] };
}

function observed(s: SandboxState, view: RunView | undefined, result: Completion | null, checkpoint: number | null): Step {
  const gone = view === undefined || view.state !== "running";
  if (s.state === "stopping") {
    if (!gone) return { state: s, effects: [{ kind: "stop", gen: s.gen }] };
    // A runner that finished before the stop landed keeps its own result.
    if (s.kind === "session" && result && isSessionResult(result)) return exit(s, result);
    if (s.kind !== "session" && result) return exit(s, result);
    return exit(s, { exit: "stopped", checkpoint });
  }
  if (view?.state === "running") {
    return s.state === "launching" ? { state: { ...s, state: "running" }, effects: [{ kind: "event", event: "sandbox.running" }] } : none(s);
  }
  // Never launched yet: ask for it (the shell gates capacity and the queue),
  // unless this generation already ran and left its result (Docker removed the container before it was seen).
  if (view === undefined && s.state === "launching") return s.kind === "session" && result && isSessionResult(result) ? exit(s, result) : { state: s, effects: [{ kind: "ensure", gen: s.gen }] };
  if (s.kind !== "session") {
    if (view?.state === "exited" && result) return exit(s, result);
    return exit(s, { exit: "lost", why: view === undefined ? "missing" : "no_result", checkpoint: null });
  }
  // The runner's result stands even when Docker removed its container (the launcher reads it from the folder).
  // A runner that survived the kill keeps its own result, with the sampled processes beside its words.
  if (result && isSessionResult(result)) return exit(s, view?.oom && view.topProcesses?.length && result.exit === "harness_failed" ? { ...result, why: [result.why, whyText({ why: "oom", top: view.topProcesses })].filter(Boolean).join("; ") } : result);
  if (view?.oom) return exit(s, { exit: "harness_failed", why: "oom", checkpoint, ...(view.topProcesses?.length ? { top: view.topProcesses } : {}) });
  if (s.relaunches < MAX_RELAUNCHES) {
    const gen = s.gen + 1;
    return {
      state: { ...s, state: "launching", gen, relaunches: s.relaunches + 1 },
      effects: [{ kind: "relaunch", gen }, { kind: "event", event: "sandbox.relaunched" }],
    };
  }
  return exit(s, { exit: "lost", why: view === undefined ? "missing" : "no_result", checkpoint });
}

/** A synthesized or recorded result's reason as text: a memory kill names the processes holding the memory when the box's runner sampled them. */
export const whyText = (r: { why?: string | null | undefined; top?: string[] | undefined }): string | null =>
  r.why === "oom" && r.top?.length ? `oom: the box was killed for memory; its top processes at the last sample (pid, pgid, RSS kB, command): ${r.top.join(" | ")}` : (r.why ?? null);

const isSessionResult = (r: Completion): r is SessionResult => "commits" in r;

export type ItemOwner = { item: "open" | "done" | "abandoned"; live: boolean; assigned: boolean; enabled: boolean };
type DesiredRow = { kind: SandboxKind; stopReason: StopReason; deadlineAt: Date | null };

// Whether a sandbox should be running now. A session follows its work item, never the attempt that launched it, so a
// retry or contract successor that holds the item keeps the box.
export function desiredRun(row: DesiredRow, owner: ItemOwner | null, now: Date): { run: boolean; why: StopReason } {
  if (row.stopReason) return { run: false, why: row.stopReason };
  const pastDeadline = (graceMs: number) => row.deadlineAt !== null && now.getTime() >= row.deadlineAt.getTime() + graceMs;
  switch (row.kind) {
    case "session":
      if (!owner || owner.item !== "open") return { run: false, why: "closed" };
      if (!owner.assigned) return { run: false, why: "reassigned" };
      if (!owner.enabled) return { run: false, why: "disabled" };
      if (!owner.live) return { run: false, why: "superseded" };
      if (pastDeadline(stopGraceMs)) return { run: false, why: "deadline" };
      return { run: true, why: null };
    case "check":
    case "build":
      return pastDeadline(0) ? { run: false, why: "deadline" } : { run: true, why: null };
    case "claude":
      return { run: true, why: null };
  }
}

export const CODE_STATUSES = ["done", "checks_failed", "unverified", "uncommitted", "no_changes", "timed_out", "failed", "stopped", "lost"] as const;
type CodeStatus = (typeof CODE_STATUSES)[number];

// Done means every declared check passed at the final head on a clean tree [R:core.evidence-bound].
export function codeStatus(r: SessionResult | Synthesized, declared: EvidenceName[]): CodeStatus {
  if (r.exit === "lost") return "lost";
  if (r.exit === "stopped") return "stopped";
  if (r.exit === "timeout") return "timed_out";
  if (r.exit === "harness_failed") return "failed";
  if (r.commits === 0 && !r.dirty) return "no_changes";
  if (r.dirty) return "uncommitted";
  if (declared.length === 0) return "unverified";
  for (const name of declared) {
    const ev = r.evidence.find((x) => x.name === name);
    if (!ev || ev.at !== r.head || ev.exitCode !== 0) return "checks_failed";
  }
  return "done";
}

// What a check's own `verdict.json` may say. A recipe that writes none is judged by its exit alone; one that is there but
// is not this (bad JSON, a link, too large) fails.
const VerdictFile = z.object({ verdict: z.enum(["pass", "fail"]), ran: z.boolean().optional(), summary: z.string().optional() }).strict();
type CheckVerdict = { verdict: "pass" | "fail"; ran: boolean; summary: string };

// A check's verdict from its out folder and its exit, never from what it printed. A non-zero exit or a timeout always
// fails, whatever `verdict.json` says; `verdict.json` can fail a clean exit, or say it had nothing to run (`ran: false`).
export function checkVerdict(r: CheckResult, run: string, timeoutMs: number): CheckVerdict {
  const tail = r.log.trim().slice(-2000);
  if (r.timedOut) return { verdict: "fail", ran: true, summary: `${run} ran past its ${Math.ceil(timeoutMs / 60_000)} min limit` };
  if (r.exitCode !== 0) return { verdict: "fail", ran: true, summary: `${run} failed (exit ${String(r.exitCode)})${tail ? `: ${tail}` : ""}` };
  if (r.result === "") return { verdict: "fail", ran: true, summary: `${run} wrote a result.json that is not readable text` };
  if (r.result !== null && parseJson(r.result) === undefined) return { verdict: "fail", ran: true, summary: `${run} wrote a result.json that is not JSON` };
  if (r.verdict === null) return { verdict: "pass", ran: true, summary: `${run} passed` };
  const v = VerdictFile.safeParse(parseJson(r.verdict));
  if (!v.success) return { verdict: "fail", ran: true, summary: `${run} wrote a verdict.json that is not a verdict` };
  // Postgres keeps no NUL in text or JSON.
  const summary = v.data.summary?.replaceAll("\0", "") || `${run} ${v.data.verdict === "pass" ? "passed" : "failed"}`;
  return { verdict: v.data.verdict, ran: v.data.ran ?? true, summary };
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, "")); // a BOM is kept for the hash, ignored for the JSON
  } catch {
    // ignore: text that is not JSON parses to nothing, which the verdict schema refuses
    return undefined;
  }
};
