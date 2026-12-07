// What the owner sends besides words, fetched while the bot's own updates are read (`listen`, bound to the bot, so the
// kernel fills the token and the worker never holds it): a photo (its largest size) or a document is downloaded and staged
// for the message's task; a voice note recorded in the chat is turned into text on this server by the `voice` module.
// Nothing here throws: a file or a voice note that can't be had becomes the line the owner is told instead, so one bad
// file never holds up the chat. Video, audio files and stickers bring only their caption, as before.
import type { HostApi } from "@aidenhq/core-sdk";

export type Media = { files?: { key: string; name: string }[]; heard?: string; say?: string };
type MediaHost = Pick<HostApi, "http" | "host">;

const FILE_MAX = 10 * 1024 * 1024; // what a staged file (and a task's file) holds here; the Bot API itself stops at 20 MB
const IMAGE_MAX = 5 * 1024 * 1024; // what the agent can view of an image
const VIEWABLE_IMAGE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
export const FILE_TOO_BIG = "That file is over 10 MB, the most a task can hold, so it didn't reach Aiden. Send a smaller one.";
export const IMAGE_TOO_BIG = "That image is over 5 MB, the most Aiden can view, so it didn't reach Aiden. Send a smaller one.";
export const IMAGE_FORMAT = "I can't view that image format (Aiden reads JPEG, PNG, GIF and WebP). Send it as a JPEG or PNG.";
export const FILE_FAILED = "I couldn't download that file from Telegram, so it didn't reach Aiden. Please send it again.";
export const VOICE_OFF = "Voice notes are off. To turn them on, install Voice notes from the board's Modules page (or ask Aiden). Until then, please type it.";
export const NOT_HEARD = "I couldn't make out that voice note. Please type it.";

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const isImage = (type: string) => type.startsWith("image/");
const tooBig = (type: string, size: number) => (isImage(type) && size > IMAGE_MAX ? IMAGE_TOO_BIG : size > FILE_MAX ? FILE_TOO_BIG : undefined);
// A file name as one plain line: no control characters, quotes, backticks or path marks.
const plainName = (n: string) => n.replace(/[\u0000-\u001f\u007f<>"`|*?:\\/]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 100);

type Attach = { fileId: string; name: string; type: string; size: number };
// The photo (its largest size) or document in the message; undefined for anything else.
function attachmentOf(msg: Record<string, unknown>, updateId: string): Attach | undefined {
  const sizes = Array.isArray(msg.photo) ? msg.photo.filter(isMap) : [];
  const photo = sizes.reduce<Record<string, unknown> | undefined>((big, p) => (!big || num(p.file_size) >= num(big.file_size) ? p : big), undefined);
  if (photo && str(photo.file_id)) return { fileId: str(photo.file_id), name: `photo-${updateId}.jpg`, type: "image/jpeg", size: num(photo.file_size) };
  const doc = isMap(msg.document) ? msg.document : {};
  if (!str(doc.file_id)) return undefined;
  return { fileId: str(doc.file_id), name: plainName(str(doc.file_name)) || `document-${updateId}`, type: str(doc.mime_type) || "application/octet-stream", size: num(doc.file_size) };
}

// A file's bytes (base64) from the Bot API, or the line to tell the owner.
async function download(ctx: MediaHost, fileId: string, type: string): Promise<{ data: string } | { say: string }> {
  try {
    const got: unknown = JSON.parse((await ctx.http.fetch({ url: `https://api.telegram.org/bot<token>/getFile?file_id=${encodeURIComponent(fileId)}`, credential: true })).body);
    const result = isMap(got) && isMap(got.result) ? got.result : {};
    if (!isMap(got) || got.ok !== true || !str(result.file_path)) return { say: /too big/i.test(str(isMap(got) ? got.description : "")) ? FILE_TOO_BIG : FILE_FAILED };
    const listed = tooBig(type, num(result.file_size));
    if (listed) return { say: listed };
    const res = await ctx.http.fetch({ url: `https://api.telegram.org/file/bot<token>/${str(result.file_path)}`, credential: true, answer: "base64" });
    const data = res.body_base64 ?? "";
    const size = Buffer.from(data, "base64").length;
    if (res.status !== 200 || !data) return { say: FILE_FAILED };
    return tooBig(type, size) ? { say: tooBig(type, size) ?? FILE_FAILED } : { data };
  } catch {
    return { say: FILE_FAILED };
  }
}

// The voice note's words, or the line to tell the owner (the voice module off, or nothing made out).
async function hear(ctx: MediaHost, fileId: string): Promise<{ heard: string } | { say: string }> {
  const audio = await download(ctx, fileId, "audio/ogg");
  if ("say" in audio) return audio;
  try {
    const r: unknown = await ctx.host("tools.call", { connection: "voice", tool: "transcribe", args: { audio_base64: audio.data, filename: "voice.ogg" } });
    if (isMap(r) && r.kind === "refused") return { say: r.code === "unavailable" ? VOICE_OFF : NOT_HEARD };
    const out = isMap(r) && r.kind === "ok" ? r.result : r;
    const text = isMap(out) ? str(out.text).trim() : "";
    return text ? { heard: text } : { say: NOT_HEARD };
  } catch {
    return { say: NOT_HEARD };
  }
}

// What a message in the owner's paired chat brings besides its words. `forwarded`: a forward's voice note may be someone
// else's, so it is never transcribed (its caption still goes); a forwarded photo or file still arrives, as before.
export async function mediaOf(ctx: MediaHost, msg: Record<string, unknown>, updateId: string, forwarded: boolean): Promise<Media | undefined> {
  const voice = isMap(msg.voice) ? str(msg.voice.file_id) : "";
  if (voice && !forwarded) {
    const r = await hear(ctx, voice);
    return "heard" in r ? { heard: r.heard } : { say: r.say };
  }
  const a = attachmentOf(msg, updateId);
  // A video or audio file brings only its caption, as a video or audio message does.
  if (!a || /^(video|audio)\//i.test(a.type)) return undefined;
  if (isImage(a.type) && !VIEWABLE_IMAGE.has(a.type.toLowerCase())) return { say: IMAGE_FORMAT };
  const known = tooBig(a.type, a.size);
  if (known) return { say: known };
  const got = await download(ctx, a.fileId, a.type);
  if ("say" in got) return { say: got.say };
  const key = `message:${updateId}:0`;
  try {
    await ctx.host("files.stage", { key, name: a.name, mime: a.type, data_base64: got.data });
  } catch {
    return { say: FILE_FAILED };
  }
  return { files: [{ key, name: a.name }] };
}
