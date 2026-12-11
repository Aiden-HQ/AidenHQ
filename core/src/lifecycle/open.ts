import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { Http } from "../http/index.ts";
import { readyState } from "../kinds/index.ts";
import { MIGRATION_FILE, type Store } from "../store/index.ts";

// The reopen gate (plan p7, "Rollback rule"). A new kernel starts held: it reports `prepared` and opens its writers only when
// `core_meta.reopened` has a row for its own release, which `aidenhq open --release <r>` inserts after the updater recorded
// `reopening`. On every later start (a crash, Docker's restart) the row is already there and the kernel opens at once.
const CHANNEL = "core_meta_reopened";
const BACKSTOP_MS = 2_000;
/** An open kernel's `/ready` reads the database too: a pool that does not answer in this time is not ready, and an answer is kept this long. */
const DB_TIMEOUT_MS = 2_000;
const DB_CACHE_MS = 5_000;

type Lifecycle = {
  readonly release: string;
  /** Migrations were a no-op, the sandbox works and startup checks passed; writers are still held. */
  isPrepared(): boolean;
  markPrepared(): void;
  isOpen(): boolean;
  /** Resolves when the row for this release exists: LISTEN on the channel plus a 2 s backstop poll. */
  whenOpen(): Promise<void>;
  /** The database answers `select 1` (cached; one query at a time, so a wedged pool never queues one per request). */
  dbAnswers(): Promise<boolean>;
  close(): Promise<void>;
};

export function createLifecycle(store: Store, release: string, o: { backstopMs?: number } = {}): Lifecycle {
  let open = false;
  let prepared = false;
  let waiting: Promise<void> | undefined;
  let stopWaiting: (() => Promise<void>) | undefined;
  let answered: { at: number; ok: boolean } | undefined;
  let asking: Promise<boolean> | undefined;
  const check = async () => {
    // Only ever set: a slower check that saw no row never undoes one that did.
    if (!open && (await store.pool.query("select 1 from core_meta.reopened where release = $1", [release])).rowCount === 1) open = true;
    return open;
  };
  return {
    release,
    isPrepared: () => prepared,
    markPrepared: () => void (prepared = true),
    isOpen: () => open,
    whenOpen() {
      waiting ??= new Promise<void>((resolve) => {
        let done = false;
        const poll = () => {
          if (done) return;
          check().then(
            (now) => now && finish(),
            // A failed read is retried by the next tick: the gate never opens on a guess.
            (err: unknown) => console.error("lifecycle: reading the reopen row failed", err),
          );
        };
        const timer = setInterval(poll, o.backstopMs ?? BACKSTOP_MS);
        const listening = store.listen(CHANNEL, { notify: poll, reconnected: poll }).then(
          (l) => (poll(), l),
          (err: unknown) => (console.error("lifecycle: listening for the reopen failed; polling only", err), undefined),
        );
        function finish() {
          if (done) return;
          done = true;
          clearInterval(timer);
          resolve();
        }
        stopWaiting = async () => {
          done = true;
          clearInterval(timer);
          await (await listening)?.close();
        };
        poll();
      });
      return waiting;
    },
    async dbAnswers() {
      if (answered && Date.now() - answered.at < DB_CACHE_MS) return answered.ok;
      // pg's `query_timeout` (missing from its types) fails a query stuck on its connection, and the pool then drops that connection;
      // the race covers a pool that hands out none.
      const probe = { text: "select 1", query_timeout: DB_TIMEOUT_MS };
      asking ??= store.pool.query(probe).then(() => true, () => false).finally(() => (asking = undefined));
      const ok: boolean = await Promise.race([asking, sleep(DB_TIMEOUT_MS, false, { ref: false })]);
      answered = { at: Date.now(), ok };
      return ok;
    },
    async close() {
      await stopWaiting?.();
    },
  };
}

/** `aidenhq open --release <r>`: inserts the row (idempotent) and wakes the held kernel. Run as the owner role. */
export async function recordOpen(owner: Store, release: string): Promise<void> {
  await owner.tx(async (tx) => {
    await tx.query("insert into core_meta.reopened (release) values ($1) on conflict do nothing", [release]);
    await tx.query("select pg_notify($1, $2)", [CHANNEL, release]);
  });
}

/** How many migrations the image packages: no database (`aidenhq schema --packaged`). A count, not the highest id: migrations
 * apply out of number order, so "all applied" is the applied count reaching this one. */
export function packagedSchema(dir: URL): number {
  return readdirSync(dir).filter((f) => MIGRATION_FILE.test(f)).length;
}

/** One fingerprint of every official module's packaged migrations (names, contents and whether its manifest activates them):
 *  two images with the same one bring the same module migrations, so an update between them needs no pre-upgrade dump for the
 *  modules' sake. A manifest turning `migrations: true` changes it even when the SQL files were already shipped. */
export function moduleMigrations(modules: string): string {
  const h = createHash("sha256");
  for (const m of readdirSync(modules).sort()) {
    const dir = join(modules, m, "migrations");
    const manifest = join(modules, m, "manifest.yaml");
    const active = existsSync(manifest) && z.looseObject({ migrations: z.unknown() }).safeParse(Bun.YAML.parse(readFileSync(manifest, "utf8"))).data?.migrations === true;
    if (!existsSync(dir) && !active) continue;
    h.update(`${m}\0migrations:${active}\0`);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".sql")).sort()) h.update(`${m}/${f}\0`).update(readFileSync(join(dir, f))).update("\0");
  }
  return h.digest("hex");
}

/** `GET /live` for the process (never the database: an outage must not make Docker restart-loop the kernel), `GET /ready` for the gate:
 * 200 `aidenhq-ready <release> <install id>` only when open and the database answers (the install id tells this install from another
 * AidenHQ a name might point at), 503 `aidenhq-db-down <release>` when open and it does not; held answers 503 without reading the
 * database (`aidenhq-held prepared <release>` once the held kernel passed its checks, so `aidenhq prepared` can tell the two apart, and
 * the updater can tell through the route which release holds). */
export function mountLifecycle(http: Http, lc: Lifecycle, o: { install?: string } = {}): void {
  http.route("GET", "/live", () => new Response("ok"));
  http.route("GET", "/ready", async () => {
    if (!(lc.isOpen() && lc.isPrepared())) return new Response(lc.isPrepared() ? `aidenhq-held prepared ${lc.release}` : "aidenhq-held", { status: 503 });
    if (!(await lc.dbAnswers())) return new Response(`aidenhq-db-down ${lc.release}`, { status: 503 });
    return new Response(`aidenhq-ready ${lc.release}${o.install ? ` ${o.install}` : ""}`);
  });
}

/** Which of `aidenhq prepared` / `aidenhq ready` is asking, answered from the listener's own `/ready`. */
export async function probeReady(url: string, want: "prepared" | "ready"): Promise<boolean> {
  const res = await fetch(new URL("/ready", url), { signal: AbortSignal.timeout(5_000) }).catch(() => undefined);
  if (!res) return false;
  const r = readyState(res.status, await res.text());
  return r.state === "ready" || (want === "prepared" && r.state === "held" && r.prepared !== undefined);
}
