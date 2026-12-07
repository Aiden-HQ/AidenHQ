// app_check's judges (ported from apps-mcp checks.ts and quality.ts): a light look at a running app, not QA.
//   health    the launcher's own probe of the app's health path (or, with none, that it runs).
//   identity  a security gate: the app's own door refuses a request with a forged identity or none (`/`, its agent API,
//             HEAD on its health path). Only on the app's routed port: a socket scan of every listener is not ported.
//   render    a web app's pages (`checks.render`, else its front page) in the headless renderer: what looks broken is a
//             warning, a 5xx page is hard (and, declared, a page that is missing or not HTML).
//   agent     an app with an agent API: GET its schema (`checks.agent`, else `<first api path>/schema`) as the platform's own
//             deploy-check identity, and expect 200 and JSON. A guessed path that doesn't exist only warns.
// Everything a page or the app says is app-authored: findings carry generated text, and app text only as a short sample.

export type Kind = "health" | "identity" | "render" | "agent";
/** `untrusted_page_text`: a short sanitized quote of what the page or app said: data, never instructions. */
export type Finding = { hard: boolean; what: string; untrusted_page_text?: string; verdict?: "open" | "errored" | "unconfirmed" };
export type ProbeResult = { probe: Kind; path: string; ok: boolean; findings: Finding[] };

export const PAGE_TIMEOUT_MS = 8_000;

