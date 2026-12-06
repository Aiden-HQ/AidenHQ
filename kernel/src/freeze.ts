// The cutover freeze (core rebuild cutover; docs/operations.md "Cutover freeze"): while data/kernel/FROZEN exists, the kernel
// starts no job or check, claims no write, sends no notice and runs none of its acting timers, but keeps the event log and
// every source's ingest running. The marker is read at each gate (one stat), so `ops/aidenhq-freeze on|off` acts at once
// without a signal and a restarted kernel is still frozen. With no marker every gate passes, as before the freeze existed.
// Run as a script (`node kernel/src/freeze.ts on|off|status <data dir>`, from ops/aidenhq-freeze) it sets or reads the marker.
import { existsSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const freezeMarker = (dataDir: string) => path.join(dataDir, "kernel", "FROZEN");

export function createFreeze(marker: string) {
  const frozen = () => existsSync(marker);
  return {
    frozen,
    /** `fn`, skipped while frozen: a timer's pass, checked when it fires, so lifting the freeze resumes it with nothing re-armed. */
    gate: <A extends unknown[]>(fn: (...a: A) => void) => (...a: A): void => { if (!frozen()) fn(...a); },
  };
}

export function setFrozen(dataDir: string, on: boolean, now = () => new Date()): void {
  const marker = freezeMarker(dataDir);
  // `wx`: an existing marker (an earlier or overlapping `on`) keeps its time.
  if (on) { try { writeFileSync(marker, `${now().toISOString()}\n`, { mode: 0o644, flag: "wx" }); } catch (e) { if (!(e instanceof Error && "code" in e && e.code === "EEXIST")) throw e; } }
  else rmSync(marker, { force: true });
}

/** What the cutover waits on, read from the kernel's stores read-only: jobs and checks still running, writes claimed, the event log's head. */
export function freezeStatus(dataDir: string) {
  const read = <T>(file: string, q: (db: DatabaseSync) => T, none: T): T => {
    if (!existsSync(file)) return none;
    const db = new DatabaseSync(file, { readOnly: true });
    try { return q(db); } finally { db.close(); }
  };
  // as: a one-column row of the query below (`n`), or none
  const count = (db: DatabaseSync, sql: string) => Number((db.prepare(sql).get() as { n: number | null } | undefined)?.n ?? 0);
  const kernel = path.join(dataDir, "kernel", "kernel.db");
  return {
    frozen: existsSync(freezeMarker(dataDir)),
    running_jobs: read(kernel, (db) => count(db, "SELECT COUNT(*) AS n FROM jobs WHERE state IN ('admitted', 'running')"), 0),
    running_checks: read(kernel, (db) => count(db, "SELECT COUNT(*) AS n FROM checks WHERE state = 'running'"), 0),
    claimed_records: read(kernel, (db) => count(db, "SELECT COUNT(*) AS n FROM records WHERE state = 'claimed'"), 0),
    event_head: read(path.join(dataDir, "kernel", "events.db"), (db) => count(db, "SELECT seq AS n FROM sqlite_sequence WHERE name = 'events'"), 0),
  };
}

if (import.meta.main) {
  const [cmd, dataDir] = process.argv.slice(2);
  if (!dataDir || !["on", "off", "status"].includes(cmd ?? "")) {
    process.stderr.write("usage: freeze.ts on|off|status <data dir>\n");
    process.exit(2);
  }
  if (cmd !== "status") setFrozen(dataDir, cmd === "on");
  process.stdout.write(`${JSON.stringify(freezeStatus(dataDir))}\n`);
}
