// The Tasks sidebar drawer's Activity list and comment box (web/src/Tasks.tsx): a comment renders as Markdown, so its URLs are
// links, while a milestone stays plain text; the comment box starts a few rows tall and grows with its text. The Activity
// list's own styling is scoped to its items, so a comment's Markdown lists keep their markers.
import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";
import { answer, board, mountApp, settle, unmountApp } from "./app-fixture";

afterEach(unmountApp);

const task = {
  id: "1", identifier: "WOR-1", title: "Plan the offsite", status: "todo", priority: "medium", labels: [], assignee: "me", filedBy: null,
  unread: false, createdAt: "2026-11-25T08:00:00Z", activityAt: "2026-11-26T08:00:00Z", labelIds: [], projectId: null,
};
const issue = {
  ...task, bucket: "today", editable: true, description: "", replyTarget: "me", scheduled: null, recurring: null, files: [], parent: null,
  crew: [], grade: { state: "none", rubric: [] }, about: {}, movedTo: null, working: null,
  comments: [{ id: "c1", body: "See https://example.com/a/very/long/path/that/keeps/going for the plan\n\n1. Restart\n2. Deploy", author: { kind: "me", name: "Alex" }, createdAt: "2026-11-26T08:00:00Z" }],
  milestones: [{ at: "2026-11-25T09:00:00Z", kind: "created", text: "Created" }],
};
const routes = (path: string) =>
  path === "/api/board" ? answer({ ...board, buckets: { ...board.buckets, today: [task] } }) : path === "/api/issues/WOR-1" ? answer(issue) : undefined;

/** Types into the box the way React hears it, then lets the layout effect run. */
const type = (box: HTMLTextAreaElement, text: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, text);
    box.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 0));
  });

describe("the sidebar task drawer", () => {
  it("links a comment's URL but keeps a milestone plain text", async () => {
    const { el } = await mountApp("#/tasks", routes);
    await act(async () => el.querySelector<HTMLButtonElement>(".ui-digest-open")!.click());
    await settle();
    const activity = el.querySelector(".tk-act")!;
    const link = [...activity.querySelectorAll<HTMLAnchorElement>("a")].find((a) => a.textContent?.includes("example.com"));
    expect(link?.getAttribute("href")).toBe("https://example.com/a/very/long/path/that/keeps/going");
    // Only the comment went through Markdown: the milestone's line is still its plain text.
    expect(activity.querySelector(".tk-etext")!.textContent).toContain("Created");
    expect(activity.querySelector(".tk-etext .tk-emd")).toBeTruthy();
    // The comment's own list is inside the entry, not the Activity list itself.
    expect(activity.querySelectorAll(".tk-emd ol > li")).toHaveLength(2);
  });

  it("starts the comment box a few rows tall, grows it with the text and shrinks it back", async () => {
    const { el } = await mountApp("#/tasks", routes);
    await act(async () => el.querySelector<HTMLButtonElement>(".ui-digest-open")!.click());
    await settle();
    const box = el.querySelector<HTMLTextAreaElement>('textarea[aria-label="Write a comment"]')!;
    expect(Number(box.rows)).toBeGreaterThan(1);
    // happy-dom lays nothing out, so the box's own measurements are supplied: six lines then two.
    let scrollHeight = 120;
    Object.defineProperty(box, "scrollHeight", { get: () => scrollHeight, configurable: true });
    await type(box, "one\ntwo\nthree\nfour\nfive\nsix");
    expect(box.style.height).toBe("120px");
    scrollHeight = 40;
    await type(box, "one\ntwo");
    expect(box.style.height).toBe("40px");
    // Empty again after sending: back to the rows the box started with.
    await type(box, "");
    expect(box.style.height).toBe("");
  });
});

// A comment's Markdown lists would lose their markers if the Activity list's `ol`/`li` rules reached them: those stay on
// the list's own direct items, and the Markdown wrapper only passes text through.
const css = readFileSync(join(import.meta.dirname, "../../web/src/tasks.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
describe("the Activity list's styling", () => {
  it("scopes its list rules to its own items", () => {
    expect(css).not.toMatch(/\.tk-act (ol|li)\b/);
    expect(css).toMatch(/\.tk-events > li\b/);
    expect(css).toMatch(/\.tk-etext \.tk-emd \{ display: contents;/);
  });
});
