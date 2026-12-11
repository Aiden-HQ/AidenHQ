// deepsec's records between runs (legacy engine.ts `deepsecData` and `absorbDeepsec`, deepsec-store.ts). A deepsec run is handed the repo's
// records as a check input and, when its check ends, the records it changed are laid over the held ones (`mergeText`). They are kept in
// this module's `deepsec_records`, never the repo.
import { createHash } from "node:crypto";
import { isMap, type HostApi } from "@aidenhq/core-sdk";
import { INPUT_MAX, mergeText } from "./deepsec-store.ts";
import { NoRoom, readWithin } from "./room.ts";
import type { Tx } from "./state.ts";

/** The check's `deepsec_data` field: the sha256 of the uploaded records, or "" when none are held, or they are more than a check input holds (the run then starts afresh). */
export async function deepsecInput(ctx: HostApi, tx: Tx, repo: string): Promise<string> {
  const held = (await tx.query("select data from deepsec_records where repo = $1", [repo])).rows[0]?.data;
  if (typeof held !== "string" || !held || held.length > INPUT_MAX) return "";
  const up = await readWithin(ctx, "handing over deepsec's records", () => ctx.host("checks.input", { content: held }));
  const sha = isMap(up) ? up.sha256 : undefined;
  // A different digest than the text's would name a file the kernel doesn't hold: the run starts without records rather than fail.
  return typeof sha === "string" && sha === createHash("sha256").update(held, "utf8").digest("hex") ? sha : "";
}

/** A deepsec run's check ended with a receipt: the records it changed are laid over the repo's. A kept file that is missing, isn't records or would be more than a check input holds changes nothing, and never fails the run. */
export async function absorbDeepsec(ctx: HostApi, run: { repo: string; number: number; check: string }): Promise<void> {
  let left: string | undefined;
  try {
    const got = await readWithin(ctx, "reading deepsec's kept records", () => ctx.host("checks.kept", { id: run.check }));
    left = isMap(got) && typeof got.kept === "string" ? got.kept : undefined;
  } catch (e) {
    // No room: the finished check stays for the continuation pass to settle, so its records are not dropped.
    if (e instanceof NoRoom) throw e;
    // A launcher that couldn't be read now is asked again (the throw leaves the run unsettled); any other refusal (none kept, over its cap, not text) keeps no records, as in legacy.
    if (e instanceof Error && e.message.includes("could not be read")) throw e;
    return;
  }
  if (!left) return;
  await ctx.db.tx(async (tx) => {
    // Two runs finishing together read and write one row's worth of records: the lock orders them.
    await tx.query("select pg_advisory_xact_lock(hashtext($1))", [`deepsec:${run.repo}`]);
    const held = (await tx.query("select data from deepsec_records where repo = $1", [run.repo])).rows[0]?.data;
    let merged: string;
    try {
      merged = mergeText(typeof held === "string" && held ? held : undefined, left, run.number === 0);
    } catch {
      // ignore: a file that isn't records is data, never the run's failure
      return;
    }
    // Records past what a check input holds can't be handed in again: none are kept, so the next run starts afresh rather than replaying a stale snapshot.
    if (merged.length > INPUT_MAX) {
      await tx.query("delete from deepsec_records where repo = $1", [run.repo]);
      return;
    }
    await tx.query("insert into deepsec_records (repo, data) values ($1, $2) on conflict (repo) do update set data = excluded.data, updated_at = now()", [run.repo, merged]);
  });
}
