// Switching the instance's model provider (Settings → the model step's /setup/model). In order: the target is checked (signed in,
// its probe passing), new admissions stop, finite jobs finish, standing sessions end at a quiet moment (nothing in flight), every
// resumable engine session is cleared, provider.json is written once, work a plan stop parked is woken, and the kernel restarts
// (SIGUSR2 to its own process: it drains and the unit starts the next). Files, task and chat history, wakes and routine schedules
// are kept; engine conversations start fresh from the task's context.
//
// Why every session is cleared: resumability is keyed by provider + account + engine (sessionKey, sdk/provider.ts), and a switch
// changes the provider or the account, so every key differs. Why not the gateway's pause: it answers every call with a 503, and the
// jobs being drained still need their model; the switch holds back admission alone (`switching`, ORed into admission's pause) and the
// gateway stays up until the commit. The flag lives in memory: a kernel that exits mid-switch has switched nothing.
import type { DatabaseSync } from "node:sqlite";
import type { Adapter } from "./gateway/providers.ts";
import type { ProviderState } from "../sdk/src/provider.ts";

export type SwitchStatus = { state: "idle" | "validating" | "draining" | "done" | "failed"; to?: string; blocked?: string[]; swaps?: string[] };
const FINITE = "state IN ('admitted', 'running') AND COALESCE(profile, '') != 'session'";

