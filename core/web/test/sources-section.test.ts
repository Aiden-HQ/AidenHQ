// Connections › Warehouse sources: each scope's standing in words, Resync only where a restart helps, a refused authorisation
// first (its action is Try again), and a vendor's link only when it is a web address.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { clearCache } from "../src/cache";
import { SourcesSection } from "../src/SourcesSection";
import { stubGlobal, unstubAllGlobals } from "./stubs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  unstubAllGlobals();
  clearCache();
});
const row = (o: object) => ({ source: "github", account: "acme", scope: "issues", state: "live", coveredTo: new Date().toISOString(), baselineFrom: null, historyAll: false, fails: 0, error: null, auth: null, behind: false, gap: false, empty: false, why: null, resync: false, ...o });
const wait = () => act(async () => void (await new Promise((r) => setTimeout(r, 30))));

describe("warehouse sources", () => {
  it("reads each scope in words, offers Resync or Try again where it helps, and links only web addresses", async () => {
    const sent: { path: string; method: string }[] = [];
    const sources = [
      row({}),
      row({ source: "gmail", behind: true, resync: true }),
      row({ source: "notion", state: "history", gap: true, resync: true, auth: { cause: "sso", message: { text: "Authorise SSO", untrusted: true }, url: "https://github.com/orgs/acme/sso" } }),
      row({ source: "jira", auth: { cause: "forbidden", message: { text: "Refused", untrusted: true }, url: "javascript:alert(1)" }, resync: true }),
      row({ source: "slack", scope: "a/b", account: "x/y", fails: 3, error: { text: "503", untrusted: true } }),
      row({ source: "bitbucket", state: "retired", why: "bulk ingest is off: the connection keeps only what its features need", resync: true }),
      row({ source: "gitlab", empty: true, resync: true }),
    ];
    stubGlobal("EventSource", class { addEventListener() {} close() {} });
    stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      sent.push({ path, method: init?.method ?? "GET" });
      return { ok: true, status: 200, text: async () => JSON.stringify(path === "/api/connections/sources" ? { sources } : { ok: true }) };
    }));
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(createElement(SourcesSection, { onSignIn: () => {} })));
    await wait();
    const li = (name: string) => [...el.querySelectorAll("li")].find((x) => x.textContent?.startsWith(name))!;
    expect(li("github").textContent).toContain("Up to date");
    expect(li("gmail").textContent).toContain("Behind");
    // Authorisation first, even while a gap is walked: Try again, never Resync.
    expect(li("notion").textContent).toContain("Needs you");
    expect([...li("notion").querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Try again"]);
    expect(li("notion").querySelector("a")?.getAttribute("href")).toBe("https://github.com/orgs/acme/sso");
    expect(li("jira").querySelector("a")).toBeNull();
    expect(li("slack").textContent).toContain("Last pass failed");
    // A scope the bulk rule retired says why; an empty source says its passes report rows over no tables. Both offer Resync.
    expect(li("bitbucket").textContent).toContain("Retired");
    expect(li("bitbucket").textContent).toContain("bulk ingest is off");
    expect(li("bitbucket").textContent).toContain("Ingest everything");
    expect(li("gitlab").textContent).toContain("Empty");
    expect(li("gitlab").textContent).toContain("warehouse tables hold none");
    expect(li("gitlab").textContent).toContain("Ingest everything");
    await act(async () => [...li("gmail").querySelectorAll("button")].find((b) => b.textContent === "Resync")!.click());
    await wait();
    expect(sent.some((s) => s.method === "POST" && s.path === "/api/sources/gmail/acme/issues/resync")).toBe(true);
  });

  it("shows where a scope's baseline started, and calls the epoch all history", async () => {
    const sources = [
      row({ source: "hubspot", scope: "contacts", baselineFrom: "1970-01-01T00:00:00.000Z", historyAll: true }),
      row({ source: "linear", baselineFrom: "2026-12-03T00:00:00.000Z" }),
      row({ source: "jira", historyAll: true }),
      row({ source: "slack", baselineFrom: null }),
    ];
    stubGlobal("EventSource", class { addEventListener() {} close() {} });
    stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ sources }) })));
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(createElement(SourcesSection, { onSignIn: () => {} })));
    await wait();
    const li = (name: string) => [...el.querySelectorAll("li")].find((x) => x.textContent?.startsWith(name))!;
    expect(li("hubspot").textContent).toContain("Baseline: all history.");
    expect(li("linear").textContent).toContain("Baseline from");
    expect(li("jira").textContent).toContain("Baseline: all history (start not recorded).");
    expect(li("slack").textContent).not.toContain("Baseline");
  });
});
