// A wired updater on temp folders for the telemetry tests and the bench: its own environment, a fake endpoint, a clock only the test moves.
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Paths, resume, wire, createApi, type UpdaterState } from "../../src/updater/index.ts";
import { PREVIOUS, TARGET, fakeHost, manifest, source, state } from "./world.ts";

export type Env = Record<string, string | undefined>;
export type Batch = { install_id: string; producer: string; release: string | null; env: Record<string, unknown>; events: ({ id: string; kind: string } & Record<string, unknown>)[] };
export type Answer = { status: number; rejected?: number } | "hang" | "abortable";
export const T0 = Date.parse("2026-12-10T03:00:00.000Z");
export const iso = (ms: number) => new Date(T0 + ms).toISOString();

/** A wired updater on `dir` (a fresh one unless given): the posts it made, its journal and identity files, and the clock. */
export function world(o: { dir?: string; env?: Env; machine?: string; answer?: (b: Batch, n: number) => Answer | Promise<Answer>; timeoutMs?: number; clock?: { t: number }; files?: Record<string, string>; exec?: NonNullable<Parameters<typeof wire>[0]>["exec"] } = {}) {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), "ahq-tel-"));
  const paths = { ...Paths, opt: join(dir, "opt"), data: join(dir, "data"), secrets: join(dir, "secrets"), dumps: join(dir, "dumps"), run: join(dir, "run") };
  for (const p of [paths.opt, paths.data, paths.run]) mkdirSync(p, { recursive: true });
  const clock = o.clock ?? { t: T0 };
  const posts: Batch[] = [];
  const host: Record<string, string> = { "/sys/class/dmi/id/product_uuid": o.machine ?? "4c4c4544-raw-machine-uuid", "/etc/os-release": 'ID=ubuntu\nVERSION_ID="24.04"\n' };
  const fetchFake = (async (input: string | URL | Request, init: RequestInit = {}) => {
    if (!String(input).includes("telemetry.aidenhq.ai")) throw new Error("connect ECONNREFUSED");
    // as: the producer's own JSON, parsed back for the assertions.
    const b = JSON.parse(String(init.body)) as Batch;
    posts.push(b);
    const a = (await o.answer?.(b, posts.length)) ?? { status: 200 };
    if (a === "hang") return new Promise<never>(() => {});
    if (a === "abortable") return new Promise<never>((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    // A 200 carries the receiver's receipt; anything else, no body.
    return a.status === 200 ? Response.json({ accepted: b.events.length - (a.rejected ?? 0), rejected: a.rejected ?? 0 }) : new Response("", { status: a.status });
  }) as unknown as typeof fetch;
  // No real host command runs: Docker answers its version, every other command succeeds with no output (or as `o.exec` says).
  const answered: NonNullable<Parameters<typeof wire>[0]>["exec"] = async (argv) => ({ code: 0, out: argv[0] === "docker" && argv[1] === "version" ? "27.3.1\n" : "", err: "" });
  const exec: typeof answered = async (argv, x) => (argv[1] !== "version" && o.exec ? o.exec(argv, x) : answered(argv, x));
  const w = wire({ paths, dir, source: source(), say: () => {}, exec, now: () => clock.t, sleep: async (ms) => void (clock.t += ms), fetch: fetchFake, telemetry: { env: o.env ?? {}, readFile: (p) => o.files?.[p] ?? host[p] ?? null, ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}) } });
  const read = (f: string) => JSON.parse(readFileSync(join(dir, f), "utf8"));
  return { w, dir, clock, posts, journal: () => read("telemetry-journal.json"), identity: () => read("telemetry.json"), api: createApi(w.api) };
}

/** A settled state, journaled as a restart's resume journals it. */
export const settle = async (w: ReturnType<typeof wire>, s: UpdaterState) => (await w.store.write(s), await resume(fakeHost([]), w.store));

export const PHASES = { verified: iso(0), preflight: iso(10_000), pulled: iso(20_000), draining: iso(80_000), stopped: iso(90_000), migrated: iso(100_000), started: iso(130_000), prepared: iso(140_000), reopening: iso(150_000), good: iso(160_000) };
