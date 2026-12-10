import { expect, test } from "bun:test";
import { claudeFacts } from "../../image/runner/harness-claude.ts";
import { codexFacts } from "../../image/runner/harness-codex.ts";
import { runHarness, type Harness } from "../../image/runner/harness.ts";
import { AgentSessionSpec } from "../../launcher/protocol.ts";
import { KERNEL_ANSWER, patchedSpec, stallJudge, type Step } from "../../src/sandbox/index.ts";

// One liveness contract for both harnesses: the same episodes, in each harness's own events, give the judge the same verdict.
const start = Date.UTC(2026, 11, 10, 9, 0, 0);
const at = (min: number) => new Date(start + min * 60_000).toISOString();
const min = (m: number) => start + m * 60_000;

type CodexEvent = Parameters<ReturnType<typeof codexFacts>["read"]>[0];
type ClaudeEvent = Parameters<ReturnType<typeof claudeFacts>["read"]>[0];
type Episode = { min: number; codex: CodexEvent[]; claude: ClaudeEvent[] };
// Each harness's events, at their minute, as its adapter turns them into the progress file's facts.
function facts(episodes: Episode[], harness: "codex" | "claude"): Step[] {
  let clock = 0;
  const codex = codexFacts(() => clock);
  const claude = claudeFacts();
  return episodes.flatMap((e) => {
    clock = min(e.min);
    const read = harness === "codex" ? e.codex.flatMap((m) => codex.read(m)) : e.claude.flatMap((m) => claude.read(m));
    return read.map(({ line, ...f }) => ({ ...f, at: at(e.min), text: line }));
  });
}

const mcp = (n: number, status: "completed" | "failed"): Episode => ({
  min: n,
  codex: [
    { method: "item/started", params: { item: { id: `m${n}`, type: "mcpToolCall", server: "aidenhq", tool: "core__task_get", arguments: { query: `${n}` }, status: "inProgress" } } },
    { method: "item/completed", params: { item: { id: `m${n}`, type: "mcpToolCall", server: "aidenhq", tool: "core__task_get", arguments: { query: `${n}` }, status } } },
  ],
  claude: [
    { type: "assistant", message: { content: [{ type: "tool_use", id: `m${n}`, name: "mcp__aidenhq__core__task_get", input: { query: `${n}` } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: `m${n}`, ...(status === "failed" ? { is_error: true } : {}) }] } },
  ],
});
const runs = (n: number, command: string): Episode => ({
  min: n,
  codex: [{ method: "item/started", params: { item: { id: `c-${command}`, type: "commandExecution", command, status: "inProgress" } } }],
  claude: [{ type: "assistant", message: { content: [{ type: "tool_use", id: `c-${command}`, name: "Bash", input: { command } }] } }],
});
const ends = (n: number, command: string): Episode => ({
  min: n,
  codex: [{ method: "item/completed", params: { item: { id: `c-${command}`, type: "commandExecution", command, status: "completed" } } }],
  claude: [{ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `c-${command}` }] } }],
});

for (const harness of ["codex", "claude"] as const) {
  test(`${harness}: MCP-only work is progress; calls that only fail are not, and the window stops the box`, () => {
    // A call every 5 minutes for an hour: never judged.
    const working = stallJudge({ start: min(0) });
    working.add(facts(Array.from({ length: 12 }, (_, i) => mcp(5 * i + 1, "completed")), harness));
    expect(working.check(min(60))).toBeUndefined();
    // One success, then only failing calls (each opened and shut): judged at the window from the success.
    const failing = stallJudge({ start: min(0) });
    failing.add(facts([mcp(1, "completed"), mcp(10, "failed"), mcp(20, "failed"), mcp(30, "failed")], harness));
    expect(failing.check(min(36))).toBeUndefined();
    expect(failing.check(min(37))).toBe("no progress for 35 min; last activity: aidenhq · core__task_get: 1");
  });

  test(`${harness}: a call that only started is no progress: a silent hung sleep is stopped at the window, and a command that ends counts`, () => {
    // A `sleep` that never returns, started a minute in: stopped 35 minutes after the last finished work.
    const hung = stallJudge({ start: min(0) });
    hung.add(facts([mcp(1, "completed"), runs(2, "sleep 3600")], harness));
    expect(hung.check(min(36))).toBeUndefined();
    expect(hung.check(min(37))).toBe("no progress for 35 min; last activity: aidenhq · core__task_get: 1");
    // A command that ends within the window is progress from its end.
    const build = stallJudge({ start: min(0) });
    build.add(facts([mcp(1, "completed"), runs(2, "bun run build"), ends(30, "bun run build")], harness));
    expect(build.check(min(65))).toBeUndefined();
    expect(build.check(min(66))).toBe("no progress for 35 min; last activity: Running bun run build");
  });
}

