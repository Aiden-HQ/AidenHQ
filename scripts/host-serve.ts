#!/usr/bin/env node
// The host's own tailnet name serves Paperclip, the board and Grafana only: browsers send its cookies to every port, so agent-built apps live on their own node (compose.yaml apps-edge).
//   node scripts/host-serve.ts check   prints other `tailscale serve` routes; exit 1 if any
//   node scripts/host-serve.ts prune   turns them off (ops/apply-config.sh), the gate's 8447 too once config/module-door says `closed`
//   node scripts/host-serve.ts door    serves the module door (https 8447 → gate) while config/module-door says `open` and the host doesn't yet
// Without tailscale on this host: check says so (exit 0), prune does nothing.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Trusted signed-in services only: Paperclip, the board, Grafana and the gate's module door (never an agent-built app).
const OK = ["http://127.0.0.1:3100", "http://127.0.0.1:3120", "http://127.0.0.1:3121", "http://127.0.0.1:3131"];
const GATE = "http://127.0.0.1:3130";
const DOOR = "8447"; // scripts/edge.ts DOOR_PORT

/** Ports the host serves that aren't HTTPS to Paperclip or the board, each with why; plus funnel, which prune leaves (loud). */
interface Served { TCP?: Record<string, { HTTPS?: boolean; TCPForward?: string }>; Web?: Record<string, { Handlers?: Record<string, { Proxy?: string; Path?: string }> }>; AllowFunnel?: Record<string, boolean> }

export function strays(s: Served, door = false) {
  const ok = new Set(door ? [...OK, GATE] : OK);
  const bad = new Map<string, { tcp: boolean; why: string }>();
  for (const [port, t] of Object.entries(s.TCP ?? {})) if (!t.HTTPS) bad.set(port, { tcp: true, why: `tcp ${port}${t.TCPForward ? ` -> ${t.TCPForward}` : ""}` });
  for (const [hostPort, w] of Object.entries(s.Web ?? {}))
    for (const [path, h] of Object.entries(w.Handlers ?? {}))
      if (!ok.has(String(h.Proxy ?? "").replace(/\/$/, ""))) bad.set(hostPort.split(":").pop()!, { tcp: false, why: `${hostPort}${path} -> ${h.Proxy ?? h.Path ?? "text"}` });
  const funnel = Object.entries(s.AllowFunnel ?? {}).filter(([, on]) => on).map(([hp]) => `funnel ${hp}`);
  return { ports: [...bad.entries()].map(([port, b]) => ({ port, ...b })), funnel };
}

const moduleDoorOpen = () => { try { return readFileSync("config/module-door", "utf8").trim() === "open"; } catch { return false; } };

const ts = (...args: string[]) => execFileSync("tailscale", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const cmd = process.argv[2]!;
  if (!["check", "prune", "door"].includes(cmd)) { console.error("usage: host-serve.ts check|prune|door"); process.exit(2); }
  let s;
  try { s = JSON.parse(ts("serve", "status", "--json") || "{}"); } catch {
    console.log("tailscale serve status unavailable on this host");
    process.exit(0);
  }
  const { ports, funnel } = strays(s, moduleDoorOpen());
  if (cmd === "door") {
    if (moduleDoorOpen() && !Object.keys(s.Web ?? {}).some((hp) => hp.endsWith(`:${DOOR}`))) {
      try {
        ts("serve", "--bg", `--https=${DOOR}`, "http://127.0.0.1:3130");
        console.log(`  host tailscale serve: the module door on ${DOOR}`);
      } catch (e) {
        console.error(`  host tailscale serve: couldn't serve the module door on ${DOOR} (${String((e as Error).message).trim()}); run: tailscale serve --bg --https=${DOOR} http://127.0.0.1:3130`);
      }
    }
  } else if (cmd === "prune") {
    for (const p of ports) {
      ts("serve", p.tcp ? `--tcp=${p.port}` : `--https=${p.port}`, "off");
      console.log(`  host tailscale serve: turned off ${p.why}`);
    }
    if (funnel.length) console.error(`  host tailscale serve: funnel is on (${funnel.join(", ")}); turn it off by hand`);
  } else {
    const all = [...ports.map((p) => p.why), ...funnel];
    console.log(all.join(", "));
    process.exit(all.length ? 1 : 0);
  }
}
