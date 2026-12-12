import { expect, test } from "bun:test";
import type { RunView, SessionResult } from "../../launcher/protocol.ts";
import { desiredRun, sandboxIdOf, sandboxStep, whyText, type ItemOwner, type SandboxEvent, type SandboxState } from "../../src/sandbox/index.ts";

const result = (o: Partial<SessionResult> = {}): SessionResult => ({
  exit: "done",
  final: "ok",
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
  const last = run(s, [{ kind: "observed", view: undefined }]);
  expect(last.s.state).toBe("exited");
  expect(last.effects).toContainEqual({ kind: "exited", result: { exit: "lost", why: "missing" } });
});

test("a verdict-only check finishes on its first exit", () => {
  const check = { exitCode: 0, timedOut: false, verdict: '{"ok":true}', result: null, log: "" };
  const c = run(row({ kind: "check" }), [{ kind: "observed", view: view(1, "exited"), result: check }]);
  expect(c.effects).toContainEqual({ kind: "exited", result: check });
  expect(c.effects.some((e) => e.kind === "relaunch")).toBe(false);
});

test("the sandbox id survives a retry", () => {
  expect(sandboxIdOf("item-1", "code:a")).toBe(sandboxIdOf("item-1", "code:a"));
  expect(sandboxIdOf("item-1", "code:a")).toMatch(/^sbx_[0-9a-f]{24}$/);
  expect(sandboxIdOf("item-1", "code:b")).not.toBe(sandboxIdOf("item-1", "code:a"));
});

// An observation that ends the box: the result it exits with, and the effects it must never ask for.
const ends: { title: string; start?: Partial<SandboxState>; events: SandboxEvent[]; result: unknown; never?: ("relaunch" | "ensure")[]; state?: Partial<SandboxState> }[] = [
  { title: "a finished session whose container Docker removed is collected, not relaunched (running)", start: { state: "running" }, events: [{ kind: "observed", view: undefined, result: result() }], result: result(), never: ["relaunch", "ensure"] },
  { title: "a finished session whose container Docker removed is collected, not relaunched (launching)", start: { state: "launching" }, events: [{ kind: "observed", view: undefined, result: result() }], result: result(), never: ["relaunch", "ensure"] },
  { title: "oom is a failure, not a relaunch", events: [{ kind: "observed", view: view(1, "exited", { oom: true, exitCode: 137 }) }], result: { exit: "harness_failed", why: "oom" }, never: ["relaunch"] },
  {
    title: "an oom names the processes the runner sampled",
    events: [{ kind: "observed", view: view(1, "exited", { oom: true, exitCode: 137, topProcesses: ["4242 4242 3145728 node /workspace/repo/build.js", "17 17 90000 bun test"] }) }],
    result: { exit: "harness_failed", why: "oom", top: ["4242 4242 3145728 node /workspace/repo/build.js", "17 17 90000 bun test"] },
  },
  {
    title: "a runner that survived the kill keeps its result, with the sampled processes beside its words",
    events: [{ kind: "observed", view: view(1, "exited", { oom: true, hasResult: true, topProcesses: ["4242 4242 3145728 node x.js"] }), result: result({ exit: "harness_failed", why: "the harness failed" }) }],
    result: { ...result({ exit: "harness_failed", why: "the harness failed" }), why: expect.stringContaining("the harness failed; oom: the box was killed for memory") },
  },
  { title: "a session result ends the session", events: [{ kind: "observed", view: view(1, "exited", { hasResult: true }), result: result() }], result: result() },
  { title: "stop while launching never spawns afterwards", start: { state: "launching" }, events: [{ kind: "desired", run: false, why: "stopped" }, { kind: "observed", view: undefined }], result: { exit: "stopped" }, never: ["ensure"], state: { stopReason: "stopped" } },
  { title: "queued too long ends with no computer", start: { state: "launching" }, events: [{ kind: "queued_expired" }], result: { exit: "lost", why: "no_computer" } },
  { title: "a stale generation's result is never this generation's", start: { state: "stopping", gen: 2, relaunches: 1 }, events: [{ kind: "observed", view: view(1, "exited", { hasResult: true }), result: result() }], result: { exit: "stopped" } },
];
for (const e of ends) {
  test(e.title, () => {
    const r = run(row(e.start), e.events);
    expect(r.effects as unknown[]).toContainEqual({ kind: "exited", result: e.result });
    for (const kind of e.never ?? []) expect(r.effects.some((x) => x.kind === kind)).toBe(false);
    if (e.state) expect(r.s).toMatchObject(e.state);
  });
}

