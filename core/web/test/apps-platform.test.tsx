// The Apps pages over the apps platform's tools (src/modules/apps-platform): app_list's rows read into the pages' rows, a tool
// that is missing answers an error the page shows, and the sharing and run controls send exactly the owner's writes.
import { describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { appsApi } from "../src/modules/apps-platform/apps-api";
import { RunControls } from "../src/modules/apps-platform/RunControls";
import { Sharing } from "../src/modules/apps-platform/Sharing";
import { stubGlobal } from "./stubs";
import { useQuery } from "../src/cache";
import { APP_QUERIES } from "../src/modules/apps-platform/hooks";
import { until } from "../../test/until";
import { fakeEvents, mountNode, toastTexts, unmount } from "./render";

const flush = async () => {
  for (let i = 0; i < 6; i++) await act(async () => void (await Promise.resolve()));
};
const ok = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
const failed = (status: number, body: unknown) => ({ ok: false, status, text: async () => JSON.stringify(body) });

const listed = [
  { name: "alpha", module: "apps-platform", owner: "app-maintainer", title: "Alpha", description: "Tracks alphas", status: { gen: 3, state: "running", healthy: true, restarts: 0, exitCode: null, oom: false }, last: { gen: 3, image: "img@sha256:1", sha: "a".repeat(40), kind: "deploy", state: "healthy", detail: null, at: "2026-12-06T10:00:00Z" } },
  { name: "beta", module: "apps-platform", owner: "app-maintainer", title: "Beta", description: "", status: null, last: { gen: 1, image: "img@sha256:2", sha: null, kind: "deploy", state: "failed", detail: "never healthy", at: "2026-12-06T09:00:00Z" } },
  { name: "gamma", module: "apps-platform", owner: "velocity-analyst", title: "Gamma", description: "", status: null, last: null },
  { nope: true },
];

describe("the page's tool calls", () => {
  it("calls a tool through the page route, a write with its request id, and a missing tool is an error", async () => {
    const sent: { path: string; body: unknown }[] = [];
    stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: { body?: string }) => {
        sent.push({ path, body: init?.body ? JSON.parse(init.body) : undefined });
        if (path.endsWith("/app_list")) return ok({ result: listed });
        if (path.endsWith("/app_restart")) return ok({ result: { ok: false, app: "alpha", detail: "app alpha has no healthy generation to restart: deploy it" } });
        return failed(403, { code: "not_declared", why: "apps serves no tool app_logs" });
      }),
    );
    expect((await appsApi.list()).apps).toHaveLength(3);
    expect((await appsApi.run("app_restart", "alpha", "11111111-2222")).failure).toMatch(/no healthy generation/);
    await expect(appsApi.logs("alpha")).rejects.toThrow(/serves no tool/);
    expect(sent.map((s) => s.path)).toEqual(["/api/pages/apps/tools/app_list", "/api/pages/apps/tools/app_restart", "/api/pages/apps/tools/app_logs"]);
    expect(sent[0]?.body).toEqual({ arguments: {} });
    expect(sent[1]?.body).toEqual({ arguments: { name: "alpha" }, request: "11111111-2222" });
  });
});

describe("teammate builds", () => {
  it("are read again on an apps event, never on a timer", async () => {
    let stage = "plan";
    const row = () => ({ name: "scout", kind: "teammate", title: "Scout", task: "WOR-5", builder: "fleet", stage, updated_at: 1 });
    stubGlobal("fetch", vi.fn(async (path: string) => (path.endsWith("/app_list") ? ok({ result: [{ name: "scout", build_only: true, build: row() }] }) : failed(404, {}))));
    const events = fakeEvents();
    const Probe = () => createElement("p", null, useQuery(APP_QUERIES.teammateBuilds).data?.builds[0]?.stage ?? "none");
    const el = await mountNode(createElement(Probe));
    await flush();
    expect(el.textContent).toBe("plan");
    stage = "live";
    await events.emit("apps");
    // Events settle into one read after a quiet moment.
    await until("the build read again", async () => (await flush(), el.textContent === "live"));
  });
});

describe("the run controls", () => {
  it("restarts with one write and its own request id, and a rollback asks twice", async () => {
    const sent: { path: string; body: { request?: string } }[] = [];
    stubGlobal("fetch", vi.fn(async (path: string, init?: { body?: string }) => (sent.push({ path, body: JSON.parse(init?.body ?? "{}") }), ok({ result: { ok: true, app: "alpha", gen: 4 } }))));
    const el = await mountNode(createElement(RunControls, { name: "alpha", onDone: async () => undefined }));
    const button = (word: string) => [...el.querySelectorAll("button")].find((b) => b.textContent?.startsWith(word))!;
    await act(async () => button("Restart").click());
    await flush();
    expect(sent.map((s) => s.path)).toEqual(["/api/pages/apps/tools/app_restart"]);
    expect(sent[0]?.body.request).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(toastTexts()).toEqual(["Restarted alpha"]);
    await act(async () => button("Roll back").click());
    await flush();
    expect(sent.map((s) => s.path)).toEqual(["/api/pages/apps/tools/app_restart", "/api/pages/apps/tools/app_rollback"]);
    expect(sent[0]?.body.request).not.toBe(sent[1]?.body.request);
  });
});

