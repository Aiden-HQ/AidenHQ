import { expect, test } from "bun:test";
import { ComputerYaml, declaredEvidence, SessionSpec, type Evidence, type RunView, type SessionResult } from "../../launcher/protocol.ts";
import { codeStatus, desiredRun, sandboxIdOf, sandboxStep, whyText, type ItemOwner, type SandboxEvent, type SandboxState } from "../../src/sandbox/index.ts";

const HEAD = "b".repeat(40);
const OTHER = "c".repeat(40);
const ev = (name: Evidence["name"], at = HEAD, exitCode = 0): Evidence => ({ name, command: name, at, exitCode, ms: 1, output: "", files: [] });
const result = (o: Partial<SessionResult> = {}): SessionResult => ({
  exit: "done",
  base: "a".repeat(40),
  head: HEAD,
  dirty: false,
  commits: 2,
  diffstat: { files: 1, added: 1, removed: 0 },
  final: "ok",
  evidence: [],
  checkpoint: 1,
  harnessSession: null,
  steered: [],
  ...o,
});
const view = (gen: number, state: RunView["state"], o: Partial<RunView> = {}): RunView => ({
  id: "sbx_x",
  gen,
  state,
  exitCode: state === "exited" ? 0 : null,
  oom: false,
  hasResult: false,
  startedAt: null,
  finishedAt: null,
  ...o,
});
const row = (o: Partial<SandboxState> = {}): SandboxState => ({
  kind: "session",
  state: "running",
  gen: 1,
  relaunches: 0,
  stopReason: null,
  queuedAt: new Date(0),
  deadlineAt: null,
  ...o,
});
const run = (s: SandboxState, events: SandboxEvent[]) => {
  const effects = [];
  for (const e of events) {
    const r = sandboxStep(s, e);
    s = r.state;
    effects.push(...r.effects);
  }
  return { s, effects };
};

test("codeStatus never passes missing evidence", () => {
  expect(codeStatus(result({ evidence: [ev("test")] }), ["typecheck", "test"])).toBe("checks_failed");
  expect(codeStatus(result({ evidence: [ev("test", OTHER)] }), ["test"])).toBe("checks_failed");
  expect(codeStatus(result({ evidence: [ev("test", HEAD, 1)] }), ["test"])).toBe("checks_failed");
  expect(codeStatus(result({ evidence: [ev("test"), ev("typecheck")] }), ["typecheck", "test"])).toBe("done");
  expect(codeStatus(result(), [])).toBe("unverified");
  expect(codeStatus(result({ dirty: true, evidence: [ev("test")] }), ["test"])).toBe("uncommitted");
  expect(codeStatus(result({ commits: 0 }), ["test"])).toBe("no_changes");
  expect(codeStatus({ exit: "lost", why: "missing", checkpoint: null }, [])).toBe("lost");
  expect(codeStatus(result({ exit: "timeout" }), [])).toBe("timed_out");
});

test("codeStatus judges every declared check", () => {
  expect(codeStatus(result({ evidence: [ev("test")] }), ["typecheck", "test"])).toBe("checks_failed");
});

test("lost relaunches at most three times", () => {
  let s = row();
  const gens: number[] = [];
  for (let i = 0; i < 3; i++) {
    const r = run(s, [{ kind: "observed", view: undefined }]);
    const relaunch = r.effects.find((e) => e.kind === "relaunch");
    expect(relaunch).toBeDefined();
    if (relaunch?.kind === "relaunch") gens.push(relaunch.gen);
    // The relaunched generation comes up before it is lost again.
    s = run(r.s, [{ kind: "observed", view: view(r.s.gen, "running") }]).s;
    expect(s.state).toBe("running");
  }
  expect(gens).toEqual([2, 3, 4]);
  const last = run(s, [{ kind: "observed", view: undefined, checkpoint: 7 }]);
  expect(last.s.state).toBe("exited");
  expect(last.effects).toContainEqual({ kind: "exited", result: { exit: "lost", why: "missing", checkpoint: 7 } });
});

test("a finished session whose container Docker removed is collected, not relaunched", () => {
  const done = result();
  for (const state of ["running", "launching"] as const) {
    const r = run(row({ state }), [{ kind: "observed", view: undefined, result: done }]);
    expect(r.effects.some((e) => e.kind === "relaunch" || e.kind === "ensure")).toBe(false);
    expect(r.effects).toContainEqual({ kind: "exited", result: done });
  }
});

