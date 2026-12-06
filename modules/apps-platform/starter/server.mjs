// App server: serves the built React app (dist/) and its JSON API (node:http; the only runtime dependency is pg, for src/server/db.ts).
// - Data: `import { ready, query, sql } from "./src/server/db.ts"` (node runs the .ts as it is), `await ready()` before listen() applies
//   migrations/*.sql, and `src/server/sources.ts` reads the warehouse sources the app declares. See the README, "Data".
// - GET /api/health answers {ok: true, checks: [http-5xx, unhandled-errors]} (the apps platform's health check; add data
//   checks to `checks`). The two starter checks count 5xx responses and errors that reach the top-level catch over a rolling
//   15 minutes: a failing check is a finding for the app's owner, never an outage, so the route stays HTTP 200 with ok: true.
//   A client that drops mid-upload is not a server error: the catch answers it without counting or logging it.
// - /api/items is the example API: replace ITEMS with the app's real store and keep the shapes the page reads.
// - Every page gets a strict CSP: scripts and styles from 'self' only, plus a fresh nonce for the few <style> tags Radix
//   adds at run time (src/lib/csp.ts reads it from <meta name="csp-nonce">). Never add 'unsafe-inline' or a CDN.
// - On the platform (it sets AIDENHQ_APP) every request but the health check needs a valid signed identity from the gate or
//   apps-mcp (aidenhq-identity.mjs, copied unchanged; docs/design/app-identity.md); the handler reads it as req.user.
//   Without AIDENHQ_APP (local development, tests) the app is open.
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createIdentity } from "./aidenhq-identity.mjs";

const DIST = resolve(process.env.DIST_DIR || fileURLToPath(new URL("./dist/", import.meta.url)));
const PAGES = new Set(["/", "/teams"]); // every client route (ROUTES in src/App.tsx), so a reload answers 200; anything else renders its 404 page
const TYPES = {
  ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
  ".woff2": "font/woff2", ".woff": "font/woff", ".ico": "image/x-icon", ".json": "application/json", ".txt": "text/plain; charset=utf-8",
};

export const csp = (nonce) =>
  `default-src 'self'; script-src 'self'; style-src 'self' 'nonce-${nonce}'; img-src 'self'; font-src 'self'; connect-src 'self'; ` +
  `object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`;
const SECURITY = { "x-content-type-options": "nosniff", "referrer-policy": "same-origin" };

// Sample data so the app renders out of the box and every state can be reviewed. Dates are relative to start-up so the
// demo stays current. Each fact keeps its source.
const DAY = 86400000, now = Date.now();
const day = (d) => new Date(now + d * DAY).toISOString().slice(0, 10);
const ago = (h) => new Date(now - h * 3600000).toISOString();
const src = (id) => ({ label: id, url: `https://tracker.example.com/${id}` });
const LABELS = { "on-track": "On track", "at-risk": "At risk", late: "Late", done: "Done" };
export const STATUSES = Object.keys(LABELS);
const item = (id, name, team, owner, status, due, updatedH, next, ticket, history) => ({
  id, name, team, owner, status, due: day(due), updated: ago(updatedH), next, source: src(ticket),
  history: history.map(([h, text, t]) => ({ at: ago(h), text, source: src(t) })),
});
let ITEMS = [
  item("billing-export", "Billing export", "Payments", "Ana Silva", "on-track", 9, 2, "Ship the CSV export behind the invoices page.", "PAY-412", [[2, "Moved to review", "PAY-412"], [70, "Started", "PAY-412"]]),
  item("search-v2", "Search v2", "Platform", "Dev Patel", "at-risk", 4, 5, "Unblock the indexer migration.", "PLAT-88", [[5, "Status changed from On track to At risk", "PLAT-90"], [48, "Due date moved out by five days", "PLAT-88"]]),
  item("offline-mode", "Offline mode", "Mobile", "Kai Müller", "late", -3, 20, "Agree the sync API contract with Platform.", "MOB-301", [[20, "Missed its due date", "MOB-301"], [120, "Waiting on the sync API", "MOB-299"]]),
  item("refund-flow", "Refund flow", "Payments", "Ana Silva", "on-track", 6, 1, "Final review with Support.", "PAY-398", [[1, "Review requested", "PAY-398"]]),
  item("sso-rollout", "SSO rollout", "Identity", "Lena Ortiz", "on-track", 21, 30, "Enable for the second pilot group.", "ID-57", [[30, "Pilot group one is live", "ID-55"]]),
  item("audit-log", "Audit log", "Identity", "Sam Reed", "at-risk", 2, 8, "Decide the retention period.", "ID-61", [[8, "Retention question raised", "ID-61"]]),
  item("usage-dashboards", "Usage dashboards", "Data", "Mia Chen", "on-track", 14, 26, "Wire the weekly rollups.", "DATA-140", [[26, "Design approved", "DATA-138"]]),
  item("cost-alerts", "Cost alerts", "Data", "Omar Haddad", "late", -1, 40, "Fix the threshold calculation.", "DATA-151", [[40, "Missed its due date", "DATA-151"]]),
  item("push-notifications", "Push notifications", "Mobile", "Kai Müller", "on-track", 11, 3, "Beta to internal testers.", "MOB-318", [[3, "Beta build passed QA", "MOB-318"]]),
  item("api-rate-limits", "API rate limits", "Platform", "Dev Patel", "done", -6, 90, "", "PLAT-71", [[90, "Shipped", "PLAT-71"]]),
  item("invoice-redesign", "Invoice redesign", "Payments", "Noor Aziz", "done", -12, 200, "", "PAY-350", [[200, "Shipped", "PAY-350"]]),
  item("status-page", "Status page", "Platform", "Lena Ortiz", "at-risk", 7, 12, "Pick a hosting option.", "PLAT-95", [[12, "Hosting option still open", "PLAT-95"]]),
];

