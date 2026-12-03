// Setup's plan against Paperclip's actual state, compared in normalised form: only differences are written, and Paperclip is the truth (a UI edit or half-finished run is put right next apply).
import { mapLimit } from "./modules.ts";
import { writeRecord, RECORD_ADAPTER } from "./record-agent.ts";
import type { Api } from "./record-agent.ts";

type Obj = Record<string, any>;
type Row = Obj & { id: string };
type Step = (msg: string) => void;

/** A value as JSON with sorted keys and no undefined: Paperclip returns objects with their keys reordered. */
const canon = (v: unknown): string => JSON.stringify(sorted(JSON.parse(JSON.stringify(v ?? null))));
const sorted = (v: any): any => (Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);

/** Differing agent fields. Metadata is compared whole (agents may edit their own); adapterConfig only on the keys setup writes, since Paperclip adds its own. */
export function agentDrift(body: Obj, row: Obj) {
  const want: Obj = { ...body, ...RECORD_ADAPTER };
  return Object.keys(want).filter((k) => (k === "adapterConfig" ? Object.entries<unknown>(want.adapterConfig).some(([c, v]) => canon(row.adapterConfig?.[c]) !== canon(v)) : canon(row[k]) !== canon(want[k])));
}

/** Differing routine fields and triggers: a configured schedule missing, disabled (unless `gated`: the kernel switches a routine with `needs`, kernel/src/routine-needs.ts) or off in cron/timezone, or any enabled trigger the compiled form no longer names (schedule by label, the one webhook by `webhookLabel`). Variables compare only the fields setup writes. */
export function routineDrift(body: Obj, row: Obj, schedules: Obj[], webhookLabel?: string, gated = false) {
  const pick = (v: Obj) => ({ name: v.name, type: v.type, required: v.required, defaultValue: v.defaultValue });
  const fields = Object.keys(body).filter((k) => (k === "variables" ? canon((row.variables ?? []).map(pick)) !== canon(body.variables.map(pick)) : canon(row[k]) !== canon(body[k])));
  const triggers: string[] = [];
  const all: Obj[] = row.triggers ?? [];
  for (const s of schedules) {
    const t = all.find((t) => t.kind === "schedule" && t.label === s.label);
    if (!t || (!t.enabled && !gated) || t.cronExpression !== s.cron || (s.timezone ?? t.timezone) !== t.timezone) triggers.push(`schedule "${s.label}"`);
  }
  for (const t of obsoleteTriggers(all, schedules, webhookLabel)) triggers.push(`${t.kind} "${t.label}" (no longer configured)`);
  return { fields, triggers };
}
const obsoleteTriggers = (triggers: Obj[], schedules: Obj[], webhookLabel?: string) =>
  triggers.filter((t) => t.enabled && !(t.kind === "schedule" && schedules.some((s) => s.label === t.label)) && !(t.kind === "webhook" && t.label === webhookLabel));

const webhookOf = (row: Obj, label: string) => (row.triggers ?? []).find((t: Obj) => t.kind === "webhook" && t.label === label);

/** The last line of every routine setup creates: holds its compiled key so a lost one is found again. */
export const routineMarker = (key: string) => `<!-- aidenhq:routine:${key} -->`;
const MARKER = /(?:^|\n)<!-- aidenhq:routine:([a-z0-9][a-z0-9_-]*) -->$/;
export const markedKey = (row: Obj) => MARKER.exec(String(row.description ?? ""))?.[1];
export const markedDescription = (description: unknown, key: string) => [String(description ?? "").trimEnd(), routineMarker(key)].filter(Boolean).join("\n\n");

/** `gated`: the routine has `needs`, so the kernel alone turns its schedules on and off; setup creates them off. */
export interface RoutinePlan { key: string; title: string; body: Obj; status: string; schedules: Obj[]; gated: boolean; webhook?: { label: string; secret: boolean } }

