// Reproduction: the only way a bug reaches the report. Each `bug` of clicks.json is replayed twice, each in a fresh context (signed in from --session), with pictures before and after its last step; one judge call per replay says whether the after picture shows the defect. Verified only when both show it. `friction` items are replayed once without a judge for pictures and go to friction.json (the design consolidation reads them as ease candidates). Nothing else writes `bugs`.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { BrowserContext, Page as PwPage } from "playwright-core";
import { heightOf, initScript, launch, ready } from "./browser.ts";
import { type Mode, modeOf, pageOf } from "./guard.ts";
import { readSession, type SessionMeta } from "./login.ts";
import { signedOut } from "./signin.ts";
import { ask, DEFAULT_MODEL, fence, spend, VisionUnavailable, visionVerdict } from "./model.ts";
import { saveReport } from "./report.ts";
import type { Blocked, Bug, Click, Report, Step } from "./types.ts";
import { errText, isRecord } from "./text.ts";

const STEP_MS = 5000;
const judgePrompt = readFileSync(new URL("./prompts/repro-judge.md", import.meta.url), "utf8").trim();
const judgeSchema = { type: "object", additionalProperties: false, required: ["shows", "clear", "why"], properties: { shows: { type: "boolean" }, clear: { type: "boolean" }, why: { type: "string" } } };

type ReproOptions = { out: string; model?: string; session?: string; mode: Mode; maxUsd?: number; base?: string; key?: string };
type Replay = { ok: true; before: string; after: string; changed: { text: boolean; url: boolean }; writes: number; refused: number } | { ok: false; why: string };

const SECRET = /pass|secret|token|otp|totp|pin\b/i;
function stepText(s: Step): string {
  if ("open" in s) return `open ${s.open}`;
  if ("click" in s) return `click ${s.click}`;
  if ("fill" in s) return `fill ${s.fill[0]} = ${SECRET.test(s.fill[0]) ? "***" : s.fill[1]}`;
  if ("press" in s) return `press ${s.press}`;
  return `wait ${s.wait}`;
}
const targetOf = (s: Step): string => ("open" in s ? s.open : "click" in s ? s.click : "fill" in s ? s.fill[0] : "press" in s ? s.press : s.wait);
const validStep = (s: unknown): s is Step => {
  if (!isRecord(s)) return false;
  const o = s;
  const keys = Object.keys(o);
  if (keys.length !== 1) return false;
  const v = o[keys[0]];
  return keys[0] === "fill" ? Array.isArray(v) && v.length === 2 && v.every((x) => typeof x === "string") : ["open", "click", "press", "wait"].includes(keys[0]) && typeof v === "string" && v.length > 0;
};

async function runStep(page: PwPage, base: string, s: Step): Promise<void> {
  if ("open" in s) {
    const url = new URL(s.open, base);
    if (url.origin !== new URL(base).origin) throw new Error(`open ${s.open}: not on the app under review`);
    if (page.url() === url.href) await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
    else await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: 15_000 });
    await ready(page);
  } else if (new URL(page.url()).origin !== new URL(base).origin) throw new Error(`${stepText(s)}: the page left the app under review (${new URL(page.url()).origin})`);
  else if ("click" in s) { await page.locator(s.click).first().click({ timeout: STEP_MS }); await ready(page, 2000); }
  else if ("fill" in s) await page.locator(s.fill[0]).first().fill(s.fill[1], { timeout: STEP_MS });
  else if ("press" in s) { await page.keyboard.press(s.press); await ready(page, 2000); }
  else if (/^\d+$/.test(s.wait)) await new Promise((ok) => setTimeout(ok, Math.min(Number(s.wait), STEP_MS)));
  else await page.locator(s.wait).first().waitFor({ timeout: STEP_MS });
}

/** `sockets`: the guard's refused WebSockets so far (read mode stubs them, so no page event shows them). `session`: its meta, so a replay that landed signed out is no evidence. */
async function replay(newContext: () => Promise<BrowserContext>, base: string, c: Click, out: string, tag: string, sockets: () => Blocked[], session: SessionMeta | null): Promise<Replay> {
  const ctx = await newContext();
  try {
    const page = await ctx.newPage();
    const steps = c.steps ?? [], last = steps.length - 1;
    const text = () => page.evaluate(() => document.body?.innerText ?? "").catch(() => "");
    let before = "", textBefore = "", urlBefore = "", writes = 0, refused = 0, socketsBefore = 0, acting = false;
    page.on("request", (r) => { if (before && !["GET", "HEAD", "OPTIONS"].includes(r.method())) writes++; });
    // A request the guard refused during a step or the last step is the guard's doing, not the app's (writes made while loading aren't the steps' own).
    page.on("requestfailed", (r) => { if ((acting || before) && /BLOCKED_BY_CLIENT/.test(r.failure()?.errorText ?? "")) refused++; });
    let sockets0 = 0;
    for (const [i, s] of steps.entries()) {
      if (i === last) { socketsBefore = sockets().length; before = `repro-${tag}-before.png`; await page.screenshot({ path: join(out, before) }); textBefore = await text(); urlBefore = page.url(); }
      acting = "click" in s || "fill" in s || "press" in s;
      if (acting) sockets0 = sockets().length;
      await runStep(page, base, s);
      if (acting && i !== last) refused += sockets().slice(sockets0).filter((b) => b.page === pageOf(page.url())).length;
      acting = false;
    }
    if (new URL(page.url()).origin !== new URL(base).origin) throw new Error(`the last step left the app under review (${new URL(page.url()).origin})`);
    if (session && (await signedOut(page, session))) throw new Error("the session ended (the replay landed signed out)");
    const after = `repro-${tag}-after.png`;
    await page.screenshot({ path: join(out, after) });
    const changed = { text: (await text()) !== textBefore, url: page.url() !== urlBefore };
    // Read after the evidence so a socket opened late counts (matched by page label: an overlapping replay of the same page can only drop a bug as untestable, never verify one).
    refused += sockets().slice(socketsBefore).filter((b) => b.page === pageOf(urlBefore) || b.page === pageOf(page.url())).length;
    return { ok: true, before, after, changed, writes, refused };
  } catch (e) { return { ok: false, why: errText(e).split("\n")[0] }; }
  // ignore: closing what is already closed
  finally { await ctx.close().catch(() => {}); }
}

