// Once a cutover is final the updater removes what legacy left behind (`LegacyHost.leftovers`): its runtime and scratch data at once,
// and the stores a rollback to legacy would need once the rollback window ends. The list is resolved once and recorded in
// legacy-reclaim.json beside cutover.json, with each item's size measured before anything goes, so each stage runs once, a crash
// resumes it, and the owner's notice still carries the sizes. Only listed paths under the legacy user's home or checkout are removed,
// never through a link: a link is removed itself, never its target.
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import { z } from "zod";
import { errText } from "../kinds/index.ts";
import type { CutoverState } from "./decide-cutover.ts";
import type { Result } from "./host.ts";
import type { Leftovers } from "./legacy-host.ts";

/** How long legacy's databases stay after the cutover settled `good`: the new core's 5-day soak plus two days' margin. */
export const ROLLBACK_WINDOW_MS = 7 * 24 * 60 * 60_000;

const Stage = z.enum(["final", "window"]);
type Stage = z.infer<typeof Stage>;
/** `bytes`: measured before any removal; absent until then, null when it could not be read. `link`: the path is a link (it goes, its target stays). */
const Item = z.object({ kind: z.enum(["path", "volume", "image"]), ref: z.string(), stage: Stage, base: z.string().nullable(), baseReal: z.string().nullable(), bytes: z.number().nullable().optional(), link: z.boolean().optional() });
type Item = z.infer<typeof Item>;
export const LegacyReclaim = z.object({
  attempt: z.string(),
  items: z.array(Item),
  kept: z.array(z.object({ ref: z.string(), stage: Stage, why: z.string() })),
  done: z.object({ final: z.string().nullable(), window: z.string().nullable() }),
});
export type LegacyReclaim = z.infer<typeof LegacyReclaim>;

export type LegacyReclaimStep =
  | { kind: "none" }
  | { kind: "refused"; why: string }
  | { kind: "resolve" }
  | { kind: "run"; stages: Stage[] }
  | { kind: "wait"; until: Date };

/** When the rollback window of a settled `good` ends: `at` is the settled write's time (a settled state is never written again). */
export const windowEnd = (cut: CutoverState): Date => new Date(Date.parse(cut.at) + ROLLBACK_WINDOW_MS);

/** What to do now, given the cutover's record and this file's. */
export function decideLegacyReclaim(cut: CutoverState | null, rec: LegacyReclaim | null, now: Date): LegacyReclaimStep {
  if (!cut) return { kind: "none" };
  if (cut.phase !== "good" || !cut.settled) return { kind: "refused", why: `the cutover is ${cut.phase}${cut.settled ? "" : " and not settled"}, so legacy may still need its data` };
  if (!Number.isFinite(Date.parse(cut.at))) return { kind: "refused", why: "the cutover recorded no time it settled" };
  if (!rec || rec.attempt !== cut.attempt) return { kind: "resolve" };
  const until = windowEnd(cut);
  const stages: Stage[] = [...(rec.done.final ? [] : ["final" as const]), ...(rec.done.window || now < until ? [] : ["window" as const])];
  if (stages.length) return { kind: "run", stages };
  return rec.done.window ? { kind: "none" } : { kind: "wait", until };
}

const under = (base: string, p: string) => {
  const r = relative(base, p);
  return r !== "" && !r.startsWith(`..${sep}`) && r !== ".." && !isAbsolute(r);
};

/** What the plan reads of the disk: a path's real location (null when absent) and a folder's entries. */
export type DiskView = { real(p: string): string | null; children(p: string): string[] };

/**
 * The leftovers as removable items, and the ones the guard keeps with why: never a path outside the legacy user's home and
 * checkout, the checkout or home themselves, or anything inside a path the new core keeps (`protect`, by its name and by where it
 * really is). A folder holding a kept path goes entry by entry around it, and scratch holding rollback data waits for the window.
 */
