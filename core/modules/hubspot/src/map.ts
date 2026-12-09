// What depends on the exact shape of HubSpot's remote MCP tools (confirmed live 2026-11-30): search_crm_objects takes filterGroups, one sort, `limit` up
// to 200 and a numeric `offset` (offset + limit may not pass 10,000, so the sync pages by modified time) and answers { results: [{ id (a number),
// properties }], total, offset, paging.next.after }, leaving out empty properties. No tool returns associations, so *_ids stay empty. search_owners answers { owners:
// [{ ownerId, name, isActive }], hasMore, offset } (no email; offset is an owner id). Emails come from the `users` object type (properties hs_email,
// hubspot_owner_id; the owner id). Ported from the legacy writer; every answer is parsed here.
import { capText, ShapeError, type Row, z } from "@aidenhq/core-sdk";

export interface ObjectDef {
  objectType: string;
  /** The property that holds the last-modified time (contacts: lastmodifieddate; the others hs_lastmodifieddate). */
  modified: string;
  properties: string[];
}

export const OBJECTS: Record<string, ObjectDef> = {
  contacts: {
    objectType: "contacts", modified: "lastmodifieddate",
    properties: ["email", "firstname", "lastname", "jobtitle", "lifecyclestage", "hs_lead_status", "hubspot_owner_id", "createdate", "lastmodifieddate"],
  },
  companies: {
    objectType: "companies", modified: "hs_lastmodifieddate",
    properties: ["name", "domain", "industry", "lifecyclestage", "hubspot_owner_id", "numberofemployees", "annualrevenue", "createdate", "hs_lastmodifieddate"],
  },
  deals: {
    objectType: "deals", modified: "hs_lastmodifieddate",
    properties: ["dealname", "pipeline", "dealstage", "amount", "deal_currency_code", "closedate", "hubspot_owner_id", "createdate", "hs_lastmodifieddate"],
  },
  emails: { objectType: "emails", modified: "hs_lastmodifieddate", properties: ["hs_timestamp", "hs_email_subject", "hs_email_text", "hs_email_direction", "hs_email_status", "hubspot_owner_id", "hs_createdate", "hs_lastmodifieddate"] },
  calls: { objectType: "calls", modified: "hs_lastmodifieddate", properties: ["hs_timestamp", "hs_call_title", "hs_call_body", "hs_call_direction", "hs_call_status", "hubspot_owner_id", "hs_createdate", "hs_lastmodifieddate"] },
  meetings: { objectType: "meetings", modified: "hs_lastmodifieddate", properties: ["hs_timestamp", "hs_meeting_title", "hs_meeting_body", "hs_meeting_outcome", "hubspot_owner_id", "hs_createdate", "hs_lastmodifieddate"] },
  notes: { objectType: "notes", modified: "hs_lastmodifieddate", properties: ["hs_timestamp", "hs_note_body", "hubspot_owner_id", "hs_createdate", "hs_lastmodifieddate"] },
  tasks: { objectType: "tasks", modified: "hs_lastmodifieddate", properties: ["hs_timestamp", "hs_task_subject", "hs_task_body", "hs_task_status", "hubspot_owner_id", "hs_createdate", "hs_lastmodifieddate"] },
};
export const ACTIVITY_TYPES = ["emails", "calls", "meetings", "notes", "tasks"] as const;
export const SETTING_OBJECTS = ["contacts", "companies", "deals", "activities"] as const;

export const SEARCH_LIMIT = 200; // documented maximum per page
/** Owners per page: small, so a long scan is many short calls. */
const OWNERS_PAGE = 25;

export type Props = Record<string, unknown>;
export interface CrmRecord {
  id: string;
  properties: Props;
  /** The record's page in HubSpot (the answer's urlTemplate, which carries the portal id, without its tracking query). */
  url?: string;
}

const Answer = z.looseObject({ results: z.array(z.unknown()), total: z.unknown().optional(), urlTemplate: z.unknown().optional(), offset: z.unknown().optional(), paging: z.looseObject({ next: z.looseObject({ after: z.unknown().optional() }).nullish() }).nullish() });
const Result = z.looseObject({ id: z.unknown().optional(), properties: z.record(z.string(), z.unknown()).nullish() });

/** A tool result's JSON (structured content, or JSON text), with the `data` HubSpot wraps it in unwrapped. */
export function toolJson(tool: string, result: unknown): unknown {
  let v: unknown = result;
  if (typeof result === "string") {
    try {
      v = JSON.parse(result);
    } catch {
      throw new Error(`unexpected ${tool} response: ${result.slice(0, 200)}`);
    }
  }
  if (v === null || v === undefined) throw new Error(`unexpected ${tool} response: empty`);
  const wrapped = z.object({ data: z.unknown() }).safeParse(v);
  return wrapped.success && wrapped.data.data != null ? wrapped.data.data : v;
}

