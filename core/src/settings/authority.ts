import { z } from "zod";
import type { SecretProbe } from "../../sdk/src/manifest.ts";
import { isMap } from "../../sdk/src/util.ts";
import { Actor, Authority, refuse, type AgentId, type AttemptRef, type Refusal, type UserId, type WorkspaceId, ownerSaid } from "../kinds/index.ts";
import { holds, lowest } from "../policy/index.ts";
import type { Tx } from "../store/index.ts";
import type { ReviewHook } from "../writes/index.ts";
import type { ModuleFacts } from "./catalog.ts";
import { classifySave, ModuleValue, shapeProblem, subjectKey, type ClassifyInput, type Rating, type Subject } from "./decide.ts";
import { needsProblem } from "./needs.ts";
import { notGrantable, rowTier, type KindCtx, type SettingsPorts } from "./kinds.ts";
import { current, effectiveAfter, lockSubjects, parseChanges, save, type Change, type Saved, type SaveRefusal, type Via } from "./revisions.ts";
import { isOwner } from "../identity/index.ts";

type Effective = { key: string; before: unknown; after: unknown };

// The modules that stop working when `name` goes off: itself and every enabled module that requires it, transitively.
function closureOf(name: string, modules: ModuleFacts[], enabled: Set<string>): ModuleFacts[] {
  const out = new Map<string, ModuleFacts>();
  const walk = (n: string) => {
    for (const m of modules) if ((m.name === n || (enabled.has(m.name) && m.requires.includes(n))) && !out.has(m.name)) {
      out.set(m.name, m);
      if (m.name !== n) walk(m.name);
    }
  };
  walk(name);
  return [...out.values()];
}

/**
 * The change as it would really apply, read under the subjects' locks: each subject's current value, its effective new
 * value (a reset resolved to its default), the declaration, the module tier and whether turning a module off drops a
 * safeguard. The rating comes from this, never from anything the caller says about it.
 */
async function effectiveChange(tx: Tx, ws: WorkspaceId, changes: Change[], ctx: KindCtx, selfAgent?: AgentId): Promise<{ inputs: ClassifyInput[]; effective: Effective[] } | SaveRefusal> {
  const parsed = parseChanges(changes, ctx);
  if ("kind" in parsed) return parsed;
  const modules = ctx.ports.modules(ws);
  // A module change's rating depends on which other modules are on, so every module's counter is locked with it (one
  // sorted pass): a concurrent enable of a dependant waits.
  const extra: Subject[] = parsed.changes.some((c) => c.subject.kind === "module") ? modules.map((m) => ({ kind: "module", module: m.name })) : [];
  const keys = new Set(parsed.changes.map((c) => subjectKey(c.subject)));
  const locks = await lockSubjects(tx, ws, [...parsed.changes.map((c) => c.subject), ...extra.filter((s) => !keys.has(subjectKey(s)))]);
  const { rows } = await tx.query("select name from core.modules where workspace_id = $1 and enabled", [ws]);
  const enabled = new Set(rows.map((r) => z.string().parse(r.name)));
  const inputs: ClassifyInput[] = [];
  const effective: Effective[] = [];
  for (const c of parsed.changes) {
    const key = subjectKey(c.subject);
    const locked = locks.get(key);
    if (!locked) throw new Error(`settings: ${key} was not locked`);
    const before = await current(tx, ws, c.subject, locked, ctx);
    if (!before) return { ...refuse("not_found", `there is no ${key.replace(/:/g, " ")}`), subject: key };
    const after = effectiveAfter(c.subject, c.value, locked, ctx.catalog);
    const s = c.subject;
    const decl = s.kind === "setting" ? ctx.catalog.decl(s.key)?.decl : undefined;
    // A module installed but not yet loaded is rated by its row's tier: third-party code is never rated as official.
    const tier = s.kind === "module" ? (modules.find((m) => m.name === s.module)?.tier ?? (await rowTier(tx, ws, s.module))) : undefined;
    const dropsSafeguard = s.kind === "module" && closureOf(s.module, modules, enabled).some((m) => m.safeguard);
    const loaded = s.kind === "module" ? modules.find((m) => m.name === s.module) : undefined;
    const ownerGranted = s.kind === "module" && (loaded?.ownerGranted ?? ctx.ports.ownerTurnsOn?.(s.module) ?? false);
    const beforeOn = s.kind === "module" ? ModuleValue.safeParse(before.value).data?.on : undefined;
    const afterOn = s.kind === "module" ? ModuleValue.safeParse(after).data?.on : undefined;
    const turningModuleOn = beforeOn === false && afterOn === true;
    // Turning a module another agent turned off back on is the owner's; a seeded-off module (no revision) and the same
    // agent's own undo stay `authority`.
    const foreignOff = turningModuleOn && (await offByOther(tx, ws, key, selfAgent));
    // Told before anyone reviews the change; the save checks it again (`grant`).
    const kept = s.kind === "grant" && selfAgent ? await notGrantable(tx, ws, s, after, undefined) : undefined;
    if (kept) return { ...kept, subject: key };
    // An agent hears it before the review; the save checks it again (the module kind).
    const needs = s.kind === "module" && selfAgent ? await needsProblem(tx, ws, s.module, after, parsed.changes) : undefined;
    if (needs) return { ...needs, subject: key };
    inputs.push({ subject: s, before: before.value, after, dropsSafeguard, ownerGranted, foreignOff, ...(decl ? { decl } : {}), ...(tier ? { tier } : {}), ...(selfAgent ? { selfAgent } : {}) });
    effective.push({ key, before: before.value, after });
  }
  return { inputs, effective };
}