describe("the sharing controls", () => {
  it("saves the address and default role, adds a person (the Board lower-cases the email), and removes one", async () => {
    const sent: { path: string; body: unknown }[] = [];
    const state = { app: "alpha", host: null as string | null, aud: null, default_role: "blocked", roles: [{ email: "ana@example.com", role: "viewer" }] };
    stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
        if (path.startsWith("/api/pages/")) return ok({ result: [] });
        if (init?.method === "POST") sent.push({ path, body: JSON.parse(init.body ?? "{}") });
        return ok(path === "/api/app-access" ? { apps: [state] } : state);
      }),
    );
    const el = await mountNode(createElement(Sharing, { app: "alpha", access: state }));
    expect(el.textContent).toContain("not shared: only you open it");
    await act(async () => [...el.querySelectorAll("button")].find((b) => b.textContent === "Change who can open it")!.click());
    const set = (input: HTMLInputElement | HTMLSelectElement, value: string) => {
      const proto = input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
    };
    await act(async () => set(el.querySelector<HTMLInputElement>('input[placeholder="tracker.example.com"]')!, " alpha.team.example.com "));
    await act(async () => set(el.querySelectorAll<HTMLSelectElement>("select")[0]!, "member"));
    await act(async () => el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    await flush();
    expect(sent[0]).toEqual({ path: "/api/apps/alpha/access", body: { host: "alpha.team.example.com", default_role: "member" } });
    expect(toastTexts()).toContain("Sharing saved");
    // A person is added through the roles route and cleared with null.
    await act(async () => [...el.querySelectorAll("button")].find((b) => b.textContent === "Change who can open it")!.click());
    await act(async () => set(el.querySelector<HTMLInputElement>('input[type="email"]')!, " Bo@Example.COM "));
    await act(async () => el.querySelectorAll("form")[1]!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    await flush();
    await act(async () => el.querySelector<HTMLButtonElement>('button[aria-label="Clear the role of ana@example.com"]')!.click());
    await flush();
    expect(sent.slice(1)).toEqual([
      { path: "/api/apps/alpha/roles", body: { email: "Bo@Example.COM", role: "member" } },
      { path: "/api/apps/alpha/roles", body: { email: "ana@example.com", role: null } },
    ]);
  });

  it("keeps the share form closed until the stored access has loaded, so Save cannot unshare the app", async () => {
    const el = await mountNode(createElement(Sharing, { app: "alpha" }));
    expect(Array.from(el.querySelectorAll("button")).find((b) => b.textContent === "Change who can open it")?.disabled).toBe(true);
  });
});

describe("the Studio's Plan pane", () => {
  it("frames a Primer at the board's own host name on any port (the module door), and opens any other host in its own tab", async () => {
    const { PlanPane } = await import("../src/modules/apps-platform/Studio");
    const host = "board.example.test";
    const was = Object.getOwnPropertyDescriptor(globalThis, "location");
    Object.defineProperty(globalThis, "location", { configurable: true, value: { hostname: host, origin: `https://${host}`, protocol: "https:" } });
    const show = async (url: string) => {
      const el = await mountNode(createElement(PlanPane, { build: { name: "dash", title: "Dash", plan_url: url } as never, kind: "app" }));
      await flush();
      const frame = el.querySelector("iframe")?.getAttribute("src") ?? null;
      unmount();
      el.remove();
      return frame;
    };
    expect(await show(`https://${host}:8447/docs/1`)).toBe(`https://${host}:8447/docs/1`);
    expect(await show("https://primer.example.org/docs/1")).toBeNull();
    if (was) Object.defineProperty(globalThis, "location", was);
  });
});

describe("the Studio's first request", () => {
  it("resumes at the failed attachment on retry instead of filing a second request", async () => {
    const { Studio } = await import("../src/modules/apps-platform/Studio");
    const calls: string[] = [];
    let uploads = 0;
    stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
        calls.push(`${init?.method ?? "GET"} ${path}`);
        if (path === "/api/agents") return ok({ roster: [{ key: "app-maintainer", name: "App builder", teammate: null }], attention: { failed: [], idle: [], behind: [] } });
        if (path === "/api/chats") return ok({ identifier: "WOR-1", task: "t-1" });
        if (path === "/api/tasks/t-1/attachments") return ++uploads === 1 ? failed(422, { code: "upload_failed", why: "upload refused" }) : ok({ id: "f1" });
        return failed(404, {});
      }),
    );
    const data = { apps: [{ name: "alpha", title: "Alpha" } as never], builds: [] };
    const el = await mountNode(createElement(Studio, { name: "alpha", data, error: "", mates: [] }));
    await flush();
    const input = el.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { value: [new File(["log"], "build.log", { type: "text/plain" })], configurable: true });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
    const box = el.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "make it blue");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const send = async () => {
      await act(async () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
      await flush();
    };
    await send();
    await send();
    expect(calls.filter((c) => c === "POST /api/chats")).toHaveLength(1);
    expect(calls.filter((c) => c === "POST /api/tasks/t-1/attachments")).toHaveLength(2);
    expect(calls.some((c) => c.includes("/api/tasks/t-2"))).toBe(false);
  });
});
