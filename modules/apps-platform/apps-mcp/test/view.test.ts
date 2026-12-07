

import { describe, expect, it } from "bun:test";
import { targetContainer, type Resolve } from "../src/api.js";
import type { Scope, Sign } from "../src/identity.js";
import { parseApp } from "../src/registry.js";
import { isPublicIp, renderArgs, viewApp, viewContent, BROWSER_IMAGE, VIEW_SCRIPT, webView, WEB_NETWORK, type Render, type ViewResult } from "../src/view.js";

const app = (o: object = {}) => parseApp({ name: "roadmap-keeper", repo: "example-org/roadmap-keeper", owner: "app-maintainer", description: "d", health: { url: "http://app:8080/api/health" }, ...o });
const ID = "c".padEnd(64, "0");
const resolve: Resolve = async () => ({ ids: "cccc", inspect: async () => JSON.stringify([{ Id: ID, Config: { Labels: { "com.docker.compose.project": "app-roadmap-keeper", "com.docker.compose.service": "app" } } }]) });
const target = async (a: Parameters<typeof targetContainer>[0], service: string) => ({ network: `container:${await targetContainer(a, service, resolve)}`, host: "127.0.0.1" });
const PAGE: ViewResult = { status: 200, url: "http://127.0.0.1:8080/", title: "Roadmap", timed_out: false, snapshot: '- heading "Roadmap" [level=1]', truncated: false, png: "iVBORw0KGgo=" };
const fake = () => {
  const calls: { network: string; req: object; before?: () => Promise<object> }[] = [];
  const render: Render = async (network, req, before) => (calls.push({ network, req, before }), PAGE);
  return { calls, render };
};
const agent = (key: string, roles: string[] = []) => ({ key, roles });
const TOKEN = "t".repeat(80);
const signed: { app: string; agent: string; scope: Scope }[] = [];
const sign: Sign = (app, agent, scope) => (signed.push({ app, agent, scope }), TOKEN);

describe("app_view", () => {
  it("renders an open app inside its verified container's namespace at 127.0.0.1; role-gated apps need the role", async () => {
    const { calls, render } = fake();
    const audit: object[] = [];
    await viewApp(app(), agent("roadmap-keeper"), { path: "/roadmap?tab=q1", screenshot: true }, { target, render, sign, audit: (o) => audit.push(o) });
    await viewApp(app({ access: { roles: ["finance"] } }), agent("cfo-agent", ["finance"]), { width: 390 }, { target, render, sign });
    expect(calls.map(({ network, req }) => ({ network, req }))).toEqual([
      { network: `container:${ID}`, req: { url: "http://127.0.0.1:8080/roadmap?tab=q1", width: 1280, screenshot: true, web: false } },
      { network: `container:${ID}`, req: { url: "http://127.0.0.1:8080/", width: 390, screenshot: false, web: false } },
    ]);
    // Signed when the renderer is about to start, not when it was queued.
    for (const c of calls) expect(await c.before!()).toEqual({ headers: { "x-aidenhq-identity": TOKEN } });
    expect(audit).toEqual([{ caller: "roadmap-keeper", app: "roadmap-keeper", path: "/roadmap?tab=q1", status: 200 }]);
  });
  it("refuses before rendering: no role, traversal, no health.url, a remote host, a bad width", async () => {
    const { calls, render } = fake();
    const d = { target, render, sign };
    await expect(viewApp(app({ access: { roles: ["finance"] } }), agent("intruder"), {}, d)).rejects.toThrow(/no access/);
    for (const p of ["/a/../admin", "//evil.example/", "http://evil/", "/a#x", "/%2e%2e/x", "a"]) await expect(viewApp(app(), agent("x"), { path: p }, d), p).rejects.toThrow(/bad/);
    await expect(viewApp(app({ health: {} }), agent("x"), {}, d)).rejects.toThrow(/health.url/);
    await expect(viewApp(app({ host: "vps" }), agent("x"), {}, d)).rejects.toThrow(/docker context/);
    await expect(viewApp(app(), agent("x"), { width: 100 }, d)).rejects.toThrow(/width/);
    expect(calls).toEqual([]);
  });
});