/** The rating an agent's save would get now, from the effective change. */
export async function rate(tx: Tx, ws: WorkspaceId, changes: Change[], ctx: KindCtx, agent: AgentId): Promise<{ rating: Rating; effective: Effective[] } | SaveRefusal> {
  const e = await effectiveChange(tx, ws, changes, ctx, agent);
  if ("kind" in e) return e;
  const rating = classifySave(e.inputs, { owner: false });
  return typeof rating === "string" ? { rating, effective: e.effective } : rating;
}

/**
 * The owner's own save: it applies at once. A module page's proposal names only that page's keys (`allowedKeys`); it is
 * inert until the owner clicks Save, which is this call.
 */
export async function ownerSave(tx: Tx, ws: WorkspaceId, user: UserId, changes: Change[], via: "board" | "mcp" | "page", ctx: KindCtx, allowedKeys?: string[]): Promise<Saved | SaveRefusal> {
  if (via === "page") {
    const allowed = new Set(allowedKeys ?? []);
    const outside = changes.filter((c) => c.subject.kind !== "setting" || !allowed.has(c.subject.key)).map((c) => subjectKey(c.subject));
    if (outside.length) return { ...refuse("outside_page", `this page may propose only its own settings, not ${outside.join(", ")}`), subject: outside.join(",") };
  }
  if (!(await isOwner(tx, ws, user, { lock: "share" }))) return refuse("not_owner", "only the owner's own session saves settings directly");
  return save(tx, ws, { changes, by: { kind: "user", user }, authority: "owner", via }, ctx);
}

/**
 * An agent never undoes the owner's own settings change: a subject whose newest revision is a person's (the owner's account,
 * or their attested channel) changes only on the owner's own words (`quote`, when the path can carry one) that name each such
 * subject and are not older than that revision: `named` says whether the quote does. Read under the same locks at prepare and
 * execute; every write path an agent reaches (`change_settings`, a module's writer tool) applies it.
 */
/** A subject's newest revision: who made it, how, when, and the value it left. */
export async function lastRevision(tx: Tx, ws: WorkspaceId, key: string) {
  const { rows } = await tx.query(
    "select r.by, r.via, r.at, c.after from core.revision_changes c join core.revisions r on r.workspace_id = c.workspace_id and r.id = c.revision_id where c.workspace_id = $1 and c.subject_key = $2 order by c.rev desc limit 1",
    [ws, key],
  );
  return z.object({ by: Actor, via: z.string(), at: z.date(), after: z.unknown() }).safeParse(rows[0]);
}

/** Whether the revision that last changed the module's `on` switch turned it off and was made by an agent other than `selfAgent`. */
async function offByOther(tx: Tx, ws: WorkspaceId, key: string, selfAgent?: AgentId): Promise<boolean> {
  const { rows } = await tx.query(
    `with revs as (
       select c.rev, r.by, c.before, c.after, lag(c.before) over (order by c.rev desc) as newer_before
       from core.revision_changes c join core.revisions r on r.workspace_id = c.workspace_id and r.id = c.revision_id
       where c.workspace_id = $1 and c.subject_key = $2
     )
     select by from revs
     where coalesce((after->>'on')::boolean, (newer_before->>'on')::boolean, false) is distinct from (before->>'on')::boolean
     order by rev desc limit 1`,
    [ws, key],
  );
  const last = z.object({ by: Actor }).safeParse(rows[0]);
  return last.success && last.data.by.kind === "agent" && last.data.by.agent !== selfAgent;
}

