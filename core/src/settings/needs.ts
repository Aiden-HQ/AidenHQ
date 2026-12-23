import { z } from "zod";
import { refuse, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import { About, NOT_LOADED_YET } from "../modhost/index.ts";
import type { Tx } from "../store/index.ts";
import { ModuleValue, subjectKey, type Subject } from "./decide.ts";

// Turning a module on turns on what it `requires` in the same save: one rule, read here by every path that saves and by
// the pages that show the owner what else they are about to turn on.

/** One module that has to go on with another: what turning it on gives, and the change that does it (`rev` is its base). */
type AlsoOn = { name: string; title: string; description?: string; thirdParty?: boolean; note?: string; access: string[]; rev: number; source?: unknown; /** Why it can't be turned on. */ unavailable?: string };
/** `connect`: which of all of them (by title) have a connection the owner still has to connect before anything works through it. */
export type TurnOn = { also: AlsoOn[]; connect: string[] };

const Row = z.object({ name: z.string(), tier: z.string(), enabled: z.boolean(), state: z.string(), why: z.string().nullable(), source: z.unknown(), about: About.nullable().catch(null) });
type Row = z.infer<typeof Row>;

const At = z.object({ source: z.object({ sha: z.string() }) });
/** What the module at the pin `source` says of itself. */
function aboutAt(r: Row | undefined, source: unknown) {
  const next = r?.about?.next;
  return next && At.safeParse({ source }).data?.source.sha === next.sha ? next : r?.about;
}

export async function moduleGraph(tx: Tx, ws: WorkspaceId) {
  const rows = new Map((await tx.query("select name, tier, enabled, state, why, source, about from core.modules where workspace_id = $1", [ws])).rows.map((r) => Row.parse(r)).map((r) => [r.name, r]));
  const revs = new Map((await tx.query("select subject_key, rev::int as rev from core.subject_revs where workspace_id = $1 and subject_key like 'module:%'", [ws])).rows.map((r) => [z.string().parse(r.subject_key), z.number().parse(r.rev)]));
  const waiting = (await tx.query("select module from core.connections where workspace_id = $1 and status <> 'connected' and not optional and transport->>'kind' <> 'kernel'", [ws])).rows.map((r) => z.object({ module: z.string() }).parse(r));
  const unavailable = (r: Row | undefined) => (!r ? "which isn't installed" : r.state === "refused" && r.why !== NOT_LOADED_YET ? `which can't run: ${r.why ?? "it was refused"}` : undefined);
  /** The off modules that `requires` leads to (`all`: every one it leads to), each after what it needs itself. A module on, and not in `goingOff`, is walked through, never listed. */
  const walkFrom = (requires: string[], self: string, goingOff: ReadonlySet<string>, proposed: ReadonlyMap<string, unknown>) => {
    const seen = new Set([self]);
    const out: AlsoOn[] = [];
    const walk = (name: string) => {
      if (seen.has(name)) return;
      seen.add(name);
      const r = rows.get(name);
      const source = proposed.get(name) ?? r?.source;
      const about = aboutAt(r, source);
      for (const n of about?.requires ?? []) walk(n);
      // One on but refused is listed too: nothing that needs it works.
      const why = unavailable(r);
      if (r?.enabled && !goingOff.has(name) && !why) return;
      out.push({ name, title: about?.title ?? name, ...(about?.description ? { description: about.description } : {}), ...(r?.tier === "third-party" ? { thirdParty: true } : {}), ...(about?.note ? { note: about.note } : {}), access: about?.access ?? [], rev: revs.get(subjectKey({ kind: "module", module: name })) ?? 0, ...(source ? { source } : {}), ...(why ? { unavailable: why } : {}) });
    };
    for (const n of requires) walk(n);
    return { also: out, all: [...seen].filter((n) => n !== self) };
  };
  const connect = (names: string[]) => names.filter((n) => waiting.some((c) => c.module === n)).map((n) => rows.get(n)?.about?.title ?? n);
  return {
    row: (name: string) => rows.get(name),
    /**
     * For a module with these `requires`: what else goes on, and which of everything it needs (on already or not) is still to
     * connect. `proposed` and `goingOff`: the pins a save moves to and the modules it turns off.
     */
    plan(name: string, requires?: string[], proposed: ReadonlyMap<string, unknown> = new Map(), goingOff: ReadonlySet<string> = new Set()): TurnOn {
      const row = rows.get(name);
      const found = walkFrom(requires ?? aboutAt(row, proposed.get(name) ?? row?.source)?.requires ?? [], name, goingOff, proposed);
      return { also: found.also, connect: connect([name, ...found.all]) };
    },
  };
}

const changeFor = (n: AlsoOn) => ({ subject: { kind: "module", module: n.name }, value: { on: true, ...(n.source ? { source: n.source } : {}) }, base: n.rev });
const said = (n: AlsoOn) => `${n.title} (${n.name}). ${[n.description, n.note].filter(Boolean).join(" ")}${n.access.length ? ` It gets: ${n.access.join("; ")}.` : ""}`.trim();

/**
 * Why `batch` may not turn `name` on: something it needs is left off, or can't be turned on. Nothing is turned on unsaid: the
 * refusal names each one, what it gets and the change to send with it, and the save carries them all or none.
 */
export async function needsProblem(tx: Tx, ws: WorkspaceId, name: string, after: unknown, batch: { subject: Subject; value: unknown }[]): Promise<Refusal | undefined> {
  if (!ModuleValue.safeParse(after).data?.on) return undefined;
  const graph = await moduleGraph(tx, ws);
  const row = graph.row(name);
  if (row?.enabled) return undefined;
  const title = row?.about?.title ?? name;
  const switched = (on: boolean) => new Set(batch.flatMap((c) => (c.subject.kind === "module" && (ModuleValue.safeParse(c.value).data?.on ?? false) === on ? [c.subject.module] : [])));
  const sent = switched(true);
  // What counts is what the save would leave: the pins it moves to and the modules it turns off.
  const pins = [...batch, { subject: { kind: "module" as const, module: name }, value: after }].flatMap((c): [string, unknown][] => {
    const source = ModuleValue.safeParse(c.value).data?.source;
    return c.subject.kind === "module" && source ? [[c.subject.module, source]] : [];
  });
  const { also } = graph.plan(name, undefined, new Map(pins), switched(false));
  const stuck = also.find((n) => n.unavailable);
  if (stuck) return refuse("needs_unavailable", `${title} needs ${stuck.title}, ${stuck.unavailable}. ${stuck.unavailable === "which isn't installed" ? "Add it first, then turn this on." : "Fix it first, then turn this on."} Nothing was turned on.`);
  const missing = also.filter((n) => !sent.has(n.name));
  if (!missing.length) return undefined;
  return refuse("needs_on", `${title} also needs ${missing.map((n) => n.title).join(", ")} turned on, in the same save. Nothing was turned on. Tell the owner what each does, then send these changes together with yours: ${JSON.stringify(missing.map(changeFor))}\n${missing.map(said).join("\n")}`);
}
