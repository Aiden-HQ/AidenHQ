import { randomBytes } from "node:crypto";
import { JobResult, type JobSpec } from "../../launcher/protocol.ts";
import type { LauncherClient } from "./client.ts";

// One-shot jobs on the launcher (its `job` kind): started, waited on and purged in one call, with no row of their own. A
// caller that dies mid-run leaves the container to the launcher's sweep.

// `stageBy` (ms since epoch): the caller has no use for the answer after it, so the runner stops waiting for the launcher to stage the image then.
export type JobRun = Omit<JobSpec, "kind"> & { resultMax: number; stageBy?: number };
/** `output`: the file the job wrote, or null when it wrote none (or one larger than `resultMax`). */
export type JobOutcome = { exitCode: number | null; timedOut: boolean; output: string | null; log: string };
export type JobPort = { run(job: JobRun): Promise<JobOutcome> };

const POLL_MS = 500;
// Past the job's own limit: the launcher's sweep kills it within this, and the answer is read after.
const SLACK_MS = 20_000;
// Staging an image the launcher doesn't hold yet (a pull may take up to its own ten minutes) is not the job's time: the
// job's budget starts once the launcher has started it.
const STAGE_MS = 11 * 60_000;
const timedOut = (e: unknown) => e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");

export function launcherJobs(launcher: LauncherClient, o: { pollMs?: number } = {}): JobPort {
  const poll = o.pollMs ?? POLL_MS;
  return {
    async run({ resultMax, stageBy, ...spec }) {
      const id = `job-${randomBytes(8).toString("hex")}`;
      const staging = Math.min(Date.now() + STAGE_MS, stageBy ?? Number.POSITIVE_INFINITY);
      let deadline = 0;
      try {
        // Busy is the launcher staging or pulling for now, and so is a request that outlasted the client's own limit while the
        // launcher kept pulling: asked again (the same PUT) until the image is staged.
        for (;;) {
          const r = await launcher.put(id, { gen: 1, spec: { kind: "job", ...spec } }).catch((e: unknown) => {
            if (timedOut(e)) return { busy: true as const };
            throw e;
          });
          if ("refused" in r) throw new Error(`the launcher refused the job: ${r.refused}`);
          if (!("busy" in r)) break;
          if (Date.now() > staging) throw new Error(stageBy !== undefined && Date.now() > stageBy ? "the launcher had not staged the image before the caller's deadline" : "the launcher stayed busy: try again in a minute");
          await Bun.sleep(poll);
        }
        deadline = Date.now() + spec.timeoutMs + SLACK_MS;
        for (;;) {
          const r = await launcher.result(id);
          const done = JobResult.safeParse(r?.result);
          if (done.success) {
            const file = await launcher.file(id, "result.json", resultMax);
            return { ...done.data, output: file ? new TextDecoder().decode(file) : null };
          }
          if (Date.now() > deadline) throw new Error(`the job didn't finish within ${Math.round(spec.timeoutMs / 1000)} s`);
          await Bun.sleep(poll);
        }
      } finally {
        await launcher.stop(id, 1, "purge").catch((e: unknown) => console.error(`jobs: removing ${id} failed (the launcher's sweep removes it)`, e));
      }
    },
  };
}
