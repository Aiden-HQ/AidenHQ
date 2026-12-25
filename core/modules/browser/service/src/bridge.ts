// The contract (../../src/contract.ts) over one browser: who may act (instance, generation, mode), one command at a time, a command
// id answered without running twice, control changes that fence and drain, and reset.
import { createHash } from "node:crypto";
import { z } from "zod";
import { COMMAND_DEADLINE_MS, CONTRACT, CONTROL_DEADLINE_MS, type CommandReply, type CommandRequest, type ControlReply, type ControlRequest, type ErrorCode, type Mode, type Op, type PageResult, type ResetReply, type ResetRequest, type State } from "../../src/contract.ts";
import { chromium, driver, pages, stopLoading } from "./browser.ts";

type Command = z.infer<typeof CommandReply>;
type Result = z.infer<typeof PageResult>;
/** What the driver answers: a snapshot's refs (by name) and text, and its tabs. */
const Snapshot = z.object({ refs: z.record(z.string(), z.unknown()).default({}), snapshot: z.string().default("") });
const Tabs = z.object({ tabs: z.array(z.object({ tabId: z.string(), targetId: z.string(), active: z.boolean() })) });

const failure = (code: z.infer<typeof ErrorCode>, message: string) => ({ ok: false as const, code, message: message.slice(0, 2_000) });
/** Answers kept in full, the newest; an older id is still refused a second run, without its answer (a snapshot is large). */
const KEPT_ANSWERS = 100;
/** A command still running this long after a control change has its driver stopped, inside the control deadline. */
const DRAIN_MS = CONTROL_DEADLINE_MS - 5_000;

