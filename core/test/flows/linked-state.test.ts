import { expect, test } from "bun:test";
import type { ModuleHost } from "../../src/modhost/index.ts";
import { linkedStateFrom } from "../../src/runtime/index.ts";

// The kernel asks every module that provides `linked_state` what it knows of the items a task links to, with that module's first
// connection's credential, and names no vendor: it keeps only what the modules say of the links it sent.

type Call = { module: string; op: string; input: unknown; opts: unknown };
function host(modules: Record<string, { provides?: string[]; connections?: string[] }>, answer: (module: string) => unknown): { host: ModuleHost; calls: Call[] } {
  const calls: Call[] = [];
  const registry = { modules: new Map(Object.entries(modules).map(([name, m]) => [name, { name, manifest: { ...(m.provides ? { provides: m.provides } : {}), connections: Object.fromEntries((m.connections ?? []).map((c) => [c, {}])) } }])) };
  const workers = {
    invoke: async (module: string, op: string, input: unknown, _ms: number, opts: unknown) => {
      calls.push({ module, op, input, opts });
      return answer(module);
    },
  };
  return { host: { registry, workers } as unknown as ModuleHost, calls };
}
const asked = [{ task: 7, links: ["https://a.test/1", "https://b.test/2"] }];
const state = (url: string) => ({ url, state: "merged" as const, merged_at: "2026-11-21T09:00:00Z" });

test("only modules that provide linked_state are asked, as their first connection, and only a link the kernel sent comes back", async () => {
  const h = host({ code: { provides: ["linked_state"], connections: ["codehost", "other"] }, chat: { connections: ["chat"] } }, () => ({ ok: true, value: { tasks: [{ task: 7, items: [state("https://a.test/1"), state("https://elsewhere.test/9")] }] } }));
  const out = await linkedStateFrom(h.host)(asked);
  expect(h.calls).toEqual([{ module: "code", op: "linked:state", input: { tasks: asked }, opts: { bound: { connection: "codehost", account: "default" } } }]);
  expect([...out.items]).toEqual([[7, [state("https://a.test/1")]]]);
  expect(out.unavailable).toBeUndefined();
});

test("a module that fails or answers out of shape is named, never read as nothing there; the first module to state a link wins", async () => {
  const h = host({ a: { provides: ["linked_state"], connections: ["a"] }, b: { provides: ["linked_state"], connections: ["b"] }, c: { provides: ["linked_state"], connections: ["c"] } }, (m) =>
    m === "a" ? { error: "timeout", why: "timed out" } : m === "b" ? { ok: true, value: { tasks: [{ task: 7, items: [{ url: "x", state: "weird" }] }] } } : { ok: true, value: { tasks: [{ task: 7, items: [state("https://b.test/2")] }] } },
  );
  const out = await linkedStateFrom(h.host)(asked);
  expect([...out.items]).toEqual([[7, [state("https://b.test/2")]]]);
  expect(out.unavailable).toBe("a: timed out; b: an answer out of shape");
  const none = host({}, () => ({ ok: true, value: { tasks: [] } }));
  expect((await linkedStateFrom(none.host)(asked)).items.size).toBe(0);
  expect(none.calls).toEqual([]);
});
