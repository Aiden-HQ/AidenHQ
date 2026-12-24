import { expect, test } from "bun:test";
import { runHarness, type Harness } from "../../image/runner/harness.ts";
import { AgentSessionSpec } from "../../launcher/protocol.ts";
import { patchedSpec } from "../../src/sandbox/index.ts";

const start = Date.UTC(2026, 11, 10, 9, 0, 0);
const specAt = (kernelUrl: string) =>
  AgentSessionSpec.parse({
    sandbox: "a1", mode: "agent", prompt: "go", handbook: "# H", fresh: true, web: false, repos: [], agent: "Aiden", harness: "codex",
    model: "m", effort: "high", models: ["m"], skills: [], deadlineAt: new Date(Date.now() + 60_000).toISOString(), kernelUrl,
  });
const runOpts = (progress: (l: string) => void = () => {}) =>
  ({ workdir: "/tmp", stateDir: "/tmp", resume: null, prompt: "go", deadline: new Date(Date.now() + 30_000), token: "t", abort: new AbortController().signal, progress, log() {} });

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
  // A patch onto a row the reader already refuses is refused too: nothing broken is written over.
  expect(() => patchedSpec({ ...row, models: [] }, { replaced: true })).toThrow();
});

test("a turn cut by a kernel restart resumes only once the kernel itself answers, not a proxy standing in for it", async () => {
  let asked = 0;
  const kernel = Bun.serve({
    port: 0,
    // A proxy's 502 while the kernel is down, then the kernel's own "not yet" (503), then its answer.
    fetch: () => (++asked === 1 ? new Response(null, { status: 502 }) : asked === 2 ? new Response("not yet", { status: 503, headers: { "x-aidenhq-kernel": "1" } }) : new Response("{}", { headers: { "x-aidenhq-kernel": "1" } })),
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

test("a failed pre-sampling compaction is not retried on the same thread even when its failure reads like a connection error", async () => {
  let asked = 0;
  const kernel = Bun.serve({ port: 0, fetch: () => (asked++, new Response("{}", { headers: { "x-aidenhq-kernel": "1" } })) });
  try {
    const runs: (string | null)[] = [];
    const harness: Harness = {
      name: "codex",
      async run(_spec, o) {
        runs.push(o.resume);
        o.stderr?.("ERROR codex_core::session::turn: Failed to run pre-sampling compact\n");
        return { exit: "failed", final: "error sending request for url", session: "s1" };
      },
    };
    const r = await runHarness(harness, specAt(`http://127.0.0.1:${kernel.port}`), runOpts());
    expect(runs).toEqual([null]);
    expect(asked).toBe(0);
    expect(r.preSamplingCompact).toBe("ERROR codex_core::session::turn: Failed to run pre-sampling compact");
  } finally {
    void kernel.stop(true);
  }
});

test("a connection failure before turn/start retries with the original prompt on the same thread", async () => {
  let asked = 0;
  const kernel = Bun.serve({
    port: 0,
    fetch: (req) => {
      if (new URL(req.url).pathname === "/api/v1/models") asked++;
      return new Response("{}", { headers: { "x-aidenhq-kernel": "1" } });
    },
  });
  try {
    const seen: { resume: string | null; prompt: string }[] = [];
    const harness: Harness = {
      name: "codex",
      async run(_spec, o) {
        seen.push({ resume: o.resume, prompt: o.prompt });
        return seen.length === 1
          ? { exit: "failed", final: "error sending request for url: connection refused", session: o.resume, preTurn: true }
          : { exit: "done", final: "done", session: o.resume ?? "fresh" };
      },
    };
    // A fresh thread has no session yet, but a pre-turn failure can still retry the original prompt.
    const fresh = await runHarness(harness, specAt(`http://127.0.0.1:${kernel.port}`), runOpts());
    expect(fresh.exit).toBe("done");
    expect(seen).toEqual([{ resume: null, prompt: "go" }, { resume: null, prompt: "go" }]);
    // A resumed thread keeps its thread and its prompt: no continue prompt for a turn that never started.
    seen.length = 0;
    const resumed = await runHarness(harness, specAt(`http://127.0.0.1:${kernel.port}`), { ...runOpts(), resume: "s1", prompt: "the item" });
    expect(resumed.exit).toBe("done");
    expect(seen).toEqual([{ resume: "s1", prompt: "the item" }, { resume: "s1", prompt: "the item" }]);
    expect(asked).toBe(2);
  } finally {
    void kernel.stop(true);
  }
});

test("an MCP startup timeout is retried as a connection failure", async () => {
  const kernel = Bun.serve({ port: 0, fetch: () => new Response("{}", { headers: { "x-aidenhq-kernel": "1" } }) });
  try {
    let runs = 0;
    const harness: Harness = {
      name: "codex",
      async run(_spec, o) {
        runs++;
        return runs === 1
          ? { exit: "failed", final: "MCP client for `aidenhq` timed out after 20 seconds", session: o.resume, preTurn: true }
          : { exit: "done", final: "done", session: "s1" };
      },
    };
    const r = await runHarness(harness, specAt(`http://127.0.0.1:${kernel.port}`), runOpts());
    expect(r.exit).toBe("done");
    expect(runs).toBe(2);
  } finally {
    void kernel.stop(true);
  }
});

test("a pre-turn MCP failure waits for the tools endpoint before retrying", async () => {
  const events: string[] = [];
  let mcp = 0;
  const kernel = Bun.serve({
    port: 0,
    fetch: (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/api/v1/models") {
        events.push("models");
        return new Response("{}", { headers: { "x-aidenhq-kernel": "1" } });
      }
      if (path === "/mcp") {
        mcp++;
        events.push(`mcp:${mcp === 1 ? 503 : 200}`);
        return new Response(mcp === 1 ? "retry" : "{}", { status: mcp === 1 ? 503 : 200 });
      }
      return new Response("no", { status: 404 });
    },
  });
  try {
    let runs = 0;
    const harness: Harness = {
      name: "codex",
      async run() {
        events.push(`run:${++runs}`);
        return runs === 1
          ? { exit: "failed", final: "the aidenhq MCP server failed: connection refused", session: null, preTurn: true }
          : { exit: "done", final: "done", session: "s1" };
      },
    };
    const r = await runHarness(harness, specAt(`http://127.0.0.1:${kernel.port}`), runOpts());
    expect(r.exit).toBe("done");
    expect(events).toEqual(["run:1", "models", "mcp:503", "mcp:200", "run:2"]);
  } finally {
    void kernel.stop(true);
  }
});

test("a pre-turn retry stops cleanly when the tools endpoint refuses it", async () => {
  const kernel = Bun.serve({
    port: 0,
    fetch: (req) => new URL(req.url).pathname === "/mcp"
      ? new Response("no", { status: 403 })
      : new Response("{}", { headers: { "x-aidenhq-kernel": "1" } }),
  });
  try {
    let runs = 0;
    const harness: Harness = {
      name: "codex",
      async run() {
        runs++;
        return { exit: "failed", final: "the aidenhq MCP server failed: connection refused", session: null, preTurn: true };
      },
    };
    const r = await runHarness(harness, specAt(`http://127.0.0.1:${kernel.port}`), runOpts());
    expect(r).toMatchObject({ exit: "failed", final: "the aidenhq MCP server failed: connection refused" });
    expect(runs).toBe(1);
  } finally {
    void kernel.stop(true);
  }
});

test("a pre-turn failure after a started turn's connection retry keeps the continuation", async () => {
  const kernel = Bun.serve({ port: 0, fetch: () => new Response("{}", { headers: { "x-aidenhq-kernel": "1" } }) });
  try {
    const seen: { resume: string | null; prompt: string }[] = [];
    const harness: Harness = {
      name: "codex",
      async run(_spec, o) {
        seen.push({ resume: o.resume, prompt: o.prompt });
        if (seen.length === 1) return { exit: "failed", final: "error sending request for url: connection refused", session: "s1" };
        if (seen.length === 2) return { exit: "failed", final: "error sending request for url: connection refused", session: o.resume, preTurn: true };
        return { exit: "done", final: "done", session: o.resume };
      },
    };
    const r = await runHarness(harness, specAt(`http://127.0.0.1:${kernel.port}`), runOpts());
    expect(r.exit).toBe("done");
    expect(seen[0]).toEqual({ resume: null, prompt: "go" });
    expect(seen[1]?.resume).toBe("s1");
    expect(seen[1]?.prompt).not.toBe("go");
    expect(seen[2]).toEqual(seen[1]);
  } finally {
    void kernel.stop(true);
  }
});

test("a compaction failure on a connection retry stops further resumes and reports that attempt's diagnostic", async () => {
  let asked = 0;
  const kernel = Bun.serve({ port: 0, fetch: () => (asked++, new Response("{}", { headers: { "x-aidenhq-kernel": "1" } })) });
  try {
    const runs: (string | null)[] = [];
    const harness: Harness = {
      name: "codex",
      async run(_spec, o) {
        runs.push(o.resume);
        if (runs.length === 2) o.stderr?.("ERROR codex_core::session::turn: Failed to run pre-sampling compact\n");
        return { exit: "failed", final: "error sending request for url", session: "s1" };
      },
    };
    const r = await runHarness(harness, specAt(`http://127.0.0.1:${kernel.port}`), runOpts());
    expect(runs).toEqual([null, "s1"]);
    expect(asked).toBe(1);
    expect(r.preSamplingCompact).toContain("Failed to run pre-sampling compact");
  } finally {
    void kernel.stop(true);
  }
});
