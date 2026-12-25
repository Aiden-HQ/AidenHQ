// What every renderer script starts with (app_view, web_view and app_check's page check), run as `node -e` in the computer
// image as one of the launcher's jobs: its request is the file /aidenhq-in/input.json, its answer the file
// /aidenhq-out/result.json (the launcher's job contract). agent-browser drives the image's Chrome: one daemon and browser
// for the job, its launch options only in the environment so every command shares the one launch, Chrome's background
// services off (they only slow a one-shot render) and no version check. timeout is the launch's default for each
// navigation and wait. The DevTools socket carries what agent-browser doesn't: the read-only request guard with the
// identity header on the page's own origin only, and the page's own event log. Losing that socket ends the render with an
// error, never a render without the guard.
const { execFile } = require("node:child_process");
const { readFileSync, writeFileSync } = require("node:fs");
const CHROME_ARGS = ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--disable-extensions", "--disable-component-extensions-with-background-pages", "--disable-background-networking", "--disable-component-update", "--disable-default-apps", "--disable-sync", "--no-first-run", "--no-default-browser-check", "--disable-features=Translate,OptimizationHints,MediaRouter,DialMediaRouteProvider"];
Object.assign(process.env, { AGENT_BROWSER_ARGS: CHROME_ARGS.join("\n"), AGENT_BROWSER_NO_VERSION_CHECK: "1", AGENT_BROWSER_DEFAULT_TIMEOUT: String(VARS.timeout) });
let done = false; // one answer: the first wins
const out = (o) => { if (done) return; done = true; writeFileSync("/aidenhq-out/result.json", JSON.stringify(o)); process.exit(0); };
const input = () => JSON.parse(readFileSync("/aidenhq-in/input.json", "utf8"));
const line = (e) => String((e && e.message) || e).split("\n")[0].slice(0, 300);
const ab = (...a) => new Promise((ok, no) => execFile("agent-browser", [...a, "--json"], { encoding: "utf8", maxBuffer: 64 << 20 }, (e, so) => {
  let r; try { r = JSON.parse(so); } catch { return no(new Error(line(e || "agent-browser gave no answer"))); }
  return r.success ? ok(r.data || {}) : no(new Error(r.error || a[0] + " failed"));
}));
const timedOut = (e) => /timed out/i.test(line(e));
// A page that never settles (polling, streaming, or a dropped connection) still gets read: each step has its own limit.
const within = (p, ms, fallback) => Promise.race([p.catch(() => fallback), new Promise((ok) => setTimeout(() => ok(fallback), ms))]);
async function devtools() {
  const { cdpUrl } = await ab("get", "cdp-url");
  const ws = new WebSocket(cdpUrl);
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error("the browser's DevTools socket didn't open")); });
  ws.onclose = () => out({ error: "lost the browser's DevTools socket" });
  let n = 0;
  const pending = new Map(), on = {};
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); return m.error ? p.no(new Error(m.error.message)) : p.ok(m.result); }
    if (on[m.method]) on[m.method](m.params);
  };
  const send = (method, params = {}, sessionId) => new Promise((ok, no) => { const id = ++n; pending.set(id, { ok, no }); ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); });
  return { send, on };
}
// A render of one of the apps goes to the gate's pass door (`gate`, the job's one host entry on a network with no DNS): Chrome
// is handed its address rather than left to resolve the name. Before the launch.
async function reach(url) {
  if (new URL(url).hostname !== "gate") return;
  const { address } = await require("node:dns").promises.lookup("gate", { family: 4 });
  process.env.AGENT_BROWSER_ARGS += "\n--host-resolver-rules=MAP gate " + address;
}
// Reads only: a non-GET/HEAD request is failed (the page never writes); the headers go to the page's own origin alone, per
// request (redirects and subresources included). Browser-wide, before the first navigation.
async function guard(dt, headers, own) {
  dt.on["Fetch.requestPaused"] = ({ requestId, request: q }) => {
    // ignore: the page's request is already gone
    if (q.method !== "GET" && q.method !== "HEAD") return dt.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }).catch(() => {});
    // ignore: a url that doesn't parse is not the app's own origin
    let ok = false; try { ok = new URL(q.url).origin === own; } catch {}
    // ignore: the page's request is already gone
    dt.send("Fetch.continueRequest", ok ? { requestId, headers: Object.entries({ ...q.headers, ...headers }).map(([name, value]) => ({ name, value: String(value) })) } : { requestId }).catch(() => {});
  };
  await dt.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
}
// The tab agent-browser drives (launched on about:blank): its target id (also its main frame's id), with a DevTools session on
// it. With "Page", settled(ms) says whether the page's network went idle (Chrome's own networkIdle: 500 ms without requests).
let idle = false;
const idlers = [];
const settled = (ms) => idle ? Promise.resolve(true) : new Promise((ok) => { const t = setTimeout(() => ok(false), ms); idlers.push(() => { clearTimeout(t); ok(true); }); });
async function tab(dt, domains) {
  const { tabs } = await ab("tab", "list");
  const targetId = (tabs.find((t) => t.active) || tabs[0]).targetId;
  const { sessionId } = await dt.send("Target.attachToTarget", { targetId, flatten: true });
  for (const d of domains) await dt.send(d + ".enable", {}, sessionId);
  if (domains.includes("Page")) {
    dt.on["Page.lifecycleEvent"] = (p) => {
      if (p.frameId !== targetId) return;
      if (p.name === "init") idle = false;
      if (p.name === "networkIdle") { idle = true; idlers.splice(0).forEach((f) => f()); }
    };
    await dt.send("Page.setLifecycleEventsEnabled", { enabled: true }, sessionId);
  }
  return targetId;
}
