import { defineModule, isMap, objectSchema } from "@aidenhq/core-sdk";
import { sourceOp } from "./source.ts";
import { onCheck } from "./rounds.ts";
import { onSecurity } from "./subscriber.ts";
import { findingVerdict, recordScan, scanStatus, securityAppAudit, securityAuditStarted } from "./tools.ts";

const VERDICT_REQUIRED = ["verdict", "reason", "seq", "zerowire_seq"];
const VERDICT_SHARED = {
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
};
const FINDING_ID = { type: "string", maxLength: 64, description: "one finding to judge; use this scope form alone, never with finding_ids, package, version, vuln_id or targets" };
const FINDING_IDS = { type: "array", minItems: 1, maxItems: 200, items: { type: "string", maxLength: 64 }, description: "explicit finding ids, at most 200 per call; use this scope form alone, never with finding_id, package, version, vuln_id or targets" };
const PACKAGE = { type: "string", maxLength: 300, description: "exact package name; supply with version and vuln_id together, and never with finding_id or finding_ids" };
const VERSION = { type: "string", maxLength: 300, description: "exact version; supply with package and vuln_id together, and never with finding_id or finding_ids" };
const VULN_ID = { type: "string", maxLength: 100, description: "exact vuln_id; supply with package and version together, and never with finding_id or finding_ids" };
const TARGETS = { type: "array", minItems: 1, maxItems: 200, items: { type: "string", maxLength: 300 }, description: "image:/repo:/app:/host targets to narrow the exact package + version + vuln_id scope to; never valid with finding_id or finding_ids" };

const verdictScope = (properties: Record<string, unknown>, required: string[]) =>
  objectSchema({ ...properties, ...VERDICT_SHARED }, [...required, ...VERDICT_REQUIRED]);

const FINDING_VERDICT_SCHEMA = {
  ...objectSchema({ finding_id: FINDING_ID, finding_ids: FINDING_IDS, package: PACKAGE, version: VERSION, vuln_id: VULN_ID, targets: TARGETS, ...VERDICT_SHARED }, VERDICT_REQUIRED),
  oneOf: [
    verdictScope({ finding_id: FINDING_ID }, ["finding_id"]),
    verdictScope({ finding_ids: FINDING_IDS }, ["finding_ids"]),
    verdictScope({ package: PACKAGE, version: VERSION, vuln_id: VULN_ID, targets: TARGETS }, ["package", "version", "vuln_id"]),
  ],
};

export const DECLARED = {
  security: {
    scan_status: {
      description: "The scanner's state and why ({ state: not_started | running | failed | idle, why }), when its last pass was recorded and finished, how many rows it wrote, any failure and how many notes on what it could not verify, and the open findings by severity. Read the findings themselves with source_new.",
      input_schema: objectSchema({}),
    },
    security_record_scan: {
      description: "The scan's one way in, held only by the module's own security-status identity: records a finished round (its checks' verified passes, merged) as one pass, once, and announces it when it wrote anything. { round }.",
      input_schema: objectSchema({ round: { type: "integer", minimum: 1, description: "the round's number" } }, ["round"]),
    },
    finding_verdict: {
      description: "Record your verdict on a finding (from src_security.findings) or a verified group: not-affected (a false positive; drops out of source_new until the finding changes or 30 days pass) or confirmed. Supply exactly one scope form and never combine them: finding_id (one finding), finding_ids (up to 200 explicit ids), or the exact package + version + vuln_id scope (all three together), optionally narrowed by targets (exact strings, at most 200 rows, an empty match errors). Do not supply finding_id or finding_ids with package, version, vuln_id or targets. Pass each row's seq as evidence version (finding_seq in src_security.findings): one value, or a map from finding_id to seq. Pass, for each row, the highest zerowire_seq among the briefings matching it that you read (0 when none): a map from finding_id, or one value when the call names one finding. For multi-finding calls, prefer batches of 25–50 findings when practical: this is guidance only, the existing limit of 200 findings per call is unchanged, and smaller batches make it easier to keep the same finding_id values in finding_ids and as keys in the seq and zerowire_seq maps. src_security.findings and src_security.zerowire mirror the store on a ~5-minute refresh, so a retry may carry an older seq: if a row already carries the same verdict on the same unchanged evidence (no matching briefing ingested since that verdict), the call succeeds as a no-op without rewriting the row; a row with a different stored verdict or changed evidence refuses the whole call, writes nothing, and names each stale row's stored seq and verdict and why it is not already recorded. Each row keeps its own verdict and at_* snapshot; one reason (the evidence, with links) covers the group. Only `security-watch` holds this.",
      input_schema: FINDING_VERDICT_SCHEMA,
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
  tools: { security: { scan_status: scanStatus, security_record_scan: recordScan, finding_verdict: findingVerdict, security_app_audit: securityAppAudit, security_audit_started: securityAuditStarted } },
  hooks: { tools: () => DECLARED },
  ops: {
    source: sourceOp,
    // `on_security`: a finding the mirror announced (database only, an event) and the module's own `security.tick` and `security.due`
    // (the work pass, which alone calls out); `on_check`: the kernel's `check.finished`, database only.
    subscriber: async (rest, input, ctx) => {
      if (rest === "security.on_check") return onCheck(input, ctx);
      if (rest === "security.on_security") return onSecurity(input, ctx);
      throw new Error(`security has no subscriber ${rest}`);
    },
  },
});