/** `shows`: the replay showed the defect; `clear`: the pictures decided it either way (false: ambiguous or still loading, which never disproves it). */
async function judge(c: Click, r: Extract<Replay, { ok: true }>, out: string, o: ReproOptions): Promise<{ shows: boolean; clear: boolean }> {
  const a = await ask({
    model: o.model ?? DEFAULT_MODEL, system: judgePrompt, base: o.base, key: o.key,
    images: [join(out, r.before), join(out, r.after)],
    text: [
      `Image 1 is the page just before the last step, image 2 just after it. The page is at ${c.width}px wide.`,
      `The reported defect:\n${fence(`${c.title}\nSaw: ${c.saw}\nExpected: ${c.expected}`)}`,
      `The steps:\n${fence((c.steps ?? []).map(stepText).join("\n"))}`,
      `Measured across the last step: the page's text ${r.changed.text ? "changed" : "did not change"}; the address ${r.changed.url ? "changed" : "did not change"}; the page sent ${r.writes} write request${r.writes === 1 ? "" : "s"} (a live-app guard may have refused them).`,
    ].join("\n\n"),
    over: () => o.maxUsd !== undefined && spend.usd >= o.maxUsd,
    schema: judgeSchema, validate: (x) => {
      for (const k of ["shows", "clear"]) if (!isRecord(x) || typeof x[k] !== "boolean") throw new Error(`"${k}" must be true or false`);
      return { shows: isRecord(x) && x.shows === true, clear: isRecord(x) && x.clear === true };
    },
  });
  return { shows: a.shows, clear: a.clear };
}

type ReproResult = { bugs: Bug[]; friction: number; dropped: string[] };