export async function ownerSet(tx: Tx, ws: WorkspaceId, effective: { key: string }[], named?: (key: string, at: Date) => Promise<boolean>): Promise<Refusal | undefined> {
  const theirs: { key: string; via: string; at: Date }[] = [];
  for (const e of effective) {
    const last = await lastRevision(tx, ws, e.key);
    if (!last.success || !ownerSaid(last.data.by)) continue;
    theirs.push({ key: e.key, via: last.data.via, at: last.data.at });
  }
  // The owner's words lift the guard only for the subjects they name: each owner-set subject in the change must be named.
  const [first] = theirs;
  if (!first) return undefined;
  if (named !== undefined) {
    let all = true;
    for (const t of theirs) all = all && (await named(t.key, t.at));
    if (all) return undefined;
  }
  const many = theirs.length > 1;
  return refuse("owner_set", `${theirs.map((t) => t.key).join(", ")} ${many ? "were" : "was"} set by the owner (via ${first.via}, ${first.at.toISOString()}): ask the owner instead of changing ${many ? "them" : "it"}${named ? "; only their own words asking for the change and naming each such subject (`quote`, copied exactly from their message this run answers) let you" : ""}`);
}

/**
 * A module's own writer tool saving its keys (`settings.save`): only inside a live invoke of that tool by an agent that
 * holds the tool's grant now, and only for keys whose `writers` name that tool. A page or setup invoke has no attempt.
 */
export async function moduleSave(tx: Tx, ws: WorkspaceId, invoke: { module: string; tool: string; ref?: AttemptRef }, changes: Change[], ctx: KindCtx): Promise<Saved | SaveRefusal> {
  const { ref, tool } = invoke;
  if (!ref) return refuse("no_invoke", "settings.save runs only inside an agent's call of the module's writer tool");
  if (ref.ws !== ws) return refuse("stale_authority", "the invoke belongs to another workspace");
  for (const c of changes) {
    const key = subjectKey(c.subject);
    const d = c.subject.kind === "setting" ? ctx.catalog.decl(c.subject.key) : undefined;
    if (!d || d.module !== invoke.module || !(d.decl.writers ?? []).includes(tool)) return { ...refuse("not_writer", `${tool} does not write ${key}`), subject: key };
  }
  const dot = tool.indexOf(".");
  const granted = await tx.query("select 1 from core.grants where workspace_id = $1 and agent_id = $2 and connection = $3 and tool = $4 for share", [ws, ref.agent, tool.slice(0, dot), tool.slice(dot + 1)]);
  if (!granted.rowCount) return refuse("not_granted", `this agent no longer holds ${tool}`);
  if (!(await holds(tx, ref))) return refuse("stale_authority", "this attempt no longer holds its task");
  // The attempt's stored authority may have fallen since the invoke began; the lower one is recorded.
  const stored = await tx.query("select authority from core.attempts where workspace_id = $1 and id = $2", [ws, ref.attempt]);
  const authority = lowest([ref.authority, Authority.parse(stored.rows[0]?.authority)]);
  // A writer tool takes no quote, so a run on the owner's own authority (the owner started its task) is their word for the change;
  // any other run leaves what the owner set to them. Read under the subjects' locks, as the base check in `save` is.
  if (authority !== "owner") {
    await lockSubjects(tx, ws, changes.map((c) => c.subject));
    const theirs = await ownerSet(tx, ws, changes.map((c) => ({ key: subjectKey(c.subject) })));
    if (theirs) return theirs;
  }
  const by: Actor = { kind: "agent", agent: ref.agent, attempt: ref.attempt };
  return save(tx, ws, { changes, by, authority, via: "module" }, ctx);
}

/**
 * A module's own code (a subscriber of its, run by the kernel with no agent) saving a setting it declares and lets a writer
 * tool of its change (`writers` names one besides `owner`). No agent's attempt stands behind it, so it is recorded as the
 * system's (`via: "module"`) at the lowest authority; the setting's declaring module is its author. It may change what the
 * owner last set: the module's code is what interprets that setting anyway, and the base revision keeps it from overwriting
 * a change it didn't read.
 */
export async function moduleCodeSave(tx: Tx, ws: WorkspaceId, module: string, changes: Change[], ctx: KindCtx): Promise<Saved | SaveRefusal> {
  return notCodeWritable(module, changes, ctx.catalog) ?? save(tx, ws, { changes, by: { kind: "system" }, authority: "external", via: "module" }, ctx);
}

/** The first change `module`'s own code may not save: a setting another module declares, or one only the owner writes. */
export function notCodeWritable(module: string, changes: Change[], catalog: KindCtx["catalog"]): SaveRefusal | undefined {
  for (const c of changes) {
    const key = subjectKey(c.subject);
    const d = c.subject.kind === "setting" ? catalog.decl(c.subject.key) : undefined;
    if (!d || d.module !== module || !(d.decl.writers ?? []).some((w) => w !== "owner")) return { ...refuse("not_writer", `${module}'s own code does not write ${key}`), subject: key };
  }
  return undefined;
}