describe("app_view identity", () => {
  it("signs a read-only member token for the agent, scoped by the renderer to the app's origin, and never shows it", async () => {
    signed.length = 0;
    const { calls, render } = fake();
    await viewApp(app({ port: 8080, share: { host: "r.example.com", aud: "aud-12345678" } }), agent("scout"), {}, { target, render, sign });
    expect(signed).toEqual([]); // not yet: signing waits for the browser to start
    await calls[0]!.before!();
    expect(signed).toEqual([{ app: "roadmap-keeper", agent: "scout", scope: { role: "member", methods: ["GET", "HEAD"] } }]);
    expect(VIEW_SCRIPT).toContain("ok = new URL(q.url).origin === own"); // per-request origin check
    expect(VIEW_SCRIPT).toMatch(/q\.method !== "GET" && q\.method !== "HEAD"\) return dt\.send\("Fetch\.failRequest"/); // a POST from the page is failed
    expect(VIEW_SCRIPT.indexOf("await guard(")).toBeLessThan(VIEW_SCRIPT.indexOf("await ab(\"open\", r.url)")); // before the first navigation
    const echo: Render = async (_n, _req, before) => (await before!(), { ...PAGE, url: `http://127.0.0.1:8080/?k=${TOKEN}`, title: TOKEN, snapshot: `- text "${TOKEN}"` });
    const r = await viewApp(app(), agent("scout"), {}, { target, render: echo, sign });
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    const boom: Render = async (_n, _req, before) => { await before!(); throw new Error(`failed at ${TOKEN}`); };
    await expect(viewApp(app(), agent("scout"), {}, { target, render: boom, sign })).rejects.not.toThrow(TOKEN);
  });
});

