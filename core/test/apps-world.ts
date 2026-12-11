import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppPort, AppSpec, AppStatus } from "../launcher/protocol.ts";
import { keptPort } from "./fakes/app-port.ts";
import { fixtures } from "./modhost-world.ts";

// The apps platform's test world: its official modules folder and a deploy port that answers as the launcher does.

/** A fresh official modules folder: the test modules of `from` (the apps-run fixture's by default) beside the real apps-platform. */
export function appsOfficial(from = join(fixtures, "apps-run", "official")): string {
  const official = mkdtempSync(join(tmpdir(), "ahq-apps-"));
  cpSync(from, official, { recursive: true });
  cpSync(join(import.meta.dir, "../modules/apps-platform"), join(official, "apps-platform"), { recursive: true });
  return official;
}

// The deploy port: records each start; an image in `bad` never answers healthy, one in `refused` is refused at start
// (the running generation stays, at its fixed address), one in `lost` starts but its answer is lost.
export function appsPort() {
  const starts: { name: string; gen: number; spec: AppSpec }[] = [];
  const stops: [string, number][] = [];
  const bad = new Set<string>();
  // An image in `crashing` starts and exits at once, over and over: the deploy sees a crash loop, without waiting out its grace.
  const crashing = new Set<string>();
  const refused = new Set<string>();
  const lost = new Set<string>();
  const now = new Map<string, AppStatus>();
  // The launcher itself cannot answer a status read (Docker is down).
  const down = { on: false };
  const used = new Map<string, { cpu_pct: number; mem_bytes: number; mem_limit_bytes: number }>();
  // Lines the app wrote to its log since the last read.
  const logged: string[] = [];
  const port: AppPort = keptPort({
    async start(name, gen, spec) {
      const cur = now.get(name);
      if (cur && cur.gen > gen) throw new Error(`app ${name} is at generation ${cur.gen}`);
      if (refused.has(spec.image)) throw new Error(`docker refused ${spec.image}`);
      starts.push({ name, gen, spec });
      const crash = crashing.has(spec.image);
      const s: AppStatus = { gen, state: crash ? "exited" : "running", healthy: !bad.has(spec.image) && !crash, restarts: crash ? 4 : 0, exitCode: crash ? 1 : null, oom: false, address: `10.232.0.2:${spec.port}`, startedAt: new Date().toISOString() };
      now.set(name, s);
      if (lost.has(spec.image)) throw new Error("the launcher's answer was lost");
      return s;
    },
    async stop(name, gen) {
      stops.push([name, gen]);
    },
    async status(name) {
      if (down.on) throw new Error("Cannot connect to the Docker daemon at unix:///var/run/docker.sock");
      return now.get(name) ?? null;
    },
    async logs(name, o) {
      return [[`${name} log`, o?.service, o?.tail].filter(Boolean).join(" "), ...logged].join("\n");
    },
    async stats() {
      return Object.fromEntries(used);
    },
  }, now, {
    // A kept generation whose image crashes crashes again when restored.
    restoreAs: (name, gen) => (crashing.has(starts.find((x) => x.name === name && x.gen === gen)?.spec.image ?? "") ? { state: "exited", healthy: false, restarts: 4, exitCode: 1 } : {}),
  });
  const reset = () => {
    for (const x of [starts, stops]) x.length = 0;
    for (const x of [bad, crashing, refused, lost, now, used]) x.clear();
    logged.length = 0;
    down.on = false;
  };
  return { port, starts, stops, bad, crashing, refused, lost, now, down, used, logged, reset };
}
