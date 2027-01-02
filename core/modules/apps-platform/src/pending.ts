import type { HostApi } from "@aidenhq/core-sdk";
import { isPassCut, passRead, z } from "@aidenhq/core-sdk";
import { passTx } from "@aidenhq/core-sdk/official";
import { endDeployWait } from "./deploy.ts";
import { inPass, WRITE_RESERVE_MS } from "./pass.ts";

// Deploys waiting on a build (deploy.ts): an ask whose build outlasted its call is handed to the kernel, which files it again
// once built. The kernel's watch lives in memory, so each minute's tick re-arms every
// handed ask (each hand-off is filed once whatever the re-arms). A pinned ask whose call can no longer be running (the tool
// cap is five minutes; a restart cut it off before its hand-off) is handed now; one never pinned goes after fifteen minutes;
// any ask still there after two hours is given up.

const isFiled = (v: unknown) => z.object({ filed: z.literal(true) }).safeParse(v).success;

/** One bounded sweep of handed deploys: a minute tick starts it, a due continuation resumes it, and it finishes once each row is visited. */
export async function pendingDeploys(ctx: HostApi, by?: number, fresh = false): Promise<boolean> {
  if (!inPass(ctx, by)) return true;
  if (fresh) {
    try {
      await passTx(ctx, "starting the deploy re-arm sweep", (q) => q("insert into pending_sweep (id, started_at) values (true, now()) on conflict (id) do update set started_at = now()"), { reserve: WRITE_RESERVE_MS });
    } catch (err) {
      if (isPassCut(err)) return true;
      throw err;
    }
  }
  let startedAt: unknown;
  try {
    startedAt = (await passRead(ctx, "reading the deploy re-arm sweep", () => ctx.db.query("select started_at from pending_sweep where id"))).rows[0]?.started_at;
  } catch (err) {
    if (isPassCut(err)) return true;
    throw err;
  }
  if (startedAt === undefined) return false;
  let more = false;
  // Give up expired waits one at a time: the wait ends before its row goes, so a pass cut in between retries the same row.
  for (;;) {
    if (!inPass(ctx, by)) {
      more = true;
      break;
    }
    let expired: Record<string, unknown> | undefined;
    try {
      expired = (
        await passRead(ctx, "reading an expired deploy wait", () =>
          ctx.db.query("select app, sha, req from pending_deploys where (sha is null and since < now() - interval '15 minutes') or since < now() - interval '2 hours' order by since limit 1"),
        )
      ).rows[0];
    } catch (err) {
      if (isPassCut(err)) return true;
      throw err;
    }
    if (!expired) break;
    const app = String(expired.app), sha = expired.sha === null ? null : String(expired.sha), req = String(expired.req);
    if (sha) console.error(`apps: the deploy of ${app} at ${sha.slice(0, 12)} waited two hours and was given up`);
    try {
      await passRead(ctx, `ending the wait on ${app}'s deploy`, () => endDeployWait(ctx, app, req, `the deploy of ${app} was given up: its build did not finish`));
    } catch (err) {
      if (isPassCut(err)) {
        more = true;
        break;
      }
      throw err;
    }
    try {
      await passTx(ctx, "dropping the expired deploy wait", (q) => q("delete from pending_deploys where app = $1 and req = $2", [app, req]), { reserve: WRITE_RESERVE_MS });
    } catch (err) {
      if (isPassCut(err)) {
        more = true;
        break;
      }
      throw err;
    }
  }
  if (more || !inPass(ctx, by)) return true;
  try {
    await passTx(ctx, "marking stale deploy hand-offs", (q) => q("update pending_deploys set handed = true, tries = tries + 1 where not handed and sha is not null and since < now() - interval '6 minutes'"));
  } catch (err) {
    if (isPassCut(err)) return true;
    throw err;
  }
  let rows: Record<string, unknown>[];
  try {
    rows = (await passRead(ctx, "reading handed deploys", () => ctx.db.query("select app, req, sha, grace, tries from pending_deploys where handed and sha is not null and (rearmed_at is null or rearmed_at < $1) order by since", [startedAt]))).rows;
  } catch (err) {
    if (isPassCut(err)) return true;
    throw err;
  }
  for (const r of rows) {
    if (!inPass(ctx, by)) {
      more = true;
      break;
    }
    const app = String(r.app), sha = String(r.sha), req = String(r.req);
    // Rotate the row before re-arming it, so a cut pass never revisits the same prefix next time.
    try {
      await passTx(ctx, `rotating ${app}'s deploy wait`, (q) => q("update pending_deploys set rearmed_at = now() where app = $1 and req = $2", [app, req]), { reserve: WRITE_RESERVE_MS });
    } catch (err) {
      if (isPassCut(err)) {
        more = true;
        break;
      }
      throw err;
    }
    let tries = Number(r.tries);
    const arm = (attempt: number) => ctx.host("apps.deploy_when_built", { name: app, sha, req, attempt, ...(r.grace ? { grace_sec: Number(r.grace) } : {}) });
    try {
      // An attempt filed before whose ask is still here (its filing ended unconsumed, or a restart cut it off mid-send) takes
      // the next one.
      const answer = await passRead(ctx, `re-arming ${app}'s deploy`, () => arm(tries));
      if (isFiled(answer)) {
        const next = await passTx(ctx, `arming the next attempt of ${app}'s deploy`, (q) => q("update pending_deploys set tries = tries + 1 where app = $1 and req = $2 and tries = $3 returning tries", [app, req, tries]));
        if (next.rows[0]) {
          tries = Number(next.rows[0].tries);
          await passRead(ctx, `re-arming ${app}'s deploy`, () => arm(tries));
        }
      }
    } catch (e) {
      if (isPassCut(e)) {
        more = true;
        break;
      }
      // ignore: the kernel not answering now is asked again on the next tick
      console.error(`apps: re-arming the deploy of ${app} at ${sha.slice(0, 12)} failed`, e);
    }
  }
  if (more) return true;
  try {
    await passTx(ctx, "finishing the deploy re-arm sweep", (q) => q("delete from pending_sweep where id"), { reserve: WRITE_RESERVE_MS });
  } catch (err) {
    if (isPassCut(err)) return true;
    throw err;
  }
  return false;
}