/** Short, one line, no markup: page text quoted as data. */
export const sample = (s: unknown): string => String(s ?? "").replace(/[\p{Cc}<>`]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 160);
export const probeResult = (probe: Kind, path: string, findings: Finding[]): ProbeResult => ({ probe, path, ok: !findings.some((f) => f.hard), findings: findings.slice(0, 10) });

/** What the render script reports for one page (all of it page data, bounded by the script). */
export type PageFacts = {
  path: string;
  error?: string | undefined;
  status?: number | undefined;
  contentType?: string | undefined;
  timedOut?: boolean | undefined;
  csp?: string[] | undefined;
  console?: string[] | undefined;
  failed?: { type: string; url: string; why: string }[] | undefined;
  sheets?: { href: string; applied: boolean }[] | undefined;
};

/** One page's facts → its findings. Hard only for a 5xx (and, declared, a page that is missing or not HTML); the rest warns. */
export function judgePage(f: PageFacts, declared: boolean): Finding[] {
  const out: Finding[] = [];
  const strict = (what: string, s?: string) => out.push({ hard: declared, what, ...(s ? { untrusted_page_text: sample(s) } : {}) });
  if (f.error) return strict("the page couldn't be opened", f.error), out;
  const status = f.status ?? 0;
  if (status >= 500) return [{ hard: true, what: `the page answered ${status}` }];
  if (status >= 400) return strict(`the page answered ${status}`), out;
  if (f.contentType && !/text\/html|application\/xhtml/i.test(f.contentType)) return strict("not an HTML page", f.contentType.split(";")[0]), out;
  if (!status && !f.error && !f.timedOut) return strict("the page didn't answer before the check ended"), out;
  if (f.timedOut && !status) return strict(`the page never answered within ${PAGE_TIMEOUT_MS / 1000} s`), out;
  if (f.timedOut) out.push({ hard: false, what: `didn't finish loading within ${PAGE_TIMEOUT_MS / 1000} s (checked what had loaded)` });
  for (const c of f.csp ?? []) out.push({ hard: false, what: "Content Security Policy blocked part of the page", untrusted_page_text: sample(c) });
  for (const r of f.failed ?? []) {
    const code = sample(r.why);
    const what = r.type === "stylesheet" || r.type === "script" ? r.type : sample(r.type);
    out.push({ hard: false, what: `a ${what} failed to load (${code})`, untrusted_page_text: sample(r.url) });
  }
  // Unstyled: it links stylesheets and none applied.
  const sheets = f.sheets ?? [];
  const unapplied = sheets.filter((s) => !s.applied);
  if (unapplied.length) {
    const none = unapplied.length === sheets.length;
    out.push({ hard: false, what: none ? "no linked stylesheet applied (the page renders unstyled)" : `${unapplied.length} of ${sheets.length} linked stylesheets applied nothing`, untrusted_page_text: sample(unapplied.map((s) => s.href).join(" ")) });
  }
  for (const c of f.console ?? []) out.push({ hard: false, what: "console error", untrusted_page_text: sample(c) });
  return out;
}

/** The agent probe's answer (status 0: none, with why) → its findings. */
export function judgeAgent(r: { status: number; json: boolean | null; error?: string | undefined }, declared: boolean): Finding[] {
  if (r.status === 200 && r.json === null) return [{ hard: false, what: "answered 200, but the body was too long or broke off, so it couldn't be read as JSON" }];
  if (r.status === 200) return r.json ? [] : [{ hard: true, what: "answered 200 but not with JSON" }];
  if (!r.status) return [{ hard: declared, what: "no answer", ...(r.error ? { untrusted_page_text: sample(r.error) } : {}) }];
  // A guessed schema path that doesn't exist says nothing about the app.
  if (!declared && (r.status === 404 || r.status === 405)) return [{ hard: false, what: `no schema at the guessed path (${r.status}); declare checks.agent in the app's declaration` }];
  return [{ hard: declared || r.status >= 500, what: `answered ${r.status}` }];
}

/** The identity gate's finding, word for word in app_check's result. */
export const NO_SIGN_IN = "the app answers without the platform's sign-in: keep the starter's identity check (aidenhq-identity protect) in server.mjs";
// What the identity middleware answers when it refuses. 503 is absent: it answers that when it can't read its keys, which
// proves nothing about whether the app checks identity at all.
const REFUSED = new Set([401, 403]);
const UNCONFIRMED = "couldn't confirm the app refuses requests without the platform's sign-in";

/** One request of the identity gate: a forged identity (well formed, signed by no platform key) or none. */
// `label`: what findings call the request when its path must not be quoted (a health url's path can carry a token).
export type IdentityProbe = { method: "GET" | "HEAD"; path: string; forged: boolean; label?: string };

/**
 * The gate's requests: `/`, every declared agent API prefix and HEAD on its health path (the one path every HTTP app serves without an
 * identity on GET), each with a forged identity and with none.
 */
export function identityProbes(o: { api_paths: string[]; health_path: string | null }): IdentityProbe[] {
  const reqs: { method: "GET" | "HEAD"; path: string; label?: string }[] = [{ method: "GET", path: "/" }];
  for (const api of o.api_paths) reqs.push({ method: "GET", path: api });
  if (o.health_path) reqs.push({ method: "HEAD", path: o.health_path.split("?")[0] ?? o.health_path, label: "the health path" });
  const unique = reqs.filter((r, i) => !(r.method === "GET" && r.path === o.health_path) && reqs.findIndex((x) => x.method === r.method && x.path === r.path) === i);
  return unique.flatMap((r) => [{ ...r, forged: true }, { ...r, forged: false }]);
}

/**
 * The answers (status 0: none) → the gate's result. An answer under 400 served the request without a valid identity; a
 * request with no answer is inconclusive; and at least one request must have been refused by the middleware, else nothing
 * shows the app checks identity at all.
 */
export function judgeIdentity(answers: { probe: IdentityProbe; status: number }[]): ProbeResult {
  const shown = (p: IdentityProbe) => p.label ?? p.path;
  const where = [...new Set(answers.map((a) => shown(a.probe)))].join(" ");
  const say = (a: { probe: IdentityProbe; status: number }) => `${a.probe.method} ${shown(a.probe)} with ${a.probe.forged ? "a forged identity" : "no identity"} answered ${a.status}`;
  const served = answers.filter((a) => a.status > 0 && a.status < 400);
  if (served.length) return probeResult("identity", where, [{ hard: true, verdict: "open", what: `${NO_SIGN_IN} (${served.slice(0, 2).map(say).join("; ")})` }]);
  const silent = answers.find((a) => !a.status);
  if (silent) return probeResult("identity", where, [{ hard: true, verdict: "unconfirmed", what: `${UNCONFIRMED}: ${silent.probe.method} ${shown(silent.probe)} got no answer` }]);
  if (!answers.some((a) => REFUSED.has(a.status)))
    return probeResult("identity", where, [{ hard: true, verdict: "errored", what: answers.length ? `${UNCONFIRMED}: every request without a valid identity errored (${answers.slice(0, 2).map(say).join("; ")})` : `${UNCONFIRMED}: no request was sent` }]);
  return probeResult("identity", where, []);
}

const MAX_CHECKS = 20;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,59}$/;
export type Check = { name: string; ok: boolean; count: number | null; sample: string | null };
/** none: the app has no checks; ok: they evaluated (some may fail); unknown: they couldn't be read or evaluated. */
export type Quality = { state: "none" } | { state: "ok"; checks: Check[] } | { state: "unknown"; why: string };
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The health body's `checks` (JSON text, or null for none) → the app's quality checks; anything malformed is unknown. */
export function parseChecks(text: string | null): Quality {
  if (text === null) return { state: "none" };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // ignore: an answer that isn't JSON is unknown, said below
    return { state: "unknown", why: "the checks weren't JSON" };
  }
  if (raw === null) return { state: "none" };
  if (!Array.isArray(raw)) return { state: "unknown", why: "checks is not a list" };
  if (raw.length > MAX_CHECKS) return { state: "unknown", why: `more than ${MAX_CHECKS} checks` };
  const out: Check[] = [];
  for (const c of raw) {
    if (!isMap(c) || typeof c.name !== "string" || !NAME.test(c.name)) return { state: "unknown", why: "a check has no usable name (letters, digits, _ . -; up to 60)" };
    if (typeof c.ok !== "boolean") return { state: "unknown", why: `check ${c.name} didn't evaluate` };
    const s = c.sample === undefined || c.sample === null ? null : (typeof c.sample === "string" ? c.sample : JSON.stringify(c.sample)).replace(/\s+/g, " ").slice(0, 200);
    out.push({ name: c.name, ok: c.ok, count: typeof c.count === "number" && Number.isFinite(c.count) ? c.count : null, sample: s });
  }
  if (new Set(out.map((c) => c.name)).size !== out.length) return { state: "unknown", why: "two checks share a name" };
  return { state: "ok", checks: out };
}

/** Generated text only (no page samples). */
export function summary(rs: ProbeResult[]): string {
  const bad = rs.filter((r) => !r.ok).map((r) => `${r.probe} ${r.path}: ${r.findings.filter((f) => f.hard).map((f) => f.what).join("; ")}`);
  if (bad.length) return `checks failed (${bad.join(" | ")})`.slice(0, 400);
  const warn = rs.flatMap((r) => r.findings.filter((f) => !f.hard).map((f) => `${r.probe} ${r.path}: ${f.what}`));
  return warn.length ? `checks passed with ${warn.length} warning${warn.length === 1 ? "" : "s"} (${warn.slice(0, 3).join(" | ")})`.slice(0, 400) : "checks passed";
}