// The worst case, served on ?seed=worst: a long name with diacritics, a very long email as the owner, a one-letter name,
// a project without an owner, one with an empty history, a team of one project and a team of 1,284. The page must hold up.
const WORST = [
  item("worst-long", "Überprüfung der Zahlungsabwicklung für Kundenkonten in São Paulo, Zürich und Kraków (Phase 2: Wiederholungsversuche)", "Zahlungsverkehr-Übergreifend", "Zoë-Charlotte Ñuñez-Bjørnsdóttir", "at-risk", 3, 4, "Klären, wer die Rückbuchungen für Ägypten freigibt.", "PAY-1", [[4, "Zuständigkeit offen", "PAY-1"]]),
  item("worst-email", "Email owner", "Platform", "very.long.email.address.of.a.contractor+project-updates@subdomain.example-company-with-a-long-name.example.com", "late", -2, 9, "Reply to the vendor.", "PLAT-2", [[9, "Missed its due date", "PLAT-2"]]),
  item("worst-one", "Q", "Solo", "Ø", "on-track", 30, 1, "", "SOLO-1", [[1, "Started", "SOLO-1"]]),
  { ...item("worst-bare", "No owner yet", "Data", "", "on-track", 12, 2, "", "DATA-3", []), history: [] },
  ...Array.from({ length: 1284 }, (_, i) => item(`bulk-${i + 1}`, `Bulk project ${String(i + 1).padStart(4, "0")}`, "Bulk team", "Ana Silva", ["on-track", "at-risk", "late", "done"][i % 4], 5 + (i % 40), i % 90, "", `BULK-${i + 1}`, [])),
];

// The health checks' counting window: rolling, so a burst clears itself once it stops (the platform probes every ~2 minutes), and
// a single old error doesn't keep the check failing forever. Counts reset on restart. Each list is capped so an error storm can't
// grow it without bound; a saturated count still fails the check.
const WINDOW_MS = 15 * 60_000;
const MAX_EVENTS = 10_000;
const events = { "http-5xx": [], "unhandled-errors": [] }; // { at, message? }, oldest first, pruned when the checks are read

