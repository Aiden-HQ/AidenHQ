// The chat on the Board contract (web/src/ChatPane.tsx, AskAiden.tsx): an agent's chats, each a task, the channel chat first,
// live reply text from the task's stream replaced by the journaled comment, @teammate hand-offs, someone else's words
// fenced, and the chat list with New chat, Archive and Unarchive.
import { afterEach, describe, expect, it } from "bun:test";
import { act, createElement } from "react";
import { openAsk, resetAskForTest } from "../src/AskAiden";
import { clearCache } from "../src/cache";
import { AgentChat } from "../src/ChatPane";
import { refetchMounted, resetEventsForTest } from "../src/events";
import { answer, board, home, key, mountApp, settle } from "./app-fixture";
import { stubGlobal } from "./stubs";
import { mountNode, stubApi, typeInto } from "./render";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const comment = (id: string, who: "me" | "agent" | "connector", body: string, at = "2026-12-06T08:00:00Z", key?: string) => ({
  id, body, kind: "comment", author: { kind: who, name: who === "me" ? "You" : who === "agent" ? "Aiden" : "Slack", ...(key ? { key } : {}) }, untrusted: who !== "me", corrected: false, createdAt: at,
});
const thread = (o: Record<string, unknown> = {}) => ({
  id: "t-chat", identifier: "WOR-1", title: "Chat with Aiden", status: "open", priority: "none", labels: [], assignee: "a1", assigneeName: "Aiden", description: "", bucket: null, lane: null,
  comments: [], files: [], parentRef: null, children: [], waiting: null, decisions: [], attempts: [], mergedInto: null, modelPaused: null, ...o,
});
const AIDEN_FACE_KIT = { hair: "short", accessory: "none", body: "tie", skin: 0, hair_color: 0, palette: 0 };
const MAX_FACE_KIT = { hair: "curly", accessory: "earrings", body: "badge", skin: 6, hair_color: 6, palette: 6 };
const TIE_PATH = "M50 72 L45 77 L50 99 L55 77 Z";
const BADGE_PATH = "M58 84 L64 84 L64 92 L58 92 Z";
const hasFacePath = (face: Element | null | undefined, path: string) => [...(face?.querySelectorAll("path") ?? [])].some((p) => p.getAttribute("d") === path);
const agent = (key: string, name: string, face: Record<string, string | number> | null = null) => ({ id: `id-${key}`, key, name, model: "m", reportsTo: null, state: "idle", running: 0, queued: 0, workingSince: null, maxParallel: 1, schedules: [], lastRunAt: null, lastRunStatus: null, hasChat: true, teammate: { job: "Teammate job", sample: "", staff: [], face: face ? { kit: face } : null } });
const chatRow = (id: string, title: string, o: Record<string, unknown> = {}) => ({ task: { id, identifier: `WOR-${id.length}`, title }, open: true, settled: false, current: false, updatedAt: "2026-12-01T08:00:00Z", link: null, ...o });
const chats = (current: string | null, earlier: unknown[] = [], more = false) => ({ current, currentRow: current ? chatRow(current, "Chat with Aiden", { current: true }) : null, earlier, more });
/** An agent's own page, as the Chat tab sits on it. */
const agentPage = (key: string) => ({ profile: agent(key, key === "max" ? "Max" : "Aiden"), handbook: "", rules: null, grants: [], runs: [], tasks: [], behind: [], chatTask: null, settings: [], needs: { total: 0, rows: [] } });
const agents = { roster: [agent("chief-of-staff", "Aiden", AIDEN_FACE_KIT), agent("max", "Max", MAX_FACE_KIT)], attention: { failed: [], idle: [], behind: [] } };

class FakeSource {
  static all: FakeSource[] = [];
  listeners = new Map<string, ((e: MessageEvent) => void)[]>();
  closed = false;
  constructor(public url: string) { FakeSource.all.push(this); }
  addEventListener(name: string, f: (e: MessageEvent) => void) { this.listeners.set(name, [...(this.listeners.get(name) ?? []), f]); }
  close() { this.closed = true; }
  emit(name: string, data: unknown) { for (const f of this.listeners.get(name) ?? []) f(new MessageEvent(name, { data: JSON.stringify(data) })); }
}
const streamOf = (task: string) => FakeSource.all.find((s) => s.url === `/api/tasks/${task}/stream` && !s.closed)!;
/** A response the test resolves when it wants the request to finish. */
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

afterEach(() => {
  FakeSource.all = [];
  resetAskForTest();
});

