// The Apps pages over the apps platform's tools (src/modules/apps-platform): app_list's rows read into the pages' rows, a tool
// that is missing answers an error the page shows, and the sharing and run controls send exactly the owner's writes.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { appsApi } from "../src/modules/apps-platform/apps-api";
import { readApps, readDeploys, readLogs, sharedUrl, whoOpens, writeBuilding, writeFailure } from "../src/modules/apps-platform/data";
import { appStatus } from "../src/modules/apps-platform/apps-model";
import { RunControls } from "../src/modules/apps-platform/RunControls";
import { Sharing } from "../src/modules/apps-platform/Sharing";
import { stubGlobal, unstubAllGlobals } from "./stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  unstubAllGlobals();
});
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

describe("reading the platform's answers", () => {
  it("maps app_list's rows to the pages' rows, with a state in the board's words", () => {
    const { apps, builds } = readApps(listed);
    expect(builds).toEqual([]);
    expect(apps.map((a) => [a.name, a.healthy, a.state])).toEqual([["alpha", true, "healthy"], ["beta", false, "failed"], ["gamma", false, "not deployed"]]);
    expect(apps[0]).toMatchObject({ title: "Alpha", does: "Tracks alphas", owner: "app-maintainer", sha: "a".repeat(40), deployed_at: Date.parse("2026-12-06T10:00:00Z") });
    expect(appStatus(apps.find((a) => a.name === "beta")!)).toEqual({ tone: "failed", word: "Its last deploy failed" });
    // Not a list at all: an error the page shows, never an empty page.
    expect(() => readApps({ error: "x" })).toThrow(/no list of apps/);
  });

  it("reads an app with no deploy on this core yet as pending, and one whose module is not loaded as unknown, never as failures", () => {
    const rows = [
      { name: "delta", module: "apps-platform", owner: "app-maintainer", status: { state: "pending", detail: "app delta has no deploy on this core yet: awaiting its first deploy" }, last: null },
      { name: "eps", module: "apps-platform", owner: "app-maintainer", state: "unknown", detail: "app eps is not ready: its module eps is not loaded (refused)", status: { state: "unknown", detail: "app eps is not ready: its module eps is not loaded (refused)" }, last: null },
    ];
    const { apps } = readApps(rows);
    expect(apps.map((a) => [a.name, a.state])).toEqual([["delta", "pending"], ["eps", "unknown"]]);
    // Neither is the failed/unhealthy word a bare status object used to give them.
    const byName = (n: string) => appStatus(apps.find((a) => a.name === n)!);
    expect(byName("delta")).toEqual({ tone: "idle", word: "Awaiting its first deploy" });
    expect(byName("eps")).toEqual({ tone: "idle", word: "Not ready yet" });
  });

  it("shows an open incident, preferring the app's current readiness over a last deploy that failed", () => {
    const { apps } = readApps([{ name: "zeta", module: "apps-platform", owner: "app-maintainer", state: "unknown", detail: "its module is not loaded", status: { state: "unknown", detail: "its module is not loaded" }, last: { gen: 2, state: "failed", at: "2026-12-06T09:00:00Z" }, incident: { kind: "first_deploy_stalled", detail: "no first deploy landed", opened_at: "2026-12-08T10:00:00Z" } }]);
    // The incident's own field is `opened_at`, and it survives (a bare `at` used to drop it).
    expect(apps[0]?.incident).toEqual({ kind: "first_deploy_stalled", detail: "no first deploy landed", opened_at: "2026-12-08T10:00:00Z" });
    // Not loaded now beats a failed deploy in history: the platform's current word, not "Its last deploy failed".
    expect(appStatus(apps[0]!)).toEqual({ tone: "idle", word: "Not ready yet" });
  });

  it("takes the build records from the rows' `build` (a build-only row is no app), and drops a malformed one", () => {
    const build = { name: "tracker", title: "Tracker", task: "T-9", builder: "claude", stage: "design", updated_at: 5, designs: [{ name: "A", does: "Dense", image: "/x.png" }, { name: 1 }], checks: { code: true } };
    const rows = [{ name: "alpha", status: null, last: null, build }, { name: "bad", status: null, last: null, build_only: true, build: { name: "bad", stage: "plan" } }, { name: "hire", status: null, last: null, build_only: true, build: { ...build, name: "hire", kind: "teammate" } }];
    const { apps, builds } = readApps(rows);
    expect(apps.map((a) => a.name)).toEqual(["alpha"]);
    expect(builds.map((b) => [b.name, b.kind, b.stage])).toEqual([["tracker", "app", "design"], ["hire", "teammate", "design"]]);
    expect(builds[0]?.designs).toEqual([{ name: "A", does: "Dense", image: "/x.png" }]);
    expect(builds[0]?.checks).toEqual({ code: true, review: false, setup: false, live: false });
  });

  it("reads deploys, logs and write failures, and says who opens an app", () => {
    expect(readDeploys({ deploys: [{ gen: 2, sha: null, kind: "rollback", state: "healthy", at: "2026-12-06T10:00:00Z" }, { kind: "x" }] })).toEqual([{ sha: "", at: Date.parse("2026-12-06T10:00:00Z"), by: "Rollback", status: "healthy" }]);
    expect(readLogs({ log: "line" })).toBe("line");
    expect(() => readLogs({})).toThrow();
    expect(writeFailure({ ok: true, gen: 1 })).toBeUndefined();
    // A deploy still building its image did not fail: it goes on by itself.
    expect(writeFailure({ ok: true, building: true, sha: "a".repeat(40) })).toBeUndefined();
    expect(writeBuilding({ ok: true, building: true, sha: "a".repeat(40) })).toBe(true);
    expect(writeBuilding({ ok: true, gen: 1 })).toBe(false);
    expect(writeFailure({ ok: false, detail: "another deploy is running" })).toBe("another deploy is running");
    const none = { app: "a", host: null, aud: null, default_role: "blocked", roles: [] };
    expect(whoOpens(none)).toBeUndefined();
    expect(whoOpens({ ...none, host: "a.example.com" })).toBe("People you add");
    expect(whoOpens({ ...none, host: "a.example.com", default_role: "viewer" })).toBe("Everyone signed in");
    expect(sharedUrl({ ...none, host: "a.example.com" })).toBe("https://a.example.com");
  });
});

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