export type Search = { records: CrmRecord[]; total: number | null; returned: number; continued: boolean };
/** A search answer: its usable records (an id-less result is unusable, never a record), the `total` it reports (null when none), how many results it listed, and whether it carries a continuation. */
export function parseSearch(o: unknown): Search {
  const a = Answer.safeParse(o);
  if (!a.success) throw new ShapeError(`unexpected CRM answer: ${JSON.stringify(o).slice(0, 200)}`);
  const template = typeof a.data.urlTemplate === "string" ? a.data.urlTemplate.split("?")[0] : undefined;
  const records = a.data.results.flatMap((raw) => {
    const r = Result.safeParse(raw);
    if (!r.success || r.data.id == null) return [];
    const id = String(r.data.id);
    return [{ id, properties: r.data.properties ?? {}, ...(template ? { url: template.replace("{id}", id) } : {}) }];
  });
  const total = a.data.total;
  const token = a.data.paging?.next?.after;
  return {
    records,
    total: typeof total === "number" && Number.isInteger(total) && total >= 0 ? total : null,
    returned: a.data.results.length,
    // Only `paging.next.after` marks more results: the answer's numeric `offset` is just where the next page starts.
    continued: token !== undefined && token !== null,
  };
}

export const searchArgs = (def: ObjectDef, sinceMs: number, untilMs?: number) => ({
  objectType: def.objectType,
  filterGroups: [{ filters: [
    { propertyName: def.modified, operator: "GTE", value: String(sinceMs) },
    ...(untilMs === undefined ? [] : [{ propertyName: def.modified, operator: "LT", value: String(untilMs) }]),
  ] }],
  sorts: [{ propertyName: def.modified, direction: "ASCENDING" }],
  properties: def.properties,
  limit: SEARCH_LIMIT,
});

/** The records modified at exactly `ms` with an id above `afterId`, by id. A time shared by more than one page can't be passed by time. */
export const tieArgs = (def: ObjectDef, ms: number, afterId: string) => ({
  objectType: def.objectType,
  filterGroups: [{ filters: [{ propertyName: def.modified, operator: "EQ", value: String(ms) }, { propertyName: "hs_object_id", operator: "GT", value: afterId }] }],
  sorts: [{ propertyName: "hs_object_id", direction: "ASCENDING" }],
  properties: def.properties,
  limit: SEARCH_LIMIT,
});

export function isoOf(v: unknown): string | null {
  if (v == null || v === "") return null;
  const n = typeof v === "number" ? v : /^\d{10,}$/.test(String(v)) ? Number(v) : Date.parse(String(v));
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : null;
}

const str = (v: unknown): string | null => (v == null ? null : String(v));
const text = (v: unknown, cap?: number) => capText(v == null || v === "" ? null : String(v), cap);
const num = (v: unknown) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

/** A headcount as an integer; null when it isn't one a Postgres integer holds (one bad import value must not stall the type). */
const headcount = (v: unknown) => {
  const n = num(v) == null ? null : Math.round(Number(num(v)));
  return n == null || Math.abs(n) > 2_147_483_647 ? null : n;
};

export function contactRow(r: CrmRecord): Row {
  const p = r.properties;
  return {
    contact_id: r.id, email: str(p.email), first_name: str(p.firstname), last_name: str(p.lastname), job_title: str(p.jobtitle),
    lifecycle_stage: str(p.lifecyclestage), lead_status: str(p.hs_lead_status), owner_id: str(p.hubspot_owner_id), company_ids: [],
    created_at_src: isoOf(p.createdate), source_updated_at: isoOf(p.lastmodifieddate), url: r.url ?? null,
  };
}
export function companyRow(r: CrmRecord): Row {
  const p = r.properties;
  return {
    company_id: r.id, name: str(p.name), domain: str(p.domain), industry: str(p.industry), lifecycle_stage: str(p.lifecyclestage), owner_id: str(p.hubspot_owner_id),
    employees: headcount(p.numberofemployees), annual_revenue: num(p.annualrevenue),
    created_at_src: isoOf(p.createdate), source_updated_at: isoOf(p.hs_lastmodifieddate), url: r.url ?? null,
  };
}
export function dealRow(r: CrmRecord): Row {
  const p = r.properties;
  return {
    deal_id: r.id, name: text(p.dealname).text, pipeline: str(p.pipeline), stage: str(p.dealstage), amount: num(p.amount), currency: str(p.deal_currency_code),
    close_date: isoOf(p.closedate), owner_id: str(p.hubspot_owner_id), company_ids: [], contact_ids: [],
    created_at_src: isoOf(p.createdate), source_updated_at: isoOf(p.hs_lastmodifieddate), url: r.url ?? null,
  };
}
const ACTIVITY_PROPS: Record<string, { subject?: string; body: string; direction?: string; status?: string }> = {
  emails: { subject: "hs_email_subject", body: "hs_email_text", direction: "hs_email_direction", status: "hs_email_status" },
  calls: { subject: "hs_call_title", body: "hs_call_body", direction: "hs_call_direction", status: "hs_call_status" },
  meetings: { subject: "hs_meeting_title", body: "hs_meeting_body", status: "hs_meeting_outcome" },
  notes: { body: "hs_note_body" },
  tasks: { subject: "hs_task_subject", body: "hs_task_body", status: "hs_task_status" },
};
export function activityRow(type: string, r: CrmRecord): Row {
  const p = r.properties;
  const k = ACTIVITY_PROPS[type];
  if (!k) throw new Error(`no activity type ${type}`);
  const b = text(p[k.body]);
  return {
    activity_id: `${type}:${r.id}`, type: type.slice(0, -1), subject: text(k.subject && p[k.subject]).text, body: b.text, body_truncated: b.truncated,
    direction: (k.direction && str(p[k.direction])) || null, status: (k.status && str(p[k.status])) || null, owner_id: str(p.hubspot_owner_id),
    occurred_at: isoOf(p.hs_timestamp), contact_ids: [], company_ids: [], deal_ids: [],
    created_at_src: isoOf(p.hs_createdate), source_updated_at: isoOf(p.hs_lastmodifieddate), url: r.url ?? null,
  };
}