/** A route table for one chat: the agents, Aiden's chat task and its thread (`state.thread` can change under the page). */
function routes(state: { thread: unknown }, extra: (path: string, method: string, body: unknown) => unknown = () => undefined) {
  return (path: string, method: string, body: unknown) => {
    const own = extra(path, method, body);
    if (own !== undefined) return own;
    if (path === "/api/agents") return answer(agents);
    if (path === "/api/agents/chief-of-staff/chats") return answer(chats("t-chat", [chatRow("t-old", "Planning the quarter", { open: false })]));
    if (path === "/api/agents/max/chats") return answer({ current: "t-max", currentRow: chatRow("t-max", "Chat with Max", { current: true }), earlier: [], more: false });
    if (path === "/api/tasks/t-chat") return answer(state.thread);
    if (path === "/api/tasks/t-max") return answer(thread({ id: "t-max", identifier: "WOR-2", title: "Chat with Max", comments: [comment("m1", "me", "hi Max")] }));
    if (/^\/api\/agents\/[^/]+\/chat$/.test(path) && method === "POST") return answer({ task: "t-chat", comment: "c9" });
    if (/^\/api\/tasks\/[^/]+\/comments$/.test(path) && method === "POST") return answer({ task: "t-chat", comment: "c9" });
    return undefined;
  };
}
const enter = (box: HTMLElement) => act(async () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
const open = async (state: { thread: unknown }, extra?: (path: string, method: string, body: unknown) => unknown, strict = false) => {
  stubGlobal("EventSource", FakeSource);
  const m = await mountApp("#/", routes(state, extra), { strict });
  await key("j", { metaKey: true });
  await settle();
  return m;
};

let ready = false;
const openFirstChat = (hash: string, homeRead?: () => Promise<Response>) => {
  ready = false;
  const tile = () => ({ id: "chatgpt", label: "ChatGPT", terms: "", connection: "chatgpt", view: { state: ready ? "connected" : "not_connected", label: ready ? "Connected" : "Not connected" }, account: null, key: false });
  stubGlobal("EventSource", FakeSource);
  return mountApp(hash, (path) => {
    if (path === "/api/agents") return answer(agents);
    if (path === "/api/agents/chief-of-staff/chats") return answer(chats(null));
    if (path === "/api/agents/chief-of-staff") return answer(agentPage("chief-of-staff"));
    if (path === "/api/home" && homeRead) return homeRead();
    if (path === "/api/home") return answer({ ...home, getStarted: { phase: "open", steps: [], model: { ready, state: ready ? "ready" : "auth" }, teammate: null, reach: { set: false, transports: [], channels: [] }, represent: false, tips: { hidden: false, dismissed: [] } } });
    if (path === "/api/connections") return answer({ tiles: [], added: [], organisations: [], organisation: { chosen: null, suggested: null }, model: { active: "chatgpt", providers: [tile()] } });
    return undefined;
  });
};
describe("Aiden's first chat", () => {
  it("with no model, keeps a chosen starter, sends the owner to connect one and brings them back with it ready", async () => {
    const starter = "Help me plan my week";
    const { el, sent } = await openFirstChat("#/agents/t/chief-of-staff");
    const chips = () => [...el.querySelectorAll<HTMLButtonElement>(".mate-chat button.starter")];
    expect(el.querySelector(".mate-chat .conv-empty")?.textContent).toContain("I need an AI model before I can reply.");
    expect(chips()).toHaveLength(3);
    await act(async () => chips().find((b) => b.textContent === starter)!.click());
    await settle();
    expect(location.hash).toBe("#/settings/model?then=agents%2Ft%2Fchief-of-staff");
    // The owner signs in on that page; its next read says the model works.
    ready = true;
    await act(async () => void (await refetchMounted()));
    await settle();
    expect(location.hash).toBe("#/agents/t/chief-of-staff");
    await settle();
    expect(el.querySelector<HTMLTextAreaElement>(".mate-chat textarea")!.value).toBe(starter);
    expect(el.querySelector(".mate-chat .conv-empty")?.textContent).not.toContain("AI model");
    expect(sent.filter((s) => s.method === "POST" && s.path.includes("chat"))).toEqual([]);
  });

  it("with no model, keeps typed words unsent and returns to the new chat that holds them", async () => {
    const { el, sent } = await openFirstChat("#/agents/t/chief-of-staff/c/new");
    const box = () => el.querySelector<HTMLTextAreaElement>(".mate-chat textarea")!;
    await typeInto(box(), "Chase Sam about the contract");
    await enter(box());
    await settle();
    expect(location.hash).toBe("#/settings/model?then=agents%2Ft%2Fchief-of-staff%2Fc%2Fnew");
    ready = true;
    await act(async () => void (await refetchMounted()));
    await settle();
    expect(location.hash).toBe("#/agents/t/chief-of-staff/c/new");
    await settle();
    expect(box().value).toBe("Chase Sam about the contract");
    expect(sent.filter((s) => s.method === "POST" && s.path.includes("chat"))).toEqual([]);
  });
});

describe("Aiden's first chat: what may be sent", () => {
  const box = (el: ParentNode) => el.querySelector<HTMLTextAreaElement>(".mate-chat textarea")!;
  const posts = (sent: { method: string; path: string }[]) => sent.filter((s) => s.method === "POST" && s.path.includes("chat"));

  it("with no model, a bare @mention on the chat page is a message like any other: kept, not sent", async () => {
    const { el, sent } = await openFirstChat("#/agents/t/chief-of-staff");
    await typeInto(box(el), "@Max,");
    await enter(box(el));
    await settle();
    expect(location.hash).toContain("#/settings/model?then=");
    expect(posts(sent)).toEqual([]);
  });

  it("holds a send until it is known whether a model can answer", async () => {
    const { el, sent } = await openFirstChat("#/agents/t/chief-of-staff", () => new Promise<Response>(() => {}));
    await typeInto(box(el), "Chase Sam");
    await enter(box(el));
    await settle();
    expect(location.hash).toBe("#/agents/t/chief-of-staff");
    expect(box(el).value).toBe("Chase Sam");
    expect(el.querySelector<HTMLButtonElement>(".mate-chat .send-btn")!.disabled).toBe(true);
    expect(posts(sent)).toEqual([]);
  });
});

describe("Ask Aiden", () => {
  it("opens on ⌘J with focus in its composer, leaves the page usable, and closes on Escape", async () => {
    const needs = { kind: "open", group: "todo", link: null, title: "Reply to Sam", why: "yours to do", id: "t1", since: "2026-11-26T07:00:00Z", task: { id: "t1", identifier: "WOR-815", title: "Reply to Sam" }, agent: null };
    const state = { thread: thread() };
    const { el, sent } = await open(state, (path, method) => (path === "/api/home" && method === "GET" ? answer({ ...home, needs: { total: 1, asks: 0, rows: [needs] } }) : undefined));
    const panel = el.querySelector("#ask-aiden")!;
    expect(panel.contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.tagName).toBe("TEXTAREA");
    // No backdrop: a Home button still works (a row's Reply opens its drawer; Dismiss acts in place).
    const done = [...el.querySelectorAll<HTMLButtonElement>("#need-open-t1 button")].find((b) => b.textContent === "Dismiss")!;
    await act(async () => done.click());
    await settle();
    expect(sent.some((s) => s.path === "/api/tasks/t1/close")).toBe(true);
    (panel.querySelector("textarea") as HTMLTextAreaElement).focus();
    await key("Escape");
    await settle();
    expect(el.querySelector("#ask-aiden .ui-side:not(.leaving)")).toBeNull();
    expect(document.activeElement?.getAttribute("aria-controls")).toBe("ask-aiden");
  });

  it("uses the roster's manifest face in its header and keeps a teammate's distinct face", async () => {
    const { el } = await open({ thread: thread() });
    expect(hasFacePath(el.querySelector("#ask-aiden .ui-side-head .ui-face"), TIE_PATH)).toBe(true);
    await typeInto(el.querySelector<HTMLTextAreaElement>("#ask-aiden textarea")!, "@Max hello");
    await enter(el.querySelector("#ask-aiden textarea")!);
    await settle();
    const header = el.querySelector("#ask-aiden .ui-side-head")!;
    expect(header.textContent).toContain("Chat with Max");
    expect(hasFacePath(header.querySelector(".ui-face"), BADGE_PATH)).toBe(true);
    expect(hasFacePath(header.querySelector(".ui-face"), TIE_PATH)).toBe(false);
  });

  it("posts a message to the chat and lists the agent's chats, settled ones folded away", async () => {
    const state = { thread: thread({ comments: [comment("c1", "me", "What needs me today?")] }) };
    const { el, sent } = await open(state);
    expect(el.querySelector("#ask-aiden .msg.owner")?.textContent).toContain("What needs me today?");
    await typeInto(el.querySelector<HTMLTextAreaElement>("#ask-aiden textarea")!, "Thanks");
    await enter(el.querySelector("#ask-aiden textarea")!);
    await settle();
    expect(sent.find((s) => s.path === "/api/tasks/t-chat/comments" && s.method === "POST")?.body).toEqual({ body: "Thanks", request: expect.stringMatching(UUID) });
    await act(async () => el.querySelector<HTMLButtonElement>('#ask-aiden [aria-label="Chats"]')!.click());
    const rows = [...el.querySelectorAll<HTMLAnchorElement>("#ask-aiden .ask-row")];
    expect(rows.map((r) => r.getAttribute("href"))).toEqual(["#/agents/t/chief-of-staff/c/t-chat", "#/agents/t/chief-of-staff/c/t-old"]);
    // The finished chat is under Archived, not in the active list.
    expect(el.querySelector("#ask-aiden .ui-disc-btn")?.textContent).toContain("Archived (1)");
    expect(el.querySelector("#ask-aiden .ask-history > ul.ask-list")?.textContent).not.toContain("Planning the quarter");
  });

  it("moves a first-message draft into the current chat when it is opened from history", async () => {
    localStorage.setItem("draft:first:chief-of-staff", "unsent first");
    const state = { current: null as string | null };
    const { el } = await open({ thread: thread() }, (path) => (path === "/api/agents/chief-of-staff/chats" ? answer(chats(state.current)) : undefined));
    await act(async () => el.querySelector<HTMLButtonElement>('#ask-aiden [aria-label="Chats"]')!.click());
    await settle();
    // Another view made the channel chat while the history is open.
    state.current = "t-chat";
    await act(async () => refetchMounted());
    await settle();
    const row = el.querySelector<HTMLAnchorElement>('#ask-aiden .ask-row[aria-current="page"]')!;
    expect(row.getAttribute("href")).toBe("#/agents/t/chief-of-staff/c/t-chat");
    await act(async () => row.click());
    await settle();
    expect(el.querySelector<HTMLTextAreaElement>("#ask-aiden textarea")!.value).toBe("unsent first");
    expect(localStorage.getItem("draft:t-chat")).toBe("unsent first");
    expect(localStorage.getItem("draft:first:chief-of-staff")).toBeNull();
  });

  it("seeds the composer again when the same suggestion is asked for a second time", async () => {
    const { el } = await open({ thread: thread() });
    const box = () => el.querySelector<HTMLTextAreaElement>("#ask-aiden textarea")!;
    await act(async () => openAsk({ text: "What can you do?" }));
    await settle();
    expect(box().value).toBe("What can you do?");
    // The owner sends or clears it, then taps Try again: the same words are a new seeding request.
    await typeInto(box(), "");
    await act(async () => openAsk({ text: "What can you do?" }));
    await settle();
    expect(box().value).toBe("What can you do?");
  });

  it("seeds new words into an open composer: a new seed remounts it, so the mount-only seed never misses one", async () => {
    const { el } = await open({ thread: thread() });
    const box = () => el.querySelector<HTMLTextAreaElement>("#ask-aiden textarea")!;
    await act(async () => openAsk({ text: "first words" }));
    await settle();
    expect(box().value).toBe("first words");
    await act(async () => openAsk({ text: "other words" }));
    await settle();
    expect(box().value).toContain("other words");
  });

  it("hands '@Max …' to Max's chat and shows it", async () => {
    const { el, sent } = await open({ thread: thread() });
    await typeInto(el.querySelector<HTMLTextAreaElement>("#ask-aiden textarea")!, "@Max look at #821");
    await enter(el.querySelector("#ask-aiden textarea")!);
    await settle();
    expect(sent.find((s) => s.path === "/api/agents/max/chat" && s.method === "POST")?.body).toEqual({ body: "look at #821", request: expect.stringMatching(UUID) });
    expect(sent.some((s) => s.path === "/api/tasks/t-chat/comments" && s.method === "POST")).toBe(false);
    expect(el.querySelector("#ask-aiden")?.textContent).toContain("hi Max");
  });

  it("resolves '@' messages from the loaded roster without another roster read", async () => {
    const { el, sent } = await open({ thread: thread() });
    const rosterReads = () => sent.filter((s) => s.path === "/api/agents" && s.method === "GET").length;
    const before = rosterReads();
    await typeInto(el.querySelector<HTMLTextAreaElement>("#ask-aiden textarea")!, "@Nobody hello");
    await enter(el.querySelector("#ask-aiden textarea")!);
    await settle();
    expect(sent.find((s) => s.path === "/api/tasks/t-chat/comments" && s.method === "POST")?.body).toMatchObject({ body: "@Nobody hello" });
    await typeInto(el.querySelector<HTMLTextAreaElement>("#ask-aiden textarea")!, "@Max look at #821");
    await enter(el.querySelector("#ask-aiden textarea")!);
    await settle();
    expect(sent.find((s) => s.path === "/api/agents/max/chat" && s.method === "POST")?.body).toMatchObject({ body: "look at #821" });
    expect(rosterReads()).toBe(before);
  });

  it("attaches files to the chat task, then sends the words", async () => {
    const { el, sent } = await open({ thread: thread() }, (path, method) => (path === "/api/tasks/t-chat/attachments" && method === "POST" ? answer({ id: "f1" }) : undefined));
    const input = el.querySelector<HTMLInputElement>('#ask-aiden input[type="file"]')!;
    const file = new File(["log"], "build.log", { type: "text/plain" });
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
    await typeInto(el.querySelector<HTMLTextAreaElement>("#ask-aiden textarea")!, "see the log");
    await enter(el.querySelector("#ask-aiden textarea")!);
    await settle();
    const calls = sent.filter((s) => s.method === "POST").map((s) => s.path);
    expect(calls.indexOf("/api/tasks/t-chat/attachments")).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf("/api/tasks/t-chat/attachments")).toBeLessThan(calls.indexOf("/api/tasks/t-chat/comments"));
    expect(sent.find((s) => s.path === "/api/tasks/t-chat/attachments")?.body).toMatchObject({ name: "build.log", mime: "text/plain", data: btoa("log") });
  });
});

