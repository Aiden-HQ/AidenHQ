// Settings › System › Audit log on the kernel's Board API: the event log's person actions, their filters and keyset pages.
import { kernel, type C, type Of } from "./kernel";

export type AuditPerson = Of<typeof C.AuditPerson>;
export type AuditRow = Of<typeof C.AuditRow>;
export type AuditRead = Of<typeof C.AuditRead>;
/** An empty string is no filter; `after` is the last row's position. */
type AuditFilters = { person?: string; action?: string; from?: string; to?: string; after?: string; limit?: number };

export const auditApi = {
  read: (q: AuditFilters) =>
    kernel.get<AuditRead>("/api/audit", {
      person: q.person || undefined,
      action: q.action || undefined,
      from: q.from || undefined,
      to: q.to || undefined,
      after: q.after || undefined,
      limit: q.limit,
    }),
};