describe("web_view", () => {
  const dns = async (h: string) => (({ "example.com": ["93.184.215.14"], "v6.example": ["2606:4700::1111"], "rebind.example": ["93.184.215.14", "192.168.20.5"], "paperclip": ["172.18.0.4"] }) as Record<string, string[]>)[h]?.map((address) => ({ address })) ?? [];
  it("renders public pages on the computers network; refuses private addresses and non-http(s) URLs before rendering", async () => {
    const { calls, render } = fake();
    const d = { lookup: dns, render };
    await webView("https://example.com/a?b=1", agent("x"), {}, d);
    await webView("http://v6.example/", agent("x"), { screenshot: true }, d);
    expect(calls.map((c) => c.network)).toEqual([WEB_NETWORK, WEB_NETWORK]);
    expect(calls[0]!.req).toEqual({ url: "https://example.com/a?b=1", width: 1280, screenshot: false, web: true });
    for (const u of ["http://127.0.0.1/", "http://10.231.2.1:8200/", "http://172.20.0.2:8080/", "https://192.168.20.5:8443/", "http://100.100.1.2/", "http://169.254.169.254/latest/meta-data", "http://[::1]/", "http://[fd00::1]/", "http://[::ffff:127.0.0.1]/", "http://0.0.0.0/", "http://2130706433/", "http://rebind.example/", "http://paperclip:3100/", "http://nowhere.example/"])
      await expect(webView(u, agent("x"), {}, d), u).rejects.toThrow(/not a public address|doesn't resolve/);
    for (const u of ["file:///etc/passwd", "ftp://example.com/", "javascript:alert(1)", "https://user:pw@example.com/", "not a url", `https://example.com/${"a".repeat(2000)}`]) await expect(webView(u, agent("x"), {}, d), u).rejects.toThrow(/http|too long/);
    expect(calls).toHaveLength(2);
  });
  it("classifies addresses", () => {
    for (const ip of ["8.8.8.8", "93.184.215.14", "2606:4700::1111"]) expect(isPublicIp(ip), ip).toBe(true);
    for (const ip of ["10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.0.1", "100.64.0.1", "100.127.255.255", "127.0.0.1", "169.254.169.254", "0.0.0.0", "224.0.0.1", "255.255.255.255", "198.18.0.1", "::", "::1", "fe80::1", "fc00::1", "ff02::1", "::ffff:8.8.8.8", "64:ff9b::808:808", "2001:db8::1", "2002:a00:1::1", "nonsense"]) expect(isPublicIp(ip), ip).toBe(false);
  });
});

describe("renderer", () => {
  it("runs the host's computer image, non-root, without capabilities, read-only and limited; only the request file is mounted", () => {
    const a = renderArgs(`container:${ID}`, BROWSER_IMAGE);
    const after = (f: string) => a[a.indexOf(f) + 1];
    expect([after("--network"), after("--pull"), after("--cap-drop"), after("--security-opt"), after("--user")]).toEqual([`container:${ID}`, "never", "ALL", "no-new-privileges", "65534:65534"]);
    for (const f of ["--rm", "--init", "--read-only", "--memory", "--cpus", "--pids-limit"]) expect(a).toContain(f);
    expect(a).toContain("-i"); // no file: the caller still passes the request on stdin (the e2e suite)
    expect(a.slice(-4)).toEqual([BROWSER_IMAGE, "node", "-e", VIEW_SCRIPT]);
    expect(BROWSER_IMAGE).toBe("aidenhq/computer:current"); // the host's own build (ops/computer-images.sh), never pulled
    expect(a.join(" ")).not.toMatch(/token|secret|authorization|bearer|-v |--volume|--privileged|--cap-add/i);
    expect(renderArgs(WEB_NETWORK, BROWSER_IMAGE)).toContain(WEB_NETWORK);
    for (const n of ["host", "bridge", "container:abc", "app-roadmap-keeper"]) expect(() => renderArgs(n, BROWSER_IMAGE), n).toThrow(/network/);

    // A request file's read-only bind is the one mount, at the same path inside as the host path it was written to.
    const request = "/repo/data/apps/.platform/.one-shot/render-abc.json";
    const m = renderArgs(`container:${ID}`, BROWSER_IMAGE, VIEW_SCRIPT, request);
    expect(m[m.indexOf("--mount") + 1]).toBe(`type=bind,source=${request},target=${request},readonly`);
    expect(m.slice(-5)).toEqual([BROWSER_IMAGE, "node", "-e", VIEW_SCRIPT, request]);
    expect(m).not.toContain("-i"); // the file replaces stdin: no hijacked attach through the proxy
    expect(m.join(" ")).not.toMatch(/--privileged|--cap-add|-v \/var|--volume/);

    // The answer file is a second bind of its own path, no `readonly` (the helper writes it), and the request stays read-only.
    const answer = "/repo/data/apps/.platform/.one-shot/render-abc.answer";
    const a2 = renderArgs(`container:${ID}`, BROWSER_IMAGE, VIEW_SCRIPT, request, ["--mount", `type=bind,source=${answer},target=${answer}`]);
    expect(a2.filter((x) => x === "--mount")).toHaveLength(2);
    expect(a2).toContain(`type=bind,source=${answer},target=${answer}`);
    expect(a2.slice(-5)).toEqual([BROWSER_IMAGE, "node", "-e", VIEW_SCRIPT, request]);
  });
  it("answers with the fenced snapshot, and the screenshot only when taken", () => {
    const c = viewContent(PAGE);
    expect(c.content[0]!.type).toBe("text");
    const text = (c.content[0] as { text: string }).text;
    expect(text).toContain(`<untrusted_page_accessibility_snapshot>\n${PAGE.snapshot}\n</untrusted_page_accessibility_snapshot>`);
    expect(JSON.parse(text.split("\n")[0]!)).toEqual({ status: 200, url: PAGE.url, title: "Roadmap", timed_out: false, truncated: false });
    expect(c.content[1]).toEqual({ type: "image", data: PAGE.png, mimeType: "image/png" } as never);
    expect(viewContent({ ...PAGE, png: undefined }).content).toHaveLength(1);
  });
});