describe("selecting a task while Ask Aiden is open", () => {
  const task = {
    id: "t-1", identifier: "WOR-1", title: "Reply to Sam", status: "open", priority: "none", labels: [], assignee: "me", assigneeName: "You",
    filedBy: null, unread: false, createdAt: "2026-12-01T00:00:00Z", activityAt: "2026-12-06T00:00:00Z", projectId: null, parent: null,
  };
  const issue = {
    ...task, description: "", bucket: "triage", lane: null, failed: false, comments: [], files: [], parentRef: null, children: [], waiting: null,
    decisions: [], attempts: [], mergedInto: null, chat: null, aside: null, asideOf: null, modelPaused: null, lines: [],
  };
  const routesFor = (path: string, method: string) => {
    if (path === "/api/board") return answer({ ...board, buckets: { ...board.buckets, triage: [task] } });
    if (path === "/api/tasks/t-1" && method === "GET") return answer(issue);
    if (path === "/api/tasks/t-1/read" && method === "POST") return answer({ ok: true });
    return undefined;
  };
  const mountTasks = async () => {
    stubGlobal("EventSource", FakeSource);
    const m = await mountApp("#/tasks", routes({ thread: thread() }, routesFor));
    await key("j", { metaKey: true });
    await settle();
    return m;
  };
  const askShown = (el: Element) => el.querySelector("#ask-aiden .ui-side:not(.leaving)");
  const row = (el: Element) => el.querySelector<HTMLButtonElement>(".ui-digest-open")!;

  it("closes Ask Aiden when a task row opens the slide-over", async () => {
    expect(matchMedia("(max-width: 1000px)").matches).toBe(false);
    const { el } = await mountTasks();
    expect(askShown(el)).not.toBeNull();
    await act(async () => row(el).click());
    await settle();
    expect(askShown(el)).toBeNull();
    expect(el.querySelector(".tasks-drawer")).not.toBeNull();
  });

  it("closes Ask Aiden when O opens the task page", async () => {
    const { el } = await mountTasks();
    expect(askShown(el)).not.toBeNull();
    row(el).focus();
    await key("o");
    await settle();
    expect(location.hash).toBe("#/t/WOR-1");
    expect(askShown(el)).toBeNull();
    expect(el.querySelector(".tp-page")).not.toBeNull();
  });

  it("closes Ask Aiden when a task link is followed", async () => {
    const { el } = await mountTasks();
    expect(askShown(el)).not.toBeNull();
    await act(async () => void (location.hash = "#/t/WOR-1"));
    await settle();
    expect(askShown(el)).toBeNull();
    expect(el.querySelector(".tp-page")).not.toBeNull();
  });

  it("keeps unsent attachments when selecting a task or following a task link closes Ask Aiden", async () => {
    const { el } = await mountTasks();
    const input = el.querySelector<HTMLInputElement>('#ask-aiden input[type="file"]')!;
    Object.defineProperty(input, "files", { value: [new File(["log"], "build.log", { type: "text/plain" })], configurable: true });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
    expect(el.querySelector("#ask-aiden .attach-chip")?.textContent).toContain("build.log");
    const close = async () => {
      await act(async () => void el.querySelector("#ask-aiden .ui-side.leaving")!.dispatchEvent(new Event("animationend", { bubbles: true })));
      await settle();
      expect(el.querySelector("#ask-aiden .ui-side")).toBeNull();
    };
    await act(async () => row(el).click());
    await settle();
    await close();
    await key("j", { metaKey: true });
    await settle();
    expect(el.querySelector("#ask-aiden .attach-chip")?.textContent).toContain("build.log");
    await act(async () => void (location.hash = "#/t/WOR-1"));
    await settle();
    await close();
    await key("j", { metaKey: true });
    await settle();
    expect(el.querySelector("#ask-aiden .attach-chip")?.textContent).toContain("build.log");
  });
});

describe("sending", () => {
  it("keeps the words in the saved draft when the send fails, even after the chat was switched away from", async () => {
    const { el } = await open({ thread: thread() }, (path, method) => (path === "/api/tasks/t-chat/comments" && method === "POST" ? answer({ code: "boom", why: "down" }, 500) : undefined));
    await typeInto(el.querySelector<HTMLTextAreaElement>("#ask-aiden textarea")!, "do not lose me");
    await enter(el.querySelector("#ask-aiden textarea")!);
    await settle();
    expect(localStorage.getItem("draft:t-chat")).toBe("do not lose me");
    expect(el.querySelector<HTMLTextAreaElement>("#ask-aiden textarea")!.value).toBe("do not lose me");
  });
});

describe("sending exactly once", () => {
  const chatPosts = (sent: { path: string; method: string; body: unknown }[]) => sent.filter((s) => s.path === "/api/tasks/t-chat/comments" && s.method === "POST").map((s) => s.body as { body: string; request: string });
  it("resends one request id when the same words are sent again after a failure, and makes a new one for the next message", async () => {
    let calls = 0;
    const { el, sent } = await open({ thread: thread() }, (path, method) => (path === "/api/tasks/t-chat/comments" && method === "POST" && ++calls === 1 ? answer({ code: "boom", why: "down" }, 500) : undefined));
    const box = () => el.querySelector<HTMLTextAreaElement>("#ask-aiden textarea")!;
    await typeInto(box(), "pay the invoice");
    await enter(box());
    await settle();
    await enter(box());
    await settle();
    await typeInto(box(), "and the next one");
    await enter(box());
    await settle();
    const [first, retry, next] = chatPosts(sent);
    expect(first!.request).toMatch(UUID);
    expect(retry).toEqual({ body: "pay the invoice", request: first!.request });
    expect(next!.request).not.toBe(first!.request);
  });
});

describe("Stop", () => {
  const working = () => thread({ comments: [comment("c1", "me", "go")], attempts: [{ id: "at1", agent: "Aiden", state: "running", startedAt: new Date().toISOString(), endedAt: null, why: null }], lane: "working" });
  it("stops the run through the task's stop route", async () => {
    const state = { thread: working() };
    const { el, sent } = await open(state, (path, method) => (path === "/api/tasks/t-chat/stop" && method === "POST" ? (state.thread = thread({ comments: [comment("c1", "me", "go")] }), answer({ stopped: true })) : undefined));
    const stop = [...el.querySelectorAll<HTMLButtonElement>("#ask-aiden .live-row.working button")].find((b) => b.textContent === "Stop")!;
    await act(async () => stop.click());
    await settle();
    expect(sent.filter((s) => s.path === "/api/tasks/t-chat/stop" && s.method === "POST")).toHaveLength(1);
    expect(el.querySelector("#ask-aiden .live-row.working")).toBeNull();
  });
});

