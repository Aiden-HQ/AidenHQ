// Agents › Decisions (web/src/Decisions.tsx): a write the AI reviewer passed stays visible, an escalated one waits on the owner
// (not in "Being reviewed"), and the list asks the kernel for as many writes as it serves.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DecisionsView, groupsIn, groupTries } from "../src/Decisions";
import type { DecisionRow } from "../src/kernel-ops";
import { stubGlobal, unstubAllGlobals } from "./stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeEventSource {
  static readonly CLOSED = 2;
  readyState = 0;
  onerror: (() => void) | null = null;
  addEventListener() {}
  close() {}
}
const base: DecisionRow = { id: "11111111-1111-4111-8111-111111111111", decision: null, task: null, agent: { key: "aiden", name: "Aiden" }, connection: "gmail", tool: "send", state: "delivered", decidedBy: "code", via: null, reason: null, outcome: "Delivered", createdAt: "2026-12-07T08:00:00Z" };
const row = (id: string, over: Partial<DecisionRow>): DecisionRow => ({ ...base, id: `${id.repeat(8)}-1111-4111-8111-111111111111`, ...over });
const decision = (state: "pending" | "approved") => ({ id: "22222222-2222-4222-8222-222222222222", state, digest: "d", expiresAt: "2026-12-08T08:00:00Z", stale: false });

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  unstubAllGlobals();
});

async function mount(rows: DecisionRow[]) {
  const paths: string[] = [];
  stubGlobal("EventSource", FakeEventSource);
  stubGlobal("fetch", vi.fn(async (path: string) => {
    paths.push(path);
    return { ok: true, status: 200, text: async () => JSON.stringify({ rows }) };
  }));
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(createElement(DecisionsView, { onSignIn: () => {} })));
  await act(async () => void (await new Promise((r) => setTimeout(r, 25))));
  return { el, paths };
}

describe("Decisions", () => {
  it("keeps a write the AI reviewer passed visible and hides only code's quick actions", async () => {
    const { el, paths } = await mount([row("a", { decidedBy: "reviewer" }), row("b", { decidedBy: "code" })]);
    expect(paths[0]).toContain("limit=200");
    expect(el.querySelectorAll(".history li")).toHaveLength(1);
    expect(el.textContent).toContain("decided by reviewer");
    expect(el.textContent).toContain("Show 1 quick action");
  });

  it("an escalated write waits on the owner: not under Being reviewed, and the page does not open there", async () => {
    const { el } = await mount([row("c", { state: "awaiting_decision", decision: decision("pending"), decidedBy: null })]);
    const tabs = [...el.querySelectorAll<HTMLButtonElement>("[role=tab]")];
    expect(tabs.find((t) => t.getAttribute("aria-selected") === "true")?.textContent).toContain("All");
    expect(tabs.find((t) => t.textContent?.startsWith("Being reviewed"))?.textContent).toContain("0");
    expect(el.textContent).toContain("Waiting for you");
  });
});

describe("try groups and filters", () => {
  it("a retry that delivered is not listed as failed: the group is filtered by its newest try", () => {
    const d = { ...decision("approved"), id: "33333333-3333-4333-8333-333333333333" };
    const groups = groupTries([row("a", { decision: d, state: "delivered" }), row("b", { decision: d, state: "failed" })]);
    expect(groupsIn(groups, "failed")).toHaveLength(0);
    expect(groupsIn(groups, "all")).toHaveLength(1);
  });
});
