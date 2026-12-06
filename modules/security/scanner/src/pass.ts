// One security pass's order: the CVE scan, then the passes that do not depend on it. A total CVE failure is recorded on its own
// `pass` row (scan.ts throws it) and returned here, so the later passes never starve and the caller still fails the run.
import { PassFailure, passMeta, scanPass, type PassDeps } from "./scan.js";
import type { SourceStore } from "@aidenhq/sdk/source-store";

export interface SecurityPassDeps {
  scan: PassDeps;
  auditor: () => Promise<number>; // its own ingest_run rows; the caller catches an outage so it never fails the CVE pass
  zerowire: () => Promise<number>; // likewise
}

export interface SecurityPassOutcome {
  written: number;
  failure?: unknown; // the CVE pass's error, after every pass that follows it ran
}

export async function runSecurityPass(store: SourceStore, d: SecurityPassDeps): Promise<SecurityPassOutcome> {
  const started = new Date();
  let written = 0;
  let failure: { err: unknown } | undefined;
  try {
    written += await store.run("security", "pass", () => scanPass(store, d.scan), passMeta());
  } catch (err) {
    // A total failure still committed whatever it retired; its writes belong to the pass that announces them.
    if (err instanceof PassFailure) written += err.written;
    failure = { err };
  }
  written += await d.auditor();
  written += await d.zerowire();
  if (failure) return { written, failure: failure.err };
  // Only a pass that finished records itself as synced; a total failure retries on the next tick.
  await store.saveScope("pass", started.toISOString(), true);
  return { written };
}