export function createProviderSwitch(o: {
  db: DatabaseSync;
  gw: { provider(): ProviderState; setProvider(s: ProviderState): void; paused(): ProviderState["paused"]; unpause(credential?: string, was?: NonNullable<ProviderState["paused"]>): void; inflight(): number };
  adapters: () => Adapter[];
  /** Ends one running job (the owner's Stop path): a session's turn is over, the job's row stays. */
  stop: (job: string) => void;
  /** A session job in a turn whose model calls the gateway can't see (an engine that calls its vendor itself). */
  turning?: (job: string) => boolean;
  /** Check runs still in their boxes (they call the model too). */
  busy?: () => number;
  /** Saved code review recipes the target can't run, each as the line the dialog shows: "<where>: <from> becomes <to>". */
  swaps?: (to: string) => Promise<string[]>;
  /** Wakes the tasks a plan pause cut off (parked.ts), for pauses that began at or after this time. */
  parked: (sinceMs: number) => void;
  restart: () => void;
  log: (msg: string, f?: Record<string, unknown>) => void;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  /** How long finite jobs may take to finish before the switch gives up (default 30 minutes). */
  drainMs?: number;
}) {
  const now = o.now ?? Date.now, wait = o.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const drainMs = o.drainMs ?? 30 * 60_000;
  let status: SwitchStatus = { state: "idle" };

  const finite = () => (o.db.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE ${FINITE}`).get() as { n: number }).n + (o.busy?.() ?? 0);
  const sessions = () => (o.db.prepare("SELECT id FROM jobs WHERE state IN ('admitted', 'running') AND profile = 'session'").all() as { id: string }[]).map((r) => r.id);
  const until = async (done: () => boolean, ms: number) => { for (const end = now() + ms; !done() && now() < end;) await wait(1000); return done(); };

  /** The target is a different provider, signed in, with its probe passing; and what saved recipes it swaps. */
  async function check(next: ProviderState): Promise<{ blocked: string[]; swaps: string[] }> {
    const cur = o.gw.provider(), a = o.adapters().find((x) => x.id === next.provider);
    if (!a) return { blocked: [`${next.provider} isn't a provider this install has`], swaps: [] };
    if (next.provider === cur.provider) return { blocked: [`This install already runs on ${a.id}. Reconnecting it is done on the model step.`], swaps: [] };
    const unready = a.unready();
    if (unready) return { blocked: [`${a.id} isn't signed in: ${unready}`], swaps: [] };
    const probe = await a.probe(next.picks[next.provider]?.default.model ?? "").catch((e: Error) => ({ message: e.message }));
    if (probe !== true) return { blocked: [`${a.id} didn't answer a test call: ${probe.message}`], swaps: [] };
    return { blocked: [], swaps: await Promise.resolve(o.swaps?.(next.provider) ?? []).catch(() => [] as string[]) };
  }

  async function drive(next: ProviderState, swaps: string[]) {
    const fail = (why: string) => { status = { state: "failed", to: next.provider, blocked: [why] }; o.log("provider switch gave up", { to: next.provider, why }); };
    if (!(await until(() => finite() === 0, drainMs))) return fail(`${finite()} job${finite() === 1 ? " is" : "s are"} still running. Try again when they finish.`);
    // Standing sessions end between turns: nothing in flight, or after a short wait whatever is.
    // A session still answering is a turn not over: the switch waits for a quiet moment and gives up (the owner tries again) rather than cutting one off.
    if (!(await until(() => o.gw.inflight() === 0 && !sessions().some((id) => o.turning?.(id)), 5 * 60_000))) return fail("An agent is still answering. Try again in a minute.");
    for (const id of sessions()) o.stop(id);
    if (!(await until(() => sessions().length === 0 && finite() === 0, 60_000))) return fail("A session didn't end. Try again in a minute.");
    // The old provider's pause is read now, after the drain rather than before it: a job cut off at the plan limit during the drain
    // paused the provider after the switch took its snapshot, and its work must be woken once the new provider is up too. The
    // pause's own start is when the notice's work was cut off; a pause that began before this switch keeps its earlier start.
    const was = o.gw.paused(), sinceMs = was && was.kind !== "switch" ? Date.parse(was.at) : undefined;
    // One step: the sessions go, then the state is written (without the old provider's pause), then the next kernel starts.
    o.db.prepare("UPDATE jobs SET session = NULL WHERE session IS NOT NULL").run();
    const { paused: _, ...clean } = next;
    o.gw.setProvider(clean);
    status = { state: "done", to: next.provider, swaps };
    o.log("model provider switched", { to: next.provider });
    if (sinceMs !== undefined) o.parked(sinceMs);
    setTimeout(o.restart, 500).unref();
  }

  return {
    /** Checks the target and, when it holds, starts the switch (it goes on in the background): `blocked` says why not. */
    async start(next: ProviderState): Promise<SwitchStatus> {
      if (status.state === "draining" || status.state === "validating") return { ...status, blocked: ["A switch is already running."] };
      status = { state: "validating", to: next.provider };
      const c = await check(next).catch((e: Error) => ({ blocked: [e.message], swaps: [] as string[] }));
      if (c.blocked.length) return (status = { state: "idle" }), { state: "validating", to: next.provider, blocked: c.blocked };
      status = { state: "draining", to: next.provider, swaps: c.swaps };
      void drive(next, c.swaps).catch((e: Error) => { status = { state: "failed", to: next.provider, blocked: [e.message] }; o.log("provider switch failed", { err: e.message }); });
      return status;
    },
    /** What the switch dialog lists before it commits: the check alone. */
    check,
    status: (): SwitchStatus => status,
    /** New admissions and checks wait, through the commit until the restart hands over (a new kernel starts idle). */
    switching: () => status.state === "draining" || status.state === "done",
    /** At boot: a pause of kind switch that outlived its kernel (nothing probes it) is cleared. */
    recover() { if (o.gw.paused()?.kind === "switch") o.gw.unpause(); },
  };
}
export type ProviderSwitch = ReturnType<typeof createProviderSwitch>;

/** The saved code review recipes (the compiled `code_review` setting) a target provider can't run, as the dialog lists them. */
export async function swapsFor(raw: unknown, to: string): Promise<string[]> {
  if (!raw) return [];
  const { readConfig } = await import("../../modules/code-review/service/src/config.ts");
  return readConfig(JSON.stringify(raw), to).swaps.map((w) => `${w.at}: ${w.from} becomes ${w.to}`);
}
