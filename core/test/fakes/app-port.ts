import type { AppPort, AppResponse, AppStatus } from "../../launcher/protocol.ts";

/**
 * A fake deploy port's lifecycle as the launcher keeps it: a start keeps the generation it replaced (stopped) until `release`, and
 * `restore` brings it back at its own address. `answer`: what the app answers a request (default: its identity middleware's 401 to a
 * request without a valid identity). `now`: the fake's own status map, which its `start` writes.
 */
export function keptPort(base: Omit<AppPort, "restore" | "release" | "request" | "pull"> & Partial<Pick<AppPort, "request" | "pull">>, now: Map<string, AppStatus>, o: { answer?: (name: string, gen: number, path: string, forged: boolean) => number; restoreAs?: (name: string, gen: number) => Partial<AppStatus> } = {}): AppPort & { kept: Map<string, AppStatus> } {
  const kept = new Map<string, AppStatus>();
  return {
    ...base,
    kept,
    pull: base.pull ?? (async (ref) => ref),
    async start(name, gen, spec) {
      const before = now.get(name);
      const s = await base.start(name, gen, spec);
      if (before?.state === "running" && before.gen < gen) kept.set(name, { ...before, state: "exited", healthy: false });
      return s;
    },
    async restore(name, gen, from) {
      const k = kept.get(name);
      if (!k || k.gen !== gen) throw new Error(`nothing_kept: app ${name} keeps no generation ${gen}`);
      const cur = now.get(name);
      if (cur && cur.gen !== from && cur.gen !== gen) throw new Error(`stale_gen: app ${name} runs generation ${cur.gen}`);
      const back: AppStatus = { ...k, state: "running", healthy: true, ...o.restoreAs?.(name, gen) };
      now.set(name, back);
      return back;
    },
    async release(name, gen) {
      if ((kept.get(name)?.gen ?? Infinity) < gen) kept.delete(name);
    },
    request:
      base.request ??
      (async (name, gen, r): Promise<AppResponse> => {
        const s = now.get(name);
        if (s?.gen !== gen || s.state !== "running") throw new Error(`app ${name} isn't running generation ${gen}`);
        return { status: o.answer ? o.answer(name, gen, r.path, "x-aidenhq-identity" in r.headers) : 401, headers: {}, body: "" };
      }),
  };
}