test("whyText names the sampled processes beside the reason", () => {
  expect(whyText({ why: "oom", top: ["4242 4242 3145728 node /workspace/repo/build.js", "17 17 90000 bun test"] })).toContain("4242 4242 3145728 node /workspace/repo/build.js | 17 17 90000 bun test");
  expect(whyText({ why: "oom" })).toBe("oom");
  expect(whyText({ why: "no_result" })).toBe("no_result");
});

// An observation that keeps the box: exactly the effects it asks for.
const keeps: { title: string; start: Partial<SandboxState>; events: SandboxEvent[]; effects: unknown[]; state?: SandboxState["state"] }[] = [
  { title: "a stale generation's view counts as missing", start: { state: "launching", gen: 2, relaunches: 1 }, events: [{ kind: "observed", view: view(1, "running") }], effects: [{ kind: "ensure", gen: 2 }] },
  { title: "an explicit missing view on launch asks for a launch, never a relaunch (session)", start: { state: "launching" }, events: [{ kind: "observed", view: view(1, "missing") }], effects: [{ kind: "ensure", gen: 1 }] },
  { title: "an explicit missing view on launch asks for a launch, never a relaunch (check)", start: { kind: "check", state: "launching" }, events: [{ kind: "observed", view: view(1, "missing") }], effects: [{ kind: "ensure", gen: 1 }] },
  { title: "collected removes the containers", start: { state: "exited", gen: 3 }, events: [{ kind: "collected" }], effects: [{ kind: "remove", gen: 3 }], state: "collected" },
];
for (const k of keeps) {
  test(k.title, () => {
    const r = run(row(k.start), k.events);
    expect(r.effects as unknown[]).toEqual(k.effects);
    if (k.state) expect(r.s.state).toBe(k.state);
  });
}

// desiredRun follows the work item, at 12:00 on a session whose deadline is 12:30 unless the row says otherwise.
const NOW = new Date("2026-12-06T12:00:00Z");
const LIVE: ItemOwner = { item: "open", live: true, assigned: true, enabled: true };
const SESSION = { kind: "session" as const, stopReason: null, deadlineAt: new Date("2026-12-06T12:30:00Z") };
const desired: [string, Parameters<typeof desiredRun>[0], ItemOwner | null, ReturnType<typeof desiredRun>][] = [
  // `live` comes from the item: a successor that holds it keeps the box running after the launching attempt was retired.
  ["live", SESSION, LIVE, { run: true, why: null }],
  ["superseded", SESSION, { ...LIVE, live: false }, { run: false, why: "superseded" }],
  ["reassigned", SESSION, { ...LIVE, assigned: false, live: false }, { run: false, why: "reassigned" }],
  ["disabled", SESSION, { ...LIVE, enabled: false }, { run: false, why: "disabled" }],
  ["item done", SESSION, { ...LIVE, item: "done" }, { run: false, why: "closed" }],
  ["no item", SESSION, null, { run: false, why: "closed" }],
  ["deadline passed", { ...SESSION, deadlineAt: new Date("2026-12-06T11:40:00Z") }, LIVE, { run: false, why: "deadline" }],
  ["within the deadline's grace", { ...SESSION, deadlineAt: new Date("2026-12-06T11:50:00Z") }, LIVE, { run: true, why: null }],
  ["stopped", { ...SESSION, stopReason: "stopped" }, LIVE, { run: false, why: "stopped" }],
  ["a check past its deadline", { kind: "check", stopReason: null, deadlineAt: new Date("2026-12-06T11:59:00Z") }, null, { run: false, why: "deadline" }],
];
for (const [name, sandbox, owner, want] of desired) {
  test(`desiredRun follows the work item: ${name}`, () => expect(desiredRun(sandbox, owner, NOW)).toEqual(want));
}
