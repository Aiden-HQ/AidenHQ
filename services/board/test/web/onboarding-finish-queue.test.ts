// Onboarding's finish (web/src/Welcome.tsx) checks the queue saves, then files the finish: a queue change made after that
// check would land after the welcome task read it. Once finishing starts the queue controls are locked and save() refuses.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Onboarding } from "../../web/src/Welcome";
import type { HireRow, TeammateQueue } from "../../web/src/types";
import { stubGlobal, unstubAllGlobals } from "../stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const row = (key: string, name: string): HireRow => ({
  key, name, job: "Researcher", sample: "", description: "", department: "Research", module: "researcher", id: `m-${key}`,
  ref: `m-${key}:${key}`, marketplace: "core", browse: false, onTeam: false, face: null as never, requires: [], connections: [],
});

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  sessionStorage.clear();
  unstubAllGlobals();
  vi.restoreAllMocks();
});

const answer = (body: unknown, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
const settle = async () => {
  for (let i = 0; i < 6; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
};

describe("onboarding's finish", () => {
  it("locks the queue while finishing and files the finish only after every save it saw", async () => {
    const sent: { path: string; method: string; body: unknown }[] = [];
    let releaseSave: () => void = () => {};
    const held = new Promise<void>((r) => (releaseSave = r));
    const queue: TeammateQueue = { first: "m-rhea:rhea", next: [], later: [] };
    stubGlobal("fetch", vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(init.body) : undefined;
      sent.push({ path, method, body });
      if (path === "/api/teammates") return answer({ rows: [row("rhea", "Rhea"), row("theo", "Theo")], first: null, builder: null });
      if (path === "/api/teammates/queue") return method === "PUT" ? (await held, answer({ ...queue, ...body })) : answer(queue);
      if (path === "/api/settings") return answer({ settings: [] });
      if (path === "/api/welcome") return answer({ finished: false, modelReady: true });
      if (path === "/api/welcome/finish") return answer({ ok: true });
      return answer({ error: `no route ${path}` }, 404);
    }));
    // Past "Ask Aiden", so the first screen (with its queue) shows.
    sessionStorage.setItem("aidenhq.welcome.asked", "done");
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(createElement(Onboarding, { session: null, onSignIn: () => {} })));
    await settle();

    // The suggestion saves once when the page loads; that save is still in flight.
    expect(sent.filter((s) => s.path === "/api/teammates/queue" && s.method === "PUT").length).toBe(1);
    const finish = [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Finish setup later")!;
    await act(async () => finish.click());
    await settle();

    // The queue controls are locked, and a click writes nothing.
    const queueButtons = [...el.querySelectorAll<HTMLButtonElement>(".wl-mate-actions button")];
    expect(queueButtons.length).toBeGreaterThan(0);
    expect(queueButtons.every((b) => b.disabled)).toBe(true);
    await act(async () => queueButtons[0]!.click());
    await settle();
    expect(sent.filter((s) => s.path === "/api/teammates/queue" && s.method === "PUT").length).toBe(1);
    // The finish hasn't been filed past the save it was waiting on.
    expect(sent.some((s) => s.path === "/api/welcome/finish")).toBe(false);

    // The save lands: finish follows it.
    await act(async () => releaseSave());
    await settle();
    expect(sent.filter((s) => s.path === "/api/teammates/queue" && s.method === "PUT").length).toBe(1);
    expect(sent.find((s) => s.path === "/api/welcome/finish")?.method).toBe("POST");
  });
});
