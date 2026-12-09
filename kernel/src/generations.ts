// The host's apply generations (`ops/lib/generations.sh`: `generations.jsonl`, one line per apply, newest last), for the Maintainer's
// and the Fleet Steward's `fleet_generation_status`: the current product pin and the last generations, so a fix that rolled back is
// visible without the host. Read-only, and never a guess: a missing or unreadable file is an explicit error, not an empty list.
import { execFile, execFileSync } from "node:child_process";
import { closeSync, fstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { hostOf } from "./codehost.ts";
import { openFacts } from "./facts.ts";
import { maxOf } from "./extent.ts";

const GENERATIONS_KEPT = 20;
/** The most failed generations a reply carries a tail for unless asked otherwise (a page is still bounded by REPLY_BYTES). */
const TAILS_DEFAULT = 3;
/** What the page itself may weigh (the tools' reply budget is about 8,000 characters, and the envelope around it shares it). */
const REPLY_BYTES = 7_000;

export interface Generation {
  n: number | null; at: string | null; product: string | null; health: string | null; reason: string | null; log: string | null;
  log_tail: string | null;
  /** A failed row older than this reply's `tails` bound: its tail is left out and the path in `log` holds it. */
  log_tail_omitted?: true;
  revert_of: number | null; lkg: number | null; data_versions: Record<string, number> | null; reclaimed_bytes: number | null;
}

/** The bounded tail of a failed generation's log: the last 100 lines or 8 KiB. The row's own `log` (a hosted apply records
 * `<state>/units/<unit>.log`) when it resolves inside `dir`, else `apply-<n>.log` beside the ledger. Null when neither is readable;
 * a path outside `dir` is never followed, so a ledger row cannot make the kernel read an arbitrary host path. */
function logTail(dir: string, n: number | null, log: string | null): string | null {
  if (n === null || !Number.isInteger(n) || n < 0) return null;
  const candidates: string[] = [];
  if (log !== null) {
    try {
      const root = realpathSync(dir), named = realpathSync(isAbsolute(log) ? log : resolve(root, log)), rel = relative(root, named);
      if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) && statSync(named).isFile()) candidates.push(named);
    } catch { /* ignore: a missing or unreadable named path falls back to the ledger's own name */ }
  }
  candidates.push(join(dir, `apply-${n}.log`));
  for (const file of candidates) {
    let fd: number | undefined;
    try {
      fd = openSync(file, "r");
      const size = fstatSync(fd).size, start = Math.max(0, size - 8 * 1024);
      const buf = Buffer.alloc(size - start);
      const got = readSync(fd, buf, 0, buf.length, start);
      const lines = buf.subarray(0, got).toString("utf8").split("\n");
      if (lines.at(-1) === "") lines.pop();
      return lines.slice(-100).join("\n");
    // ignore: an unreadable candidate falls through to the next one, then to null
    } catch { /* next candidate */ } finally {
      if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore: already closed */ } }
    }
  }
  return null;
}

const num = (v: unknown) => (typeof v === "number" ? v : null);
const str = (v: unknown) => (typeof v === "string" ? v : null);
/** One ledger row. `dir` is where a failed generation's log sits; without it (the deploy facts never need the text) no tail is read. */
const one = (r: Record<string, unknown>, dir?: string): Generation => {
  const n = num(r.n), health = str(r.health);
  return {
    n, at: str(r.at), product: str(r.product), health, reason: str(r.reason), log: str(r.log),
    log_tail: health === "failed" && dir !== undefined ? logTail(dir, n, str(r.log)) : null,
    revert_of: num(r.revert_of), lkg: num(r.lkg), data_versions: r.data_versions && typeof r.data_versions === "object" ? (r.data_versions as Record<string, number>) : null,
    reclaimed_bytes: num(r.reclaimed_bytes),
  };
};

interface GenerationPage {
  pin: string | null; generations: Generation[]; tails: number;
  /** The `cursor` that reads the page after this one; absent at the end. */
  next?: number;
  /** The rows still to read, said as the cursor that reads them. */
  more?: string;
}
/**
 * `pin`: the product commit of the newest generation that got past validation (a refused apply switched nothing).
 * `generations`: a page, newest first, from `cursor`, cut before the reply would pass REPLY_BYTES (one row is always shown).
 * `tails`: how many of the newest failed generations on the page carry a `log_tail` (0 to GENERATIONS_KEPT, default
 * TAILS_DEFAULT); an older one reads `log_tail: null` and `log_tail_omitted`, its text still at `log`.
 */
