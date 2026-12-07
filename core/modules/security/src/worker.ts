import { defineModule } from "@aidenhq/core-sdk";
import { sourceOp } from "./source.ts";
import { onFinding } from "./subscriber.ts";
import { findingVerdict, recordScan, scanStatus, securityAppAudit, securityAuditStarted, securityReport } from "./tools.ts";

export default defineModule({
  tools: { security: { scan_status: scanStatus, security_record_scan: recordScan, finding_verdict: findingVerdict, security_report: securityReport, security_app_audit: securityAppAudit, security_audit_started: securityAuditStarted } },
  ops: {
    source: sourceOp,
    subscriber: (rest, input, ctx) => {
      if (rest !== "security.on_finding") throw new Error(`security has no subscriber ${rest}`);
      return onFinding(input, ctx);
    },
  },
});
