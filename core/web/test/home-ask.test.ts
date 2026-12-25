// Home's chat box (web/src/HomeChat.tsx) and the one open chat it shares with Ask Aiden (AskAiden.tsx): a send grows the box
// into a new chat, later sends continue it, ⌘J on Home goes to the box, and elsewhere the panel shows the same chat.
import { afterEach, describe, expect, it } from "bun:test";
import { act } from "react";
import { resetAskForTest } from "../src/AskAiden";
import { answer, key, mountApp, settle } from "./app-fixture";
import { stubGlobal } from "./stubs";
import { typeInto } from "./render";

afterEach(resetAskForTest);

const mate = (k: string, name: string) => ({ id: `id-${k}`, key: k, name, model: "m", reportsTo: null, internal: false, state: "idle", running: 0, queued: 0, workingSince: null, maxParallel: 1, schedules: [], lastRunAt: null, lastRunStatus: null, hasChat: true, module: null, own: true, title: "", description: "", now: [], lastTask: null, teammate: { job: "Helper", sample: "", staff: [], face: null }, revs: { enabled: 1, max_parallel: 1, models: 1 } });
const agents = { roster: [mate("chief-of-staff", "Aiden"), mate("max", "Max")], attention: { failed: [], idle: [], behind: [] } };
const thread = (id: string, words: string[]) => ({
  id, identifier: "WOR-1", title: words[0] ?? "A chat", status: "open", labels: [], comments: words.map((body, i) => ({ id: `${id}-${i}`, body, kind: "comment", author: { kind: "me", name: "You" }, untrusted: false, corrected: false, createdAt: "2026-12-06T08:00:00Z" })),
  files: [], children: [], parentRef: null, waiting: null, decisions: [], attempts: [], mergedInto: null, modelPaused: null, chat: { agent: { key: "chief-of-staff", name: "Aiden" }, standing: false },
});

/** The kernel as these tests need it: each started chat gets the next id, and its thread holds what was said in it. */
function kernel(o: { refuse?: () => boolean } = {}) {
  const said = new Map<string, string[]>();
  return (path: string, method: string, body: unknown) => {
    if (path === "/api/agents") return answer(agents);
    if (/^\/api\/agents\/[^/]+\/chats$/.test(path)) return answer({ rows: [], more: false });
    if (path === "/api/chats" && method === "POST") {
      if (o.refuse?.()) return answer({ code: "boom", why: "down" }, 500);
      const id = `t-${said.size + 1}`;
      said.set(id, [(body as { text: string }).text]);
      return answer({ identifier: "WOR-1", task: id, comment: "c1" });
    }
    const [, id, comments] = /^\/api\/tasks\/([^/]+)(\/comments)?$/.exec(path) ?? [];
    if (!id || !said.has(id)) return undefined;
    if (comments && method === "POST") return (said.get(id)!.push((body as { body: string }).body), answer({ task: id, comment: "c2" }));
    return answer(thread(id, said.get(id)!));
  };
}

