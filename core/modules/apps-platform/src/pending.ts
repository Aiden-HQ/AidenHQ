import type { HostApi } from "@aidenhq/core-sdk";
import { z } from "@aidenhq/core-sdk";
import { endDeployWait } from "./deploy.ts";

// Deploys waiting on a build (deploy.ts): an ask whose build outlasted its call is handed to the kernel, which files it again
// once built (legacy deployed when its build ended). The kernel's watch lives in memory, so each minute's tick re-arms every
// handed ask (each hand-off is filed once whatever the re-arms). A pinned ask whose call can no longer be running (the tool
// cap is five minutes; a restart cut it off before its hand-off) is handed now; one never pinned goes after fifteen minutes;
// any ask still there after two hours is given up.

const isFiled = (v: unknown) => z.object({ filed: z.literal(true) }).safeParse(v).success;

type Query = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

export async function pendingDeploys(q: Query, ctx: HostApi): Promise<void> {
  const gone = await q("delete from pending_deploys where (sha is null and since < now() - interval '15 minutes') or since < now() - interval '2 hours' returning app, sha, req");
  for (const g of gone.rows) {
    if (g.sha) console.error(`apps: the deploy of ${String(g.app)} at ${String(g.sha).slice(0, 12)} waited two hours and was given up`);
    await endDeployWait(ctx, String(g.app), String(g.req), `the deploy of ${String(g.app)} was given up: its build did not finish`);
  }
  await q("update pending_deploys set handed = true, tries = tries + 1 where not handed and sha is not null and since < now() - interval '6 minutes'");
  const { rows } = await q("select app, req, sha, grace, tries from pending_deploys where handed and sha is not null order by since");
  for (const r of rows) {
    const app = String(r.app), sha = String(r.sha), req = String(r.req);
    const arm = (attempt: number) => ctx.host("apps.deploy_when_built", { name: app, sha, req, attempt, ...(r.grace ? { grace_sec: Number(r.grace) } : {}) });
    try {
      // An attempt filed before whose ask is still here (its filing ended unconsumed, or a restart cut it off mid-send) takes
      // the next one.
      const answer = await arm(Number(r.tries));
      if (isFiled(answer)) {
        const next = await q("update pending_deploys set tries = tries + 1 where app = $1 and req = $2 and tries = $3 returning tries", [app, req, Number(r.tries)]);
        if (next.rows[0]) await arm(Number(next.rows[0].tries));
      }
    } catch (e) {
      // ignore: the kernel not answering now is asked again on the next tick
      console.error(`apps: re-arming the deploy of ${app} at ${sha.slice(0, 12)} failed`, e);
    }
  }
}