test("oom is a failure, not a relaunch", () => {
  const r = run(row(), [{ kind: "observed", view: view(1, "exited", { oom: true, exitCode: 137 }), checkpoint: 2 }]);
  expect(r.effects.some((e) => e.kind === "relaunch")).toBe(false);
  expect(r.effects).toContainEqual({ kind: "exited", result: { exit: "harness_failed", why: "oom", checkpoint: 2 } });
});

test("an oom names the processes the runner sampled", () => {
  const top = ["4242 4242 3145728 node /workspace/repo/build.js", "17 17 90000 bun test"];
  const r = run(row(), [{ kind: "observed", view: view(1, "exited", { oom: true, exitCode: 137, topProcesses: top }), checkpoint: 2 }]);
  expect(r.effects).toContainEqual({ kind: "exited", result: { exit: "harness_failed", why: "oom", checkpoint: 2, top } });
  expect(whyText({ why: "oom", top })).toContain("4242 4242 3145728 node /workspace/repo/build.js | 17 17 90000 bun test");
  expect(whyText({ why: "oom" })).toBe("oom");
  expect(whyText({ why: "no_result" })).toBe("no_result");
});

test("a runner that survived the kill keeps its result, with the sampled processes beside its words", () => {
  const failed = result({ exit: "harness_failed", why: "the harness failed" });
  const r = run(row(), [{ kind: "observed", view: view(1, "exited", { oom: true, hasResult: true, topProcesses: ["4242 4242 3145728 node x.js"] }), result: failed }]);
  expect(r.effects).toContainEqual({ kind: "exited", result: { ...failed, why: expect.stringContaining("the harness failed; oom: the box was killed for memory") } });
});

test("a session result ends the session", () => {
  const done = result();
  const r = run(row(), [{ kind: "observed", view: view(1, "exited", { hasResult: true }), result: done }]);
  expect(r.effects).toContainEqual({ kind: "exited", result: done });
});

test("a build and a verdict-only check finish on their first exit", () => {
  const build = { exitCode: 0, tag: "img:1", log: "" };
  const b = run(row({ kind: "build" }), [{ kind: "observed", view: view(1, "exited"), result: build }]);
  expect(b.effects).toContainEqual({ kind: "exited", result: build });
  expect(b.effects.some((e) => e.kind === "relaunch")).toBe(false);
  const check = { exitCode: 0, timedOut: false, verdict: '{"ok":true}', result: null, log: "" };
  const c = run(row({ kind: "check" }), [{ kind: "observed", view: view(1, "exited"), result: check }]);
  expect(c.effects).toContainEqual({ kind: "exited", result: check });
  expect(c.effects.some((e) => e.kind === "relaunch")).toBe(false);
});

test("stop while launching never spawns afterwards", () => {
  const r = run(row({ state: "launching" }), [{ kind: "desired", run: false, why: "stopped" }, { kind: "observed", view: undefined, checkpoint: null }]);
  expect(r.effects.some((e) => e.kind === "ensure")).toBe(false);
  expect(r.effects).toContainEqual({ kind: "exited", result: { exit: "stopped", checkpoint: null } });
  expect(r.s.stopReason).toBe("stopped");
});

test("a stale generation's view counts as missing", () => {
  const r = run(row({ state: "launching", gen: 2, relaunches: 1 }), [{ kind: "observed", view: view(1, "running") }]);
  expect(r.effects).toEqual([{ kind: "ensure", gen: 2 }]);
});

test("queued too long ends with no computer", () => {
  const r = run(row({ state: "launching" }), [{ kind: "queued_expired" }]);
  expect(r.effects).toContainEqual({ kind: "exited", result: { exit: "lost", why: "no_computer", checkpoint: null } });
});

test("collected removes the containers", () => {
  const r = run(row({ state: "exited", gen: 3 }), [{ kind: "collected" }]);
  expect(r.s.state).toBe("collected");
  expect(r.effects).toEqual([{ kind: "remove", gen: 3 }]);
});