const box = (el: Element) => el.querySelector(".home-chat")!;
const field = (el: Element) => box(el).querySelector<HTMLTextAreaElement>("textarea")!;
const say = async (at: HTMLTextAreaElement, words: string) => {
  await typeInto(at, words);
  await act(async () => void at.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  await settle();
};
const press = async (el: Element, name: string) => {
  const b = [...box(el).querySelectorAll<HTMLElement>("button, a")].find((x) => x.getAttribute("aria-label") === name || x.textContent === name)!;
  await act(async () => b.click());
  await settle();
};
const to = async (hash: string) => {
  await act(async () => void (location.hash = hash));
  await settle();
};
const started = (sent: { path: string; method: string; body: unknown }[]) => sent.filter((s) => s.path === "/api/chats" && s.method === "POST").map((s) => s.body as { agent: string; text: string });

describe("Home's chat box", () => {
  it("rests as a composer that leaves focus alone; a send grows it into a new chat and the next one continues it", async () => {
    const { el, sent } = await mountApp("#/", kernel());
    expect(box(el).classList.contains("open")).toBe(false);
    expect(box(el).textContent).toContain("Recent chats");
    expect(box(el).contains(document.activeElement)).toBe(false);
    await say(field(el), "Plan my week");
    expect(box(el).classList.contains("open")).toBe(true);
    expect(started(sent)).toMatchObject([{ agent: "chief-of-staff", text: "Plan my week" }]);
    expect(box(el).querySelector("h2")?.textContent).toBe("Plan my week");
    expect(box(el).querySelector('[aria-label="Open full page"]')?.getAttribute("href")).toBe("#/agents/t/chief-of-staff/c/t-1");
    expect(document.activeElement).toBe(field(el));
    await say(field(el), "Start with Monday");
    expect(sent.find((s) => s.path === "/api/tasks/t-1/comments")?.body).toMatchObject({ body: "Start with Monday" });
    expect(started(sent)).toHaveLength(1);

    await press(el, "New chat");
    expect(box(el).classList.contains("open")).toBe(true);
    await say(field(el), "Something else");
    expect(started(sent)).toHaveLength(2);
    expect(box(el).querySelector("h2")?.textContent).toBe("Something else");

    await press(el, "Close");
    expect(box(el).classList.contains("open")).toBe(false);
    expect(box(el).querySelector(".msg")).toBeNull();
  });

  it("shows the chat again after another page, where Ask Aiden has the same one; ⌘J on Home goes to the box", async () => {
    const { el } = await mountApp("#/", kernel());
    await key("j", { metaKey: true });
    expect(document.activeElement).toBe(field(el));
    expect(el.querySelector("#ask-aiden")).toBeNull();
    await say(field(el), "Plan my week");

    await to("#/tasks");
    await key("j", { metaKey: true });
    await settle();
    expect(el.querySelector("#ask-aiden .msg.owner")?.textContent).toContain("Plan my week");

    await to("#/");
    expect(el.querySelector("#ask-aiden .ui-side:not(.leaving)")).toBeNull();
    expect(box(el).classList.contains("open")).toBe(true);
    expect(box(el).classList.contains("grow")).toBe(false);
    expect(box(el).textContent).toContain("Plan my week");
    expect(box(el).contains(document.activeElement)).toBe(false);
    await key("j", { metaKey: true });
    expect(document.activeElement).toBe(field(el));
  });

  it("keeps a refused first message in the grown box, and Retry sends it under the same request", async () => {
    let refuse = true;
    const { el, sent } = await mountApp("#/", kernel({ refuse: () => refuse }));
    await say(field(el), "Plan my week");
    expect(box(el).classList.contains("open")).toBe(true);
    expect(box(el).textContent).toContain("Not sent");
    refuse = false;
    await press(el, "Retry");
    const [first, again] = started(sent);
    expect(again).toEqual(first!);
    expect(box(el).querySelector(".msg.owner")?.textContent).toContain("Plan my week");
  });

  it("opens Max's new chat on '@Max', and starts one with him from '@Max words'", async () => {
    const { el, sent } = await mountApp("#/", kernel());
    await say(field(el), "@Max,");
    expect(box(el).querySelector("h2")?.textContent).toBe("Max · New chat");
    expect(field(el).getAttribute("aria-label")).toBe("Message Max");
    expect(started(sent)).toEqual([]);
    await press(el, "Close");
    await say(field(el), "@Max look at #821");
    expect(started(sent)).toMatchObject([{ agent: "max", text: "look at #821" }]);
    expect(box(el).classList.contains("open")).toBe(true);
    expect(box(el).textContent).toContain("look at #821");
  });

  it("opens the chat's own page on a phone", async () => {
    stubGlobal("matchMedia", (q: string) => ({ matches: /max-width/.test(q), media: q, addEventListener: () => {}, removeEventListener: () => {} }));
    const { el, sent } = await mountApp("#/", kernel());
    await typeInto(field(el), "Plan my week");
    await act(async () => box(el).querySelector<HTMLButtonElement>(".send-btn")!.click());
    await settle();
    expect(started(sent)).toHaveLength(1);
    expect(location.hash).toBe("#/agents/t/chief-of-staff/c/t-1");
  });
});
