import type { Expected } from "./source-suite.ts";

// What the hubspot scenario leaves (modules/hubspot/test/vendor.ts: connect, a change, two passes): each table's row count and its rows
// that must be among them, then every event it raises. Written from the vendor's own scenario, never from the declaration.
export const hubspot: Expected = {
  rows: {
    activity: { n: 2, has: [
      {"activity_id": "notes:31", "type": "note", "subject": null, "body": "Note 31", "body_truncated": false, "direction": null, "status": null, "owner_id": "11", "occurred_at": "2026-12-04T12:00:00.000Z", "contact_ids": [], "company_ids": [], "deal_ids": [], "created_at_src": "2026-12-04T12:00:00.000Z", "source_updated_at": "2026-12-04T12:00:00.000Z", "url": "https://app.hubspot.com/contacts/1/notes/31"},
      {"activity_id": "tasks:41", "type": "task", "subject": "Call back", "body": null, "body_truncated": false, "direction": null, "status": "NOT_STARTED", "owner_id": "11", "occurred_at": "2026-12-05T12:00:00.000Z", "contact_ids": [], "company_ids": [], "deal_ids": [], "created_at_src": "2026-12-05T12:00:00.000Z", "source_updated_at": "2026-12-05T12:00:00.000Z", "url": "https://app.hubspot.com/contacts/1/tasks/41"},
    ] },
    company: { n: 1, has: [
      {"company_id": "7", "name": "Acme", "domain": "acme.com", "industry": "SAAS", "lifecycle_stage": null, "owner_id": "11", "employees": 250, "annual_revenue": 1500000, "created_at_src": "2026-09-07T12:00:00.000Z", "source_updated_at": "2026-12-04T12:00:00.000Z", "url": "https://app.hubspot.com/contacts/1/companies/7"},
    ] },
    contact: { n: 4, has: [
      {"contact_id": "1", "email": "c1@x.com", "first_name": "F1", "last_name": "L", "job_title": "CTO", "lifecycle_stage": "customer", "lead_status": null, "owner_id": "11", "company_ids": [], "created_at_src": "2026-12-05T12:30:00.000Z", "source_updated_at": "2026-12-06T12:30:00.000Z", "url": "https://app.hubspot.com/contacts/1/contacts/1"},
      {"contact_id": "2", "email": "c2@x.com", "first_name": "F2", "last_name": "L", "job_title": "CTO", "lifecycle_stage": "lead", "lead_status": null, "owner_id": "11", "company_ids": [], "created_at_src": "2026-11-25T12:00:00.000Z", "source_updated_at": "2026-11-26T12:00:00.000Z", "url": "https://app.hubspot.com/contacts/1/contacts/2"},
      {"contact_id": "3", "email": "c3@x.com", "first_name": "F3", "last_name": "L", "job_title": "CTO", "lifecycle_stage": "lead", "lead_status": null, "owner_id": "11", "company_ids": [], "created_at_src": "2025-10-31T12:00:00.000Z", "source_updated_at": "2025-11-01T12:00:00.000Z", "url": "https://app.hubspot.com/contacts/1/contacts/3"},
      {"contact_id": "4", "email": "c4@x.com", "first_name": "F4", "last_name": "L", "job_title": "CTO", "lifecycle_stage": "lead", "lead_status": null, "owner_id": "11", "company_ids": [], "created_at_src": "2026-12-05T12:40:00.000Z", "source_updated_at": "2026-12-06T12:40:00.000Z", "url": "https://app.hubspot.com/contacts/1/contacts/4"},
    ] },
    deal: { n: 1, has: [
      {"deal_id": "21", "name": "Deal 21", "pipeline": "p1", "stage": "s2", "amount": 1200.5, "currency": "USD", "close_date": "2027-01-05T12:00:00.000Z", "owner_id": "11", "company_ids": [], "contact_ids": [], "created_at_src": "2026-12-05T12:50:00.000Z", "source_updated_at": "2026-12-06T12:50:00.000Z", "url": "https://app.hubspot.com/contacts/1/deals/21"},
    ] },
    deal_stage: { n: 2, has: [
      {"stage_id": "s1", "label": "Qualified", "pipeline": "p1", "display_order": 0, "probability": 0.2, "is_closed": false, "is_won": false},
      {"stage_id": "s2", "label": "Closed won", "pipeline": "p1", "display_order": 1, "probability": 1, "is_closed": true, "is_won": true},
    ] },
    pipeline: { n: 1, has: [
      {"pipeline_id": "p1", "label": "Sales", "display_order": 0},
    ] },
    users: { n: 2, has: [
      {"user_id": "11", "display_name": "Ann Lee", "email": "ann@acme.com", "is_bot": false},
      {"user_id": "12", "display_name": "Bo", "email": null, "is_bot": false},
    ] },
  },
  events: [],
};
