#!/usr/bin/env node
// Drains the fleet before host maintenance or a move and brings it back.
//   node scripts/fleet-pause.ts pause [--timeout-minutes 60]  pauses every active routine, drains and stops CI runner units, then waits for Paperclip's live runs, running jobs and agent computers to reach zero (exit 1 on timeout; run again to keep waiting). Idle runner units stop at once; ones running a job finish it (stopped at the timeout).
//   node scripts/fleet-pause.ts resume  reactivates exactly the routines and starts exactly the units pause recorded (start limit cleared first), then deletes the record.
// The record is <data dir>/fleet-paused.json (travels with the data dir); a second pause adds to it. A routine paused this way stays paused through applies, except one whose instance config sets a `status:`.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { paperclipClient } from "../kernel/sdk/src/paperclip.ts";

export function listedUnits(text: string) {
  return text.split("\n").map((l) => l.trim().split(/\s+/)).filter(([u, , active]) => u && active).map(([unit, _load, active, sub]) => ({ unit: unit!, active: active!, sub }));
}

export function runnerContainer(unit: string) {
  return unit.replace(/^aidenhq-ci-runner@/, "aidenhq-ci-runner-").replace(/\.service$/, "");
}

/** Whether a runner container shows a job: only a job starts Runner.Worker (an idle runner has just Runner.Listener). */
export function hasJob(dockerTop: string) {
  return /Runner\.Worker/.test(dockerTop);
}

/** CI runner units to stop now, and the ones running a job to wait for ("active" also means waiting for a job). */
export function ciDrain(rows: { unit: string; active: string; sub?: string }[], working: (unit: string) => boolean) {
  const up = rows.filter((u) => ["active", "activating", "reloading"].includes(u.active));
  const busy = up.filter((u) => working(u.unit));
  return { stop: up.filter((u) => !busy.includes(u)).map((u) => u.unit), wait: busy.map((u) => u.unit) };
}

interface Paused { pausedAt?: string; routines?: Record<string, string[]>; units?: string[] }

export function mergePaused(prev: Paused | undefined, next: Paused) {
  const routines: Record<string, string[]> = { ...(prev?.routines ?? {}) };
  for (const [company, ids] of Object.entries(next.routines ?? {})) routines[company] = [...new Set([...(routines[company] ?? []), ...ids])];
  const units = [...new Set([...(prev?.units ?? []), ...(next.units ?? [])])];
  return { pausedAt: prev?.pausedAt ?? next.pausedAt, routines, units };
}