export function fleetGenerations(file: string, page: { cursor?: number; tails?: number; limit?: number } = {}): GenerationPage | { error: string } {
  const read = ledger(file);
  if ("error" in read) return read;
  const { rows, dir } = read;
  const pin = rows.slice().reverse().find((r) => str(r.health) !== "refused")?.product;
  const newest = rows.slice(-GENERATIONS_KEPT).reverse();
  const clamp = (v: number | undefined, lo: number, hi: number, or: number) => (v === undefined || !Number.isInteger(v) ? or : Math.min(Math.max(v, lo), hi));
  const tails = clamp(page.tails, 0, GENERATIONS_KEPT, TAILS_DEFAULT), limit = clamp(page.limit, 1, GENERATIONS_KEPT, GENERATIONS_KEPT);
  const from = clamp(page.cursor, 0, newest.length, 0);
  const generations: Generation[] = [];
  let tailsLeft = tails, size = 0, at = from;
  for (; at < newest.length && generations.length < limit; at++) {
    const row = one(newest[at]!, dir);
    // A failed row past the tail bound keeps its path, not its text: the reply says the omission was this page, not the file.
    const g: Generation = row.health === "failed" && row.log_tail !== null && tailsLeft <= 0
      ? { ...row, log_tail: null, log_tail_omitted: true }
      : row;
    const weight = JSON.stringify(g).length;
    // Rows are cut where the next one would pass the reply budget; the first row is always shown, so every page can be read.
    if (generations.length > 0 && size + weight > REPLY_BYTES) break;
    if (g.log_tail !== null) tailsLeft--;
    generations.push(g); size += weight;
  }
  const next = at < newest.length ? at : undefined;
  return { pin: str(pin), generations, tails, ...(next === undefined ? {} : { next, more: `${newest.length - at} more: call again with cursor ${next}` }) };
}

/**
 * Every kept generation, newest first, with no log tails. The kernel's own readers (the rollback's last good, the update check)
 * need the whole kept history, so they never see a tool page; nothing here is a reply, so no budget cuts it.
 */
export function fleetHistory(file: string): Generation[] | { error: string } {
  const read = ledger(file);
  if ("error" in read) return read;
  return read.rows.slice(-GENERATIONS_KEPT).reverse().map((r) => one(r));
}

/** The ledger's rows (as written) and the directory a failed generation's log sits in. */
function ledger(file: string): { rows: Record<string, unknown>[]; dir: string } | { error: string } {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    // as: a Node filesystem error carries its `code`; anything else is shown as it is
    return { error: `cannot read ${file}: ${(err as NodeJS.ErrnoException).code ?? String(err)}` };
  }
  let rows: Record<string, unknown>[];
  try {
    // as: each ledger line is one JSON object the apply script wrote
    rows = text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Record<string, unknown>);
  } catch (err) {
    return { error: `${file} is not JSON lines: ${String(err).slice(0, 200)}` };
  }
  return { rows, dir: dirname(file) };
}