test("desiredRun follows the work item", () => {
  const now = new Date("2026-12-06T12:00:00Z");
  const live: ItemOwner = { item: "open", live: true, assigned: true, enabled: true };
  const session = { kind: "session" as const, stopReason: null, deadlineAt: new Date("2026-12-06T12:30:00Z") };
  expect(desiredRun(session, live, now)).toEqual({ run: true, why: null });
  expect(desiredRun(session, { ...live, live: false }, now)).toEqual({ run: false, why: "superseded" });
  expect(desiredRun(session, { ...live, assigned: false, live: false }, now)).toEqual({ run: false, why: "reassigned" });
  expect(desiredRun(session, { ...live, enabled: false }, now)).toEqual({ run: false, why: "disabled" });
  expect(desiredRun(session, { ...live, item: "done" }, now)).toEqual({ run: false, why: "closed" });
  expect(desiredRun(session, null, now)).toEqual({ run: false, why: "closed" });
  expect(desiredRun({ ...session, deadlineAt: new Date("2026-12-06T11:40:00Z") }, live, now)).toEqual({ run: false, why: "deadline" });
  expect(desiredRun({ ...session, deadlineAt: new Date("2026-12-06T11:50:00Z") }, live, now)).toEqual({ run: true, why: null });
  expect(desiredRun({ ...session, stopReason: "stopped" }, live, now)).toEqual({ run: false, why: "stopped" });
  // The launching attempt was retired, but a successor holds the item: `live` comes from the item, so the box keeps running.
  expect(desiredRun(session, { item: "open", live: true, assigned: true, enabled: true }, now).run).toBe(true);
  expect(desiredRun({ kind: "check", stopReason: null, deadlineAt: new Date("2026-12-06T11:59:00Z") }, null, now)).toEqual({ run: false, why: "deadline" });
});

test("the sandbox id survives a retry", () => {
  expect(sandboxIdOf("item-1", "code:a")).toBe(sandboxIdOf("item-1", "code:a"));
  expect(sandboxIdOf("item-1", "code:a")).toMatch(/^sbx_[0-9a-f]{24}$/);
  expect(sandboxIdOf("item-1", "code:b")).not.toBe(sandboxIdOf("item-1", "code:a"));
});

test("computer.yaml rejects unknown keys", () => {
  const r = ComputerYaml.safeParse({ setup: "bun install", evidence: { test: "bun test", lint: "x" } });
  expect(r.success).toBe(false);
  expect(JSON.stringify(r.error?.issues)).toContain("lint");
  const top = ComputerYaml.safeParse({ setupp: "x" });
  expect(JSON.stringify(top.error?.issues)).toContain("setupp");
  expect(declaredEvidence(ComputerYaml.parse({ evidence: { test: "bun test", app: { start: "s", url: "http://x", pages: ["/"] } } }))).toEqual(["test", "screenshots"]);
});

test("an explicit missing view on launch asks for a launch, never a relaunch", () => {
  const r = run(row({ state: "launching" }), [{ kind: "observed", view: view(1, "missing") }]);
  expect(r.effects).toEqual([{ kind: "ensure", gen: 1 }]);
  const c = run(row({ kind: "check", state: "launching" }), [{ kind: "observed", view: view(1, "missing") }]);
  expect(c.effects).toEqual([{ kind: "ensure", gen: 1 }]);
});

test("a stale generation's result is never this generation's", () => {
  const r = run(row({ state: "stopping", gen: 2, relaunches: 1 }), [{ kind: "observed", view: view(1, "exited", { hasResult: true }), result: result() }]);
  expect(r.effects).toContainEqual({ kind: "exited", result: { exit: "stopped", checkpoint: null } });
});

test("a session spec declares every check its computer.yaml has", () => {
  const spec = {
    sandbox: "sbx_x",
    repo: "o/r",
    branch: "b",
    base: HEAD,
    also: [],
    prompt: "p",
    preamble: "",
    agent: "Engineer",
    harness: "codex",
    model: "m",
    effort: "high",
    models: ["m"],
    skills: [],
    computer: { evidence: { test: "bun test", typecheck: "tsc" } },
    computerFrom: HEAD,
    declared: ["test"],
    deadlineAt: "2026-12-06T12:00:00Z",
    kernelUrl: "http://10.231.10.1:8200",
  };
  expect(SessionSpec.safeParse(spec).success).toBe(false);
  expect(SessionSpec.safeParse({ ...spec, declared: ["typecheck", "test"] }).success).toBe(true);
});