export function planLegacyReclaim(left: Leftovers, protect: string[], attempt: string, disk: DiskView): LegacyReclaim {
  const items: Item[] = [];
  const kept: LegacyReclaim["kept"] = [];
  const unresolved = left.protect.filter((p) => !isAbsolute(p) || p.includes("$"));
  if (unresolved.length) throw new Error(`legacy's protected paths could not be resolved (${unresolved.join(", ")}): nothing is removed`);
  const named = [...left.protect, ...protect].map((p) => normalize(p));
  const keep = [...new Set([...named, ...named.map((p) => disk.real(p)).filter((p): p is string => p !== null)])];
  const bases = [left.root, left.home].map((b) => normalize(b)).sort((a, b) => b.length - a.length);
  const rollbackNamed = left.rollback.filter((p) => isAbsolute(p)).map((p) => normalize(p));
  const rollback = [...new Set([...rollbackNamed, ...rollbackNamed.map((p) => disk.real(p)).filter((p): p is string => p !== null)])];
  const path = (raw: string, stage: Stage) => {
    if (!isAbsolute(raw) || raw.includes("$")) return void kept.push({ ref: raw, stage, why: "not a plain absolute path" });
    const p = normalize(raw);
    if (items.some((i) => i.ref === p)) return;
    const base = bases.find((b) => under(b, p));
    if (!base) return void kept.push({ ref: p, stage, why: "outside the legacy user's home and checkout" });
    if (bases.some((b) => b === p || under(p, b))) return void kept.push({ ref: p, stage, why: "it holds the legacy checkout" });
    // Where the entry itself really is (its folder resolved, never the entry: a link is removed, not followed).
    const at = [p, join(disk.real(dirname(p)) ?? dirname(p), basename(p))];
    if (keep.some((k) => at.some((x) => k === x || under(k, x)))) return void kept.push({ ref: p, stage, why: "it is data the new core keeps" });
    if (keep.some((k) => at.some((x) => under(x, k)))) return void disk.children(p).forEach((c) => path(join(p, c), stage));
    const late = stage === "final" && rollback.some((r) => at.some((x) => r === x || under(x, r) || under(r, x)));
    items.push({ kind: "path", ref: p, stage: late ? "window" : stage, base, baseReal: disk.real(base) ?? base });
  };
  for (const p of left.scratch) path(p, "final");
  for (const p of left.rollback) path(p, "window");
  // A path inside another of the same stage goes with it (and is counted once).
  const covered = (i: Item) => i.kind === "path" && items.some((o) => o.kind === "path" && o.stage === i.stage && under(o.ref, i.ref));
  items.splice(0, items.length, ...items.filter((i) => !covered(i)));
  for (const ref of left.images) items.push({ kind: "image", ref, stage: "final", base: null, baseReal: null });
  for (const ref of left.volumes) items.push({ kind: "volume", ref, stage: "window", base: null, baseReal: null });
  return { attempt, items, kept, done: { final: null, window: null } };
}

type Run = (argv: string[], o?: { timeoutMs?: number }) => Promise<Result>;

export type LegacyReclaimDeps = {
  run: Run;
  cutover(): Promise<CutoverState | null>;
  /** legacy-reclaim.json's text, or null when absent. */
  read(): string | null;
  write(text: string): void;
  leftovers(root: string): Promise<Leftovers>;
  /** The new core's own folders: nothing holding or inside one is removed. */
  protect: string[];
  alert(id: string, text: string, kind?: "alert" | "info"): Promise<void>;
  /** The local modules whose legacy data the cutover could not archive (its `archive:<module>` alerts): their data is only in legacy's stores. */
  unarchived(attempt: string): Promise<string[]>;
  now(): Date;
};

const lexists = (p: string) => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

/** Why `i` may not be removed now, or null: its folder must still be where the plan found it under its base, with no link
 * between them (the base itself replaced by a link included). */
function moved(i: Item): string | null {
  if (!i.base || !i.baseReal) return "no base recorded";
  const parent = dirname(i.ref);
  let real: string;
  try {
    real = realpathSync(parent);
  } catch {
    return `${parent} cannot be read`;
  }
  return real === join(i.baseReal, relative(i.base, parent)) ? null : `${parent} is reached through a link`;
}

const disk: DiskView = {
  real: (p) => {
    try {
      return realpathSync(p);
    } catch {
      return null;
    }
  },
  children: (p) => {
    try {
      return readdirSync(p);
    } catch (e) {
      // Only a folder that is not there is empty: any other failure stops the plan before it is saved.
      if (e instanceof Error && "code" in e && e.code === "ENOENT") return [];
      throw e;
    }
  },
};

const SLOW_MS = 60 * 60_000;
const GONE = /no such (volume|image)/i;

async function measure(d: LegacyReclaimDeps, items: Item[]): Promise<void> {
  const seen = new Set<string>();
  const du = async (p: string) => {
    const r = await d.run(["du", "-sk", "--", p], { timeoutMs: SLOW_MS });
    const kb = Number(r.out.trim().split(/\s/)[0]);
    return r.code === 0 && Number.isFinite(kb) ? kb * 1024 : null;
  };
  for (const i of items) {
    if (i.bytes !== undefined) continue;
    if (i.kind === "path") {
      i.link = lexists(i.ref) && lstatSync(i.ref).isSymbolicLink();
      i.bytes = !lexists(i.ref) || i.link ? 0 : moved(i) ? null : await du(i.ref);
    }
    else if (i.kind === "volume") {
      const r = await d.run(["docker", "volume", "inspect", "-f", "{{.Mountpoint}}", i.ref]);
      i.bytes = r.code === 0 ? await du(r.out.trim()) : GONE.test(r.err) ? 0 : null;
    } else {
      // Two tags of one image are one image's bytes.
      const r = await d.run(["docker", "image", "inspect", "-f", "{{.Id}} {{.Size}}", i.ref]);
      const [id = "", size = ""] = r.out.trim().split(" ");
      i.bytes = r.code !== 0 ? (GONE.test(r.err) ? 0 : null) : seen.has(id) ? 0 : (seen.add(id), Number.isFinite(Number(size)) ? Number(size) : null);
    }
  }
}

