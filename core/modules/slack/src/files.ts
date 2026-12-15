// A Slack message's files, downloaded and staged while the read is bound to the owner's Slack sign-in (the socket listen
// and the history poll are bound; the signed HTTP route defers to the history poll). Any failure becomes an omitted entry
// with why: one bad file never holds up the message.
import type { HostApi, HttpRequest } from "@aidenhq/core-sdk";
import { fileKey, fileNameOf, isObj, objs, str, type Obj, type StagedFiles } from "./map.ts";

// What a staged file (and a task's file) holds here.
const STAGED_MAX = 10 * 1024 * 1024;
// The most a task's create_task effect attaches.
const FILES_MAX = 10;
// Downloads in flight for one message, bounded so a message's files do not pile up in the worker.
const IN_FLIGHT = 4;
export const STAGE_DEADLINE_MS = 2_000;
type StageHost = Pick<HostApi, "http" | "host">;
type Auth = Pick<HttpRequest, "credential" | "secret" | "secret_key" | "secret_field">;
type TimedRequest = HttpRequest & { timeout_ms?: number };

const MIME = /^[\w.+-]{1,100}\/[\w.+-]{1,100}$/;
const mimeOf = (f: Obj): string => {
  const m = str(f.mimetype);
  return m && MIME.test(m) ? m : "application/octet-stream";
};
const tooBig = "over 10 MB, the most a task can hold";
const failed = "couldn't be downloaded from Slack";
const timedOut = "couldn't be downloaded from Slack in time";
const appDenied = "the app's bot couldn't read it: update the app to grant files:read";

type StageOptions = {
  skip?: (key: string) => boolean;
  revision?: string;
  // The credential to fetch with, or credentials to try in order (an app's own bot, then the bound owner's sign-in).
  auth?: Auth | Auth[];
  // The whole call's download budget; a file not finished by then is omitted and its request cancelled.
  timeoutMs?: number;
};
type StageInput = StageOptions & { message: Obj; channel: string; ts: string };

type Entry = { key: string; name: string; staged: boolean; why?: string };

// One message's files as staged and omitted entries. Keys already attempted for this message revision are skipped.
export async function stageFiles(ctx: StageHost, input: StageInput): Promise<StagedFiles | undefined> {
  const { message: m, channel, ts, skip, revision, auth, timeoutMs } = input;
  const list = objs(m.files);
  if (!list.length) return undefined;
  const candidates = list.flatMap((f, i) => {
    const key = fileKey(channel, ts, str(f.id) ?? `i${i}`, revision);
    return skip?.(key) ? [] : [{ f, key, name: fileNameOf(f, i) }];
  });
  if (!candidates.length) return undefined;
  const auths: Auth[] = Array.isArray(auth) ? auth : [auth ?? { credential: true }];
  const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
  const results: (Entry | undefined)[] = new Array(candidates.length);
  let next = 0;
  let stagedCount = 0;
  const one = async (f: Obj, key: string, name: string): Promise<Entry> => {
    if (stagedCount >= FILES_MAX) return { key, name, staged: false, why: "a task holds at most 10 files" };
    const listed = typeof f.size === "number" ? f.size : typeof f.size === "string" ? Number(f.size) : NaN;
    const size = Number.isFinite(listed) ? listed : 0;
    if (size > STAGED_MAX) return { key, name, staged: false, why: tooBig };
    const url = str(f.url_private_download) ?? str(f.url_private);
    if (!url) return { key, name, staged: false, why: "Slack gave no download link" };
    let denied = false;
    let plainFailure = false;
    let timed = false;
    let data: string | undefined;
    for (const auth of auths) {
      if (deadline !== undefined && Date.now() >= deadline) {
        timed = true;
        break;
      }
      const left = deadline === undefined ? undefined : Math.max(1, deadline - Date.now());
      try {
        const req: TimedRequest = { url, ...auth, answer: "base64", ...(left === undefined ? {} : { timeout_ms: left }) };
        const res = await ctx.http.fetch(req);
        const got = res.body_base64 ?? "";
        if (res.status < 200 || res.status >= 300 || !got) {
          const authDenied = res.status === 401 || res.status === 403;
          if (auth.secret && authDenied) denied = true;
          else if (!authDenied) plainFailure = true;
          continue;
        }
        data = got;
        break;
      } catch {
        if (deadline !== undefined && Date.now() >= deadline) {
          timed = true;
          break;
        }
        plainFailure = true;
      }
    }
    if (!data) return { key, name, staged: false, why: timed ? timedOut : denied && !plainFailure ? appDenied : failed };
    if (Buffer.from(data, "base64").length > STAGED_MAX) return { key, name, staged: false, why: tooBig };
    if (stagedCount >= FILES_MAX) return { key, name, staged: false, why: "a task holds at most 10 files" };
    stagedCount++;
    try {
      await ctx.host("files.stage", { key, name, mime: mimeOf(f), data_base64: data });
      return { key, name, staged: true };
    } catch {
      stagedCount--;
      return { key, name, staged: false, why: failed };
    }
  };
  const worker = async () => {
    for (;;) {
      const index = next++;
      const c = candidates[index];
      if (!c) return;
      results[index] = await one(c.f, c.key, c.name);
    }
  };
  await Promise.all(Array.from({ length: Math.min(IN_FLIGHT, candidates.length) }, worker));
  const entries = results.filter((e): e is Entry => e !== undefined);
  const staged = entries.filter((e) => e.staged).map(({ key, name }) => ({ key, name }));
  const omitted = entries.filter((e) => !e.staged).map(({ key, name, why }) => ({ key, name, why: why ?? failed }));
  return staged.length || omitted.length ? { staged, omitted } : undefined;
}

// A Slack Events API body's files, staged before the delivery is pushed. An edit's message holds its own files and its
// revision, so independently delivered revisions keep their own staged bytes.
export async function stageEnvelope(ctx: StageHost, payload: Obj, o: Omit<StageOptions, "revision"> = {}): Promise<Obj> {
  const ev = isObj(payload.event) ? payload.event : undefined;
  if (!ev) return payload;
  const channel = str(ev.channel);
  const msg = ev.subtype === "message_changed" && isObj(ev.message) ? ev.message : ev;
  const ts = str(msg.ts);
  if (!channel || !ts) return payload;
  const revision = isObj(msg.edited) ? str(msg.edited.ts) ?? "" : "";
  const media = await stageFiles(ctx, { message: msg, channel, ts, ...o, revision });
  return media ? { ...payload, media } : payload;
}
