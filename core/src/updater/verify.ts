// After a foreign-module render and `up`, the expected compose services must exist and be long-running on the network that gives
// them their kernel address. A missing or orphan-removed service is a failed apply, not a state to report as applied: the next
// pass or kernel start retries with the complete enabled set.
import { z } from "zod";
import type { ForeignService } from "./compose.ts";
import { composeServices } from "./health.ts";
import type { Exec } from "./host.ts";

const PsRow = z.object({ Service: z.string(), State: z.string(), Networks: z.string().optional() }).loose();

const rowsOf = (out: string) => {
  const text = out.trim();
  return z.array(PsRow).parse(text.startsWith("[") ? JSON.parse(text) : text ? text.split("\n").map((line) => JSON.parse(line)) : []);
};

/** Checks the rendered services are present, running, and attached to the network each address names. Throws with the names.
 * `tolerate` names services already down before this push: they are still required in the render, but their pre-existing outage
 * does not veto an unrelated change. */
export async function verifyForeignServices(o: { exec: Exec; compose: string[]; expected: ForeignService[]; tolerate?: string[]; timeoutMs?: number }): Promise<void> {
  if (!o.expected.length) return;
  const timeoutMs = o.timeoutMs ?? 30_000;
  const listed = await o.exec([...o.compose, "config", "--services"], { timeoutMs });
  if (listed.code !== 0) throw new Error(`listing the compose services failed: ${(listed.err || listed.out).trim().slice(0, 300)}`);
  const configured = new Set(listed.out.split("\n").map((line) => line.trim()).filter(Boolean));
  const missing = o.expected.filter((s) => !configured.has(s.compose)).map((s) => s.compose);
  if (missing.length) throw new Error(`the rendered compose is missing ${missing.join(", ")}`);

  const ps = await o.exec([...o.compose, "ps", "--all", "--format", "json"], { timeoutMs });
  if (ps.code !== 0) throw new Error(`listing the module services failed: ${(ps.err || ps.out).trim().slice(0, 300)}`);
  const running = new Map(composeServices(ps.out).map((s) => [s.name, s.running]));
  const skip = new Set(o.tolerate ?? []);
  const stopped = o.expected.filter((s) => running.get(s.compose) !== true && !skip.has(s.compose)).map((s) => s.compose);
  if (stopped.length) throw new Error(`module services are not running: ${stopped.join(", ")}`);

  // Docker Compose reports attached networks as a comma-separated list (the project prefixes network keys). Absent in older
  // output, the check is skipped rather than guessed at.
  const reported = new Map(rowsOf(ps.out).flatMap((row) => (row.Networks === undefined ? [] : [[row.Service, row.Networks] as const])));
  const detached = o.expected.filter((s) => {
    if (skip.has(s.compose)) return false;
    const networks = reported.get(s.compose);
    return networks !== undefined && !networks.split(",").map((n) => n.trim()).some((n) => n === s.network || n.endsWith(`_${s.network}`) || n.endsWith(`-${s.network}`));
  });
  if (detached.length) throw new Error(`module services are not attached to the network that gives them their address: ${detached.map((s) => `${s.compose} (${s.network})`).join(", ")}`);
}