export async function repro(base: string, clicksFile: string, o: ReproOptions): Promise<ReproResult> {
  const list = JSON.parse(readFileSync(clicksFile, "utf8")) as unknown;
  if (!Array.isArray(list) || list.some((c) => c?.kind !== "bug" && c?.kind !== "friction")) throw new Error("candidates have no steps: replay needs clicks.json");
  const clicks: Click[] = list; // the kind of each is checked above; the steps are checked when replayed
  if (!existsSync(join(o.out, "report.json"))) throw new Error(`${o.out}/report.json is missing: capture the app first, then replay into the same folder`);
  const dropped: string[] = [];
  const todo = clicks.filter((c) => {
    const ok = Array.isArray(c.steps) && c.steps.length > 0 && c.steps.every(validStep) && Number.isInteger(c.width) && typeof c.title === "string" && typeof c.page === "string";
    if (!ok) dropped.push(`${c.title ?? "(untitled)"}: no usable steps`);
    return ok;
  });
  const batch = randomBytes(4).toString("hex"); // names every file of this run: never overwrites an earlier bug's evidence, and the flat names upload as they are cited
  spend.usd = 0; spend.calls = 0;
  const over = () => o.maxUsd !== undefined && spend.usd >= o.maxUsd;
  // The guard signs every fresh context in with the session (guard.ts seed), as it does for capture.
  const signedIn = o.session ? readSession(o.session) : null;
  const l = await launch({ mode: o.mode, session: signedIn?.state ?? null });
  const bugs: Bug[] = [], friction: unknown[] = [];
  let blocked: Blocked[] = [];
  const disproved = new Set<string>();
  try {
    const frozenAt = new Date().toISOString();
    const fresh = (c: Click) => async () => {
      const ctx = await l.browser.newContext({ viewport: { width: c.width, height: heightOf(c.width) }, deviceScaleFactor: 1 });
      await ctx.addInitScript(initScript(frozenAt));
      return ctx;
    };
    let n = 0;
    const queue = todo.map((c) => ({ c, id: `c${++n}` }));
    const worker = async () => {
      for (let item = queue.shift(); item; item = queue.shift()) {
        const { c, id } = item;
        if (over()) { dropped.push(`${c.title}: the --max-usd budget was reached`); continue; }
        const steps = c.steps ?? [], last = steps[steps.length - 1];
        const runs: Extract<Replay, { ok: true }>[] = [];
        let verified = true;
        for (const k of c.kind === "bug" ? [1, 2] : [1]) {
          const r = await replay(fresh(c), base, c, o.out, `${batch}-${id}-r${k}`, () => l.blocked().filter((b) => b.method === "WS"), signedIn?.meta ?? null);
          if (!r.ok) { dropped.push(`${c.title}: replay ${k} failed: ${r.why}`); verified = false; break; }
          runs.push(r);
          if (c.kind === "bug" && r.refused) { dropped.push(`${c.title}: not testable in ${o.mode} mode (the live-app guard refused a request its steps made)`); verified = false; break; }
          if (c.kind === "bug") {
            if (over()) { dropped.push(`${c.title}: the --max-usd budget was reached`); verified = false; break; }
            try {
              const j = await judge(c, r, o.out, o);
              if (!j.shows) { dropped.push(`${c.title}: replay ${k} ${j.clear ? "did not show it" : "could not tell"}`); if (j.clear) disproved.add(`${c.page}|${c.title}`); verified = false; break; }
            }
            catch (e) { if (e instanceof VisionUnavailable) throw e; dropped.push(`${c.title}: judging failed: ${errText(e).split("\n")[0]}`); verified = false; break; }
          }
        }
        if (!verified || !runs.length) continue;
        const captures = runs.flatMap((r) => [r.before, r.after]);
        if (c.kind === "friction") {
          friction.push({
            category: "ease", where: { page: c.page, width: c.width, theme: "light", region: c.title },
            weak: `${c.saw} (steps: ${steps.map(stepText).join("; ")})`, change: `Make it do what a person expects: ${c.expected}`,
            why: "A person working this flow meets it as friction while clicking through the app.", best: `The best products show the expected result at once: ${c.expected}`, captures,
          });
        } else {
          bugs.push({ page: c.page, width: c.width, theme: "light", title: c.title, evidence: `${c.saw} (expected: ${c.expected})`, captures, verified: true, repro: steps.map(stepText), kind: "bug", selector: targetOf(last), saw: c.saw, expected: c.expected });
        }
      }
    };
    await Promise.all([worker(), worker()]);
  } finally { blocked = l.blocked(); await l.close(); }

  const r = JSON.parse(readFileSync(join(o.out, "report.json"), "utf8")) as Report; // as: this run's own report
  // An earlier verified bug leaves the report only when this run verified it again or a replay disproved it; a run that couldn't tell keeps it.
  const mine = new Set([...disproved, ...bugs.map((b) => `${b.page}|${b.title}`)]);
  r.bugs = [...r.bugs.filter((b) => !mine.has(`${b.page}|${b.title}`)), ...bugs];
  r.cost_usd = Math.round((r.cost_usd + spend.usd) * 1e4) / 1e4;
  r.notes = [...r.notes, ...dropped.map((d) => `clicking pass, not reported: ${d}`)];
  r.blocked = [...(r.blocked ?? []), ...blocked];
  saveReport(o.out, r);
  writeFileSync(join(o.out, "friction.json"), JSON.stringify(friction, null, 2));
  return { bugs, friction: friction.length, dropped };
}

export async function reproCommand(argv: string[]): Promise<number> {
  const { values: v, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { out: { type: "string" }, url: { type: "string" }, session: { type: "string" }, mode: { type: "string" }, model: { type: "string" }, "max-usd": { type: "string" } } });
  if (!positionals[0] || !v.out) { console.error("usage: ui-review repro <clicks.json> --out <dir> [--url <app url>] [--session state.json] [--mode read|test-write|any] [--model id] [--max-usd n]"); return 2; }
  const report = existsSync(join(v.out, "report.json")) ? (JSON.parse(readFileSync(join(v.out, "report.json"), "utf8")) as Report) : null; // as: this run's own report
  const url = v.url ?? report?.target;
  if (!url) { console.error("ui-review repro: --url is required when --out has no report.json"); return 2; }
  const mode = modeOf(v.mode, url);
  if (!mode) { console.error("ui-review repro: --mode is read, test-write or any"); return 2; }
  try {
    const r = await repro(url, positionals[0], { out: v.out, session: v.session, mode, model: v.model, maxUsd: v["max-usd"] ? Number(v["max-usd"]) : undefined });
    console.log(`${r.bugs.length} verified bugs, ${r.friction} friction items, ${r.dropped.length} not reported${r.dropped.length ? `:\n${r.dropped.map((d) => `  - ${d}`).join("\n")}` : ""}`);
    return 0;
  } catch (e) {
    const verdict = visionVerdict(e);
    if (verdict) console.log(verdict);
    console.error(`ui-review repro: ${errText(e)}`);
    return errText(e).startsWith("candidates have no steps") ? 2 : 1;
  }
}