/** A compiled routine (config/paperclip.yaml `routines.<key>`) run as agent `agentId`. `hasSecret(name)`: whether this host holds a webhook trigger's secret, else it is rotated; secret names are compiled per module and routine (webhookSecrets), so no routine can take another's. */
export function routinePlan(key: string, r: Obj, agentId: string, hasSecret: (name: string) => boolean): RoutinePlan {
  let webhook;
  if (r.webhook) {
    if (!/^[a-z0-9_]+_webhook$/.test(String(r.webhook_secrets ?? ""))) throw new Error(`routine ${key}: its webhook has no compiled secret name`);
    // Labelled by its secret name: moved secret files make a new trigger, so a rollback still finds the old one.
    webhook = { label: String(r.webhook_secrets), secret: hasSecret(`${r.webhook_secrets}_secret`) };
  }
  const body = {
    title: r.title,
    description: markedDescription(r.description, key),
    assigneeAgentId: agentId,
    priority: "medium",
    concurrencyPolicy: r.concurrency ?? "coalesce_if_active",
    // Placeholders like {{tasks}} are filled by whoever starts the run (API); give them a default.
    variables: [...new Set([...String(r.description ?? "").matchAll(/\{\{\s*([A-Za-z][A-Za-z0-9_]*)\s*\}\}/g)].map((m) => m[1]))]
      .filter((v) => !["date", "timestamp"].includes(v!))
      .map((name) => ({ name, type: "text", required: false, defaultValue: "" })),
    // A lost scheduler tick still fires on the next one (Paperclip enqueues one run per missed tick, at most one for sub-hourly crons); always_enqueue routines already queue every event, so they skip.
    catchUpPolicy: (r.concurrency ?? "coalesce_if_active") === "always_enqueue" ? "skip_missed" : "enqueue_missed_with_cap",
    // A routine's model and reasoning_effort are the kernel's (grants.json `routines`); nothing rides in the routine's env.
    env: null,
  };
  // Its status at create, which compile sets from the module that defines it; Paperclip owns pause and resume after that.
  return { key, title: r.title, body, status: r.status ?? "active", schedules: r.schedules ?? [], gated: Boolean(r.needs?.length), ...(webhook ? { webhook } : {}) };
}