const read = (n: number, command: string, output: string): Episode => ({
  min: n,
  codex: [
    { method: "item/started", params: { item: { id: `r${n}`, type: "commandExecution", command, status: "inProgress" } } },
    { method: "item/completed", params: { item: { id: `r${n}`, type: "commandExecution", command, status: "completed", exitCode: 0, aggregatedOutput: output } } },
  ],
  claude: [
    { type: "assistant", message: { content: [{ type: "tool_use", id: `r${n}`, name: "Bash", input: { command } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: `r${n}`, content: output }] } },
  ],
});

for (const harness of ["codex", "claude"] as const) {
  test(`${harness}: the same shell read with the same result counts once; a read whose result changed is progress`, () => {
    // `git status` every 5 minutes, always the same answer: progress once, then the window runs out.
    const loop = stallJudge({ start: min(0) });
    loop.add(facts(Array.from({ length: 12 }, (_, i) => read(5 * i + 1, "git status", "nothing to commit")), harness));
    expect(loop.check(min(37))).toBe("no progress for 35 min; last activity: Running git status");
    // CI polled until it finishes: each answer is new, so each is progress.
    const ci = stallJudge({ start: min(0) });
    ci.add(facts(Array.from({ length: 12 }, (_, i) => read(5 * i + 1, "gh pr checks 7", `pending ${i}`)), harness));
    expect(ci.check(min(60))).toBeUndefined();
  });
}

test("codex: output from a running command is a sign of life, the words staying its last finished step", () => {
  const j = stallJudge({ start: min(0) });
  const output = (n: number): Episode => ({ min: n, codex: [{ method: "item/commandExecution/outputDelta", params: { itemId: "c-bun test", delta: "." } }], claude: [] });
  j.add(facts([mcp(1, "completed"), runs(2, "bun test"), ...Array.from({ length: 10 }, (_, i) => output(5 * i + 5)), ends(51, "bun test")], "codex"));
  expect(j.check(min(80))).toBeUndefined();
});

test("codex: a quick command's output is no sign of life, so a repeated read with output still counts once", () => {
  const j = stallJudge({ start: min(0) });
  const quick = (n: number): Episode => ({
    min: n,
    codex: [
      { method: "item/started", params: { item: { id: `q${n}`, type: "commandExecution", command: "git status", status: "inProgress" } } },
      { method: "item/commandExecution/outputDelta", params: { itemId: `q${n}`, delta: "nothing to commit" } },
      { method: "item/completed", params: { item: { id: `q${n}`, type: "commandExecution", command: "git status", status: "completed", exitCode: 0, aggregatedOutput: "nothing to commit" } } },
    ],
    claude: [],
  });
  j.add(facts(Array.from({ length: 12 }, (_, i) => quick(5 * i + 1)), "codex"));
  expect(j.check(min(37))).toBe("no progress for 35 min; last activity: Running git status");
});

