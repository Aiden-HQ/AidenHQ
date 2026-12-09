// What the canary renderer starts with (the apps platform's render kit, trimmed to what canary.cjs uses), run as `node -e`
// in the computer image as one launcher job: its request is the file /aidenhq-in/input.json, its answer the file
// /aidenhq-out/result.json. agent-browser drives the image's Chrome: one daemon and browser for the job, its launch options
// only in the environment so every command shares the one launch, Chrome's background services off and no version check.
// The DevTools socket carries what agent-browser doesn't: the page's own network log. Losing it ends the run with an error.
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