/** Removes one item; returns a problem, or null when it is gone (already gone counts). */
async function remove(d: LegacyReclaimDeps, i: Item, kept: LegacyReclaim["kept"]): Promise<string | null> {
  const fail = (r: Result) => `${i.ref}: ${(r.err || r.out).trim().slice(0, 200) || `exit ${r.code}`}`;
  if (i.kind === "path") {
    if (!lexists(i.ref)) return null;
    const link = moved(i);
    if (link) {
      if (!kept.some((k) => k.ref === i.ref)) kept.push({ ref: i.ref, stage: i.stage, why: link });
      return null;
    }
    // `rm` of a link removes the link: its target is never followed.
    const r = await d.run(["rm", "-rf", "--", i.ref], { timeoutMs: SLOW_MS });
    return r.code === 0 ? null : fail(r);
  }
  const r = await d.run(i.kind === "volume" ? ["docker", "volume", "rm", i.ref] : ["docker", "image", "rm", i.ref], { timeoutMs: SLOW_MS });
  return r.code === 0 || GONE.test(r.err) ? null : fail(r);
}

const size = (b: number | null | undefined) => (b === null || b === undefined ? "size unknown" : b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(b / 1e6))} MB`);
const total = (items: Item[]) => size(items.reduce((n, i) => n + (i.bytes ?? 0), 0));
const listed = (items: Item[]) => items.filter((i) => i.bytes !== 0 || i.link).map((i) => `${i.ref} (${i.link ? "a link: its target stays" : size(i.bytes)})`).join(", ") || "nothing was left";
const day = (d: Date) => d.toISOString().slice(0, 10);

function notice(stage: Stage, rec: LegacyReclaim, until: Date): string {
  const of = (s: Stage) => rec.items.filter((i) => i.stage === s && !rec.kept.some((k) => k.ref === i.ref));
  const left = rec.kept.filter((k) => k.stage === stage);
  const kept = left.length ? ` Left in place: ${left.map((k) => `${k.ref} (${k.why})`).join("; ")}.` : "";
  if (stage === "final")
    return `The move to the new core is final, so legacy's runtime and scratch data is removed (${total(of("final"))}): ${listed(of("final"))}. Legacy's databases (${total(of("window"))}) stay until ${day(until)} in case a rollback needs them, then go too.${kept}`;
  return `The rollback window after the move to the new core has ended, so legacy's databases are removed (${total(of("window"))}): ${listed(of("window"))}.${kept}`;
}

/** One round from the health loop: refuses (throws) unless the cutover settled `good`; otherwise runs every stage that is due. */
export async function reclaimLegacy(d: LegacyReclaimDeps): Promise<void> {
  const cut = await d.cutover();
  const text = d.read();
  let rec = text === null ? null : LegacyReclaim.parse(JSON.parse(text));
  let step = decideLegacyReclaim(cut, rec, d.now());
  if (step.kind === "refused") throw new Error(`legacy's data is not removed: ${step.why}`);
  if (!cut || step.kind === "none" || step.kind === "wait") return;
  if (step.kind === "resolve") {
    rec = planLegacyReclaim(await d.leftovers(cut.legacyRoot), d.protect, cut.attempt, disk);
    d.write(`${JSON.stringify(rec, null, 2)}\n`);
    step = decideLegacyReclaim(cut, rec, d.now());
  }
  if (!rec || step.kind !== "run") return;
  // Every size first, kept before anything goes: a resumed round still tells what the first one removed.
  await measure(d, rec.items);
  d.write(`${JSON.stringify(rec, null, 2)}\n`);
  for (const stage of step.stages) {
    const held = stage === "window" ? await d.unarchived(rec.attempt) : [];
    if (held.length) {
      await d.alert(`legacy-reclaim:${rec.attempt}:window:held`, `Legacy's databases stay past the rollback window: the data of local module${held.length > 1 ? "s" : ""} ${held.join(", ")} was never archived into the new core and is only there. Archive it, then remove ${rec.items.filter((i) => i.stage === "window").map((i) => i.ref).join(", ")} by hand.`);
      continue;
    }
    const problems: string[] = [];
    for (const i of rec.items.filter((x) => x.stage === stage)) {
      const p = await remove(d, i, rec.kept).catch((e: unknown) => `${i.ref}: ${errText(e)}`);
      if (p) problems.push(p);
    }
    if (problems.length) {
      await d.alert(`legacy-reclaim:${rec.attempt}:${stage}:failed`, `Some of legacy's leftover data could not be removed (${problems.join("; ")}). The updater tries again every 4 hours.`);
      d.write(`${JSON.stringify(rec, null, 2)}\n`);
      continue;
    }
    await d.alert(`legacy-reclaim:${rec.attempt}:${stage}`, notice(stage, rec, windowEnd(cut)), "info");
    rec.done[stage] = d.now().toISOString();
    d.write(`${JSON.stringify(rec, null, 2)}\n`);
  }
}
