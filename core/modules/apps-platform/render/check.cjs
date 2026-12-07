// app_check's look at an app from its own network: the identity gate's requests and the quality checks its health path
// reports (plain HTTP, no browser), then its pages in the browser. Input { origin, headers, app, probes: [{ method, path,
// forged }], health_path, pages: [{ path }] }; answers { probes: [{ status }], quality, pages: PageFacts[], error? }.
const results = [];
const answers = { probes: [], quality: null, pages: results };
// The job's own budget, when the kernel gives one (a caller with a deadline), wins over the script's: it answers before the launcher stops it.
setTimeout(() => out({ ...answers, error: "the check timed out" }), Math.min(VARS.checkTimeoutMs, input().budget_ms || Infinity) - 2000);
const cap = (a, n) => a.slice(0, n).map((s) => typeof s === "string" ? s.slice(0, 300) : s);
// A token for the app that is well formed in every way (the platform's own kid, fresh times, an agent subject) but signed
// by a throwaway key: only a signature check refuses it.
function forged(app, real) {
  const { generateKeyPairSync, sign } = require("node:crypto");
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  // ignore: without a real token's header the forgery names a kid of its own
  let kid = "aidenhq-forged-probe"; try { kid = JSON.parse(Buffer.from(String(real).split(".")[0], "base64url").toString()).kid || kid; } catch {}
  const iat = Math.floor(Date.now() / 1000);
  const body = b64({ alg: "EdDSA", kid, typ: "JWT" }) + "." + b64({ iss: "aidenhq-apps", aud: app, sub: "agent:deploy-check", kind: "agent", email: "", name: "deploy-check", role: "admin", idp: "aidenhq-apps", iat, exp: iat + 300 });
  return body + "." + sign(null, Buffer.from(body), generateKeyPairSync("ed25519").privateKey).toString("base64url");
}
// One request, never following a redirect: its status, or 0 when nothing answered within 5 s.
// `read`: the body too, at most 200 kB (read as it streams); otherwise the body is dropped unread.
const ask = (url, o, read) => fetch(url, { ...o, redirect: "manual", signal: AbortSignal.timeout(5000) }).then(async (res) => {
  if (!read || !res.body) { res.body && res.body.cancel().catch(() => {}); return { status: res.status, body: "" }; }
  const chunks = []; let size = 0;
  try { for await (const c of res.body) { size += c.length; if (size > 200000) { res.body.cancel().catch(() => {}); return { status: res.status, body: null }; } chunks.push(c); } } catch { return { status: res.status, body: undefined }; }
  return { status: res.status, body: Buffer.concat(chunks).toString("utf8") };
}, () => ({ status: 0, body: "" }));
(async () => {
  try {
    const r = input();
    const header = Object.keys(r.headers || {})[0] || "x-aidenhq-identity";
    const fake = forged(r.app, (r.headers || {})[header]);
    for (const p of r.probes || []) answers.probes.push({ status: (await ask(r.origin + p.path, { method: p.method, headers: p.forged ? { [header]: fake } : {} })).status });
    if (r.health_path) {
      // The health path answers without an identity; its `checks` (if any) are the app's quality checks.
      // `quality_error`: the checks couldn't be read, which is never "the app has none".
      const h = await ask(r.origin + r.health_path, { method: "GET" }, true);
      if (!h.status || h.status >= 400) answers.quality_error = h.status ? "the health path answered " + h.status : "the health path didn't answer";
      else if (h.body === null) answers.quality_error = "the health answer is larger than 200 kB";
      else if (h.body === undefined) answers.quality_error = "the health answer was cut short";
      // ignore: the error is said in quality_error
      else try { const j = JSON.parse(h.body); answers.quality = j && j.checks !== undefined ? JSON.stringify(j.checks).slice(0, 100000) : null; } catch { answers.quality_error = "the health answer isn't JSON"; }
    }
    if (!r.pages || !r.pages.length) return out(answers);
    await ab("open"); // the launch, on about:blank
    await within(ab("set", "viewport", "1280", "900"), 3000, null); // desktop, as app_view's default (the front page's screenshot)
    const dt = await devtools();
    await guard(dt, r.headers || {}, r.origin); // read-only, the identity only on the app's own origin
    let f = null; // the page being read; after its stylesheets are read nothing more is collected
    const live = () => f && !f.read;
    const urls = new Map();
    const log = (t) => {
      if (!live()) return;
      if (/Content Security Policy/i.test(t)) f.csp.push(t);
      else if (!/^Failed to load resource/.test(t)) f.console.push(t); // load failures are judged by resource type below
    };
    dt.on["Runtime.consoleAPICalled"] = (p) => { if (p.type === "error") log(p.args.map((a) => a.value !== undefined ? String(a.value) : a.description || "").join(" ")); };
    dt.on["Log.entryAdded"] = ({ entry }) => { if (entry.level === "error") log(entry.text); };
    dt.on["Runtime.exceptionThrown"] = ({ exceptionDetails: d }) => { if (live()) f.console.push(String((d.exception && d.exception.description) || d.text).split("\n")[0]); };
    dt.on["Network.requestWillBeSent"] = (p) => urls.set(p.requestId, p.request.url);
    const main = await tab(dt, ["Network", "Log", "Runtime"]);
    const isPage = (p) => p.type === "Document" && p.frameId === main;
    dt.on["Network.responseReceived"] = (p) => {
      if (!live()) return;
      const res = p.response;
      if (isPage(p)) { f.status = res.status; f.contentType = Object.entries(res.headers || {}).find(([k]) => k.toLowerCase() === "content-type")?.[1] || ""; }
      else if (res.status >= 400) f.failed.push({ type: String(p.type || "other").toLowerCase(), url: res.url, why: String(res.status) });
    };
    // Aborted loads (a navigation away under a request) say nothing about the page.
    dt.on["Network.loadingFailed"] = (p) => { if (live() && !isPage(p) && !/ERR_ABORTED/.test(p.errorText || "")) f.failed.push({ type: String(p.type || "other").toLowerCase(), url: urls.get(p.requestId) || "", why: p.blockedReason ? "blocked:" + p.blockedReason : p.errorText || "failed" }); };
    for (const p of r.pages) {
      // The last page is left first (a blank page), so nothing it still does lands on the next one.
      if (results.length) await within(ab("open", "about:blank"), 3000, null);
      f = { path: p.path, csp: [], console: [], failed: [], sheets: [] };
      results.push(f);
      try {
        await ab("open", r.origin + p.path); // to the load event, within PAGE_TIMEOUT_MS (the launch's default)
      } catch (e) {
        if (timedOut(e)) f.timedOut = true;
        else { f.error = line(e).slice(0, 200); f.read = true; continue; }
      }
      // A blocked or failed sheet still has a CSSStyleSheet, empty or unreadable: a same-origin sheet applied when its rules
      // read and there are some; a cross-origin sheet's rules can't be read, so there a sheet object is all we can see.
      const sheets = await within(ab("eval", "JSON.stringify([...document.querySelectorAll('link[rel~=\"stylesheet\"]')].map((l) => { let applied = !!l.sheet; if (applied && new URL(l.href, location.href).origin === location.origin) { try { applied = l.sheet.cssRules.length > 0; } catch { applied = false; } } return { href: l.href, applied }; }))"), 2000, {});
      try { f.sheets = JSON.parse(sheets.result || "[]"); } catch { f.sheets = []; }
      f.read = true;
      // The front page's desktop screenshot (app_view's size) is kept for the board's Live stage; taken after the facts are read (within a short budget of its own).
      if (p.path === "/" && !f.error && !f.timedOut && f.status < 400 && await within(ab("screenshot", "/tmp/check.png"), 3000, null)) f.png = readFileSync("/tmp/check.png").toString("base64");
      f.csp = cap(f.csp, 5); f.console = cap(f.console, 5); f.failed = f.failed.slice(0, 10); f.sheets = f.sheets.slice(0, 20);
    }
    out(answers);
  } catch (e) {
    out({ ...answers, error: line(e) });
  }
})();
