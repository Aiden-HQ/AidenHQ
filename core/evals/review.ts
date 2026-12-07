// The code review eval's pass rule, pure: the recorded review runs (what each review found, and what became of every finding)
// replayed through today's reviewer and the new one are scored on the same two numbers. Passing: the share of findings that
// were `fixed` which the new run also reports (recall) is within RECALL_SLACK points of today's, and the share of its
// findings that were dismissed or never acted on (false positives) is no higher than today's. Phase 8 runs it on the 100
// captured records; the thresholds are fixed here before any run. [R:core.evals-on-recorded-tasks]
const RECALL_SLACK = 0.05;

/** One captured finding: its outcome on the PR and whether a reviewer's run reported it. */
export type Scored = { outcome: "fixed" | "dismissed" | "open"; reported: boolean };
export type Rates = { recall: number; falsePositive: number; fixed: number; reported: number };

export function rates(findings: Scored[]): Rates {
  const fixed = findings.filter((f) => f.outcome === "fixed");
  const reported = findings.filter((f) => f.reported);
  const caught = fixed.filter((f) => f.reported).length;
  const wrong = reported.filter((f) => f.outcome !== "fixed").length;
  return { recall: fixed.length ? caught / fixed.length : 1, falsePositive: reported.length ? wrong / reported.length : 0, fixed: fixed.length, reported: reported.length };
}

export function verdict(today: Rates, now: Rates): { pass: boolean; reasons: string[] } {
  const reasons: string[] = [];
  // Rounded to the pixel of a percent, so an exact 5-point drop never fails on floating-point noise.
  if (Math.round((now.recall - today.recall) * 1e6) < -RECALL_SLACK * 1e6) reasons.push(`recall of fixed findings fell from ${pct(today.recall)} to ${pct(now.recall)} (at most ${RECALL_SLACK * 100} points allowed)`);
  if (now.falsePositive > today.falsePositive) reasons.push(`false positives rose from ${pct(today.falsePositive)} to ${pct(now.falsePositive)}`);
  return { pass: reasons.length === 0, reasons };
}
const pct = (n: number) => `${(n * 100).toFixed(1)}%`;