/** Brings managed routines to the compiled ones by identity (`keys`, else the marker, else once an unmarked older-setup routine); status is written only on create/unarchive, fields and triggers every pass; no-longer-compiled managed routines are archived; unmarked board routines are never touched. `onKeys` gets the live id → key map as it grows; `onWebhook` the secret material of a made or rotated webhook trigger. */
export async function syncRoutines({ api, companyId, plans, keys, step, onKeys, onWebhook }: {
  api: Api; companyId: string; plans: RoutinePlan[]; keys: Record<string, string>; step: Step;
  onKeys: (live: Record<string, string>) => void; onWebhook?: (plan: RoutinePlan, material: Obj) => void;
}): Promise<Record<string, string>> {
  const rows: Obj[] = (await api("GET", `/api/companies/${companyId}/routines`)).json;
  const compiled = new Set(plans.map((p) => p.key));
  const idOf: Record<string, string> = {};
  for (const [id, key] of Object.entries(keys)) if (compiled.has(key) && !idOf[key] && rows.some((r) => r.id === id)) idOf[key] = id;
  for (const r of rows) {
    const key = markedKey(r);
    if (key && compiled.has(key) && !idOf[key] && !Object.values(idOf).includes(r.id)) idOf[key] = r.id;
  }
  // An older setup's routine carries no marker: adopted once as the unmarked routine with the compiled title and agent (the key map is kept only in the work company's grants table).
  for (const p of plans) {
    if (idOf[p.key]) continue;
    // Never the owner's own recurring tasks: their "Repeats: …" titles are the board's alone (compile refuses them for a module).
    const r = rows.find((x) => !markedKey(x) && !keys[x.id] && !Object.values(idOf).includes(x.id) && !String(x.title).startsWith("Repeats: ") && x.title === p.title && x.assigneeAgentId === p.body.assigneeAgentId);
    if (r) idOf[p.key] = r.id;
  }
  const live = Object.fromEntries(Object.entries(idOf).map(([k, id]) => [id, k]));
  // Their ids stay in the key map until archiving is done, so a pass that fails part way still knows them.
  const gone = rows.filter((r) => !Object.values(idOf).includes(r.id) && ((markedKey(r) && !compiled.has(markedKey(r)!)) || (keys[r.id] && !compiled.has(keys[r.id]!))) && (r.status !== "archived" || (r.triggers ?? []).some((t: Obj) => t.enabled)));
  const leaving = Object.fromEntries(gone.filter((r) => keys[r.id]).map((r) => [r.id, keys[r.id]!]));
  onKeys({ ...leaving, ...live });
  const work: { plan: RoutinePlan; row?: Obj; fields: string[]; triggers: string[]; restore: boolean }[] = [];
  for (const plan of plans) {
    const row = rows.find((r) => r.id === idOf[plan.key]);
    const restore = row?.status === "archived";
    const d = row ? routineDrift(plan.body, row, plan.schedules, plan.webhook?.label, plan.gated) : { fields: [], triggers: [] };
    const hook = row && plan.webhook && webhookOf(row, plan.webhook.label);
    if (row && plan.webhook && (!hook || !hook.enabled || !plan.webhook.secret)) d.triggers.push(`webhook "${plan.webhook.label}"`);
    if (!row || restore || d.fields.length || d.triggers.length) {
      work.push({ plan, row, ...d, restore });
      step(`Routine ${plan.title}: ${row ? [...(restore ? ["restored"] : []), ...d.fields, ...d.triggers].join(", ") + " changed" : "new"}`);
    }
  }
  step(`setup: ${work.length} routines changed, ${plans.length - work.length} unchanged, ${gone.length} archived`);
  await mapLimit(work, 4, async ({ plan, row, fields, restore }: (typeof work)[number]) => {
    const created = !row;
    if (!row) {
      row = (await api("POST", `/api/companies/${companyId}/routines`, { ...plan.body, status: plan.status })).json as Obj;
      step(`Created routine ${plan.title}`);
      live[row.id] = plan.key;
      onKeys({ ...leaving, ...live });
    }
    const triggers: Obj[] = row.triggers ?? [];
    for (const s of plan.schedules) {
      const existing = triggers.find((t: Obj) => t.kind === "schedule" && t.label === s.label);
      if (existing) {
        if ((!existing.enabled && !plan.gated) || existing.cronExpression !== s.cron || (s.timezone ?? existing.timezone) !== existing.timezone) await api("PATCH", `/api/routine-triggers/${existing.id}`, { cronExpression: s.cron, timezone: s.timezone, ...(plan.gated ? {} : { enabled: true }) });
      } else {
        await api("POST", `/api/routines/${row.id}/triggers`, { kind: "schedule", label: s.label, cronExpression: s.cron, timezone: s.timezone, ...(plan.gated ? { enabled: false } : {}) });
        step(`Added schedule "${s.label}" (${s.cron} ${s.timezone}) to ${plan.title}`);
      }
    }
    if (plan.webhook) {
      const hook = webhookOf(row, plan.webhook.label);
      let material: Obj | undefined;
      if (!hook) {
        material = (await api("POST", `/api/routines/${row.id}/triggers`, { kind: "webhook", label: plan.webhook.label, signingMode: "hmac_sha256", replayWindowSec: 300 })).json.secretMaterial;
        step(`Added signed webhook trigger to ${plan.title}`);
      } else {
        if (!hook.enabled) await api("PATCH", `/api/routine-triggers/${hook.id}`, { enabled: true });
        if (!plan.webhook.secret) {
          material = (await api("POST", `/api/routine-triggers/${hook.id}/rotate-secret`, {})).json.secretMaterial;
          step("Rotated webhook secret (local copy was missing)");
        }
      }
      if (material) onWebhook?.(plan, material);
    }
    for (const t of obsoleteTriggers(triggers, plan.schedules, plan.webhook?.label)) await api("PATCH", `/api/routine-triggers/${t.id}`, { enabled: false }).then(() => step(`Disabled ${t.kind} "${t.label}" on ${plan.title}: its config no longer names it`));
    if (!created && (fields.length || restore)) await api("PATCH", `/api/routines/${row.id}`, restore ? { ...plan.body, status: plan.status } : plan.body);
  });
  for (const r of gone) {
    if (r.status !== "archived") await api("PATCH", `/api/routines/${r.id}`, { status: "archived" });
    for (const t of (r.triggers ?? []).filter((t: Obj) => t.enabled)) await api("PATCH", `/api/routine-triggers/${t.id}`, { enabled: false });
    step(`Archived routine ${r.title}: no longer configured`);
  }
  return live;
}