test("a kernel restart rebuilds the same verdict: a judge fed the generation's file from its first byte judges as the first did", () => {
  const lines = facts([mcp(1, "completed"), mcp(20, "completed"), runs(21, "ls"), ends(22, "ls")], "codex");
  const first = stallJudge({ start: min(0) });
  for (const l of lines) first.add([l]);
  const restarted = stallJudge({ start: min(0) });
  restarted.add(lines);
  for (const t of [30, 56, 58]) expect(restarted.check(min(t))).toBe(first.check(min(t)));
  expect(restarted.check(min(58))).toContain("no progress for 35 min; last activity: Running ls");
  // Judged from the generation's start: a box first seen late with nothing done is stopped at once, whenever that is.
  expect(stallJudge({ start: min(0) }).check(min(36))).toBe("no progress for 35 min; last activity: none");
});

test("a spec patch the row's reader would refuse is rejected before it is written; a good one keeps everything else on the row", () => {
  const row = {
    sandbox: "a1", mode: "agent", fresh: true, web: false, repos: [], notes: [], agent: "Aiden", harness: "codex", model: "m", effort: "high", models: ["m"], skills: [],
    deadlineAt: new Date(start).toISOString(), kernelUrl: "http://10.231.10.1:8200", toolSet: "b".repeat(64),
    // A row from before the texts moved apart still carries them inline: a patch keeps them.
    handbook: "# Handbook", prompt: "go",
  };
  const catalog = { hash: "a".repeat(64), count: 3 };
  expect(patchedSpec(row, { toolCatalog: catalog, toolCatalogGen: 2 })).toEqual({ ...row, toolCatalog: catalog, toolCatalogGen: 2 });
  // An unknown key (the reader would strip it, and launch would refuse it) and a field of the wrong type are refused.
  expect(() => patchedSpec(row, JSON.parse('{"toolCatalogGenn": 2}'))).toThrow();
  expect(() => patchedSpec(row, JSON.parse('{"toolCatalogGen": "two"}'))).toThrow();
  // A field of the other mode's spec is refused: a coding session's `resumeFrom` never lands on an agent run's row.
  expect(() => patchedSpec(row, { resumeFrom: { sandbox: "a1", checkpoint: 1 } })).toThrow();
  // A patch onto a row the reader already refuses is refused too: nothing broken is written over.
  expect(() => patchedSpec({ ...row, models: [] }, { replaced: true })).toThrow();
});

test("a turn cut by a kernel restart resumes only once the kernel itself answers, not a proxy standing in for it", async () => {
  let asked = 0;
  const kernel = Bun.serve({
    port: 0,
    // A proxy's 502 while the kernel is down, then the kernel's own "not yet" (503), then its answer.
    fetch: () => (++asked === 1 ? new Response(null, { status: 502 }) : asked === 2 ? new Response("not yet", { status: 503, headers: { [KERNEL_ANSWER]: "1" } }) : new Response("{}", { headers: { [KERNEL_ANSWER]: "1" } })),
  });
  try {
    const runs: (string | null)[] = [];
    const harness: Harness = {
      name: "codex",
      async run(_spec, o) {
        runs.push(o.resume);
        return runs.length === 1 ? { exit: "failed", final: "stream disconnected before completion", session: "s1" } : { exit: "done", final: "done", session: "s1" };
      },
    };
    const spec = AgentSessionSpec.parse({
      sandbox: "a1", mode: "agent", prompt: "go", handbook: "# H", fresh: true, web: false, repos: [], agent: "Aiden", harness: "codex",
      model: "m", effort: "high", models: ["m"], skills: [], deadlineAt: new Date(Date.now() + 60_000).toISOString(), kernelUrl: `http://127.0.0.1:${kernel.port}`,
    });
    const said: string[] = [];
    const r = await runHarness(harness, spec, { workdir: "/tmp", stateDir: "/tmp", resume: null, prompt: "go", deadline: new Date(Date.now() + 30_000), token: "t", abort: new AbortController().signal, progress: (l) => said.push(l), log() {} });
    expect(r.exit).toBe("done");
    // Neither the proxy's 502 nor the kernel's 503 is the kernel back: it asked until it was, then resumed the thread once.
    expect(asked).toBe(3);
    expect(runs).toEqual([null, "s1"]);
  } finally {
    void kernel.stop(true);
  }
}, 30_000);