describe("the run controls", () => {
  it("restarts with one write and its own request id, and a rollback asks twice", async () => {
    const sent: { path: string; body: { request?: string } }[] = [];
    stubGlobal("fetch", vi.fn(async (path: string, init?: { body?: string }) => (sent.push({ path, body: JSON.parse(init?.body ?? "{}") }), ok({ result: { ok: true, app: "alpha", gen: 4 } }))));
    const toasts: string[] = [];
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(createElement(RunControls, { name: "alpha", toast: (t: string) => toasts.push(t), onDone: async () => undefined })));
    const button = (word: string) => [...el.querySelectorAll("button")].find((b) => b.textContent?.startsWith(word))!;
    await act(async () => button("Restart").click());
    await flush();
    expect(sent.map((s) => s.path)).toEqual(["/api/pages/apps/tools/app_restart"]);
    expect(sent[0]?.body.request).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(toasts).toEqual(["Restarted alpha"]);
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
    const toasts: string[] = [];
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(createElement(Sharing, { app: "alpha", access: state, toast: (t: string) => toasts.push(t) })));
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
    expect(toasts).toContain("Sharing saved");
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
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(createElement(Sharing, { app: "alpha", toast: () => {} })));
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
      const el = document.createElement("div");
      document.body.append(el);
      root = createRoot(el);
      await act(async () => root?.render(createElement(PlanPane, { build: { name: "dash", title: "Dash", plan_url: url } as never, kind: "app" })));
      await flush();
      const frame = el.querySelector("iframe")?.getAttribute("src") ?? null;
      act(() => root?.unmount());
      root = undefined;
      el.remove();
      return frame;
    };
    expect(await show(`https://${host}:8447/docs/1`)).toBe(`https://${host}:8447/docs/1`);
    expect(await show("https://primer.example.org/docs/1")).toBeNull();
    if (was) Object.defineProperty(globalThis, "location", was);
  });
});
