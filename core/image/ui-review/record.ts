// Recordings of the clicking pass's flows (an app's `recording: true`): every page of the run's Chrome is screencast over CDP into ffmpeg (VP8 webm, 256 kbps). A clip is one flow: it starts at a page's first frame and ends at the next flow mark (`ui-review browser flow "<title>"`), a top-level load, 2 minutes or the 4 MB cap, so each fits one design_evidence_put. Clips carry the flow's layout shifts and long animation frames. recordings.json lists them; a second browser into the same folder adds its own under its own names.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pageOf } from "./guard.ts";
import type { Motion } from "./types.ts";

const CLIP_SECONDS = 120;
const CLIP_BYTES = 4_000_000;
const FS_LIMIT = 3_800_000;
const FPS = 5;
const MAX_CLIPS = 12;
const MIN_SECONDS = 1;
const SIZE = { w: 1280, h: 800 };

type Recording = { file: string; page: string; flow?: string; seconds: number; bytes: number; motion: Pick<Motion, "shifts" | "longFrames"> };

const FLOW_MOTION = `(() => { if (window.__uiReviewFlow) return; const f = (window.__uiReviewFlow = { shifts: [], longFrames: [] });
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) f.shifts.push(Math.round(e.value * 10000) / 10000); }).observe({ type: "layout-shift" }); } catch {}
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) f.longFrames.push(Math.round(e.duration)); }).observe({ type: "long-animation-frame" }); } catch {}
})();`;
const DRAIN = `(() => { const f = window.__uiReviewFlow; if (!f) return { shifts: [], longFrames: [] }; const out = { shifts: f.shifts.splice(0), longFrames: f.longFrames.splice(0) }; return out; })()`;

// A DevTools message: the method of an event says which of its params exist.
type Params = { targetInfo: { type: string; targetId: string; url: string }; sessionId: string; data: string; frame: { parentId?: string; url: string; urlFragment?: string }; frameId: string; url: string };
type Msg = { id?: number; method?: string; params?: Params; sessionId?: string; result?: { sessionId?: string; result?: { value?: { shifts?: number[]; longFrames?: number[] } } }; error?: { message: string } };

class Clip {
  ff: ChildProcess; frames = 0; ended: Promise<void>; dead = false; motion: { shifts: number[]; longFrames: number[] } = { shifts: [], longFrames: [] };
  readonly file: string; readonly page: string; readonly flow?: string;
  constructor(file: string, page: string, flow?: string) {
    this.file = file; this.page = page; this.flow = flow;
    this.ff = spawn("ffmpeg", ["-loglevel", "error", "-f", "image2pipe", "-framerate", String(FPS), "-c:v", "mjpeg", "-i", "-",
      "-vf", `scale=${SIZE.w}:${SIZE.h}:force_original_aspect_ratio=decrease,pad=${SIZE.w}:${SIZE.h}:(ow-iw)/2:(oh-ih)/2`,
      "-c:v", "libvpx", "-b:v", "256k", "-deadline", "realtime", "-cpu-used", "8", "-auto-alt-ref", "0",
      "-t", String(CLIP_SECONDS), "-fs", String(FS_LIMIT), "-an", "-y", file], { stdio: ["pipe", "ignore", "inherit"] });
    this.ff.stdin!.on("error", () => { this.dead = true; });
    this.ended = new Promise((ok) => this.ff.once("close", () => { this.dead = true; ok(); }));
  }
  write(jpeg: Buffer): boolean {
    if (this.dead || this.frames >= CLIP_SECONDS * FPS) return false;
    this.frames++;
    this.ff.stdin!.write(jpeg);
    return true;
  }
  async close(): Promise<void> { if (!this.ff.stdin!.destroyed) this.ff.stdin!.end(); await this.ended; }
}