/**
 * The module's own check of its settings (`hook:validate`), before any save opens its transaction. Its errors are the
 * refusal, shown under each field; an unreachable hook lets the value save, as today.
 */
export async function validateSettings(ws: WorkspaceId, changes: Change[], ctx: KindCtx): Promise<SaveRefusal | undefined> {
  const byModule = new Map<string, Record<string, unknown>>();
  for (const c of changes) {
    if (c.subject.kind !== "setting") continue;
    const d = ctx.catalog.decl(c.subject.key);
    const m = d && ctx.ports.modules(ws).find((x) => x.name === d.module);
    if (m?.validates) byModule.set(m.name, { ...byModule.get(m.name), [c.subject.key]: c.value });
  }
  for (const [module, settings] of byModule) {
    const v = await ctx.ports.validate?.(ws, module, { settings }).catch(() => undefined);
    if (v && !v.ok) return { ...refuse("invalid", v.errors.map((e) => `${e.field}: ${e.message}`).join(" ")), errors: v.errors };
  }
  return undefined;
}

/**
 * The module's declared vendor check of a pasted value (`secret_probes`), made here so the value never reaches the worker: only
 * the vendor's named refusal stops the save; any other answer, and a network failure, let it through.
 */
async function probeSecret(probe: SecretProbe, name: string, value: unknown, doFetch: typeof fetch): Promise<SaveRefusal | undefined> {
  if (typeof value !== "string") return undefined;
  try {
    const res = await doFetch(probe.url, { method: "POST", body: new URLSearchParams(Object.entries(probe.form).map(([k, v]) => [k, v.replaceAll("${value}", () => value)])), signal: AbortSignal.timeout(5_000), redirect: "error" });
    const answer: unknown = await res.json();
    if (isMap(answer) && answer[probe.refuse.field] === probe.refuse.equals) return { ...refuse("invalid", probe.refuse.message), errors: [{ field: name, message: probe.refuse.message }] };
  } catch {
    // The vendor was unreachable or answered no JSON: the check says nothing, so the value saves.
  }
  return undefined;
}

/**
 * A pasted or cleared module secret, checked before it is stored: the value against its declared `shape`, here in the
 * kernel, and the module's own check given only the name and the operation. The value never reaches the worker. An
 * unreachable hook refuses a clear (the key may be in use) and lets a set through.
 */
export async function checkSecret(ws: WorkspaceId, s: { module: string; name: string; key?: string; op: "set" | "clear"; value?: unknown; issued?: true }, ports: SettingsPorts): Promise<SaveRefusal | undefined> {
  const m = ports.modules(ws).find((x) => x.name === s.module);
  const decl = m?.secrets[s.name];
  if (!m || !decl) return refuse("not_found", `${s.module} declares no secret ${s.name}`);
  if (s.op === "set") {
    const bad = shapeProblem(s.name, decl.shape, s.value);
    if (bad) return bad;
    const refused = decl.probe && !s.issued && (await probeSecret(decl.probe, s.name, s.value, ports.fetch ?? fetch));
    if (refused) return refused;
  }
  if (!m.validates) return undefined;
  if (!ports.validate) return s.op === "clear" ? { ...refuse("invalid", `couldn't ask ${s.module} whether ${s.name} is in use: try again`), errors: [{ field: s.name, message: "its module isn't running" }] } : undefined;
  const secret = { name: s.name, op: s.op, ...(s.key ? { key: s.key } : {}) };
  const v = await ports.validate(ws, s.module, { secret }).catch(() => (s.op === "clear" ? { ok: false as const, errors: [{ field: s.name, message: `couldn't ask ${s.module} whether it is in use: try again` }] } : undefined));
  if (v && !v.ok) return { ...refuse("invalid", v.errors.map((e) => `${e.field}: ${e.message}`).join(" ")), errors: v.errors };
  return undefined;
}

const Bound = z.object({ bound: z.object({ rating: z.enum(["plain", "authority", "owner_only"]) }) });

/**
 * The reviewer of `core.change_authority`: an owner-only rating (bound into the digested args at intent) turns the AI
 * reviewer's approve into the owner's decision; a reject stays a reject. Every other write passes through unchanged.
 */
export function reviewWrapper(inner: ReviewHook): ReviewHook {
  return async (r) => {
    const verdict = await inner(r);
    if (r.write.connection !== "core" || r.write.tool !== "change_authority" || verdict.decision !== "approve") return verdict;
    const b = Bound.safeParse(r.write.args);
    if (b.success && b.data.bound.rating !== "owner_only") return verdict;
    return { decision: "escalate", reason: `the owner decides this change (it widens authority or removes a safeguard); the reviewer said: ${verdict.reason}` };
  };
}

export type { Refusal, Via };
