// The browser service as the module sees it: contract.ts over a page that is only a string. It keeps the contract's promises (one id
// runs once, only the newest generation acts, control fences then drains) and can be told to misbehave: hold a step, lose an answer, start again.
import { CommandRequest, ControlRequest, ResetRequest, type State } from "../src/contract.ts";
import type { z } from "zod";

type Reply = Record<string, unknown>;
const fail = (code: string, message: string): Reply => ({ ok: false, code, message });

export function fakeBridge() {
  let starts = 0;
  type Started = Pick<z.output<typeof State>, "instanceId" | "generation" | "mode" | "controllerId"> & { control: string; changed?: Reply };
  const fresh = (): Started => ({ instanceId: `instance-${++starts}`, generation: 0, mode: "none", controllerId: null, control: "" });
  let b = fresh();
  let url = "about:blank";
  let browser: z.output<typeof State>["browser"] = "up";
  const outcomes = new Map<string, Reply>();
  /** Every step that really ran, in order. */
  const ran: { id: string; op: string }[] = [];
  const f: { snapshot: string; hold?: { release: Promise<void>; entered: () => void } | undefined; loseNext: boolean; loseControl: boolean; noEnter: boolean; down: boolean } = {
    snapshot: "heading Welcome\nbutton Sign in [ref=e1]",
    loseNext: false,
    loseControl: false,
    noEnter: false,
    down: false,
  };
  let stop: (() => void) | undefined;
  const credential = "a-credential-made-per-install";

  async function command(raw: unknown): Promise<Reply> {
    const req = CommandRequest.parse(raw);
    const known = outcomes.get(req.id);
    if (known) return known;
    if (req.instanceId !== b.instanceId) return fail("stale_instance", "The browser started again.");
    if (req.generation !== b.generation) return fail("stale_generation", "Control has changed since.");
    if (b.mode !== "agent") return fail("wrong_mode", "The agent does not have control.");
    if (stop) return fail("busy", "Another step is running.");
    const op = req.command;
    if ("ref" in op && !f.snapshot.includes(`[ref=${op.ref.replace("@", "")}]`)) return fail("stale_ref", "No such element.");
    outcomes.set(req.id, { ok: true, state: "pending" });
    ran.push({ id: req.id, op: op.op });
    const held = f.hold;
    let cut = false;
    if (held) {
      const stopped = new Promise<void>((r) => (stop = () => ((cut = true), r())));
      held.entered();
      await Promise.race([held.release, stopped]);
      stop = undefined;
    }
    if (op.op === "open") url = op.url;
    const reply = f.noEnter && op.op === "type" && op.submit ? { ok: true, state: "unknown", message: "The text was typed, but Enter was not pressed." } : cut ? { ok: true, state: "unknown", message: "It was stopped before it answered." } : { ok: true, state: "done", result: { url, title: "A page", ...(op.op === "open" || op.op === "snapshot" ? { snapshot: f.snapshot } : {}) } };
    outcomes.set(req.id, reply);
    return reply;
  }
  function control(raw: unknown): Reply {
    const req = ControlRequest.parse(raw);
    const key = JSON.stringify([req.generation, req.mode, req.controllerId ?? null]);
    if (req.instanceId !== b.instanceId) return fail("stale_instance", "The browser started again.");
    if (key === b.control && b.changed) return b.changed;
    if (key !== b.control) {
      if (req.expectedGeneration !== b.generation || req.generation <= b.generation) return fail("stale_generation", "Control has changed since.");
      b = { ...b, generation: req.generation, mode: req.mode, controllerId: req.controllerId ?? null, control: key };
    }
    const interrupted = stop !== undefined;
    stop?.();
    return (b.changed = { ok: true, generation: b.generation, mode: b.mode, interrupted });
  }
  function reset(raw: unknown): Reply {
    const req = ResetRequest.parse(raw);
    const known = outcomes.get(req.id);
    if (known) return known;
    if (req.generation !== b.generation || req.instanceId !== b.instanceId) return fail("stale_generation", "Control has changed since.");
    b = fresh();
    url = "about:blank";
    const reply = { ok: true, instanceId: b.instanceId };
    outcomes.set(req.id, reply);
    return reply;
  }
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (f.down) return new Response("down", { status: 503 });
      if (req.headers.get("authorization") !== `Bearer ${credential}`) return new Response("no credential", { status: 401 });
      const path = new URL(req.url).pathname;
      if (path === "/state") return Response.json({ contract: 1, instanceId: b.instanceId, browser, profile: "ok", generation: b.generation, mode: b.mode, controllerId: b.controllerId, page: { url, title: "A page" } } satisfies z.output<typeof State>);
      const body: unknown = await req.json();
      const reply = path === "/command" ? await command(body) : path === "/control" ? control(body) : reset(body);
      if (path === "/control" && f.loseControl) return new Response("the connection broke", { status: 502 });
      if (path === "/command" && f.loseNext) {
        f.loseNext = false;
        return new Response("the connection broke", { status: 502 });
      }
      return Response.json(reply);
    },
  });
  return Object.assign(f, {
    url: server.url.href,
    credential,
    ran,
    mode: () => b.mode,
    controller: () => b.controllerId,
    instance: () => b.instanceId,
    setBrowser: (v: typeof browser) => { browser = v; },
    /** The next step stops inside the browser until `release` (or until control is taken). */
    holdNext() {
      const at = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      f.hold = { release: gate.promise, entered: () => ((f.hold = undefined), at.resolve()) };
      return { entered: at.promise, release: () => gate.resolve() };
    },
    /** The browser and its service start again: open pages, the holder and every step's outcome are gone. */
    restart() {
      stop?.();
      outcomes.clear();
      b = fresh();
      url = "about:blank";
    },
    close: () => server.stop(true),
  });
}
