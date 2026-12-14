import { z } from "zod";
import { AgentId as AgentIdSchema, Cell, Tier, ToolOutside, type AgentId, type Capability, type EligibleOffer, type Principal, type WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import type { Member } from "./audience.ts";
import { revokePolicies } from "./request.ts";
import { eligibleFrom, floorOf } from "./decide-admit.ts";

// What an agent offers people outside its team, and what the owner narrowed. The module declares ceilings (`core.offers`, written by
// the loader); the owner's `agent_offers` setting only ever narrows them; a call reads the minimum, so a value wider than the module
// (a stale save, an edited row) can never open more than the module allowed. [R:design.rules-once]

const RANK = { off: 0, team: 1, anyone: 2 } as const;
/** The narrowest of the cells. */
export const minCell = (...cells: Cell[]): Cell => cells.reduce((a, b) => (RANK[a] <= RANK[b] ? a : b));
/** `a` admits more people than `b`. */
export const wider = (a: Cell, b: Cell): boolean => RANK[a] > RANK[b];
const tierOf = (c: Cell): Tier => (c === "anyone" ? "anyone" : "team");

/** What the owner set on one offer: off, a narrower audience, narrower cells (a capability's). Absent: the module's value. */
const OwnerOffer = z.strictObject({ on: z.boolean().optional(), to: Tier.optional(), uses: z.record(z.string(), Cell).optional() });
type OwnerOffer = z.infer<typeof OwnerOffer>;
/** The `agent_offers` setting: agent key, then offer name. */
const AgentOffers = z.record(z.string(), z.record(z.string(), OwnerOffer));
type AgentOffers = z.infer<typeof AgentOffers>;

/** An offer's ceilings as its module declared them. */
export type Declared = { to: Tier; uses: Record<string, Cell> };
/** An offer as it stands: on or off, its audience and each capability's cell (`<connection>.<tool>`, never wider than `to`). */
export type Effective = { on: boolean; to: Tier; uses: Record<string, Cell> };

/** The cells in force: min(module, owner, the offer's own audience, the capability's `max`). A capability no longer declared (`maxOf` undefined) is left out. */
export function effective(decl: Declared, owner: OwnerOffer | undefined, maxOf: (tool: string) => Tier | undefined): Effective {
  const to = tierOf(minCell(decl.to, owner?.to ?? "anyone"));
  const uses: Record<string, Cell> = {};
  for (const [tool, cell] of Object.entries(decl.uses)) {
    const max = maxOf(tool);
    if (max !== undefined) uses[tool] = minCell(cell, owner?.uses?.[tool] ?? "anyone", to, max);
  }
  return { on: owner?.on !== false, to, uses };
}

/** Why a saved value is wider than its module allows (a refusal's words), or undefined. Wider than the owner's earlier value is fine: turning a service back on is allowed up to the module's ceiling. */
export function wideningProblem(ceilings: ReadonlyMap<string, ReadonlyMap<string, Declared>>, value: AgentOffers): string | undefined {
  for (const [agent, offers] of Object.entries(value)) {
    const mine = ceilings.get(agent);
    if (!mine) return `${agent} offers no services`;
    for (const [offer, o] of Object.entries(offers)) {
      const decl = mine.get(offer);
      if (!decl) return `${agent} doesn't offer ${offer}`;
      if (o.to && wider(o.to, decl.to)) return `${agent}'s ${offer} is open to ${decl.to} at most`;
      for (const [tool, cell] of Object.entries(o.uses ?? {})) {
        const ceiling = decl.uses[tool];
        if (ceiling === undefined) return `${agent}'s ${offer} doesn't use ${tool}`;
        if (wider(cell, ceiling)) return `${agent}'s ${offer} lets ${tool} reach ${ceiling} at most`;
      }
    }
  }
  return undefined;
}

/** The narrowing that keeps an offer where it was while its module's declaration widens (a new offer: off; a wider audience or cell, a new capability: as before). Empty when nothing widened. */
export function pinFor(prev: Declared | undefined, next: Declared): OwnerOffer {
  if (!prev) return { on: false };
  const pin: OwnerOffer = {};
  if (wider(next.to, prev.to)) pin.to = prev.to;
  const uses: Record<string, Cell> = {};
  for (const [tool, cell] of Object.entries(next.uses)) {
    const before = prev.uses[tool] ?? "off";
    if (wider(cell, before)) uses[tool] = before;
  }
  if (Object.keys(uses).length) pin.uses = uses;
  return pin;
}

/** Two narrowings at once: the narrower of each field. */
export function narrowest(a: OwnerOffer | undefined, b: OwnerOffer): OwnerOffer {
  if (!a) return b;
  const out: OwnerOffer = {};
  const on = a.on === false || b.on === false ? false : (a.on ?? b.on);
  if (on !== undefined) out.on = on;
  const to = a.to && b.to ? tierOf(minCell(a.to, b.to)) : (a.to ?? b.to);
  if (to) out.to = to;
  const tools = new Set([...Object.keys(a.uses ?? {}), ...Object.keys(b.uses ?? {})]);
  if (tools.size) out.uses = Object.fromEntries([...tools].map((t) => [t, minCell(a.uses?.[t] ?? "anyone", b.uses?.[t] ?? "anyone")]));
  return out;
}

// ---- Reading.

const OfferRow = z.object({ offer: z.string(), version: z.number(), when_: z.enum(["addressed", "owner_addressed"]), to_: Tier, brief: z.string(), gate: z.enum(["none", "useful"]), context: z.enum(["conversation", "asker"]), uses: z.record(z.string(), Cell) });

/** The `agent_offers` setting as saved (a value that doesn't parse narrows nothing: the module's ceilings stand). */
export async function savedOffers(tx: Tx, ws: WorkspaceId): Promise<AgentOffers> {
  const { rows } = await tx.query("select value from core.settings where workspace_id = $1 and key = 'agent_offers'", [ws]);
  const r = AgentOffers.safeParse(rows[0]?.value ?? {});
  return r.success ? r.data : {};
}

/** The capabilities every tool row declares, by `<connection>.<tool>`. */
async function outsideOf(tx: Tx, ws: WorkspaceId): Promise<Map<string, ToolOutside>> {
  const { rows } = await tx.query("select connection, tool, outside from core.tools where workspace_id = $1 and outside is not null and drift is null", [ws]);
  const out = new Map<string, ToolOutside>();
  for (const r of rows) {
    const o = ToolOutside.safeParse(r.outside);
    if (o.success) out.set(`${String(r.connection)}.${String(r.tool)}`, o.data);
  }
  return out;
}

/** The agent whose offers `agent` gives: itself, or for a team member its template. Undefined when either is off. */
async function sourceOf(tx: Tx, ws: WorkspaceId, agent: AgentId): Promise<{ id: string; key: string } | undefined> {
  const { rows } = await tx.query("select id, key, module, template, enabled from core.agents where workspace_id = $1 and id = $2", [ws, agent]);
  const a = rows[0];
  if (!a || a.enabled !== true) return undefined;
  if (a.template === null) return { id: String(a.id), key: String(a.key) };
  const t = (await tx.query("select id, key, enabled from core.agents where workspace_id = $1 and key = $2 and module = $3 and template is null", [ws, a.template, a.module])).rows[0];
  return t && t.enabled === true ? { id: String(t.id), key: String(t.key) } : undefined;
}

export type OfferState = {
  name: string;
  version: number;
  when: "addressed" | "owner_addressed";
  brief: string;
  gate: "none" | "useful";
  context: "conversation" | "asker";
  /** The module's ceilings. */
  ceiling: Declared;
  /** The owner's narrowing, if any. */
  owner: OwnerOffer | undefined;
  now: Effective;
  /** What each capability releases, by `<connection>.<tool>`; the capability itself, where its tool still declares one. */
  caps: Map<string, ToolOutside>;
};

/** Every offer of one agent (a team member: its template's), with the owner's narrowing applied. */
export async function offerStates(tx: Tx, ws: WorkspaceId, agent: AgentId): Promise<OfferState[]> {
  const src = await sourceOf(tx, ws, agent);
  if (!src) return [];
  const [rows, saved, caps] = await Promise.all([
    tx.query("select offer, version, when_, to_, brief, gate, context, uses from core.offers where workspace_id = $1 and agent_id = $2 order by offer", [ws, src.id]),
    savedOffers(tx, ws),
    outsideOf(tx, ws),
  ]);
  return rows.rows.map((r) => {
    const o = OfferRow.parse(r);
    const ceiling: Declared = { to: o.to_, uses: o.uses };
    const owner = saved[src.key]?.[o.offer];
    return { name: o.offer, version: o.version, when: o.when_, brief: o.brief, gate: o.gate, context: o.context, ceiling, owner, now: effective(ceiling, owner, (t) => caps.get(t)?.max), caps };
  });
}

/** An agent's offers as the owner left them: the module's ceilings narrowed by `agent_offers`, the ones that are on. */
export async function resolveOffers(tx: Tx, ws: WorkspaceId, agent: AgentId): Promise<EligibleOffer[]> {
  const out: EligibleOffer[] = [];
  for (const s of await offerStates(tx, ws, agent)) {
    if (!s.now.on) continue;
    const uses: Capability[] = [];
    for (const [name, cell] of Object.entries(s.now.uses)) {
      const c = s.caps.get(name);
      if (cell === "off" || !c) continue;
      uses.push({ name, version: c.version, tier: tierOf(cell), release: c.release, consequential: c.consequential, transitions: c.transitions });
    }
    out.push({ name: s.name, version: s.version, to: s.now.to, when: s.when, brief: s.brief, gate: s.gate, context: s.context, uses });
  }
  return out;
}

/** The offers this principal may be admitted to in this audience, each cell at most min(module, owner, principal, audience floor). */
export async function eligibleOffers(tx: Tx, ws: WorkspaceId, agent: AgentId, principal: Principal, audience: Member[]): Promise<EligibleOffer[]> {
  return eligibleFrom(await resolveOffers(tx, ws, agent), principal, floorOf(audience));
}

// ---- The owner's setting.

/** The module ceilings of every agent that offers something, by agent key. */
async function ceilingsOf(tx: Tx, ws: WorkspaceId): Promise<Map<string, Map<string, Declared>>> {
  const { rows } = await tx.query("select a.key, o.offer, o.to_, o.uses from core.offers o join core.agents a on a.workspace_id = o.workspace_id and a.id = o.agent_id where o.workspace_id = $1 and a.template is null", [ws]);
  const out = new Map<string, Map<string, Declared>>();
  for (const r of rows) {
    const key = String(r.key);
    const mine = out.get(key) ?? out.set(key, new Map()).get(key);
    mine?.set(String(r.offer), { to: Tier.parse(r.to_), uses: z.record(z.string(), Cell).parse(r.uses) });
  }
  return out;
}

/** The refusal for a saved `agent_offers` value wider than a module allows (null: a reset, which always passes). */
export async function offersProblem(tx: Tx, ws: WorkspaceId, value: unknown): Promise<string | undefined> {
  if (value === null) return undefined;
  const v = AgentOffers.safeParse(value);
  if (!v.success) return `agent_offers is { <agent>: { <offer>: { on?, to?, uses?: { <connection.tool>: off | team | anyone } } } } (${v.error.issues[0]?.path.join(".") || "value"}: ${v.error.issues[0]?.message ?? "invalid"})`;
  // An entry the save leaves as it was may have gone stale in an upgrade (its offer removed, a ceiling lowered): it never blocks another edit.
  const saved = await savedOffers(tx, ws);
  const changed: AgentOffers = {};
  for (const [agent, offers] of Object.entries(v.data)) for (const [offer, o] of Object.entries(offers)) if (JSON.stringify(saved[agent]?.[offer]) !== JSON.stringify(o)) (changed[agent] ??= {})[offer] = o;
  return wideningProblem(await ceilingsOf(tx, ws), changed);
}

/** After a save: every offer whose setting changed ends the policies it granted (a team's members' too), in the save's transaction. */
export async function offersSaved(tx: Tx, ws: WorkspaceId, before: unknown, after: unknown): Promise<void> {
  const a = AgentOffers.safeParse(before ?? {});
  const b = AgentOffers.safeParse(after ?? {});
  const was: AgentOffers = a.success ? a.data : {};
  const now: AgentOffers = b.success ? b.data : {};
  for (const agent of new Set([...Object.keys(was), ...Object.keys(now)])) {
    const changed = [...new Set([...Object.keys(was[agent] ?? {}), ...Object.keys(now[agent] ?? {})])].filter((o) => JSON.stringify(was[agent]?.[o]) !== JSON.stringify(now[agent]?.[o]));
    if (!changed.length) continue;
    for (const offer of changed) await revokeOffer(tx, ws, agent, offer);
  }
}

/** Ends the live policies of one offer of the agent with this key (a team template's members too). */
export async function revokeOffer(tx: Tx, ws: WorkspaceId, agentKey: string, offer: string): Promise<void> {
  const { rows } = await tx.query(
    "select m.id from core.agents m where m.workspace_id = $1 and (m.key = $2 or (m.template = $2 and m.module = (select module from core.agents where workspace_id = $1 and key = $2 and template is null)))",
    [ws, agentKey],
  );
  for (const r of rows) await revokePolicies(tx, ws, { agent: AgentIdSchema.parse(r.id), offer });
}

/** Holds an offer's narrowing at least as narrow as `pin` (a module widened it; the owner's cells never widen on upgrade). */
export async function pinOffer(tx: Tx, ws: WorkspaceId, agentKey: string, offer: string, pin: OwnerOffer): Promise<void> {
  if (!Object.keys(pin).length) return;
  // The setting's revision lock first, as every save takes it: the pin reads what the owner last committed and a save waits for the pin.
  await tx.query("insert into core.subject_revs (workspace_id, subject_key) values ($1, 'setting:agent_offers') on conflict do nothing", [ws]);
  await tx.query("select 1 from core.subject_revs where workspace_id = $1 and subject_key = 'setting:agent_offers' for update", [ws]);
  const saved = await savedOffers(tx, ws);
  const next: AgentOffers = { ...saved, [agentKey]: { ...saved[agentKey], [offer]: narrowest(saved[agentKey]?.[offer], pin) } };
  await tx.query("insert into core.settings (workspace_id, key, value) values ($1, 'agent_offers', $2) on conflict (workspace_id, key) do update set value = excluded.value", [ws, JSON.stringify(next)]);
  // The setting's revision moves with the pin, so a card opened before it (or an Undo of an earlier edit) is stale and can't erase it.
  await tx.query("insert into core.subject_revs (workspace_id, subject_key, rev, overridden) values ($1, 'setting:agent_offers', 1, true) on conflict (workspace_id, subject_key) do update set rev = core.subject_revs.rev + 1, overridden = true", [ws]);
}

const MARKER = "services_introduced";
/** Whether the services have been opened on this install (the first start with an offer did it). */
export async function introduced(tx: Tx, ws: WorkspaceId): Promise<boolean> {
  return (await tx.query("select 1 from core.settings where workspace_id = $1 and key = $2", [ws, MARKER])).rowCount !== 0;
}
export async function markIntroduced(tx: Tx, ws: WorkspaceId): Promise<void> {
  await tx.query("insert into core.settings (workspace_id, key, value) values ($1, $2, to_jsonb(now()::text)) on conflict do nothing", [ws, MARKER]);
}

/** Why a third-party module may not make this offer (it reaches your team at most, with the core's and the web's tools), or undefined. */
export function thirdPartyProblem(offer: { to: Tier; uses: Record<string, Cell> }): string | undefined {
  if (offer.to !== "team") return `it is open to ${offer.to}: a third-party module's offers reach your team at most`;
  const bad = Object.keys(offer.uses).find((u) => !/^(core|web)\./.test(u));
  return bad ? `it uses ${bad}: a third-party module's offers use the core's and the web's tools only` : undefined;
}