/** The product checkout's GitHub repo (owner/name, lowercase) from its origin, or undefined. */
function productRepo(repo: string): string | undefined {
  try {
    const url = execFileSync("git", ["-C", repo, "remote", "get-url", "origin"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(url)?.[1]?.toLowerCase();
  } catch {
    return undefined;
  }
}
const SHA = /^[0-9a-f]{40}$/;
/** The most git runs one look makes (the rest wait for the next look, which finds the earlier answers remembered). */
const CHECKS = 200;
/**
 * Whether commit `a` is in `b` in the product checkout, git run off the event loop; undefined when git could not say (a commit this
 * checkout has not fetched yet: asked again after RETRY_MS, so failures never use up a look's runs for good). An answer git gave (exit 0 or 1) is final, since ancestry between two
 * commits never changes, so it is remembered and costs no run; `runs` counts the runs made.
 */
const known = new Map<string, boolean>(), failed = new Map<string, number>();
const RETRY_MS = 5 * 60_000;
const contains = (repo: string, a: string, b: string, runs: { n: number }): Promise<boolean | undefined> => {
  if (!SHA.test(a) || !SHA.test(b)) return Promise.resolve(false);
  const key = `${a}:${b}`, hit = known.get(key);
  if (hit !== undefined) return Promise.resolve(hit);
  if (Date.now() - (failed.get(key) ?? 0) < RETRY_MS) return Promise.resolve(undefined);
  runs.n++;
  return new Promise((resolve) => {
    execFile("git", ["-C", repo, "merge-base", "--is-ancestor", "--end-of-options", a, b], (err) => {
      const code = err ? (err as { code?: unknown }).code : 0;
      if (code === 0 || code === 1) { if (known.size >= 50_000) known.clear(); known.set(key, code === 0); resolve(code === 0); } else { failed.set(key, Date.now()); resolve(undefined); }
    });
  });
};

/**
 * Flow's deploy facts from the host's generations (Task 5): `deploy.applied` for each generation that switched something
 * (good or failed; pending is unsettled, refused switched nothing), and `pr.deployed` for each merged product PR, once, at the
 * first good generation whose product commit contains its merge commit. The file is the shell's, so the kernel calls this at
 * start and then on a timer; every fact's id is deterministic, so a re-run records nothing new. The file is read and its
 * generations recorded again only when its size or mtime changed (the shell rewrites it in place). The PRs are looked at only
 * when a good generation newer than the last look exists (git runs asynchronously, and a look already running is the one a
 * second call waits for). Each call resolves to how many facts it recorded.
 */
export function createDeploys({ db, file, repo, days = 30 }: { db: DatabaseSync; file: string; repo: string; days?: number }): () => Promise<number> {
  const facts = openFacts(db);
  let looked = "", read = "", gens: Generation[] = [], running: Promise<number> | undefined, slug: string | undefined;
  const recorded = new Set<string>(); // the generations whose fact this process wrote or found already there: a rewrite of the file costs only its new lines
  const look = async (): Promise<number> => {
  let st;
  try { st = statSync(file); } catch { return 0; }
  let n = 0;
  const stamp = `${st.size}:${st.mtimeMs}`;
  if (read !== stamp) {
    gens = readFileSync(file, "utf8").split("\n").filter((l) => l.trim()).flatMap((l) => { try { return [one(JSON.parse(l))]; } catch { return []; } }).filter((g) => g.n !== null && g.at);
    for (const g of gens) {
      if (g.health !== "good" && g.health !== "failed") continue;
      const k = `${g.n}:${g.health}`;
      if (recorded.has(k)) continue;
      if (facts.record({ type: "deploy.applied", subject: `deploy:${g.n}`, version: g.health, at: g.at!, actor: "kernel", source: "poll", data: { generation: g.n, product: g.product, health: g.health, revert_of: g.revert_of } })) n++;
      recorded.add(k);
    }
    read = stamp; // only once every generation is recorded: a failure reads the file again next time
  }
  // What a look covers is the newest good generation and the newest merge fact: merges that arrive after it (a backfill still
  // running, a late poll) are looked at too, not only when the next generation lands.
  const newest = maxOf(gens.filter((g) => g.health === "good").map((g) => g.n!), -1);
  const state = `${newest}:${(db.prepare("SELECT max(seq) AS s FROM facts WHERE type = 'pr.merged'").get() as { s: number | null }).s ?? 0}`;
  if (state === looked) return n;
  slug ??= productRepo(repo);
  if (!slug) return (looked = state), n;
  const since = new Date(Date.now() - days * 864e5).toISOString();
  // Only the product repo's own code host may say a PR merged (its name is in the version, POST /v1/facts and localFacts):
  // any module may declare pr.merged, and none other can claim a deploy.
  const host = `${hostOf(slug)}/`;
  const deployed = new Set((db.prepare("SELECT lower(subject) AS s FROM facts WHERE type = 'pr.deployed'").all() as { s: string }[]).map((r) => r.s));
  const merged = (db.prepare("SELECT subject, at, task, json_extract(data, '$.sha') AS sha FROM facts WHERE type = 'pr.merged' AND substr(version, 1, ?) = ? AND at > ? AND lower(subject) LIKE ? ORDER BY at DESC")
    .all(host.length, host, since, `pr:${slug}#%`) as { subject: string; at: string; task: string | null; sha: unknown }[])
    .filter((m) => typeof m.sha === "string" && SHA.test(m.sha) && !deployed.has(m.subject.toLowerCase()));
  const good = gens.filter((g) => g.health === "good" && g.product && SHA.test(g.product)).sort((a, b) => a.n! - b.n!);
  const runs = { n: 0 };
  let complete = true; // false when a look ran out of runs or git could not answer: the next look goes again
  for (const m of merged) {
    let g: Generation | undefined;
    // A merge no good generation can hold yet (all older than it) costs no run; the cap counts runs, not merges.
    for (const x of good) {
      if (Date.parse(x.at!) < Date.parse(m.at)) continue;
      if (runs.n >= CHECKS) { complete = false; break; }
      const c = await contains(repo, m.sha as string, x.product!, runs);
      if (c === undefined) complete = false;
      else if (c) { g = x; break; }
    }
    if (g && facts.record({ type: "pr.deployed", subject: m.subject, version: "deployed", task: m.task, at: g.at!, actor: "kernel", source: "poll", data: { pr: m.subject.slice(3), generation: g.n } })) n++;
  }
  if (complete) looked = state;
  return n;
  };
  return () => (running ??= look().finally(() => { running = undefined; }));
}
