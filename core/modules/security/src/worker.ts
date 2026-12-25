import { defineModule, isMap, objectSchema } from "@aidenhq/core-sdk";
import { waits } from "./fixes.ts";
import { findingNext, findingVerdict } from "./judge.ts";
import { onCheck } from "./rounds.ts";
import { sourceOp } from "./source.ts";
import { onSecurity } from "./subscriber.ts";
import { recordScan, scanStatus } from "./tools.ts";

const DECLARED = {
  security: {
    scan_status: {
      description: "The scanner's state and why ({ state: not_started | running | failed | idle, why }), when its last pass was recorded and finished, how many rows it wrote, any failure and how many notes on what it could not verify, and the open findings by severity. The findings themselves are in src_security.findings.",
      input_schema: objectSchema({}),
    },
    security_record_scan: {
      description: "The scan's one way in, held only by the module's own security-status identity: records a finished round (its checks' verified passes, merged) as one pass, once, and wakes the triage run while findings wait to be judged. { round }.",
      input_schema: objectSchema({ round: { type: "integer", minimum: 1, description: "the round's number" } }, ["round"]),
    },
    finding_next: {
      description: "The most urgent group of findings waiting for your judgment, exploited first: one vulnerability in one package version on every target that still needs a verdict, with the evidence (exploitation, briefings, fixed version, where each image's fix goes, earlier verdicts) and the `evidence_version` finding_verdict takes. `waiting` counts the groups left, this one included; 0 means none. A group you judge leaves the queue and comes back when its evidence changes or it becomes exploited; one you pass over with `after` comes back next run.",
      input_schema: objectSchema({ after: { type: "string", description: "the evidence_version of the group to pass over" } }),
    },
    finding_verdict: {
      description: "Record your judgment on the group finding_next returned: `confirmed` (worth fixing) or `not-affected` (a false positive, or not reachable here; asked again after 30 days). Refused when the evidence changed since you read it. A confirmed one files or updates its target's one fix task by itself: yours to see through, or the owner's when `whose` is owner or the repository takes no security fix pull requests; the scan closes it.",
      input_schema: objectSchema(
        {
          evidence_version: { type: "string" },
          verdict: { enum: ["confirmed", "not-affected"] },
          reason: { type: "string", maxLength: 2000, description: "the evidence, with links" },
          change: { type: "string", maxLength: 1000, description: "with confirmed: the exact change that fixes it, or what the owner must decide" },
          whose: { enum: ["fleet", "owner"], description: "whose call the change is (default fleet)" },
          targets: { type: "array", minItems: 1, items: { type: "string" }, description: "only these targets of the group, when the judgment differs; the others stay in the queue" },
        },
        ["evidence_version", "verdict", "reason"],
      ),
    },
  },
};

export default defineModule({
  tools: { security: { scan_status: scanStatus, security_record_scan: recordScan, finding_next: findingNext, finding_verdict: findingVerdict } },
  hooks: { tools: () => DECLARED, waits },
  ops: {
    source: sourceOp,
    // `on_check`: the kernel's `check.finished`, database only.
    subscriber: async (rest, input, ctx) => {
      if (rest === "security.on_check") return onCheck(input, ctx);
      if (rest === "security.on_security") return onSecurity(input, ctx);
      throw new Error(`security has no subscriber ${rest}`);
    },
  },
});