// A message only: no stack, no request headers or identity. `/api/health` is unauthenticated, so the message is scrubbed of
// the personal data an error can carry (emails, URLs with credentials, IPs, UUIDs, long identifiers and digit runs) as well
// as anything that looks like a credential. 200 chars.
const message = (e) =>
  String(e?.message ?? e)
    .replace(/[\p{Cc}]+/gu, " ")
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]")
    .replace(/\b(password|passwd|token|secret|api[_-]?key|authorization)\b\s*[:=]\s*\S+/gi, "$1=[redacted]")
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, "[email]")
    .replace(/\/\/[^/@\s]+:[^/@\s]+@/g, "//[redacted]@")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "[id]")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "[ip]")
    .replace(/\b[A-Za-z0-9_-]{24,}\b/g, "[redacted]")
    .replace(/\b\d{6,}\b/g, "[number]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);

const record = (name, event) => {
  const list = events[name];
  list.push(event);
  if (list.length > MAX_EVENTS) list.splice(0, list.length - MAX_EVENTS);
};

/** Records a response's status. Only 5xx counts; the server's response path calls it once per response. */
export const recordStatus = (code) => {
  if (code >= 500 && code <= 599) record("http-5xx", { at: Date.now() });
};

/** Records an error that reached the top-level catch (the ones it logs and answers 500 for). */
export const recordError = (e) => record("unhandled-errors", { at: Date.now(), message: message(e) });

/**
 * A client that hung up while its request was still being read: the catch sees an abort (ECONNRESET / ECONNABORTED), the
 * request never completed, and no response can be sent. That is the client's stop, not a server failure, so it is not
 * counted as an unhandled error (which would turn the check on every dropped upload). A genuine failure keeps the request
 * complete or leaves the socket up, so it still counts.
 */
const clientAborted = (req, res, e) =>
  !req.complete && ["ECONNRESET", "ECONNABORTED"].includes(e?.code) && (req.destroyed || res.destroyed || req.socket?.destroyed === true);

/** The request target's path. A path-only target stays a path (`//x` is an unknown path, which `new URL` would read as an authority); an absolute-form target is parsed. */
const pathOf = (target = "") => {
  if (target.startsWith("/")) return target.split(/[?#]/, 1)[0];
  try {
    return new URL(target).pathname;
  } catch {
    return "/";
  }
};

/** The two checks at `now`: the counts inside the rolling window, and the newest unhandled error's redacted message. */
export const healthChecks = (now = Date.now()) => {
  for (const name of Object.keys(events)) events[name] = events[name].filter((e) => now - e.at < WINDOW_MS);
  const failed = events["unhandled-errors"].at(-1)?.message || null;
  return [
    { name: "http-5xx", ok: events["http-5xx"].length === 0, count: events["http-5xx"].length, sample: null },
    { name: "unhandled-errors", ok: events["unhandled-errors"].length === 0, count: events["unhandled-errors"].length, sample: failed },
  ];
};

const json = (res, code, body) => (res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", ...SECURITY }), res.end(JSON.stringify(body)));

async function body(req) {
  let size = 0, chunks = [];
  for await (const c of req) if ((size += c.length) > 4096) throw Object.assign(new Error("too large"), { status: 413 }); else chunks.push(c);
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw Object.assign(new Error("bad json"), { status: 400 }); }
}

async function api(req, res, path) {
  if (path === "/api/items" && req.method === "GET") return json(res, 200, { items: new URL(req.url, "http://localhost").searchParams.get("seed") === "worst" ? WORST : ITEMS });
  const m = /^\/api\/items\/([\w-]+)$/.exec(path);
  const found = m && ITEMS.find((i) => i.id === m[1]);
  if (m && !found) return json(res, 404, { error: "No project with that id." });
  if (found && req.method === "GET") return json(res, 200, found);
  if (found && req.method === "PATCH") {
    if (!String(req.headers["content-type"]).startsWith("application/json")) return json(res, 415, { error: "Send JSON." });
    const input = await body(req);
    const status = input && typeof input === "object" ? input.status : undefined;
    if (!STATUSES.includes(status)) return json(res, 400, { error: `Status must be one of ${STATUSES.join(", ")}.` });
    const next = { ...found, status, updated: new Date().toISOString(), history: [{ at: new Date().toISOString(), text: `Status changed from ${LABELS[found.status]} to ${LABELS[status]}`, source: found.source }, ...found.history] };
    ITEMS = ITEMS.map((i) => (i.id === found.id ? next : i));
    return json(res, 200, next);
  }
  return json(res, m ? 405 : 404, { error: m ? "Method not allowed." : "Not found." });
}

let indexHtml;
async function page(res, code) {
  indexHtml ??= await readFile(join(DIST, "index.html"), "utf8");
  const nonce = randomBytes(18).toString("base64");
  res.writeHead(code, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": csp(nonce), ...SECURITY });
  res.end(indexHtml.replace("__CSP_NONCE__", nonce));
}

async function asset(res, path) {
  const file = normalize(join(DIST, path));
  if (!file.startsWith(DIST + "/") || file.endsWith("index.html")) return false;
  try {
    const data = await readFile(file);
    const cache = path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "public, max-age=300";
    res.writeHead(200, { "content-type": TYPES[extname(file)] || "application/octet-stream", "cache-control": cache, ...SECURITY });
    res.end(data);
    return true;
  } catch { return false; }
}

const protect = process.env.AIDENHQ_APP ? createIdentity().protect : (h) => h;
const handler = protect(async (req, res) => {
  try {
    const path = pathOf(req.url);
    if (path === "/api/health") return json(res, 200, { ok: true, checks: healthChecks() });
    if (path.startsWith("/api/")) return await api(req, res, path);
    if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: "Method not allowed." });
    if (await asset(res, path)) return;
    return await page(res, PAGES.has(path) ? 200 : 404);
  } catch (e) {
    if (e.status) return json(res, e.status, { error: e.message });
    if (clientAborted(req, res, e)) return;
    console.error(e);
    recordError(e);
    if (!res.headersSent) json(res, 500, { error: "Something failed on the server. Try again in a moment." });
  }
}, { health: "/api/health" });

// Every response, whatever wrote it (the routes, the catch, the identity wrapper's own 401/503), is counted once here.
export const server = createServer((req, res) => {
  res.on("finish", () => recordStatus(res.statusCode));
  return handler(req, res);
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 8080);
  server.listen(port, process.env.HOST || "0.0.0.0", () => console.log(`listening on ${port}`));
}
