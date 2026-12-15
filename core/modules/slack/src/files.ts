// A Slack message's files, downloaded and staged while the read is bound to the owner's Slack sign-in (the socket listen
// and the history poll are bound; the signed HTTP route is not). Any failure becomes an omitted entry with why: one bad
// file never holds up the message.
import type { HostApi } from "@aidenhq/core-sdk";
import { fileKey, fileNameOf, isObj, objs, str, type Obj, type StagedFiles } from "./map.ts";

// What a staged file (and a task's file) holds here.
const STAGED_MAX = 10 * 1024 * 1024;
// The most a task's create_task effect attaches.
const FILES_MAX = 10;
type StageHost = Pick<HostApi, "http" | "host">;

const MIME = /^[\w.+-]{1,100}\/[\w.+-]{1,100}$/;
const mimeOf = (f: Obj): string => {
  const m = str(f.mimetype);
  return m && MIME.test(m) ? m : "application/octet-stream";
};
const tooBig = "over 10 MB, the most a task can hold";
const failed = "couldn't be downloaded from Slack";

// One message's files as staged and omitted entries. Keys already attempted for this message revision are skipped.
export async function stageFiles(ctx: StageHost, m: Obj, channel: string, ts: string, skip?: (key: string) => boolean): Promise<StagedFiles | undefined> {
  const list = objs(m.files);
  if (!list.length) return undefined;
  const staged: StagedFiles["staged"] = [];
  const omitted: StagedFiles["omitted"] = [];
  for (const [i, f] of list.entries()) {
    const key = fileKey(channel, ts, str(f.id) ?? `i${i}`);
    if (skip?.(key)) continue;
    const name = fileNameOf(f, i);
    if (staged.length >= FILES_MAX) {
      omitted.push({ key, name, why: "a task holds at most 10 files" });
      continue;
    }
    const listed = typeof f.size === "number" ? f.size : typeof f.size === "string" ? Number(f.size) : NaN;
    const size = Number.isFinite(listed) ? listed : 0;
    if (size > STAGED_MAX) {
      omitted.push({ key, name, why: tooBig });
      continue;
    }
    const url = str(f.url_private_download) ?? str(f.url_private);
    if (!url) {
      omitted.push({ key, name, why: "Slack gave no download link" });
      continue;
    }
    try {
      const res = await ctx.http.fetch({ url, credential: true, answer: "base64" });
      const data = res.body_base64 ?? "";
      if (res.status < 200 || res.status >= 300 || !data) {
        omitted.push({ key, name, why: failed });
        continue;
      }
      if (Buffer.from(data, "base64").length > STAGED_MAX) {
        omitted.push({ key, name, why: tooBig });
        continue;
      }
      await ctx.host("files.stage", { key, name, mime: mimeOf(f), data_base64: data });
      staged.push({ key, name });
    } catch {
      omitted.push({ key, name, why: failed });
    }
  }
  return staged.length || omitted.length ? { staged, omitted } : undefined;
}

// A Slack Events API body's files, staged before the delivery is pushed. An edit's message holds its own files.
export async function stageEnvelope(ctx: StageHost, payload: Obj, skip?: (key: string) => boolean): Promise<Obj> {
  const ev = isObj(payload.event) ? payload.event : undefined;
  if (!ev) return payload;
  const channel = str(ev.channel);
  const msg = ev.subtype === "message_changed" && isObj(ev.message) ? ev.message : ev;
  const ts = str(msg.ts);
  if (!channel || !ts) return payload;
  const media = await stageFiles(ctx, msg, channel, ts, skip);
  return media ? { ...payload, media } : payload;
}
