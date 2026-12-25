import { z } from "zod";
import { LinkedAnswer, type LinkedFact, type LinkedTask } from "@aidenhq/core-sdk/official";
import type { LinkedState } from "../loop/index.ts";
import type { ModuleHost } from "../modhost/index.ts";

const ASK_MS = 25_000;

/**
 * The op `linked:state` of every loaded module that declares `provides: [linked_state]` (the code host: a pull request's merge or
 * close and the connected account's own reviews). The call speaks for the module's first connection, so the credential is injected.
 * The kernel names no vendor: a link no module recognises comes back with no fact. A module that errors, times out or answers
 * out of shape leaves its links unknown and is named, never read as "nothing there". The first module to state a link wins.
 */
export function linkedStateFrom(host: ModuleHost): LinkedState {
  return async (tasks) => {
    const items = new Map<number, LinkedFact[]>();
    const unread = new Map<number, string[]>();
    const skipped = new Map<number, string[]>();
    const failed: string[] = [];
    if (!tasks.length) return { items, unread, skipped };
    for (const m of host.registry.modules.values()) {
      if (!m.manifest.provides?.includes("linked_state")) continue;
      const connection = Object.keys(m.manifest.connections ?? {})[0];
      const r = await host.workers.invoke(m.name, "linked:state", { tasks }, ASK_MS, connection ? { bound: { connection, account: "default" } } : {});
      const answer = "ok" in r ? LinkedAnswer.safeParse(r.value) : undefined;
      if (!answer?.success) {
        failed.push(`${m.name}: ${"ok" in r ? "an answer out of shape" : r.why}`.slice(0, 200));
        continue;
      }
      for (const t of answer.data.tasks) {
        const asked = new Set(tasks.find((x) => x.task === t.task)?.links ?? []);
        const have = items.get(t.task) ?? [];
        // Only a link the kernel sent, and only the first module's fact for it.
        for (const f of t.items) if (asked.has(f.url) && !have.some((x) => x.url === f.url)) have.push(f);
        items.set(t.task, have);
        for (const [map, urls] of [[unread, t.unread], [skipped, t.skipped]] as const) if (urls?.length) map.set(t.task, [...new Set([...(map.get(t.task) ?? []), ...urls.filter((u) => asked.has(u))])]);
      }
    }
    return { items, unread, skipped, ...(failed.length ? { unavailable: failed.join("; ") } : {}) };
  };
}

export const registerLinkedOps = (host: ModuleHost) => host.registerOpNamespace("linked", z.literal("state"));
