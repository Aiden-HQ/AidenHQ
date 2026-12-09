// The frame on Board API G (web/src/App.tsx, Brief.tsx): today's brief from Home.brief opens on `b` and is marked read through
// the task's close route, the help lists the key, and a tab on an older build offers the reload.
import { afterEach, describe, expect, it } from "bun:test";
import { act } from "react";
import { resetEventsForTest } from "../src/events";
import { answer, home, key, mountApp, settle, unmountApp } from "./app-fixture";

const brief = { task: "b1", identifier: "WOR-77" };
const task = { id: "b1", identifier: "WOR-77", title: "Daily brief", description: "# Your brief\n\nThree things need you.", status: "open", priority: "none", labels: [], comments: [], files: [], parentRef: null, children: [], waiting: null, decisions: [], attempts: [], mergedInto: null };
const withBrief = (path: string, method: string) => {
  if (path === "/api/home" && method === "GET") return answer({ ...home, brief });
  if (path === "/api/tasks/b1" && method === "GET") return answer(task);
  if (path === "/api/tasks/b1/close" && method === "POST") return answer({ ok: true });
  return undefined;
};

afterEach(() => {
  unmountApp();
  resetEventsForTest();
  document.querySelectorAll("script[data-test-boot]").forEach((s) => s.remove());
  location.hash = "";
});

describe("today's brief", () => {
  it("opens on b, shows the brief task's words, and Mark read closes the task as done", async () => {
    const { el, sent } = await mountApp("#/", withBrief);
    await key("b");
    expect(location.hash).toBe("#/brief");
    const drawer = el.querySelector(".drawer.brief")!;
    expect(drawer.textContent).toContain("WOR-77");
    expect(drawer.querySelector(".brief-md")?.textContent).toContain("Your brief");
    await act(async () => [...drawer.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Mark read")!.click());
    await settle();
    expect(sent.filter((s) => s.path === "/api/tasks/b1/close" && s.method === "POST").map((s) => s.body)).toEqual([{ as: "done" }]);
    expect(el.querySelector(".drawer.brief")).toBeNull();
    expect(sent.some((s) => s.path.startsWith("/api/issues/"))).toBe(false);
  });

});

describe("a member on the owner's Board", () => {
  it("says the Board is the owner's and offers Sign out, not a connectivity splash", async () => {
    const refused = answer({ code: "not_owner", why: "only the owner uses the board" }, 403);
    const { el, sent } = await mountApp("#/", (path, method) => {
      if (path === "/api/session") return answer({ user: "u2", name: "Sam", role: "member", ready: true, login: "password", build: "" });
      if (path === "/api/sign-out" && method === "POST") return answer({ ok: true });
      if (path.startsWith("/api/") && !path.startsWith("/api/sign-out")) return refused;
      return undefined;
    });
    expect(el.textContent).toContain("This Board is for the owner. You're signed in as Sam.");
    expect(el.textContent).not.toContain("Can't reach the board");
    const buttons = [...el.querySelectorAll("button")];
    expect(buttons.map((b) => b.textContent)).toEqual(["Sign out"]);
    await act(async () => buttons[0]!.click());
    expect(sent.some((x) => x.path === "/api/sign-out" && x.method === "POST")).toBe(true);
  });
});