const Owners = z.looseObject({ owners: z.array(z.unknown()), hasMore: z.unknown().optional(), offset: z.unknown().optional() });
const Owner = z.looseObject({ ownerId: z.unknown().optional(), name: z.unknown().optional() });
/** One page of owners from `offset`, active or not (records keep pointing at people who left); `next` is absent on the last. No email: see ownerEmails. */
export function parseOwners(o: unknown, offset: number | undefined): { owners: { id: string; name: string | null }[]; next?: number } {
  const a = Owners.safeParse(o);
  if (!a.success) throw new ShapeError(`unexpected search_owners answer: ${JSON.stringify(o).slice(0, 200)}`);
  const owners = a.data.owners.flatMap((raw) => {
    const x = Owner.safeParse(raw);
    return x.success && x.data.ownerId != null ? [{ id: String(x.data.ownerId), name: String(x.data.name ?? "").trim() || null }] : [];
  });
  if (!a.data.hasMore || a.data.offset == null || Number(a.data.offset) === offset) return { owners };
  if (!Number.isInteger(Number(a.data.offset))) throw new ShapeError(`unexpected search_owners offset: ${JSON.stringify(a.data.offset)}`);
  return { owners, next: Number(a.data.offset) };
}
export const ownersArgs = (offset: number | undefined) => ({ limit: OWNERS_PAGE, ...(offset != null ? { offset } : {}) });

interface DealPipeline { id: string; label: string; order: number | null }
interface DealStage { id: string; label: string; pipeline: string; order: number | null; probability: number | null; closed: boolean; won: boolean }
const Stage = z.looseObject({ id: z.unknown().optional(), label: z.unknown().optional(), displayOrder: z.unknown().optional(), metadata: z.looseObject({ probability: z.unknown().optional(), isClosed: z.unknown().optional() }).nullish() });
const Pipeline = z.looseObject({ id: z.unknown().optional(), label: z.unknown().optional(), displayOrder: z.unknown().optional(), stages: z.array(z.unknown()).nullish() });
const Pipelines = z.looseObject({ pipelineResults: z.looseObject({ results: z.array(z.unknown()) }) });

/** Deal pipelines and their stages, from HubSpot's pipelines API (discover_hubspot_schema GET_PIPELINES). A stage is closed when
    HubSpot says so (metadata.isClosed) or its win probability is 0 or 1, and won when it is closed at probability 1. */
export function parsePipelines(o: unknown): { pipelines: DealPipeline[]; stages: DealStage[] } {
  const a = Pipelines.safeParse(o);
  if (!a.success) throw new ShapeError(`unexpected GET_PIPELINES answer: ${JSON.stringify(o).slice(0, 200)}`);
  const pipelines: DealPipeline[] = [];
  const stages: DealStage[] = [];
  for (const raw of a.data.pipelineResults.results) {
    const p = Pipeline.safeParse(raw);
    if (!p.success || p.data.id == null) continue;
    pipelines.push({ id: String(p.data.id), label: String(p.data.label ?? p.data.id), order: num(p.data.displayOrder) });
    for (const sraw of p.data.stages ?? []) {
      const s = Stage.safeParse(sraw);
      if (!s.success || s.data.id == null) continue;
      const probability = num(s.data.metadata?.probability);
      const flagged = s.data.metadata?.isClosed != null ? String(s.data.metadata.isClosed) === "true" : probability === 0 || probability === 1;
      stages.push({ id: String(s.data.id), label: String(s.data.label ?? s.data.id), pipeline: String(p.data.id), order: num(s.data.displayOrder), probability, closed: flagged, won: flagged && probability === 1 });
    }
  }
  return { pipelines, stages };
}