/** Records every page of the Chrome at `cdp` into `dir` until stop() (ends open clips, waits for ffmpeg, writes <dir>/recordings.json). Clips under a second or whose evidence request would pass 8 MB are dropped. `marks`: the file whose changes start a new flow (text = title). */
export async function recordPages(cdp: string, dir: string, o: { marks?: string } = {}): Promise<{ stop: () => Promise<Recording[]> }> {
  mkdirSync(dir, { recursive: true });
  const ws = new WebSocket(cdp);
  await new Promise<void>((ok, no) => { ws.onopen = () => ok(); ws.onerror = () => no(new Error("the recorder could not reach Chrome's CDP")); });
  let next = 0;
  const waiting = new Map<number, (m: Msg) => void>();
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<Msg>((ok) => {
    const id = ++next; waiting.set(id, ok);
    try { ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); } catch { waiting.delete(id); ok({ error: { message: "closed" } }); }
  });
  type Tab = { session: string; target: string; url: string; frame?: Buffer; clip?: Clip; full: boolean };
  const tabs = new Map<string, Tab>(), done: Recording[] = [], closing: Promise<void>[] = [];
  // Own clip names, so a second recorder in the folder never replaces the first's; a mark left by an earlier browser is not this one's flow.
  let n = 0, flow: string | undefined, markAt = 0;
  try { if (o.marks) markAt = statSync(o.marks).mtimeMs; } catch { /* ignore: none yet */ }
  const ack = (at: number) => { if (o.marks) try { writeFileSync(`${o.marks}.ack`, String(at)); } catch { /* ignore: the mark still applies */ } };
  ack(markAt);
  const stamp = Date.now().toString(36);
  // The flow's motion samples are read into its clip. The request goes out at once so a sample taken before the cut lands in the closing clip; bounded so a vanished Chrome never blocks saving.
  const drain = (session: string, c: Clip) => Promise.race([send("Runtime.evaluate", { expression: DRAIN, returnByValue: true }, session), new Promise<Msg>((ok) => setTimeout(() => ok({}), 2000).unref())]).then((r) => {
    const v = r.result?.result?.value;
    if (v) { c.motion.shifts.push(...(v.shifts ?? [])); c.motion.longFrames.push(...(v.longFrames ?? [])); }
  });
  const finish = (t: Tab) => {
    const c = t.clip;
    if (!c) return;
    t.clip = undefined;
    closing.push(Promise.all([drain(t.session, c), c.close()]).then(() => {
      const bytes = existsSync(c.file) ? statSync(c.file).size : 0, seconds = c.frames / FPS;
      const fits = bytes > 0 && bytes <= CLIP_BYTES;
      if (seconds < MIN_SECONDS || !fits) { rmSync(c.file, { force: true }); return; }
      done.push({ file: c.file.split("/").pop()!, page: c.page, ...(c.flow ? { flow: c.flow } : {}), seconds, bytes, motion: c.motion });
    }));
  };
  ws.onmessage = (ev) => {
    const m = JSON.parse(String(ev.data)) as Msg; // as: the DevTools wire format
    if (m.id !== undefined) { waiting.get(m.id)?.(m); waiting.delete(m.id); return; }
    const p = m.params;
    if (!p) return;
    if (m.method === "Target.targetCreated" && p.targetInfo.type === "page") {
      void send("Target.attachToTarget", { targetId: p.targetInfo.targetId, flatten: true }).then(async (r) => {
        const session = r.result?.sessionId;
        if (!session) return;
        tabs.set(session, { session, target: p.targetInfo.targetId, url: p.targetInfo.url, full: false });
        await send("Page.enable", {}, session);
        await send("Page.addScriptToEvaluateOnNewDocument", { source: FLOW_MOTION }, session);
        await send("Runtime.evaluate", { expression: FLOW_MOTION }, session);
        await send("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: SIZE.w, maxHeight: SIZE.h, everyNthFrame: 1 }, session);
      });
    } else if (m.method === "Page.screencastFrame" && m.sessionId) {
      void send("Page.screencastFrameAck", { sessionId: p.sessionId }, m.sessionId);
      const t = tabs.get(m.sessionId);
      if (t) t.frame = Buffer.from(p.data, "base64");
    } else if (m.method === "Page.frameNavigated" && m.sessionId && !p.frame.parentId) {
      const t = tabs.get(m.sessionId);
      if (t) { finish(t); t.url = p.frame.url + (p.frame.urlFragment ?? ""); t.frame = undefined; t.full = false; }
    } else if (m.method === "Page.navigatedWithinDocument" && m.sessionId) {
      const t = tabs.get(m.sessionId); if (t && p.frameId === t.target) t.url = p.url;
    } else if (m.method === "Target.detachedFromTarget") {
      const t = tabs.get(p.sessionId); if (t) { finish(t); tabs.delete(p.sessionId); }
    }
  };
  await send("Target.setDiscoverTargets", { discover: true });
  let ticks = 0;
  const timer = setInterval(() => {
    ticks++;
    if (o.marks) {
      let at = 0;
      try { at = statSync(o.marks).mtimeMs; } catch { /* ignore: not marked yet */ }
      if (at > markAt) {
        markAt = at;
        try { flow = readFileSync(o.marks, "utf8").replace(/\s+/g, " ").trim().slice(0, 200) || undefined; } catch { flow = undefined; }
        for (const t of tabs.values()) { finish(t); t.full = false; }
        ack(at);
      }
    }
    for (const t of tabs.values()) {
      if (!t.frame || t.full) continue;
      if (!t.clip) {
        if (n >= MAX_CLIPS || /^(about|chrome|data):/.test(t.url)) continue;
        t.clip = new Clip(join(dir, `flow-${stamp}-${String(++n).padStart(2, "0")}.webm`), pageOf(t.url), flow);
      }
      if (!t.clip.write(t.frame) || (existsSync(t.clip.file) && statSync(t.clip.file).size >= FS_LIMIT)) { t.full = true; finish(t); continue; }
      if (ticks % FPS === 0) {
        const c = t.clip;
        void drain(t.session, c);
      }
    }
  }, 1000 / FPS);
  return {
    stop: async () => {
      clearInterval(timer);
      for (const t of tabs.values()) finish(t);
      await Promise.all(closing);
      try { ws.close(); } catch { /* ignore: gone */ }
      if (o.marks) rmSync(`${o.marks}.ack`, { force: true });
      done.sort((a, b) => a.file.localeCompare(b.file));
      const list = join(dir, "recordings.json");
      let before: Recording[] = [];
      try { before = JSON.parse(readFileSync(list, "utf8")) as Recording[]; } catch { /* ignore: the folder's first recorder */ } // as: this run's own recordings.json
      writeFileSync(list, JSON.stringify([...before, ...done], null, 2));
      return done;
    },
  };
}
