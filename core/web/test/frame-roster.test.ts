// The frame's roster and pages on the kernel (web/src/queries.ts, Shell.tsx, Teammate.tsx): the roster is GET /api/agents, a
// 404 from GET /api/pages (before the kernel serves it) is no Features, and `?text=` on a teammate's address fills its composer.
import { afterEach, describe, expect, it } from "bun:test";
import { act } from "react";
import { QUERIES } from "../src/queries";
import { answer, key, mountApp, settle, unmountApp } from "./app-fixture";

afterEach(() => {
  unmountApp();
  localStorage.clear();
});

const agent = (key: string, name: string, hasChat: boolean) => ({ id: `id-${key}`, key, name, model: "m", reportsTo: null, state: "idle", running: 0, queued: 0, workingSince: null, maxParallel: 1, schedules: [], lastRunAt: null, lastRunStatus: null, hasChat });
const agents = { roster: [agent("chief-of-staff", "Aiden", true), agent("max", "Max", true), agent("scout", "Scout", false)], attention: { failed: [], idle: [], behind: [] } };

describe("the frame's roster", () => {
  it("reads GET /api/agents: the palette offers teammates by chat and the other agents under All agents", async () => {
    const { sent } = await mountApp("#/", (path) => (path === "/api/agents" ? answer(agents) : undefined));
    expect(sent.some((r) => r.path === "/api/agents/roster")).toBe(false);
    await key("k", { metaKey: true });
    const found = async (text: string) => {
      const box = document.querySelector<HTMLInputElement>(".palette input")!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, text);
      await act(async () => box.dispatchEvent(new Event("input", { bubbles: true })));
      return [...document.querySelectorAll("#palette-list li")].map((o) => o.textContent ?? "");
    };
    expect((await found("max")).some((t) => t.includes("Teammate") && t.includes("Max"))).toBe(true);
    expect((await found("scout")).some((t) => t.includes("Agent") && t.includes("Scout"))).toBe(true);
  });

  it("finds an earlier conversation by its title and opens its read-only route", async () => {
    await mountApp("#/", (path) => (path === "/api/agents" ? answer(agents) : path === "/api/agents/max/chats" ? answer({ current: "t-max", earlier: [{ task: { id: "t-old", identifier: "WOR-4", title: "Launch retro" }, open: false, updatedAt: "2026-12-01T00:00:00Z" }] }) : path.endsWith("/chats") ? answer({ current: "t-x", earlier: [] }) : undefined));
    await key("k", { metaKey: true });
    await settle();
    const box = document.querySelector<HTMLInputElement>(".palette input")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, "retro");
    await act(async () => box.dispatchEvent(new Event("input", { bubbles: true })));
    const row = [...document.querySelectorAll<HTMLElement>("#palette-list li")].find((o) => o.textContent?.includes("Launch retro"))!;
    expect(row).toBeDefined();
    await act(async () => row.click());
    expect(location.hash).toBe("#/agents/t/max/c/t-old");
  });

  it("a 404 from GET /api/pages is no pages, not an error", async () => {
    expect(await QUERIES.pages.fetch().catch(() => "threw")).toBe("threw"); // no fetch stub: a real failure still throws
    await mountApp("#/", (path) => (path === "/api/pages" ? answer({ code: "not_found", why: "no route" }, 404) : undefined));
    expect(await QUERIES.pages.fetch()).toEqual({ pages: [] });
  });

  it("a teammate's ?text= fills its composer and sends nothing", async () => {
    const { el, sent } = await mountApp("#/agents/t/max?text=Draft%20the%20launch%20note", (path) => {
      if (path === "/api/agents") return answer(agents);
      if (path === "/api/agents/max/chats") return answer({ current: "t-max", earlier: [] });
      if (path === "/api/tasks/t-max") return answer({ id: "t-max", identifier: "WOR-2", title: "Chat with Max", status: "open", priority: "none", labels: [], assignee: "id-max", assigneeName: "Max", description: "", bucket: null, lane: null, comments: [], files: [], parentRef: null, children: [], waiting: null, decisions: [], attempts: [], mergedInto: null });
      return undefined;
    });
    await settle();
    const box = el.querySelector<HTMLTextAreaElement>(".mate-chat textarea");
    expect(box?.value).toBe("Draft the launch note");
    expect(sent.some((r) => r.method === "POST" && r.path.includes("/chat"))).toBe(false);
  });
});
