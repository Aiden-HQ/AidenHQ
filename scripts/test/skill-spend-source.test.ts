// The daily-brief, fleet-review and fleet-digest skills read yesterday's spend, the 7-day average and the top agents from
// `fleet_status.summary.spend`; `query_prometheus` is only for the live intraday series. A "without a prometheus grant …
// say spend is unavailable" rule is wrong: it hides figures the summary already returns.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { join } from "node:path";

const product = join(import.meta.dirname, "../..");
const skills = [
  "modules/chief-of-staff/skills/daily-brief/SKILL.md",
  "modules/fleet-steward/skills/fleet-review/SKILL.md",
  "modules/fleet-steward/skills/fleet-digest/SKILL.md",
];

// A sentence that tells the agent to report spend as unavailable once there is no prometheus grant and a datasource is
// missing. The fixed text may still *forbid* "Spend: unavailable" (the colon form), so only the instruction form matches.
const unavailableRule = /(?:without|no)\s+a?\s*`?prometheus`?\s+grant[\s\S]{0,220}?(?:say|report|write)\s+spend\s+is\s+unavailable/i;

for (const path of skills) {
  const text = readFileSync(join(product, path), "utf8");
  const flat = text.replace(/\s+/g, " ");

  test(`${path}: spend comes from fleet_status.summary.spend, not a "say spend is unavailable" grant rule`, () => {
    assert.ok(
      !unavailableRule.test(flat),
      `${path}: remove the "without a prometheus grant … spend is unavailable" rule — summary.spend (yesterdayUsd, avg7dUsd, top) already holds the figures, and only the live intraday series needs query_prometheus`,
    );
    assert.ok(
      /fleet_status` `summary\.spend`/.test(flat) && ["yesterdayUsd", "avg7dUsd", "top"].every((f) => flat.includes(f)),
      `${path}: name fleet_status summary.spend (yesterdayUsd, avg7dUsd, top) as the source of yesterday's spend, the 7-day average and the top agents`,
    );
    assert.ok(
      /query_prometheus/.test(flat) && /intraday/.test(flat),
      `${path}: keep query_prometheus on the prometheus datasource for the live intraday series only`,
    );
    assert.ok(
      /recorded ledger/i.test(flat) && /not a verified total|settled calls/i.test(flat),
      `${path}: label every spend figure as recorded ledger spend (settled calls, not a verified total) — summary.spend cannot verify a $0 while calls are still settling`,
    );
  });
}