describe("Not right", () => {
  const withReply = () => thread({ comments: [comment("c1", "me", "go"), comment("c2", "agent", "Done: sent the invoice.", "2026-12-06T08:01:00Z")] });
  it("files a correction on the reply from an inline box, tied to that reply", async () => {
    const { el, sent } = await open({ thread: withReply() }, (path, method) => (path === "/api/tasks/t-chat/not-right" && method === "POST" ? answer({ task: "t-chat", comment: "c3" }) : undefined));
    const reply = el.querySelector("#ask-aiden .msg.agent")!;
    await act(async () => [...reply.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Not right")!.click());
    const input = reply.querySelector<HTMLInputElement>(".not-right input")!;
    await typeInto(input, "It went to the wrong client");
    await act(async () => [...reply.querySelectorAll<HTMLButtonElement>(".not-right button")].find((b) => b.textContent === "Send")!.click());
    await settle();
    expect(sent.find((s) => s.path === "/api/tasks/t-chat/not-right")?.body).toEqual({ text: "It went to the wrong client", reply: "c2" });
    expect(reply.querySelector(".not-right")).toBeNull();
    expect(reply.textContent).toContain("has your correction");
  });
});

describe("a reply streaming into the open chat", () => {
  it("shows the delta text as it arrives, then the journaled comment replaces it on done", async () => {
    const state = { thread: thread({ comments: [comment("c1", "me", "Summarise today")], attempts: [{ id: "at1", agent: "Aiden", state: "running", startedAt: new Date().toISOString(), endedAt: null, why: null }], lane: "working" }) };
    const { el } = await open(state);
    const src = streamOf("t-chat");
    expect(src).toBeDefined();
    await act(async () => (src.emit("delta", { attempt: "at1", delta: "Two things " }), src.emit("delta", { attempt: "at1", delta: "need you." })));
    const live = el.querySelector("#ask-aiden .msg.streaming")!;
    expect(live.textContent).toContain("Two things need you.");
    expect(el.querySelector("#ask-aiden .live-row")?.textContent).toContain("is writing");
    // The journaled reply lands, the attempt ends, the kernel says done: one reply in the thread, no live bubble.
    state.thread = thread({ comments: [comment("c1", "me", "Summarise today"), comment("c2", "agent", "Two things need you.", "2026-12-06T08:01:00Z")], attempts: [{ id: "at1", agent: "Aiden", state: "succeeded", startedAt: "2026-12-06T08:00:30Z", endedAt: "2026-12-06T08:01:00Z", why: null }] });
    await act(async () => src.emit("done", { attempt: "at1" }));
    await settle();
    expect(el.querySelector("#ask-aiden .msg.streaming")).toBeNull();
    const replies = [...el.querySelectorAll("#ask-aiden .msg.agent")];
    expect(replies.length).toBe(1);
    expect(replies[0]!.textContent).toContain("Two things need you.");
  });

});

describe("what the thread shows", () => {
  it("shows a pending card in the thread and a reply form when the agent waits on the owner", async () => {
    const decision = { id: "w1", decision: { id: "d1", state: "pending", digest: "sha", expiresAt: "2026-12-07T00:00:00Z" }, task: null, agent: { key: "max", name: "Max" }, connection: "slack", tool: "post_message", state: "awaiting_decision", decidedBy: null, via: null, reason: null, outcome: null, createdAt: "2026-12-06T08:00:00Z" };
    const state = { thread: thread({ comments: [comment("c1", "agent", "Which channel?")], decisions: [decision], waiting: { kind: "reply", wait: "w-ask", since: "2026-12-06T08:00:00Z", toOwner: true } }) };
    const { el } = await open(state);
    expect(el.querySelector("#ask-aiden .approval-list .approval-card.ap-pending")).not.toBeNull();
    expect(el.querySelector("#ask-aiden .approval-list")?.textContent).toContain("Max");
    expect(el.querySelector("#ask-aiden .qform")).not.toBeNull();
  });

  it("folds a timed-out card the thread carries to one muted line, and links a reply to its run", async () => {
    const expired = { id: "w2", decision: { id: "d2", state: "expired", digest: "sha", expiresAt: "2026-12-05T00:00:00Z" }, task: null, agent: { key: "max", name: "Max" }, connection: "slack", tool: "post_message", state: "awaiting_decision", decidedBy: null, via: null, reason: null, outcome: null, createdAt: "2026-12-04T08:00:00Z" };
    const reply = { ...comment("c2", "agent", "Done.", "2026-12-06T08:01:00Z"), ran: { id: "r1", seconds: 61 } };
    const { el } = await open({ thread: thread({ comments: [comment("c1", "me", "go"), reply], expired: [expired] }) });
    expect(el.querySelector("#ask-aiden .approval-folded .folded-line")?.textContent).toContain("Expired request");
    expect(el.querySelector<HTMLAnchorElement>("#ask-aiden .run-line")?.getAttribute("href")).toBe("#/r/r1");
    expect(el.querySelector("#ask-aiden .run-line")?.textContent).toContain("1m 1s");
  });

  const asking = () => thread({ comments: [comment("c1", "agent", "Which channel?")], waiting: { kind: "reply", wait: "w-ask", since: "2026-12-06T08:00:00Z", toOwner: true } });
  const typeAnswer = async (el: Element, text: string) => {
    const form = el.querySelector("#ask-aiden .qform")!;
    const input = form.querySelector<HTMLInputElement>("input.q-own")!;
    await typeInto(input, text);
    await act(async () => [...form.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Send answer")!.click());
    await settle();
  };
  it("sends the answer with the wait it answers", async () => {
    const { el, sent } = await open({ thread: asking() }, (path, method) => (path === "/api/tasks/t-chat/comments" && method === "POST" ? answer({ task: "t-chat", comment: "c9" }) : undefined));
    await typeAnswer(el, "#ops");
    expect(sent.find((s) => s.path === "/api/tasks/t-chat/comments")?.body).toEqual({ body: "#ops", wait: "w-ask" });
  });
  const vendor = { question: "Which vendor should we shortlist?", options: ["Northwind", "Globex"] };
  const waitingFor = { kind: "reply", wait: "w-ask", since: "2026-12-06T08:00:00Z", toOwner: true, questions: [vendor] };
  it("offers the ask's options on a tap, and states the question when the message above does not", async () => {
    const { el } = await open({ thread: thread({ comments: [comment("c1", "agent", "I checked both vendors.")], waiting: waitingFor }) });
    expect(el.querySelector("#ask-aiden .qform legend")?.textContent).toContain("Which vendor should we shortlist?");
    expect([...el.querySelectorAll("#ask-aiden .qform .q-opt")].map((b) => b.textContent?.replace("Recommended", ""))).toEqual(["Northwind", "Globex"]);
  });
});

describe("a chat that doesn't exist yet", () => {
  const fresh = { ...agent("chief-of-staff", "Aiden"), hasChat: false, teammate: { job: "Chief of staff", sample: "", staff: [], face: null } };
  const freshAgents = { roster: [fresh], attention: { failed: [], idle: [], behind: [] } };

  it("offers the composer, and the first message makes the chat and opens its thread", async () => {
    const state = { made: false, thread: thread({ comments: [comment("c1", "me", "hello")] }) };
    stubGlobal("EventSource", FakeSource);
    const { el, sent } = await mountApp("#/", (path, method) => {
      if (path === "/api/agents") return answer(freshAgents);
      if (path === "/api/agents/chief-of-staff/chats") return answer(chats(state.made ? "t-chat" : null));
      if (path === "/api/agents/chief-of-staff/chat" && method === "POST") return (state.made = true, answer({ task: "t-chat", comment: "c1" }));
      if (path === "/api/tasks/t-chat") return answer(state.thread);
      return undefined;
    });
    await key("j", { metaKey: true });
    await settle();
    const box = el.querySelector<HTMLTextAreaElement>("#ask-aiden textarea")!;
    expect(box).not.toBeNull();
    await typeInto(box, "hello");
    await enter(box);
    await settle();
    expect(sent.find((s) => s.path === "/api/agents/chief-of-staff/chat")?.body).toMatchObject({ body: "hello" });
    expect(el.querySelector("#ask-aiden")?.textContent).toContain("hello");
    expect(sent.some((s) => s.path === "/api/tasks/t-chat")).toBe(true);
  });

  it("shows the first message as a pending bubble until the kernel answers, then the thread replaces it", async () => {
    const state = { made: false, thread: thread({ comments: [comment("c1", "me", "hello")] }) };
    const reply = deferred<ReturnType<typeof answer>>();
    stubGlobal("EventSource", FakeSource);
    const { el } = await mountApp("#/", (path, method) => {
      if (path === "/api/agents") return answer(freshAgents);
      if (path === "/api/agents/chief-of-staff/chats") return answer(chats(state.made ? "t-chat" : null));
      if (path === "/api/agents/chief-of-staff/chat" && method === "POST") return reply.promise;
      if (path === "/api/tasks/t-chat") return answer(state.thread);
      return undefined;
    });
    await key("j", { metaKey: true });
    await settle();
    const box = el.querySelector<HTMLTextAreaElement>("#ask-aiden textarea")!;
    await typeInto(box, "hello");
    await enter(box);
    // The kernel hasn't answered: the typed message is already a row, and the composer is read-only behind it.
    const pending = el.querySelector("#ask-aiden .msg.owner.pending.sending")!;
    expect(pending.textContent).toContain("hello");
    expect(pending.textContent).toContain("Sending…");
    expect(box.readOnly || box.disabled).toBe(true);
    state.made = true;
    await act(async () => reply.resolve(answer({ task: "t-chat", comment: "c1" })));
    await settle();
    expect(el.querySelector("#ask-aiden .msg.owner.pending")).toBeNull();
    const owners = [...el.querySelectorAll("#ask-aiden .msg.owner")];
    expect(owners).toHaveLength(1);
    expect(owners[0]!.textContent).toContain("hello");
  });

  it("keeps a refused first message as Not sent, and Retry posts it again under the same request id", async () => {
    const state = { made: false, thread: thread({ comments: [comment("c1", "me", "hello")] }) };
    let calls = 0;
    stubGlobal("EventSource", FakeSource);
    const { el, sent } = await mountApp("#/", (path, method) => {
      if (path === "/api/agents") return answer(freshAgents);
      if (path === "/api/agents/chief-of-staff/chats") return answer(chats(state.made ? "t-chat" : null));
      if (path === "/api/agents/chief-of-staff/chat" && method === "POST") {
        if (++calls === 1) return answer({ code: "room_closed", why: "the room is closed" }, 500);
        state.made = true;
        return answer({ task: "t-chat", comment: "c1" });
      }
      if (path === "/api/tasks/t-chat") return answer(state.thread);
      return undefined;
    });
    await key("j", { metaKey: true });
    await settle();
    const box = el.querySelector<HTMLTextAreaElement>("#ask-aiden textarea")!;
    await typeInto(box, "hello");
    await enter(box);
    await settle();
    const failed = el.querySelector("#ask-aiden .msg.owner.pending.failed")!;
    expect(failed.textContent).toContain("Not sent");
    const retry = [...failed.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Retry")!;
    expect(retry).not.toBeUndefined();
    await act(async () => retry.click());
    await settle();
    const posts = sent.filter((s) => s.path === "/api/agents/chief-of-staff/chat" && s.method === "POST").map((s) => s.body as { body: string; request: string });
    expect(posts).toHaveLength(2);
    expect(posts[1]).toEqual({ body: "hello", request: posts[0]!.request });
    expect(el.querySelector("#ask-aiden .msg.owner.pending")).toBeNull();
    expect(el.querySelector("#ask-aiden .msg.owner")?.textContent).toContain("hello");
  });

  it("keeps the files that already landed when a later one fails, and Retry uploads only the rest", async () => {
    const state = { made: false, thread: thread({ comments: [comment("c1", "me", "see the logs")] }) };
    const uploads: string[] = [];
    stubGlobal("EventSource", FakeSource);
    const { el, sent } = await mountApp("#/", (path, method, body) => {
      if (path === "/api/agents") return answer(freshAgents);
      if (path === "/api/agents/chief-of-staff/chats") return answer(chats(state.made ? "t-chat" : null));
      if (path === "/api/agents/chief-of-staff/chat" && method === "POST") return (state.made = true, answer({ task: "t-chat", comment: "c1" }));
      if (path === "/api/tasks/t-chat/attachments" && method === "POST") {
        const name = (body as { name: string }).name;
        uploads.push(name);
        if (name === "screenshot.png" && uploads.filter((n) => n === name).length === 1) return answer({ code: "upload_failed", why: "upload refused" }, 422);
        return answer({ id: `f-${name}` });
      }
      if (path === "/api/tasks/t-chat") return answer(state.thread);
      return undefined;
    });
    await key("j", { metaKey: true });
    await settle();
    const input = el.querySelector<HTMLInputElement>('#ask-aiden input[type="file"]')!;
    Object.defineProperty(input, "files", { value: [new File(["log"], "build.log", { type: "text/plain" }), new File(["shot"], "screenshot.png", { type: "image/png" })], configurable: true });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
    await typeInto(el.querySelector<HTMLTextAreaElement>("#ask-aiden textarea")!, "see the logs");
    await enter(el.querySelector("#ask-aiden textarea")!);
    await settle();
    const failed = el.querySelector("#ask-aiden .msg.owner.pending.failed")!;
    // The words are in the chat; only the file that failed is reported.
    expect(failed.textContent).toContain("Attachment not sent");
    await act(async () => [...failed.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Retry")!.click());
    await settle();
    expect(uploads.filter((n) => n === "build.log")).toHaveLength(1);
    expect(uploads.filter((n) => n === "screenshot.png")).toHaveLength(2);
    const posts = sent.filter((s) => s.path === "/api/agents/chief-of-staff/chat" && s.method === "POST").map((s) => s.body as { request: string });
    // The words are in the chat already: Retry only sends the file the kernel hasn't taken.
    expect(posts).toHaveLength(1);
    expect(posts[0]!.request).toMatch(UUID);
    expect(el.querySelector("#ask-aiden .msg.owner.pending")).toBeNull();
    expect(el.querySelector("#ask-aiden .msg.owner")?.textContent).toContain("see the logs");
  });

  it("says a retried upload could not be confirmed instead of offering another Retry", async () => {
    const state = { made: false, thread: thread({ comments: [comment("c1", "me", "see the log")] }) };
    let uploads = 0;
    stubGlobal("EventSource", FakeSource);
    const { el } = await mountApp("#/", (path, method) => {
      if (path === "/api/agents") return answer(freshAgents);
      if (path === "/api/agents/chief-of-staff/chats") return answer(chats(state.made ? "t-chat" : null));
      if (path === "/api/agents/chief-of-staff/chat" && method === "POST") return (state.made = true, answer({ task: "t-chat", comment: "c1" }));
      if (path === "/api/tasks/t-chat/attachments" && method === "POST") return ++uploads === 1 ? answer({ code: "upload_failed", why: "upload refused" }, 422) : Promise.reject(new TypeError("Failed to fetch"));
      if (path === "/api/tasks/t-chat") return answer(state.thread);
      return undefined;
    });
    await key("j", { metaKey: true });
    await settle();
    const input = el.querySelector<HTMLInputElement>('#ask-aiden input[type="file"]')!;
    Object.defineProperty(input, "files", { value: [new File(["log"], "build.log", { type: "text/plain" })], configurable: true });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
    await typeInto(el.querySelector<HTMLTextAreaElement>("#ask-aiden textarea")!, "see the log");
    await enter(el.querySelector("#ask-aiden textarea")!);
    await settle();
    const failed = el.querySelector("#ask-aiden .msg.owner.pending.failed")!;
    await act(async () => [...failed.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Retry")!.click());
    await settle();
    expect(el.querySelector("#ask-aiden .msg.owner.pending")).toBeNull();
    expect(el.querySelector("#ask-aiden")?.textContent).toContain("Couldn't confirm a file reached Aiden");
    expect(el.querySelector("#ask-aiden .attach-chip")?.textContent).toContain("build.log");
  });

  /** Routes for a chat that does not exist yet: the first post makes it, `attachments` answers the file upload. */
  const firstChat = (state: { made: boolean; thread: unknown }, attachments: () => unknown) => (path: string, method: string) => {
    if (path === "/api/agents") return answer(freshAgents);
    if (path === "/api/agents/chief-of-staff/chats") return answer(chats(state.made ? "t-chat" : null));
    if (path === "/api/agents/chief-of-staff/chat" && method === "POST") return (state.made = true, answer({ task: "t-chat", comment: "c1" }));
    if (path === "/api/tasks/t-chat/attachments" && method === "POST") return attachments();
    if (path === "/api/tasks/t-chat") return answer(state.thread);
    return undefined;
  };
  /** Opens Ask Aiden and picks `screenshot.png` in its file input. */
  const pickScreenshot = async (el: HTMLElement) => {
    await key("j", { metaKey: true });
    await settle();
    const input = el.querySelector<HTMLInputElement>('#ask-aiden input[type="file"]')!;
    Object.defineProperty(input, "files", { value: [new File(["shot"], "screenshot.png", { type: "image/png" })], configurable: true });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  };

  it("starts the chat with a file alone: fixed words open it, then the file attaches", async () => {
    const state = { made: false, thread: thread({ comments: [comment("c1", "me", "Attached a file")], files: [{ id: "f1", name: "screenshot.png", size: 4 }] }) };
    stubGlobal("EventSource", FakeSource);
    const { el, sent } = await mountApp("#/", firstChat(state, () => answer({ id: "f1" })));
    await pickScreenshot(el);
    await enter(el.querySelector("#ask-aiden textarea")!);
    await settle();
    const posts = sent.filter((s) => s.method === "POST").map((s) => s.path);
    const chat = posts.indexOf("/api/agents/chief-of-staff/chat");
    const attachment = posts.indexOf("/api/tasks/t-chat/attachments");
    expect(chat).toBeGreaterThanOrEqual(0);
    expect(attachment).toBeGreaterThan(chat);
    expect(sent.find((s) => s.path === "/api/agents/chief-of-staff/chat")?.body).toEqual({ body: "Attached a file", request: expect.stringMatching(UUID) });
    expect(sent.find((s) => s.path === "/api/tasks/t-chat/attachments")?.body).toMatchObject({ name: "screenshot.png", mime: "image/png", data: btoa("shot") });
    expect(el.querySelector("#ask-aiden")?.textContent).toContain("Attached a file");
    expect(el.querySelector("#ask-aiden")?.textContent).not.toContain("screenshot.png");
  });

  it("keeps the first-message composer, its file and the error when the chat appears mid-upload", async () => {
    const state = { made: false, thread: thread({ comments: [comment("c1", "me", "see the log")] }) };
    let release!: () => void;
    const upload = new Promise<void>((r) => (release = r));
    stubGlobal("EventSource", FakeSource);
    const { el } = await mountApp("#/", firstChat(state, () => upload.then(() => answer({ code: "upload_failed", why: "upload refused" }, 422))));
    await pickScreenshot(el);
    await typeInto(el.querySelector<HTMLTextAreaElement>("#ask-aiden textarea")!, "see the log");
    await enter(el.querySelector("#ask-aiden textarea")!);
    FakeSource.all.find((s) => s.url === "/api/events")!.emit("chat", { task: "t-chat" });
    await settle(14);
    expect(el.querySelector("#ask-aiden .attach-chip")?.textContent).toContain("screenshot.png");
    release();
    await settle();
    // The words are in the chat already, so they are not still an unsent first-message draft.
    expect(localStorage.getItem("draft:first:chief-of-staff")).toBeNull();
    expect(el.querySelector<HTMLTextAreaElement>("#ask-aiden textarea")!.value).toBe("");
    expect(el.querySelector("#ask-aiden .attach-chip")?.textContent).toContain("screenshot.png");
    expect(el.querySelector("#ask-aiden")?.textContent).toContain("Couldn't send: upload refused");
    expect(el.querySelector("#ask-aiden .conv-empty")?.textContent).toContain("I'm Aiden");
    // The words made the chat even though the file did not attach: the owner can step into it instead of being held here.
    const into = [...el.querySelectorAll<HTMLButtonElement>("#ask-aiden button")].find((b) => b.textContent === "Open the chat")!;
    expect(into).not.toBeNull();
    await act(async () => into.click());
    await settle();
    expect(el.querySelector("#ask-aiden")?.textContent).toContain("see the log");
    expect(el.querySelector<HTMLTextAreaElement>("#ask-aiden textarea")!.value).toBe("");
    expect(el.querySelector("#ask-aiden .attach-chip")?.textContent).toContain("screenshot.png");
  });

  it("keeps the unsent first-message draft when the chat appears", async () => {
    const state = { current: null as string | null };
    stubGlobal("EventSource", FakeSource);
    stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      if (path === "/api/agents/chief-of-staff/chats") return answer(chats(state.current));
      if (path === "/api/tasks/t-chat") return answer(thread());
      return answer({ error: `no route ${init?.method ?? "GET"} ${path}` }, 404);
    });
    const el = await mountNode(createElement(AgentChat, { agent: { key: "chief-of-staff", name: "Aiden" }, mates: [] }));
    await settle();
    await typeInto(el.querySelector<HTMLTextAreaElement>("textarea")!, "keep these words");
    expect(localStorage.getItem("draft:first:chief-of-staff")).toBe("keep these words");
    // A message from another view made the chat: the pane reloads and shows the conversation.
    state.current = "t-chat";
    await act(async () => refetchMounted());
    await settle();
    expect(el.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("keep these words");
    expect(localStorage.getItem("draft:t-chat")).toBe("keep these words");
  });

});

describe("a new chat from a teammate's page", () => {
  it("shows its first message as a pending bubble until the kernel answers, then the thread replaces it", async () => {
    const state = { thread: thread({ comments: [comment("n1", "me", "Where is the offsite?")] }) };
    const reply = deferred<ReturnType<typeof answer>>();
    const { el } = await mountApp("#/agents/t/chief-of-staff/c/new", (path, method) => {
      if (path === "/api/agents/chief-of-staff") return answer(agentPage("chief-of-staff"));
      if (path === "/api/agents") return answer(agents);
      if (path === "/api/agents/chief-of-staff/chats") return answer(chats(null));
      if (path === "/api/chats" && method === "POST") return reply.promise;
      if (path === "/api/tasks/t-new") return answer(state.thread);
      return undefined;
    });
    await settle();
    const box = el.querySelector<HTMLTextAreaElement>(".mate-chat textarea")!;
    await typeInto(box, "Where is the offsite?");
    expect(localStorage.getItem("draft:new:chief-of-staff")).toBe("Where is the offsite?");
    await enter(box);
    const pending = el.querySelector(".mate-chat .msg.owner.pending.sending")!;
    expect(pending.textContent).toContain("Where is the offsite?");
    expect(pending.textContent).toContain("Sending…");
    await act(async () => reply.resolve(answer({ identifier: "WOR-9", task: "t-new", comment: "n1" })));
    await settle();
    expect(location.hash).toBe("#/agents/t/chief-of-staff/c/t-new");
    expect(el.querySelector(".mate-chat .msg.owner.pending")).toBeNull();
    const owners = [...el.querySelectorAll(".mate-chat .msg.owner")];
    expect(owners).toHaveLength(1);
    expect(owners[0]!.textContent).toContain("Where is the offsite?");
    expect(localStorage.getItem("draft:new:chief-of-staff")).toBeNull();
  });

  it("starts it with a file alone: fixed words open it, then the file attaches and the chat opens", async () => {
    const state = { thread: thread({ comments: [comment("n1", "me", "Attached a file")], files: [{ id: "f1", name: "screenshot.png", size: 4 }] }) };
    const { el, sent } = await mountApp("#/agents/t/chief-of-staff/c/new", (path, method) => {
      if (path === "/api/agents/chief-of-staff") return answer(agentPage("chief-of-staff"));
      if (path === "/api/agents") return answer(agents);
      if (path === "/api/agents/chief-of-staff/chats") return answer(chats(null));
      if (path === "/api/chats" && method === "POST") return answer({ identifier: "WOR-9", task: "t-new", comment: "n1" });
      if (path === "/api/tasks/t-new/attachments" && method === "POST") return answer({ id: "f1" });
      if (path === "/api/tasks/t-new") return answer(state.thread);
      return undefined;
    });
    await settle();
    const input = el.querySelector<HTMLInputElement>('.mate-chat input[type="file"]')!;
    const file = new File(["shot"], "screenshot.png", { type: "image/png" });
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
    await enter(el.querySelector(".mate-chat textarea")!);
    await settle();
    const posts = sent.filter((s) => s.method === "POST").map((s) => s.path);
    const chat = posts.indexOf("/api/chats");
    const attachment = posts.indexOf("/api/tasks/t-new/attachments");
    expect(chat).toBeGreaterThanOrEqual(0);
    expect(attachment).toBeGreaterThan(chat);
    expect(sent.find((s) => s.path === "/api/chats")?.body).toEqual({ agent: "chief-of-staff", text: "Attached a file", request: expect.stringMatching(UUID) });
    expect(sent.find((s) => s.path === "/api/tasks/t-new/attachments")?.body).toMatchObject({ name: "screenshot.png", mime: "image/png", data: btoa("shot") });
    expect(location.hash).toBe("#/agents/t/chief-of-staff/c/t-new");
    expect(el.querySelector(".mate-chat")?.textContent).toContain("Attached a file");
    expect(el.querySelector(".mate-chat")?.textContent).not.toContain("screenshot.png");
  });

  it("refuses a composer send while Retry is still in flight, so one Retry makes one chat", async () => {
    const reply = deferred<ReturnType<typeof answer>>();
    let calls = 0;
    const { el, sent } = await mountApp("#/agents/t/chief-of-staff/c/new", (path, method) => {
      if (path === "/api/agents/chief-of-staff") return answer(agentPage("chief-of-staff"));
      if (path === "/api/agents") return answer(agents);
      if (path === "/api/agents/chief-of-staff/chats") return answer(chats(null));
      if (path === "/api/chats" && method === "POST") return ++calls === 1 ? answer({ code: "refused", why: "not right now" }, 409) : reply.promise;
      if (path === "/api/tasks/t-new") return answer(thread({ comments: [comment("n1", "me", "hello")] }));
      return undefined;
    });
    await settle();
    const box = el.querySelector<HTMLTextAreaElement>(".mate-chat textarea")!;
    await typeInto(box, "hello");
    await enter(box);
    await settle();
    const retry = [...el.querySelectorAll<HTMLButtonElement>(".mate-chat .msg.owner.pending.failed button")].find((b) => b.textContent === "Retry")!;
    await act(async () => retry.click());
    // Retry locks the composer: typing and Enter can't start a second chat while it is in flight.
    expect(box.readOnly).toBe(true);
    await enter(box);
    await settle(2);
    expect(sent.filter((s) => s.path === "/api/chats" && s.method === "POST")).toHaveLength(2);
    await act(async () => reply.resolve(answer({ identifier: "WOR-9", task: "t-new", comment: "n1" })));
    await settle();
    expect(location.hash).toBe("#/agents/t/chief-of-staff/c/t-new");
  });

  it("carries a newer draft into the chat when Retry resumes a failed attachment", async () => {
    const state = { thread: thread({ comments: [comment("n1", "me", "see the log")] }) };
    let uploads = 0;
    const { el } = await mountApp("#/agents/t/chief-of-staff/c/new", (path, method) => {
      if (path === "/api/agents/chief-of-staff") return answer(agentPage("chief-of-staff"));
      if (path === "/api/agents") return answer(agents);
      if (path === "/api/agents/chief-of-staff/chats") return answer(chats(null));
      if (path === "/api/chats" && method === "POST") return answer({ identifier: "WOR-9", task: "t-new", comment: "n1" });
      if (path === "/api/tasks/t-new/attachments" && method === "POST") return ++uploads === 1 ? answer({ code: "upload_failed", why: "upload refused" }, 422) : answer({ id: "f1" });
      if (path === "/api/tasks/t-new") return answer(state.thread);
      return undefined;
    });
    await settle();
    const box = el.querySelector<HTMLTextAreaElement>(".mate-chat textarea")!;
    const input = el.querySelector<HTMLInputElement>('.mate-chat input[type="file"]')!;
    Object.defineProperty(input, "files", { value: [new File(["log"], "build.log", { type: "text/plain" })], configurable: true });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
    await typeInto(box, "see the log");
    await enter(box);
    await settle();
    // The chat exists and only its file was refused. The owner writes more before retrying the file.
    await typeInto(box, "see the log and the plan");
    const retry = [...el.querySelectorAll<HTMLButtonElement>(".mate-chat .msg.owner.pending.failed button")].find((b) => b.textContent === "Retry")!;
    await act(async () => retry.click());
    await settle();
    expect(location.hash).toBe("#/agents/t/chief-of-staff/c/t-new");
    expect(localStorage.getItem("draft:new:chief-of-staff")).toBeNull();
    expect(localStorage.getItem("draft:t-new")).toBe("see the log and the plan");
    expect(el.querySelector<HTMLTextAreaElement>(".mate-chat textarea")!.value).toBe("see the log and the plan");
  });
});

describe("several chats", () => {
  const panel = (el: Element) => el.querySelector("#ask-aiden")!;

  it("starts a new chat beside the others from the list, and shows its thread (under StrictMode, as the Board mounts)", async () => {
    const made = { id: "t-new", identifier: "WOR-9", title: "Where is the offsite?", comments: [comment("n1", "me", "Where is the offsite?")] };
    const state = { thread: thread() };
    const { el, sent } = await open(state, (path, method) => {
      if (path === "/api/chats" && method === "POST") return answer({ identifier: "WOR-9", task: "t-new", comment: "n1" });
      if (path === "/api/tasks/t-new") return answer(thread(made));
      return undefined;
    }, true);
    await act(async () => panel(el).querySelector<HTMLButtonElement>('[aria-label="Chats"]')!.click());
    await act(async () => [...panel(el).querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "New chat")!.click());
    await settle();
    const box = panel(el).querySelector<HTMLTextAreaElement>("textarea")!;
    await typeInto(box, "Where is the offsite?");
    await enter(box);
    await settle();
    expect(sent.find((s) => s.path === "/api/chats")?.body).toEqual({ agent: "chief-of-staff", text: "Where is the offsite?", request: expect.stringMatching(UUID) });
    // The new chat is open in the panel; the channel chat's thread is not touched.
    expect(panel(el).textContent).toContain("Where is the offsite?");
    expect(sent.some((s) => s.path === "/api/agents/chief-of-staff/chat")).toBe(false);
    // A message in it goes to that chat, by its own id.
    await typeInto(panel(el).querySelector<HTMLTextAreaElement>("textarea")!, "and the date?");
    await enter(panel(el).querySelector("textarea")!);
    await settle();
    expect(sent.find((s) => s.path === "/api/tasks/t-new/comments")?.body).toEqual({ body: "and the date?", request: expect.stringMatching(UUID) });
  });

  it("opens another chat from the list with its composer, and archives and unarchives it", async () => {
    const old = { id: "t-old", identifier: "WOR-0", title: "Planning the quarter", comments: [comment("c1", "me", "plan Q1"), comment("c2", "agent", "Here is a plan.")], chat: { agent: { key: "chief-of-staff", name: "Aiden" }, settled: false } };
    const state = { thread: thread(), settled: false };
    const { el, sent } = await open(state, (path, method) => {
      if (path === "/api/tasks/t-old") return answer(thread({ ...old, chat: { ...old.chat, settled: state.settled } }));
      if (path === "/api/chats/t-old/settle" && method === "POST") return (state.settled = !state.settled, answer({ settled: state.settled }));
      return undefined;
    });
    await act(async () => panel(el).querySelector<HTMLButtonElement>('[aria-label="Chats"]')!.click());
    await act(async () => panel(el).querySelector<HTMLAnchorElement>('a[href$="/c/t-old"]')!.click());
    await settle();
    expect(panel(el).textContent).toContain("Here is a plan.");
    expect(panel(el).querySelector("textarea")).not.toBeNull();
    const button = (name: string) => [...panel(el).querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === name);
    await act(async () => button("Archive")!.click());
    await settle();
    expect(sent.find((s) => s.path === "/api/chats/t-old/settle")?.body).toEqual({ settled: true });
    expect(panel(el).textContent).toContain("Archived");
    await act(async () => button("Unarchive")!.click());
    await settle();
    expect(sent.filter((s) => s.path === "/api/chats/t-old/settle").map((s) => s.body)).toEqual([{ settled: true }, { settled: false }]);
    expect(button("Archive")).not.toBeUndefined();
  });

});

describe("audit: handoffs and late completions", () => {
  const panel = (el: Element) => el.querySelector("#ask-aiden")!;
  const click = (el: Element, label: string) => act(async () => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label)!.click());
  const newChat = async (el: Element) => {
    await act(async () => panel(el).querySelector<HTMLButtonElement>('[aria-label="Chats"]')!.click());
    await click(panel(el), "New chat");
    await settle();
  };

  it("hands the first message of a new chat to the named teammate", async () => {
    const { el, sent } = await open({ thread: thread() });
    await newChat(el);
    const box = panel(el).querySelector<HTMLTextAreaElement>("textarea")!;
    await typeInto(box, "@Max look at #821");
    await enter(box);
    await settle();
    expect(sent.find((s) => s.path === "/api/agents/max/chat" && s.method === "POST")?.body).toEqual({ body: "look at #821", request: expect.stringMatching(UUID) });
    expect(sent.some((s) => s.path === "/api/chats" && s.method === "POST")).toBe(false);
  });

  it("keeps a typed @teammate as the recipient while the roster is still loading", async () => {
    const gate = deferred<ReturnType<typeof answer>>();
    let held = false;
    stubGlobal("EventSource", FakeSource);
    const { el, sent } = await mountApp("#/", (path, method, body) => {
      if (path === "/api/agents" && held) return gate.promise;
      return routes({ thread: thread() })(path, method, body);
    });
    // The roster read the panel opens with is the one that hangs.
    held = true;
    clearCache();
    await key("j", { metaKey: true });
    await settle();
    const box = panel(el).querySelector<HTMLTextAreaElement>("textarea")!;
    await typeInto(box, "@Max look at #821");
    await enter(box);
    await settle();
    expect(sent.some((s) => s.path === "/api/tasks/t-chat/comments" && s.method === "POST")).toBe(false);
    await act(async () => gate.resolve(answer(agents)));
    await settle();
    expect(sent.find((s) => s.path === "/api/agents/max/chat" && s.method === "POST")?.body).toMatchObject({ body: "look at #821" });
  });

  it("leaves the chat the owner opened while a handoff was sending", async () => {
    const reply = deferred<ReturnType<typeof answer>>();
    const state = { thread: thread() };
    const old = thread({ id: "t-old", identifier: "WOR-0", title: "Planning the quarter", comments: [comment("o1", "me", "plan Q1")], chat: { agent: { key: "chief-of-staff", name: "Aiden" }, settled: false } });
    const { el } = await open(state, (path, method) => {
      if (path === "/api/agents/max/chat" && method === "POST") return reply.promise;
      if (path === "/api/tasks/t-old") return answer(old);
      return undefined;
    });
    const box = panel(el).querySelector<HTMLTextAreaElement>("textarea")!;
    await typeInto(box, "@Max look at #821");
    await enter(box);
    await act(async () => openAsk({ chat: "t-old" }));
    await settle();
    await act(async () => reply.resolve(answer({ task: "t-max", comment: "m1" })));
    await settle();
    expect(panel(el).textContent).toContain("plan Q1");
    expect(panel(el).textContent).not.toContain("hi Max");
  });

  it("keeps a replacement New chat draft out of the chat an earlier send created", async () => {
    const reply = deferred<ReturnType<typeof answer>>();
    const { el } = await open({ thread: thread() }, (path, method) => {
      if (path === "/api/chats" && method === "POST") return reply.promise;
      if (path === "/api/tasks/t-new") return answer(thread({ id: "t-new", identifier: "WOR-9", title: "A", comments: [comment("n1", "me", "first")] }));
      return undefined;
    });
    await newChat(el);
    await typeInto(panel(el).querySelector<HTMLTextAreaElement>("textarea")!, "first");
    await enter(panel(el).querySelector("textarea")!);
    // The owner leaves, opens New chat again and writes something else while the first send is in flight.
    await click(panel(el), "Main chat");
    await newChat(el);
    await typeInto(panel(el).querySelector<HTMLTextAreaElement>("textarea")!, "second");
    await act(async () => reply.resolve(answer({ identifier: "WOR-9", task: "t-new", comment: "n1" })));
    await settle();
    expect(localStorage.getItem("draft:new:chief-of-staff")).toBe("second");
    expect(localStorage.getItem("draft:t-new")).toBeNull();
  });

  it("carries words typed after an attachment failed into the chat Open the chat enters", async () => {
    const { el } = await open({ thread: thread() }, (path, method) => {
      if (path === "/api/chats" && method === "POST") return answer({ identifier: "WOR-9", task: "t-new", comment: "n1" });
      if (path === "/api/tasks/t-new/attachments") return answer({ code: "upload_failed", why: "upload refused" }, 422);
      if (path === "/api/tasks/t-new") return answer(thread({ id: "t-new", identifier: "WOR-9", title: "A", comments: [comment("n1", "me", "see the log")] }));
      return undefined;
    });
    await newChat(el);
    const input = panel(el).querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { value: [new File(["log"], "build.log", { type: "text/plain" })], configurable: true });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
    await typeInto(panel(el).querySelector<HTMLTextAreaElement>("textarea")!, "see the log");
    await enter(panel(el).querySelector("textarea")!);
    await settle();
    await typeInto(panel(el).querySelector<HTMLTextAreaElement>("textarea")!, "and the plan");
    await click(panel(el), "Open the chat");
    await settle();
    expect(panel(el).querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("and the plan");
    expect(panel(el).querySelector(".attach-chip")?.textContent).toContain("build.log");
    expect(localStorage.getItem("draft:new:chief-of-staff")).toBeNull();
  });
});

describe("audit: a channel reassigned while open", () => {
  it("asks for a first message again once the list says the agent has no chat", async () => {
    const state = { current: null as string | null };
    const max = { ...agent("max", "Max"), teammate: { job: "Teammate job", sample: "", staff: [], face: null } };
    const sent = stubApi((path, method) => {
      if (path === "/api/agents") return answer({ roster: [max], attention: { failed: [], idle: [], behind: [] } });
      if (path === "/api/agents/max/chats") return answer(chats(state.current));
      if (path === "/api/agents/max/chat" && method === "POST") return (state.current = "t-new", answer({ task: "t-new", comment: "n1" }));
      if (path === "/api/tasks/t-new" && method === "GET") return answer(thread({ id: "t-new", identifier: "WOR-9", title: "A", comments: [comment("n1", "me", "hello")] }));
      if (path === "/api/tasks/t-new/comments" && method === "POST") return answer({ task: "t-new", comment: "c9" });
      return undefined;
    });
    stubGlobal("EventSource", FakeSource);
    const el = await mountNode(createElement(AgentChat, { agent: { key: "max", name: "Max" }, mates: [] }));
    await settle();
    await typeInto(el.querySelector<HTMLTextAreaElement>("textarea")!, "hello");
    await enter(el.querySelector("textarea")!);
    await settle();
    expect(el.textContent).toContain("hello");
    // The task moves to another teammate: this agent's list has no current chat now.
    state.current = null;
    await act(async () => refetchMounted());
    await settle();
    await typeInto(el.querySelector<HTMLTextAreaElement>("textarea")!, "next");
    await enter(el.querySelector("textarea")!);
    await settle();
    expect(sent.filter((s) => s.path === "/api/tasks/t-new/comments" && s.method === "POST")).toHaveLength(0);
    expect(sent.filter((s) => s.path === "/api/agents/max/chat" && s.method === "POST")).toHaveLength(2);
  });
});

describe("roster faces in the Chat tab", () => {
  it("uses the roster's manifest face for the chat speaker", async () => {
    stubGlobal("EventSource", FakeSource);
    const { el } = await mountApp("#/agents/t/chief-of-staff", (path) => {
      if (path === "/api/agents") return answer(agents);
      if (path === "/api/agents/chief-of-staff") return answer(agentPage("chief-of-staff"));
      if (path === "/api/agents/chief-of-staff/chats") return answer(chats("t-chat"));
      if (path === "/api/tasks/t-chat") return answer(thread({ comments: [comment("c1", "me", "hello"), comment("c2", "agent", "Ready", "2026-12-06T08:01:00Z", "chief-of-staff")] }));
      return undefined;
    });
    await settle();
    expect(hasFacePath(el.querySelector(".mate-chat .conv-head .ui-face"), TIE_PATH)).toBe(true);
    expect(hasFacePath(el.querySelector(".mate-chat .msg.agent .msg-who .ui-face"), TIE_PATH)).toBe(true);
  });

  it("resolves heads and replies by agent key when two teammates share a name", async () => {
    stubGlobal("EventSource", FakeSource);
    const alexA = agent("alex-a", "Alex", AIDEN_FACE_KIT);
    const alexB = agent("alex-b", "Alex", MAX_FACE_KIT);
    const roster = [alexA, alexB];
    const chat = thread({
      id: "t-alex", identifier: "WOR-3", title: "Chat with Alex",
      chat: { agent: { key: "alex-b", name: "Alex" }, settled: false },
      comments: [
        comment("c1", "me", "hello"),
        { ...comment("c2", "agent", "From B", "2026-12-06T08:01:00Z"), author: { kind: "agent", name: "Alex", key: "alex-b" } },
        { ...comment("c3", "agent", "From A", "2026-12-06T08:02:00Z"), author: { kind: "agent", name: "Alex", key: "alex-a" } },
        { ...comment("c4", "agent", "From elsewhere", "2026-12-06T08:03:00Z"), author: { kind: "agent", name: "Alex", key: "alex-unknown" } },
      ],
    });
    const { el } = await mountApp("#/agents/t/alex-b", (path) => {
      if (path === "/api/agents") return answer({ roster, attention: { failed: [], idle: [], behind: [] } });
      if (path === "/api/agents/alex-b") return answer({ ...agentPage("alex-b"), profile: alexB });
      if (path === "/api/agents/alex-b/chats") return answer(chats("t-alex"));
      if (path === "/api/tasks/t-alex") return answer(chat);
      return undefined;
    });
    await settle();
    const head = el.querySelector(".mate-chat .conv-head .ui-face");
    expect(hasFacePath(head, BADGE_PATH)).toBe(true);
    expect(hasFacePath(head, TIE_PATH)).toBe(false);
    const replies = [...el.querySelectorAll(".mate-chat .msg.agent .msg-who .ui-face")];
    expect(hasFacePath(replies[0], BADGE_PATH)).toBe(true);
    expect(hasFacePath(replies[0], TIE_PATH)).toBe(false);
    expect(hasFacePath(replies[1], TIE_PATH)).toBe(true);
    expect(hasFacePath(replies[1], BADGE_PATH)).toBe(false);
    expect(hasFacePath(replies[2], TIE_PATH)).toBe(false);
    expect(hasFacePath(replies[2], BADGE_PATH)).toBe(false);
  });

  it("says the running step in words, why a run stopped with one fix, and shows a reply's files with a copy", async () => {
    const running = { id: "run-1", state: "running", startedAt: "2026-12-06T08:00:00Z" };
    const state = { thread: thread({
      comments: [comment("c1", "me", "How did support go?"), comment("c2", "agent", "The comparison is attached.")],
      files: [{ id: "f1", name: "tickets.png", type: "image/png", size: 10, reply: "c2" }, { id: "f2", name: "compare.pdf", type: "application/pdf", size: 245760, reply: "c2" }, { id: "f3", name: "mine.txt", type: "text/plain", size: 1 }],
      attempts: [running], working: true,
    }) };
    const copied: string[] = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t: string) => void copied.push(t) } });
    const { el } = await open(state);
    const reply = el.querySelector("#ask-aiden .msg.agent")!;
    expect(reply.querySelector(".reply-image img")?.getAttribute("src")).toBe("/api/tasks/t-chat/attachments/f1");
    expect(reply.querySelector(".reply-file")?.textContent).toBe("compare.pdfPDF · 240 KB · Open");
    expect(reply.textContent).not.toContain("mine.txt");
    await act(async () => [...reply.querySelectorAll("button")].find((b) => b.textContent === "Copy")!.click());
    expect(copied).toEqual(["The comparison is attached."]);

    await act(async () => streamOf("t-chat").emit("step", { attempt: "run-1", step: { connection: "web", tool: "web_search", access: "read" } }));
    expect(el.querySelector("#ask-aiden .live-row")?.textContent).toContain("Searching the web");
    await act(async () => streamOf("t-chat").emit("open", {}));
    expect(el.querySelector("#ask-aiden .live-row")?.textContent).toContain("is working");

    state.thread = thread({ comments: [comment("c1", "me", "Check the others.")], attempts: [{ ...running, state: "failed", endedAt: "2026-12-06T08:01:00Z", why: "402 insufficient credits" }], failure: { says: "the model account is out of credit", fix: "credit", connection: null } });
    await act(async () => streamOf("t-chat").emit("done", { attempt: "run-1" }));
    await settle();
    const failed = el.querySelector("#ask-aiden .live-row.failed")!;
    expect(failed.querySelector("[role=alert] p")?.textContent).toBe("Aiden stopped: the model account is out of credit.");
    expect([...failed.querySelectorAll(".chat-failed-acts > *")].map((b) => b.textContent)).toEqual(["Add credit", "Try again"]);
    expect(failed.querySelector("details")?.textContent).toContain("402 insufficient credits");
  });
});
