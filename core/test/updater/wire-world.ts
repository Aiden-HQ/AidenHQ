// A wired updater on a fake machine: temp folders, a scripted exec, a scripted HTTP world and a clock that only the test (and the
// wired updater's own sleeps) moves.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Paths, fileStore, wire } from "../../src/updater/index.ts";
import { h, manifest, source } from "./world.ts";

type Opts = NonNullable<Parameters<typeof wire>[0]>;
type Exec = NonNullable<Opts["exec"]>;
type Result = Awaited<ReturnType<Exec>>;
export type Reply = { status: number; body?: string; location?: string };

export const ok = (out = ""): Result => ({ code: 0, out, err: "" });
export const failed = (err = "failed"): Result => ({ code: 1, out: "", err });

/** `exec`: answers a command or returns undefined for the default (success, no output). `http`: answers a URL or returns undefined for a refused connection; a thrown Error is its message. */
export function machine(o: { exec?: (argv: string[], o?: Parameters<Exec>[1]) => Result | undefined | Promise<Result | undefined>; http?: (url: string, init: RequestInit) => Reply | undefined | Promise<Reply | undefined>; start?: number; gate?: boolean; opts?: Partial<Opts> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ahq-wire-"));
  const paths = { ...Paths, opt: join(dir, "opt"), data: join(dir, "data"), secrets: join(dir, "secrets"), dumps: join(dir, "dumps"), run: join(dir, "run") };
  for (const p of [paths.opt, paths.secrets, paths.data, paths.run]) mkdirSync(p, { recursive: true });
  const m = manifest(o.gate ? { images: { ...manifest().images, gate: `ghcr.io/aiden-hq/gate@sha256:${h("f")}` } } : {});
  writeFileSync(join(paths.opt, "manifest.json"), `${JSON.stringify(m)}\n`);
  const clock = { t: o.start ?? Date.parse("2026-12-10T03:30:00.000Z") };
  const ran: string[] = [];
  const asked: string[] = [];
  const said: string[] = [];
  const exec: Exec = async (argv, opts) => {
    ran.push(argv.join(" "));
    return (await o.exec?.(argv, opts)) ?? ok();
  };
  const fetchFake = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    asked.push(url);
    const r = await o.http?.(url, init);
    if (!r) throw new Error("connect ECONNREFUSED");
    return new Response(r.body ?? "", { status: r.status, ...(r.location ? { headers: { location: r.location } } : {}) });
  }) as unknown as typeof fetch;
  const w = wire({ paths, dir, source: source(), say: (l) => void said.push(l), exec, now: () => clock.t, // A sleep yields a macrotask, so a deadline raced against fake Docker work (microtasks) loses to work that completes.
    sleep: async (ms) => {
      clock.t += ms;
      await new Promise((r) => setImmediate(r));
    }, fetch: fetchFake, ...o.opts });
  return { w, dir, paths, clock, ran, asked, said, store: fileStore(dir), minutes: (n: number) => void (clock.t += n * 60_000), ids: async () => (await w.store.alerts()).map((a) => a.id) };
}
