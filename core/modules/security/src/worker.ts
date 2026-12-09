import { defineModule, isMap, objectSchema } from "@aidenhq/core-sdk";
import legacyImport from "./legacy-import.ts";
import { sourceOp } from "./source.ts";
import { advance } from "./rounds.ts";
import { onFinding } from "./subscriber.ts";
import { findingVerdict, recordScan, scanStatus, securityAppAudit, securityAuditStarted, securityReport } from "./tools.ts";

const DECLARED = {
  security: {
    scan_status: {
      description: "The scanner's state and why ({ state: seeding | not_started | running | failed | idle, why }), when its last pass was recorded and finished, how many rows it wrote, any failure and how many notes on what it could not verify, and the open findings by severity. Read the findings themselves with source_new.",
      input_schema: objectSchema({}),
    },
    security_record_scan: {
      description: "The scan's one way in, held only by the module's own security-status identity: records a finished round (its checks' verified passes, merged) as one pass, once, and announces it when it wrote anything. { round }.",
      input_schema: objectSchema({ round: { type: "integer", minimum: 1, description: "the round's number" } }, ["round"]),
    },
    finding_verdict: {
      description: "Record your verdict on a finding (from src_security.findings) or a verified group: not-affected (a false positive; drops out of source_new until the finding changes or 30 days pass) or confirmed. Name the rows with finding_id, finding_ids, or the exact package + version + vuln_id scope, optionally narrowed by targets: exact strings, at most 200 rows, an empty match errors. Pass each row's seq as evidence version (finding_seq in src_security.findings): one value, or a map from finding_id to seq. Pass, for each row, the highest zerowire_seq among the briefings matching it that you read (0 when none): a map from finding_id, or one value when the call names one finding. A scan that changed any row, or a matching briefing ingested after that row's version, first refuses the whole call and writes nothing. Each row keeps its own verdict and at_* snapshot; one reason (the evidence, with links) covers the group. Only `security-watch` holds this.",
      input_schema: objectSchema({
        finding_id: { type: "string", maxLength: 64 },
        finding_ids: { type: "array", minItems: 1, maxItems: 200, items: { type: "string", maxLength: 64 }, description: "explicit finding ids, at most 200 per call" },
        package: { type: "string", maxLength: 300, description: "exact package name (with version and vuln_id)" },
        version: { type: "string", maxLength: 300, description: "exact version (with package and vuln_id)" },
        vuln_id: { type: "string", maxLength: 100, description: "exact vuln_id (with package and version)" },
        targets: { type: "array", minItems: 1, maxItems: 200, items: { type: "string", maxLength: 300 }, description: "image:/repo:/app:/host targets to narrow an exact scope to" },
        verdict: { enum: ["not-affected", "confirmed"] },
        reason: { type: "string", maxLength: 2000, description: "the evidence, with links" },
        seq: {
          description: "the finding's evidence version (finding_seq in src_security.findings), required: one value, or a map from finding_id to its seq",
          anyOf: [
            { type: "integer", minimum: 0 },
            { type: "string", pattern: "^[0-9]+$" },
            { type: "object", additionalProperties: { anyOf: [{ type: "integer", minimum: 0 }, { type: "string", pattern: "^[0-9]+$" }] } },
          ],
        },
        zerowire_seq: {
          description: "the highest zerowire_seq among the Zero Wire briefings matching each finding (src_security.zerowire): a map from finding_id to it (0 when you read none), or one value when the call names one finding",
          anyOf: [
            { type: "integer", minimum: 0 },
            { type: "string", pattern: "^[0-9]+$" },
            { type: "object", additionalProperties: { anyOf: [{ type: "integer", minimum: 0 }, { type: "string", pattern: "^[0-9]+$" }] } },
          ],
        },
      }, ["verdict", "reason", "seq", "zerowire_seq"]),
    },
    security_report: {
      description: "The Red Teamer's report of what it broke: the finding and its proof of concept. { target, severity (critical, high, medium or low), title, proof, impact, suggested_fix? }. It takes no patch and writes to no code. Returns the report's number.",
      input_schema: objectSchema({ target: { type: "string", maxLength: 200 }, severity: { enum: ["critical", "high", "medium", "low"] }, title: { type: "string", maxLength: 300 }, proof: { type: "string", maxLength: 20000 }, impact: { type: "string", maxLength: 4000 }, suggested_fix: { type: "string", maxLength: 4000 } }, ["target", "severity", "title", "proof", "impact"]),
    },
    security_app_audit: {
      description: "One App Auditor step over the apps you name (from app_list): collects finished audits of the agents org's repos and records their findings, and returns what is due and any notes. { apps: [{ name, repo }] } (at most 200). Off while the App Auditor address is not set.",
      input_schema: objectSchema({ apps: { type: "array", maxItems: 200, items: objectSchema({ name: { type: "string" }, repo: { type: "string", description: "owner/name" } }, ["name", "repo"]) } }, ["apps"]),
    },
    security_audit_started: {
      description: "Record the job id an agent's start_vibe_audit returned for a repo, so the next security_app_audit step collects its findings. { repo: owner/name, job_id }.",
      input_schema: objectSchema({ repo: { type: "string", description: "owner/name" }, job_id: { type: "string", maxLength: 200 } }, ["repo", "job_id"]),
    },
  },
};

export default defineModule({
  tools: { security: { scan_status: scanStatus, security_record_scan: recordScan, finding_verdict: findingVerdict, security_report: securityReport, security_app_audit: securityAppAudit, security_audit_started: securityAuditStarted } },
  hooks: { tools: () => DECLARED },
  ops: {
    source: sourceOp,
    legacy_import: legacyImport,
    // `on_security`: the module's own events (a finding the mirror announced, the hourly tick); `on_check`: the kernel's `check.finished`.
    subscriber: async (rest, input, ctx) => {
      const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isMap) : [];
      const position = String(events[events.length - 1]?.position ?? "");
      if (rest === "security.on_check") return position ? advance(ctx, position) : [];
      if (rest !== "security.on_security") throw new Error(`security has no subscriber ${rest}`);
      const tick = events.some((e) => e.kind === "security.tick");
      const findings = await onFinding({ ...(isMap(input) ? input : {}), events: events.filter((e) => e.kind === "security.finding") }, ctx);
      return [...findings, ...(tick && position ? await advance(ctx, position) : [])];
    },
  },
});
