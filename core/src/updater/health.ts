// The host health loop (plan p7 Task 5), one `tick` per minute with its own due times: disk every 15 minutes (a prune, then an alert
// if still low), `/live` watched continuously (an alert after 5 minutes down; Docker's restart policy does the restarting) and,
// when the owner gave a dead-man URL, a GET every 5 minutes while `/ready` is ok. It works while the kernel is down.
import type { StateStore } from "./state.ts";

const DISK_MS = 15 * 60_000;
const LIVE_DOWN_MS = 5 * 60_000;
const DEADMAN_MS = 5 * 60_000;

export type HealthDeps = {
  store: StateStore;
  now(): number;
  disk(): Promise<{ free: number; reserve: number }>;
  /** Frees unused images and build cache outside the running and previous releases. */
  prune(): Promise<void>;
  live(): Promise<boolean>;
  ready(): Promise<boolean>;
  deadman(): Promise<string | null>;
  ping(url: string): Promise<void>;
};

export function createHealth(d: HealthDeps) {
  let diskAt = Number.NEGATIVE_INFINITY;
  let deadmanAt = Number.NEGATIVE_INFINITY;
  let downSince: number | null = null;
  const told = new Set<string>();
  // One alert per episode: the id carries the episode's start, so a long outage tells once and a later one tells again.
  const once = async (id: string, text: string) => {
    if (told.has(id)) return;
    told.add(id);
    await d.store.alert(id, text);
  };
  const mb = (n: number) => `${Math.round(n / 1e6)} MB`;
  return {
    async tick(): Promise<void> {
      const t = d.now();
      if (t - diskAt >= DISK_MS) {
        diskAt = t;
        let disk = await d.disk();
        if (disk.free < disk.reserve) {
          await d.prune();
          disk = await d.disk();
          if (disk.free < disk.reserve) await once(`disk:${new Date(t).toISOString().slice(0, 13)}`, `The disk is nearly full: ${mb(disk.free)} free, ${mb(disk.reserve)} needed for the next update. Free some space or grow the disk.`);
        }
      }
      if (await d.live()) downSince = null;
      else {
        downSince ??= t;
        if (t - downSince >= LIVE_DOWN_MS) await once(`live:${downSince}`, "The kernel has not answered for 5 minutes. Docker is restarting it; if it stays down, check `docker compose logs kernel`.");
      }
      const url = await d.deadman();
      if (url && t - deadmanAt >= DEADMAN_MS && (await d.ready())) {
        deadmanAt = t;
        // ignore: a dead-man ping that fails is itself the signal, noticed by the service that expects it
        await d.ping(url).catch(() => undefined);
      }
    },
  };
}

/** Runs `tick` every `ms`; a tick that throws is logged and the loop goes on. */
export function startHealth(tick: () => Promise<void>, ms = 60_000): { stop(): void } {
  const timer = setInterval(() => void tick().catch((e: unknown) => console.error("updater health tick failed", e)), ms);
  return { stop: () => clearInterval(timer) };
}