/**
 * One time, on an install that ran with the removed `quiet_start: on`: resumes each routine it created paused that nobody
 * resumed since: compiled active now, scheduled or event-driven, paused, and every revision Paperclip keeps of it (fewer than
 * its cap of 100) paused. Anything else stays as it is: a routine the owner or an agent paused was active in some revision.
 * A routine with `needs` has its schedules switched off first (the kernel turns them on once what it needs is ready); any other
 * has its schedules re-saved first, so it starts at its next tick instead of catching up every tick it missed. True once every
 * routine was settled (the caller then records that it ran); a failure leaves it to the next apply.
 */
export async function resumeQuietStart({ api, plans, live, quiet, step }: { api: Api; plans: RoutinePlan[]; live: Record<string, string>; quiet: (key: string) => boolean; step: Step }): Promise<boolean> {
  let settled = true;
  for (const [id, key] of Object.entries(live)) {
    const plan = plans.find((p) => p.key === key);
    if (!plan || plan.status !== "active" || !quiet(key)) continue;
    try {
      const row = (await api("GET", `/api/routines/${id}`)).json as Obj;
      if (row.status !== "paused") continue;
      const revisions = (await api("GET", `/api/routines/${id}/revisions`)).json as Obj[];
      if (!Array.isArray(revisions) || !revisions.length || revisions.length >= 100 || revisions.some((r) => r.snapshot?.routine?.status !== "paused")) continue;
      for (const t of (row.triggers ?? []).filter((t: Obj) => t.kind === "schedule" && t.enabled && t.id && t.cronExpression))
        await api("PATCH", `/api/routine-triggers/${t.id}`, plan.gated ? { enabled: false } : { cronExpression: t.cronExpression, ...(t.timezone ? { timezone: t.timezone } : {}), enabled: true });
      await api("PATCH", `/api/routines/${id}`, { status: "active" });
      step(`Resumed routine ${plan.title}: quiet start paused it and nobody changed it since`);
    } catch (e) {
      settled = false;
      step(`Routine ${plan.title} not resumed yet (${(e as Error).message}); the next apply tries again`);
    }
  }
  return settled;
}

export interface AgentPlan { key: string; name: string; agent?: Row; body: Obj; instructions: string }

/** Brings each planned agent's record and handbook to its plan, writing only differences (one handbook GET per existing agent: the list carries no hash). Returns key → current row. */
export async function syncAgents({ api, companyId, rows, plans, step }: { api: Api; companyId: string; rows: Row[]; plans: AgentPlan[]; step: Step }): Promise<Record<string, Row>> {
  const file = (id: string) => api("GET", `/api/agents/${id}/instructions-bundle/file?path=AGENTS.md`, undefined, { allow: [404] }).then((r) => r.json);
  const files: (Obj | null)[] = await mapLimit(plans, 8, (p: AgentPlan) => (p.agent ? file(p.agent.id) : null));
  const work = plans
    .map((p, i) => ({ p, cur: files[i], fields: p.agent ? agentDrift(p.body, p.agent) : [], handbook: !p.agent || files[i]?.content !== p.instructions }))
    .filter((w) => !w.p.agent || w.fields.length || w.handbook);
  for (const { p, fields, handbook } of work) step(p.agent ? `Agent ${p.name}: ${[...fields, ...(handbook ? ["handbook"] : [])].join(", ")} changed` : `Agent ${p.name}: new`);
  step(`setup: ${work.length} agents changed, ${plans.length - work.length} unchanged`);
  await mapLimit(work, 4, async ({ p, cur, fields }: (typeof work)[number]) => {
    if (!p.agent || fields.length) {
      const w = await writeRecord({ api, companyId, agent: p.agent, body: p.body, instructionsBundle: { entryFile: "AGENTS.md", files: { "AGENTS.md": p.instructions } } });
      if (w.created) { p.agent = w.agent; cur = await file(w.agent.id); step(`Created agent ${p.name}`); }
    }
    // Instructions are revisioned (2026.1106): written against the current revision.
    if (cur?.content !== p.instructions) await api("PUT", `/api/agents/${p.agent!.id}/instructions-bundle/file`, { path: "AGENTS.md", content: p.instructions, baseRevisionId: cur?.revision?.id ?? null });
  });
  const live: Row[] = work.length ? (await api("GET", `/api/companies/${companyId}/agents`)).json : rows;
  return Object.fromEntries(plans.map((p) => [p.key, live.find((x) => x.id === p.agent!.id)!]));
}