async function main() {
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const envPath = process.env.AIDENHQ_ENV_FILE ?? join(repo, ".env");
  const dotenv = existsSync(envPath)
    ? Object.fromEntries(readFileSync(envPath, "utf8").split("\n").map((l) => /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(l)).filter(Boolean).map((m) => [m![1]!, m![2]!.replace(/^["']|["']$/g, "")]))
    : {};
  const env = (k: string, d?: string) => (process.env[k] ?? dotenv[k] ?? d) as string;
  const expand = (p: string) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);
  const dataDir = resolve(repo, expand(env("AIDENHQ_DATA_DIR", "data")));
  const recordPath = join(dataDir, "fleet-paused.json");
  const runnerYaml = join(resolve(repo, env("AIDENHQ_CONFIG_DIR", "config")), "runner.yaml");
  const stateDir = expand((existsSync(runnerYaml) && /^state_dir:\s*["']?([^"'\s#]+)/m.exec(readFileSync(runnerYaml, "utf8"))?.[1]) || "~/.local/state/aidenhq-runner");
  const base = env("PAPERCLIP_URL", "http://127.0.0.1:3100");
  const key = readFileSync(join(expand(env("AIDENHQ_SECRETS_DIR", "~/.config/aidenhq")), "paperclip_board_key"), "utf8").trim();

  const paperclip = paperclipClient({ url: base, token: key, lane: "direct" });
  const api = (method: string, path: string, body?: unknown) => paperclip.request(method, path, body);
  const sh = (cmd: string, args: string[]) => { try { return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); } catch { return ""; } };
  const companies = async () => (await api("GET", "/api/companies")).map((c: { id: string }) => c.id);

  async function counts() {
    let runs = 0;
    for (const id of await companies()) runs += (await api("GET", `/api/companies/${id}/live-runs`)).length;
    let jobs = 0;
    const db = join(stateDir, "state.sqlite");
    if (existsSync(db)) {
      const { DatabaseSync } = await import("node:sqlite");
      const d = new DatabaseSync(db, { readOnly: true });
      try { jobs = d.prepare("SELECT count(*) AS n FROM jobs WHERE status = 'running'").get()!.n as number; } finally { d.close(); }
    }
    const computers = sh("docker", ["ps", "-q", "--filter", "name=aidenhq-computer-"]).split("\n").filter(Boolean).length;
    return { runs, jobs, computers };
  }

  const cmd = process.argv[2];
  if (cmd === "pause") {
    const i = process.argv.indexOf("--timeout-minutes");
    const timeoutMs = (i > 0 ? Number(process.argv[i + 1]) : 60) * 60_000;
    const routines: Record<string, string[]> = {};
    // The record is written after every change, so a pause killed mid-drain still leaves what it paused and stopped.
    const prev = existsSync(recordPath) ? JSON.parse(readFileSync(recordPath, "utf8")) : undefined;
    const pausedAt = new Date().toISOString();
    const units: string[] = [];
    const save = () => writeFileSync(recordPath, JSON.stringify(mergePaused(prev, { pausedAt, routines, units }), null, 2) + "\n");
    for (const company of await companies()) {
      const active = (await api("GET", `/api/companies/${company}/routines`)).filter((r: { status: string }) => r.status === "active");
      routines[company] = [];
      for (const r of active) {
        await api("PATCH", `/api/routines/${r.id}`, { status: "paused" });
        routines[company]!.push(r.id);
        save();
      }
      console.log(`company ${company}: paused ${active.length} routines`);
    }
    // Drain: idle units stop at once, one running a job finishes; a job still running at the timeout is stopped (maintenance comes first).
    const listed = () => listedUnits(sh("systemctl", ["--user", "list-units", "aidenhq-ci-runner@*", "--all", "--plain", "--no-legend"]));
    const stop = (names: string[]) => {
      const fresh = names.filter((n) => !units.includes(n));
      if (!fresh.length) return;
      execFileSync("systemctl", ["--user", "stop", ...fresh], { stdio: "inherit" });
      units.push(...fresh);
      save();
      console.log(`stopped ${fresh.join(", ")}`);
    };
    const until = Date.now() + timeoutMs;
    for (;;) {
      const { stop: idle, wait } = ciDrain(listed(), (unit: string) => hasJob(sh("docker", ["top", runnerContainer(unit)])));
      stop(idle);
      if (!wait.length) break;
      if (Date.now() > until) { console.warn(`timeout: stopping ${wait.join(", ")} with a job still running`); stop(wait); break; }
      console.log(`waiting for a CI runner unit to finish its job: ${wait.join(", ")}`);
      await new Promise((r) => setTimeout(r, 5_000));
    }
    save();
    console.log(`recorded in ${recordPath}; waiting for live runs, runner jobs and agent computers to reach zero`);
    let last = "";
    for (;;) {
      const c = await counts();
      const line = `live runs ${c.runs}, runner jobs ${c.jobs}, agent computers ${c.computers}`;
      if (line !== last) console.log(`${new Date().toISOString().slice(11, 19)} ${line}`);
      last = line;
      if (!c.runs && !c.jobs && !c.computers) { console.log("drained"); return; }
      if (Date.now() > until) { console.error("timed out while work is still running; run pause again to keep waiting (everything stays paused)"); process.exit(1); }
      await new Promise((r) => setTimeout(r, 15_000));
    }
  } else if (cmd === "resume") {
    if (!existsSync(recordPath)) { console.error(`nothing to resume: no ${recordPath}`); process.exit(1); }
    const rec: Paused = JSON.parse(readFileSync(recordPath, "utf8"));
    let failed = 0;
    for (const [company, ids] of Object.entries(rec.routines ?? {})) {
      for (const id of ids) {
        try { await api("PATCH", `/api/routines/${id}`, { status: "active" }); } catch (e) {
          if ((e as any).status === 404) { console.warn(`routine ${id} is gone, skipped`); continue; }
          failed++; console.error(`routine ${id}: ${(e as Error).message}`);
        }
      }
      console.log(`company ${company}: resumed ${ids.length} routines`);
    }
    if (rec.units?.length) {
      // reset-failed before start: a drain's stop races Restart=always, and five starts in ten seconds hit systemd's start limit (unit stays failed and pages the fleet); a non-failed unit isn't an error.
      sh("systemctl", ["--user", "reset-failed", ...rec.units]);
      try { execFileSync("systemctl", ["--user", "start", ...rec.units], { stdio: "inherit" }); } catch { /* ignore: each unit is checked below */ }
      // "activating" is a runner waiting for its next job (Restart=always), which is up; only failed/inactive is down.
      const down = rec.units.filter((u: string) => !["active", "activating"].includes(sh("systemctl", ["--user", "is-active", u]).trim()));
      if (down.length) { failed += down.length; console.error(`not running after start: ${down.join(", ")}`); }
      else console.log(`started ${rec.units.join(", ")}`);
    }
    if (failed) { console.error(`${failed} routines or units could not be resumed; the record stays at ${recordPath}`); process.exit(1); }
    rmSync(recordPath);
    console.log("resumed");
  } else {
    console.error("usage: fleet-pause.ts pause [--timeout-minutes N] | resume");
    process.exit(2);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
