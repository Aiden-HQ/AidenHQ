import { z } from "zod";
// A synthetic HubSpot portal, hand-built from the documented tool shapes and the legacy module's own test fixtures.
export const T0 = new Date("2026-12-06T12:00:00Z");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
type Rec = { id: number; properties: Record<string, string> };
type Args = Record<string, unknown>;
const Filters = z.object({ filterGroups: z.array(z.object({ filters: z.array(z.object({ operator: z.string(), value: z.string() })) })) });
const iso = (ms: number) => new Date(T0.getTime() + ms).toISOString();

const contact = (id: number, modified: number, o: Record<string, string> = {}): Rec => ({ id, properties: { email: `c${id}@x.com`, firstname: `F${id}`, lastname: "L", jobtitle: "CTO", lifecyclestage: "lead", hubspot_owner_id: "11", createdate: String(T0.getTime() + modified - DAY), lastmodifieddate: iso(modified), ...o } });
const deal = (id: number, modified: number, stage: string): Rec => ({ id, properties: { dealname: `Deal ${id}`, pipeline: "p1", dealstage: stage, amount: "1200.50", deal_currency_code: "USD", closedate: iso(30 * DAY), hubspot_owner_id: "11", createdate: iso(modified - DAY), hs_lastmodifieddate: iso(modified) } });
const note = (id: number, modified: number): Rec => ({ id, properties: { hs_timestamp: iso(modified), hs_note_body: `Note ${id}`, hubspot_owner_id: "11", hs_createdate: iso(modified), hs_lastmodifieddate: iso(modified) } });

export function hubspotVendor() {
  const data: Record<string, Rec[]> = {
    contacts: [contact(1, -DAY), contact(2, -10 * DAY), contact(3, -400 * DAY)],
    companies: [{ id: 7, properties: { name: "Acme", domain: "acme.com", industry: "SAAS", numberofemployees: "250", annualrevenue: "1500000", hubspot_owner_id: "11", createdate: iso(-90 * DAY), hs_lastmodifieddate: iso(-2 * DAY) } }],
    deals: [deal(21, -3 * DAY, "s1")],
    notes: [note(31, -2 * DAY)],
    tasks: [{ id: 41, properties: { hs_timestamp: iso(-DAY), hs_task_subject: "Call back", hs_task_status: "NOT_STARTED", hubspot_owner_id: "11", hs_createdate: iso(-DAY), hs_lastmodifieddate: iso(-DAY) } }],
    emails: [],
    calls: [],
    meetings: [],
  };
  const MODIFIED: Record<string, string> = { contacts: "lastmodifieddate" };
  const modOf = (type: string, r: Rec) => Date.parse(String(r.properties[MODIFIED[type] ?? "hs_lastmodifieddate"]));
  const withUrl = (rows: Rec[], type: string) => ({ results: rows, urlTemplate: `https://app.hubspot.com/contacts/1/${type}/{id}?utm=x` });
  let tieRounds = 0;
  return {
    shortfall: false,
    // The index counts every record at a bulk-edit time but serves only some of them on the first walk by id.
    hideFirstRound: 0,
    answer(tool: string, args: Args): unknown {
      switch (tool) {
        case "search_crm_objects": {
          const type = String(args.objectType);
          if (type === "users") {
            const all = [{ id: 901, properties: { hs_email: "Ann@Acme.com", hubspot_owner_id: "11" } }, { id: 902, properties: { hs_email: "", hubspot_owner_id: "12" } }];
            const from = Number(args.offset ?? 0);
            return { results: all.slice(from, from + 1), total: all.length, offset: from + 1 };
          }
          const filters = Filters.parse(args).filterGroups[0]?.filters ?? [];
          const [t, byId] = filters;
          const rows = data[type] ?? [];
          const list = t?.operator === "GTE" ? rows.filter((r) => modOf(type, r) >= Number(t.value)).sort((a, b) => modOf(type, a) - modOf(type, b) || a.id - b.id) : rows.filter((r) => modOf(type, r) === Number(t?.value) && r.id > Number(byId?.value)).sort((a, b) => a.id - b.id);
          const total = list.length;
          if (t?.operator !== "GTE" && byId?.value === "0") tieRounds++;
          const served = t?.operator !== "GTE" && tieRounds === 1 && this.hideFirstRound > 0 ? list.filter((r) => r.id >= 1000 + this.hideFirstRound) : list;
          const got = served.slice(0, Number(args.limit));
          return { ...withUrl(got, type), total: this.shortfall ? total + 5 : total };
        }
        case "search_owners": {
          const owners = [{ ownerId: 11, name: "Ann Lee", isActive: true }, { ownerId: 12, name: " Bo ", isActive: false }];
          const from = Number(args.offset ?? 0);
          const got = owners.slice(from, from + 1);
          return from + got.length < owners.length ? { owners: got, hasMore: true, offset: from + 1 } : { owners: got, hasMore: false };
        }
        case "discover_hubspot_schema":
          return { pipelineResults: { results: [{ id: "p1", label: "Sales", displayOrder: 0, stages: [{ id: "s1", label: "Qualified", displayOrder: 0, metadata: { probability: "0.2", isClosed: "false" } }, { id: "s2", label: "Closed won", displayOrder: 1, metadata: { probability: "1.0", isClosed: "true" } }] }] } };
        default:
          throw new Error(`unexpected ${tool}`);
      }
    },
    // After the first pass: a contact changes lifecycle stage, one is new, the deal is won.
    changed() {
      data.contacts = [contact(1, 30 * MIN, { lifecyclestage: "customer" }), contact(4, 40 * MIN), ...(data.contacts ?? []).filter((c) => c.id !== 1)];
      data.deals = [deal(21, 50 * MIN, "s2")];
    },
    // `n` contacts that share one modified time, more than a page.
    bulk(n: number) {
      data.contacts = Array.from({ length: n }, (_, k) => contact(1000 + k, -3 * 60 * MIN));
    },
  };
}