export function bridge() {
  const drv = driver();
  const browser = chromium(() => crashed());
  let instanceId: string = crypto.randomUUID();
  let generation = 0;
  let mode: z.infer<typeof Mode> = "none";
  let controllerId: string | null = null;
  const commands = new Map<string, { command: string; reply?: Command }>();
  const answered: string[] = [];
  const resets = new Map<string, Promise<z.infer<typeof ResetReply>>>();
  let running: Promise<unknown> | null = null;
  /** Stops the running command: its driver is killed and none of its later steps start. */
  let interrupt = () => {};
  let resetting = false;
  /** Refs of the latest snapshot: the only ones an action may name. */
  let refs = new Set<string>();
  /** The owner may have changed tabs: the driver is pointed at the one in front before the agent's next command. */
  let align = false;
  let control: { key: string; reply: Promise<z.infer<typeof ControlReply>> } | null = null;
  let crashes = 0;
  let upSince = 0;

  /** A new browser is a new instance: nothing asked of the old one applies to it. */
  function fresh(): void {
    instanceId = crypto.randomUUID();
    generation = 0;
    mode = "none";
    controllerId = null;
    control = null;
    commands.clear();
    answered.length = 0;
    refs.clear();
    interrupt();
    drv.kill();
  }

  async function start(): Promise<void> {
    await browser.start();
    upSince = Date.now();
  }

  function crashed(): void {
    fresh();
    crashes = Date.now() - upSince > 60_000 ? 1 : crashes + 1;
    const wait = Math.min(1_000 * 2 ** (crashes - 1), 60_000);
    console.error(`the browser ended; starting it again in ${wait / 1000} s`);
    setTimeout(() => {
      if (!resetting) start().catch((e: unknown) => console.error("the browser did not start", e));
    }, wait);
  }

  async function frontPage(): Promise<Result> {
    const [p] = await pages().catch(() => []);
    return { url: p?.url ?? "", title: p?.title ?? "" };
  }

  type Run = typeof drv.run;

  async function snapshot(run: Run): Promise<{ ok: true; text: string } | Exclude<Awaited<ReturnType<Run>>, { ok: true }>> {
    const r = await run("snapshot");
    if (!r.ok) return r;
    const s = Snapshot.parse(r.data);
    refs = new Set(Object.keys(s.refs));
    return { ok: true, text: s.snapshot.slice(0, 200_000) };
  }

  async function bringForward(run: Run): Promise<void> {
    const [front] = await pages().catch(() => []);
    const r = await run("tab");
    if (!front || !r.ok) return;
    const tab = Tabs.parse(r.data).tabs.find((t) => t.targetId === front.id);
    if (tab && !tab.active) await run("tab", tab.tabId);
  }

  async function perform(op: z.infer<typeof Op>, stopped: AbortSignal): Promise<Command> {
    const run: Run = async (...args) => (stopped.aborted ? { ok: false, lost: true } : drv.run(...args));
    const lost = (): Command => {
      const message = "The command was stopped before it answered: the action may or may not have happened.";
      return op.op === "snapshot" ? failure("timeout", "The snapshot was stopped before it answered.") : { ok: true, state: "unknown", message };
    };
    const refused = (error: string): Command =>
      /dialog is blocking/i.test(error) ? failure("failed", "A dialog is open on the page. Only the owner can answer it.")
      : failure(/unknown ref/i.test(error) ? "stale_ref" : "failed", error);
    const done = async (snap?: string): Promise<Command> => ({ ok: true, state: "done", result: { ...(await frontPage()), ...(snap === undefined ? {} : { snapshot: snap }) } });

    if (align) {
      align = false;
      await bringForward(run);
    }
    if (op.op === "snapshot") {
      const s = await snapshot(run);
      return s.ok ? done(s.text) : "lost" in s ? lost() : refused(s.error);
    }
    if (op.op === "open") refs.clear();
    const first = await run(...(op.op === "open" ? ["open", op.url]
      : op.op === "click" ? ["click", `@${bare(op.ref)}`]
      : op.op === "type" ? ["fill", `@${bare(op.ref)}`, "--", op.text]
      : op.op === "select" ? ["select", `@${bare(op.ref)}`, "--", op.value]
      : op.op === "press" ? ["press", "--", op.key]
      : ["scroll", op.direction]));
    if (!first.ok) return "lost" in first ? lost() : refused(first.error);
    if (op.op === "type" && op.submit) {
      const enter = await run("press", "--", "Enter");
      if (!enter.ok) return "lost" in enter ? lost() : { ok: true, state: "unknown", message: `The text was typed, but Enter was not pressed: ${enter.error}`.slice(0, 2_000) };
    }
    if (op.op !== "open") return done();
    // The page is open whether or not it can be read right now.
    const s = await snapshot(run);
    return done(s.ok ? s.text : undefined);
  }

  const bare = (ref: string) => ref.replace(/^@/, "");

  return {
    start,
    async stop(): Promise<void> {
      resetting = true;
      mode = "none";
      interrupt();
      await browser.stop();
    },
    /** Whether this viewer's input passes to the screen: not while what the agent started is still acting on the page. */
    controls: (viewer: string) => mode === "owner" && controllerId === viewer && !running,

    async command(req: z.infer<typeof CommandRequest>): Promise<Command> {
      if (req.instanceId !== instanceId) return failure("stale_instance", "The browser has restarted since.");
      // A fingerprint, so that remembering every id of a long-lived browser stays small.
      const asked = createHash("sha256").update(JSON.stringify(req.command)).digest("base64");
      const seen = commands.get(req.id);
      if (seen) return seen.command !== asked ? failure("id_reused", "This id was used for another command.") : (seen.reply ?? { ok: true, state: "pending" });
      if (req.generation !== generation) return failure("stale_generation", "Control has changed since.");
      if (mode !== "agent") return failure("wrong_mode", mode === "owner" ? "The owner has the browser." : "Nobody has given the agent the browser.");
      if (resetting || browser.status() !== "up") return failure("browser_down", "The browser is not running.");
      if (running) return failure("busy", "Another command is still running.");
      if ("ref" in req.command && !refs.has(bare(req.command.ref))) return failure("stale_ref", "That element is not in the latest snapshot: take a new one.");
      const entry: { command: string; reply?: Command } = { command: asked };
      commands.set(req.id, entry);
      answered.push(req.id);
      if (answered.length > KEPT_ANSWERS) commands.get(answered.shift()!)!.reply = { ok: true, state: "unknown", message: "This command ran long ago: its answer is no longer kept." };
      const abort = new AbortController();
      interrupt = () => {
        abort.abort();
        drv.kill();
      };
      const deadline = setTimeout(interrupt, COMMAND_DEADLINE_MS);
      const work = perform(req.command, abort.signal)
        .catch((e: unknown): Command => ({ ok: true, state: "unknown", message: String(e).slice(0, 2_000) }))
        .then(async (reply) => {
          if (abort.signal.aborted || (req.command.op === "open" && !(reply.ok && reply.state === "done"))) await stopLoading();
          return (entry.reply = reply);
        })
        .finally(() => {
          clearTimeout(deadline);
          running = null;
          interrupt = () => {};
        });
      running = work;
      return work;
    },

    control(req: z.infer<typeof ControlRequest>): Promise<z.infer<typeof ControlReply>> {
      const no = (code: z.infer<typeof ErrorCode>, message: string) => Promise.resolve(failure(code, message));
      if (req.instanceId !== instanceId) return no("stale_instance", "The browser has restarted since.");
      const key = JSON.stringify([req.generation, req.mode, req.controllerId ?? null]);
      if (control?.key === key) return control.reply;
      if (resetting) return no("busy", "The browser is being reset.");
      if (req.expectedGeneration !== generation || req.generation <= generation) return no("stale_generation", "Control has changed since.");
      if ((req.mode === "owner") !== (req.controllerId !== undefined)) return no("failed", "A controller goes with mode owner, and only with it.");
      // The old holder is fenced from here on; what it started is waited for, then stopped.
      generation = req.generation;
      mode = req.mode;
      controllerId = req.controllerId ?? null;
      refs.clear();
      align = req.mode === "agent";
      const work = running;
      const reply = (async () => {
        let interrupted = false;
        if (work && !(await Promise.race([work.then(() => true), Bun.sleep(DRAIN_MS).then(() => false)]))) {
          interrupted = true;
          interrupt();
          await work;
        }
        return { ok: true as const, generation: req.generation, mode: req.mode, interrupted };
      })();
      control = { key, reply };
      return reply;
    },

    async state(): Promise<z.infer<typeof State>> {
      const status = browser.status();
      return { contract: CONTRACT, instanceId, browser: status, profile: browser.profile(), generation, mode, controllerId, page: status === "up" ? await frontPage() : null };
    },

    reset(req: z.infer<typeof ResetRequest>): Promise<z.infer<typeof ResetReply>> {
      const before = resets.get(req.id);
      if (before) return before;
      const no = (code: z.infer<typeof ErrorCode>, message: string) => Promise.resolve(failure(code, message));
      if (req.instanceId !== instanceId) return no("stale_instance", "The browser has restarted since.");
      if (req.generation !== generation) return no("stale_generation", "Control has changed since.");
      if (resetting) return no("busy", "A reset is already running.");
      resetting = true;
      mode = "none";
      controllerId = null;
      const reply = (async (): Promise<z.infer<typeof ResetReply>> => {
        try {
          interrupt();
          await running;
          await browser.stop();
          browser.erase();
          fresh();
          const id = instanceId;
          await start();
          return { ok: true, instanceId: id };
        } catch (e) {
          resets.delete(req.id);
          return failure("failed", `The reset did not finish: ${e instanceof Error ? e.message : String(e)}`);
        } finally {
          resetting = false;
        }
      })();
      resets.set(req.id, reply);
      return reply;
    },
  };
}
