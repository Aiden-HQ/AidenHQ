#!/usr/bin/env node
// `node follow.ts <spec.json>`: one hosted attempt (a Kubernetes Job), run by the kernel as a detached process (jobs.ts
// spawnDetached), so its exit status file is the run's end, exactly as a self-hosted `docker exec` is. It creates the Job, or,
// with a UID already in its spec (a kernel restart's reattach), attaches only to the Job with that UID: another object under
// the name, or none, means the attempt is gone (`<log>.gone`, exit 137; jobs.ts ends the row lost). It copies the pod's log to
// its own stdout (the job's log) and the engine's events (lines `\x1eEV <n> <json>`) to the kernel's events.jsonl, the n-th
// once only. When the container ends it waits for the attempt's `.committed` marker (files.ts) and exits with the container's
// code; with no marker the run never succeeds. SIGTERM (a stop, the deadline) deletes this attempt's Job by its UID.
import { appendFileSync, existsSync, openSync, readFileSync, closeSync, fstatSync, readSync, renameSync, truncateSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { kubeClient, type Kube, type KubeObject } from "./client.ts";

export type FollowSpec = {
  name: string; namespace: string; nonce: string; manifest: KubeObject; uid?: string;
  /** The job's log (its `.gone` marker goes beside it), the kernel's events file (a job's; none for a check), the commit marker. */
  log: string; events?: string; committed: string;
  /** The API server as the kernel reaches it (follow runs with no env of the kernel's). */
  api?: string;
};
export const EV = "\u001eEV ";
const COMMIT_WAIT_MS = 60_000;
/** How long a stop's Job may be so: its deletion waits this long from SIGTERM, then the follower says it is unconfirmed (before
 * the kernel's 10 s SIGKILL). The budget counts from the signal, not from a poll, so a stalled read never outlives it silently. */
const STOP_WAIT_MS = 5_000;

/** The events file made whole (a line cut off mid-write dropped) and how many lines it holds: the next event's number less one. */
function eventsSoFar(file: string): number {
  if (!existsSync(file)) return 0;
  const fd = openSync(file, "r+");
  try {
    const size = fstatSync(fd).size, buf = Buffer.alloc(size);
    readSync(fd, buf, 0, size, 0);
    const end = buf.lastIndexOf(10) + 1;
    if (end !== size) truncateSync(file, end);
    let n = 0;
    for (let i = 0; i < end; i++) if (buf[i] === 10) n++;
    return n;
  } finally { closeSync(fd); }
}

export async function runFollow(specFile: string, kube: Kube, { sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)), out = (s: string) => void process.stdout.write(s), signal, commitWaitMs = COMMIT_WAIT_MS }: { sleep?: (ms: number) => Promise<void>; out?: (s: string) => void; signal?: AbortSignal; commitWaitMs?: number } = {}): Promise<number> {
  const spec = JSON.parse(readFileSync(specFile, "utf8")) as FollowSpec;
  const jobs = `/apis/batch/v1/namespaces/${spec.namespace}/jobs`, job = `${jobs}/${spec.name}`;
  const note = (s: string) => out(`# ${new Date().toISOString()} ${s}\n`);
  const gone = (why: string) => { note(`the attempt's Job is gone: ${why}`); writeFileSync(`${spec.log}.gone`, `${why}\n`); return 137; };
  let uid = spec.uid;
  // The create doesn't know its Job's UID until the API answers; a stop that lands first still deletes it once that answer is in.
  let knownUid: (u: string | undefined) => void = () => {};
  const uidKnown = new Promise<string | undefined>((r) => (knownUid = r));
  if (uid) knownUid(uid);
  let deletion: Promise<void> | undefined;
  const stopped = () => (deletion ??= uidKnown.then(async (u) => { if (!u) return; await kube.remove(job, { uid: u }).catch((e) => note(`aborted Job ${spec.name} not removed: ${String((e as Error)?.message ?? e).slice(0, 200)}`)); }));
  /** A stop: the deletion starts here, and the budget counts from here too (never from a poll), so a stalled read can't outlive it. */
  let settled: Promise<void> | undefined;
  let confirmed = false;
  const onStop = () => {
    if (settled) return;
    const del = stopped();
    del.then(() => (confirmed = true), () => {}); // a failed removal is noted by `stopped` itself
    settled = Promise.race([del.then(() => "deleted" as const), sleep(STOP_WAIT_MS).then(() => "timeout" as const)]).then((r) => {
      if (r === "timeout" && !confirmed) note(`aborted Job ${spec.name} not confirmed removed: it may still be running`);
    });
  };
  // Installed before the create/reattach call, so a stop during it still starts (and waits out) the Job's deletion.
  if (signal?.aborted) onStop();
  else signal?.addEventListener("abort", onStop);
  /** Leave once the budget's outcome is written; an unconfirmed deletion is said, never left as a silent exit. */
  const stopAndExit = async () => { if (!settled) onStop(); await settled; return 143; };
  /** The stop as a value: every long wait races it, so a stalled read or API call can't keep the follower past its budget. */
  const STOPPED = Symbol("stopped");
  const stopping = new Promise<typeof STOPPED>((r) => { if (signal?.aborted) r(STOPPED); else signal?.addEventListener("abort", () => r(STOPPED), { once: true }); });
  const unlessStopped = <T,>(p: Promise<T>) => Promise.race([p, stopping]);
  // The API's blips (no answer, a timeout, a 5xx or 429) are waited out for a few minutes, never a run's end: a create retried
  // after a lost answer meets its own Job (409 and its nonce, below).
  const ask = async <T,>(method: string, path: string, body?: unknown): Promise<{ status: number; json: T }> => {
    for (let n = 0; ; n++) {
      try {
        const r = await kube.request<T>(method, path, body);
        if (r.status < 500 && r.status !== 429) return r;
        if (n >= 30) return r;
      } catch (e) { if (n >= 30) throw e; }
      if (signal?.aborted || (await unlessStopped(sleep(Math.min(10_000, 1000 * (n + 1))))) === STOPPED) throw new Error("stopped");
    }
  };
  // A stop that lands during the create or reattach leaves as one (143) once its deletion's budget is written, never as a
  // thrown "stopped" the process's rejection path exits from before the DELETE has a chance.
  const attach = async (): Promise<number | undefined> => {
    if (!uid) {
      const r = await ask<KubeObject>("POST", jobs, spec.manifest);
      if (r.status === 201 || r.status === 200) uid = r.json.metadata.uid;
      else if (r.status === 409) {
        // A create whose answer was lost: ours only when it carries this attempt's nonce.
        const g = await ask<KubeObject>("GET", job);
        if (g.status !== 200 || g.json.metadata.annotations?.["aidenhq.ai/run"] !== spec.nonce) return gone("another Job holds its name");
        uid = g.json.metadata.uid;
      } else throw new Error(`creating Job ${spec.name}: ${r.status} ${String((r.json as { message?: string })?.message ?? "").slice(0, 300)}`);
      if (!uid) throw new Error(`Job ${spec.name} came back without a UID`);
      writeFileSync(`${specFile}.tmp`, JSON.stringify({ ...spec, uid }), { mode: 0o600 });
      renameSync(`${specFile}.tmp`, specFile);
      knownUid(uid);
      note(`Job ${spec.name} created (${uid})`);
    } else {
      const g = await ask<KubeObject>("GET", job);
      if (g.status === 404) return gone("deleted while no kernel followed it");
      if (g.status !== 200) throw new Error(`reading Job ${spec.name}: ${g.status}`);
      if (g.json.metadata.uid !== uid) return gone("its name now holds another Job");
      note(`Job ${spec.name} reattached (${uid})`);
    }
  };
  const attached = await attach().catch((e) => { if (!signal?.aborted) throw e; return undefined; });
  if (attached !== undefined) return attached;
  if (signal?.aborted) return stopAndExit();
  let have = spec.events ? eventsSoFar(spec.events) : 0;
  const event = (rest: string) => {
    const sp = rest.indexOf(" "), n = Number(rest.slice(0, sp));
    if (!spec.events || !Number.isInteger(n) || n <= have) return;
    // Lines the log lost (a rotation) are filled with ones readEvents skips, so a line's number stays its event's.
    let fill = "";
    while (have < n - 1) { fill += '{"t":"gap"}\n'; have++; }
    appendFileSync(spec.events, `${fill}${rest.slice(sp + 1)}\n`);
    have = n;
  };
  // The newest log line already copied, kept beside the log: a reattached follower (a new process) copies only what is after it.
  const tsFile = `${spec.log}.kube-ts`;
  let lastTs = existsSync(tsFile) ? readFileSync(tsFile, "utf8").trim() : "", savedAt = 0;
  const saveTs = (now = false) => { if (now || Date.now() - savedAt > 500) { writeFileSync(tsFile, lastTs); savedAt = Date.now(); } };
  /** RFC3339Nano as the kubelet writes it trims trailing zeros: padded to nine digits, a string compare is chronological. */
  const stamp = (ts: string) => (/\.\d+Z$/.test(ts) ? ts.replace(/\.(\d+)Z$/, (_m, f: string) => `.${f.padEnd(9, "0")}Z`) : ts.replace(/Z$/, ".000000000Z"));
  const pods = `/api/v1/namespaces/${spec.namespace}/pods`;
  for (;;) {
    if (signal?.aborted) return stopAndExit();
    // Every wait races the stop: a read or API call that never answers can't keep the follower past its shutdown budget.
    const g = await unlessStopped(ask<KubeObject & { status?: { conditions?: { type: string; status: string; reason?: string; message?: string }[] } }>("GET", job));
    if (g === STOPPED) return stopAndExit();
    if (g.status === 404 || (g.status === 200 && g.json.metadata.uid !== uid)) return gone("deleted while it ran");
    const list = await unlessStopped(ask<{ items?: { metadata: { name: string }; status?: { phase?: string; containerStatuses?: { name: string; state?: { terminated?: { exitCode: number; reason?: string } } }[] } }[] }>("GET", `${pods}?labelSelector=${encodeURIComponent(`batch.kubernetes.io/controller-uid=${uid}`)}`));
    if (list === STOPPED) return stopAndExit();
    const pod = list.json?.items?.[0];
    const ended = (p = pod) => p?.status?.containerStatuses?.find((c) => c.name === "main")?.state?.terminated;
    const failed = g.json.status?.conditions?.find((c) => c.type === "Failed" && c.status === "True");
    if (!pod || pod.status?.phase === "Pending" || (pod.status?.phase === "Failed" && !ended())) {
      // Its files never arrived, or it never got a node: the attempt is lost (retried), never the command's own failure.
      if ((failed || pod?.status?.phase === "Failed") && !ended()) return gone(`it failed before its command ran: ${failed?.reason ?? ""} ${failed?.message ?? ""}`.trim());
      await unlessStopped(sleep(2000));
      continue;
    }
    /** The pod's log read to its end (true), or cut off by the API (false): events are numbered, so a read again adds nothing twice. */
    const read = async (follow: boolean) => {
      try {
        const log = await kube.stream(`${pods}/${pod.metadata.name}/log?container=main&timestamps=true${follow ? "&follow=true" : ""}`);
        for await (const line of createInterface({ input: log, crlfDelay: Infinity })) {
          const sp = line.indexOf(" "), ts = stamp(line.slice(0, sp)), text = line.slice(sp + 1);
          if (text.startsWith(EV)) event(text.slice(EV.length));
          else if (ts > lastTs) out(`${text}\n`);
          if (ts > lastTs) { lastTs = ts; saveTs(); }
        }
        saveTs(true);
        return true;
      } catch { saveTs(true); return false; }
    };
    const streamed = await unlessStopped(read(true));
    if (streamed === STOPPED) return stopAndExit();
    const after = await unlessStopped(ask<{ status?: { phase?: string; containerStatuses?: { name: string; state?: { terminated?: { exitCode: number } } }[] } }>("GET", `${pods}/${pod.metadata.name}`));
    if (after === STOPPED) return stopAndExit();
    const t = after.json?.status?.containerStatuses?.find((c) => c.name === "main")?.state?.terminated;
    if (!t) {
      if (after.status === 404) return gone("its pod was deleted");
      // Its files never arrived (the files-in container failed) or it was stopped before the command started.
      if (after.json?.status?.phase === "Failed" || failed) return gone("its pod ended before its command ran");
      await unlessStopped(sleep(1000));
      continue;
    }
    // The run's whole output before its end is reported: a log read the API cut off is read again, and one that can't be read
    // fails the run rather than lose its last events.
    let whole = streamed;
    for (let n = 0; !whole && n < 5; n++) { if (n) await unlessStopped(sleep(2000)); const again = await unlessStopped(read(false)); if (again === STOPPED) return stopAndExit(); whole = again; }
    if (!whole) { note("the pod's output couldn't be read"); return 1; }
    for (let waited = 0; !existsSync(spec.committed); waited += 500) {
      // A stop leaves as one (143) after its deletion's outcome is written, even mid-wait: never the run's code from a stopped attempt.
      if (signal?.aborted) return stopAndExit();
      if (waited >= commitWaitMs) { note("files were not returned"); return 1; }
      if ((await unlessStopped(sleep(500))) === STOPPED) return stopAndExit();
    }
    if (signal?.aborted) return stopAndExit();
    return t.exitCode;
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const file = process.argv[2]!;
  const spec = JSON.parse(readFileSync(file, "utf8")) as FollowSpec;
  const stop = new AbortController();
  process.on("SIGTERM", () => stop.abort());
  runFollow(file, kubeClient(spec.api ? { base: spec.api } : {}), { signal: stop.signal }).then(
    // 143 is `stopAndExit`, which already awaited the deletion's budget; any other code that races a stop still gives the
    // DELETE it started the budget before the process exits, rather than cutting it off.
    async (code) => { if (stop.signal.aborted && code !== 143) await new Promise((r) => setTimeout(r, STOP_WAIT_MS)); process.exit(code); },
    (e) => {
      process.stdout.write(`# follow failed: ${(e as Error).message}\n`);
      // A stop's DELETE has the same budget on this path: exit only after the deletion's outcome (or its 5 s) is written.
      if (stop.signal.aborted) setTimeout(() => process.exit(1), STOP_WAIT_MS);
      else process.exit(1);
    },
  );
}
