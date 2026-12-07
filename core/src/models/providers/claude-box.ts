import { EventEmitter } from "node:events";
import { request } from "node:http";
import { type Duplex, PassThrough } from "node:stream";
import { claudeQuery, type ClaudeRun, EXEC_UPGRADE, ExitFrame, FRAME } from "../../../launcher/protocol.ts";
import type { BoxProcess } from "./claude.ts";

// The kernel's side of the launcher's claude exec route (core/launcher/claude-box.ts): one run in the claude box as a
// process. Every ending (its exit, a refusal, a lost connection, a kill) ends stdout and stderr and emits exit and close.

const FRAME_MAX = 16 * 1024 * 1024;
const REFUSAL_MAX = 4096;

class LauncherProcess extends EventEmitter implements BoxProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  #done = false;
  #sock: Duplex | undefined;
  #req: ReturnType<typeof request>;

  constructor(url: URL, key: string, run: ClaudeRun) {
    super();
    this.#req = request({
      host: url.hostname,
      port: url.port,
      method: "GET",
      path: `/claude/exec?${claudeQuery(run)}`,
      headers: { authorization: `Bearer ${key}`, connection: "Upgrade", upgrade: EXEC_UPGRADE },
    });
    this.#req.on("upgrade", (_res, sock, head) => this.#open(sock, head));
    // A refusal before the run started: its reason, never anything of the box's.
    this.#req.on("response", (res) => {
      let body = "";
      res.on("data", (c: Buffer) => void (body.length < REFUSAL_MAX && (body += c.toString("utf8"))));
      res.on("end", () => this.#finish(1, `the launcher refused the claude run (${res.statusCode}): ${body.slice(0, REFUSAL_MAX)}`));
      res.on("error", () => this.#finish(1, `the launcher refused the claude run (${res.statusCode})`));
    });
    this.#req.on("error", (e) => this.#finish(1, `the launcher couldn't be reached: ${e.message}`));
    this.#req.end();
  }

  #open(sock: Duplex, head: Buffer) {
    if (this.#done) return void sock.destroy();
    this.#sock = sock;
    this.emit("spawn");
    let buf: Buffer = Buffer.alloc(0);
    let exit: number | null | undefined;
    const read = (chunk: Buffer) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      while (buf.length >= 5) {
        const type = buf.readUInt8(0), len = buf.readUInt32BE(1);
        if (len > FRAME_MAX) return this.#finish(null, "the launcher's claude stream was malformed");
        if (buf.length < 5 + len) return;
        const payload = buf.subarray(5, 5 + len);
        buf = buf.subarray(5 + len);
        if (type === FRAME.stdout) this.stdout.write(payload);
        else if (type === FRAME.stderr) this.stderr.write(payload);
        else if (type === FRAME.exit) {
          const e = ExitFrame.safeParse((() => { try { return JSON.parse(payload.toString("utf8")); } catch { return undefined; } })());
          exit = e.success ? e.data.code : null;
        }
      }
    };
    sock.on("data", read);
    sock.on("error", () => sock.destroy());
    // Ended without its exit: the outcome is unknown, never a clean exit.
    sock.on("close", () => this.#finish(exit === undefined ? null : exit, exit === undefined ? "the launcher's claude stream was cut off" : undefined));
    if (head.length) read(head);
    // Never half-closed: the launcher reads one line, and the end of the socket is a cancel.
    this.stdin.pipe(sock, { end: false });
  }

  #finish(code: number | null, why?: string) {
    if (this.#done) return;
    this.#done = true;
    if (why) this.stderr.write(why);
    this.stdout.end();
    this.stderr.end();
    this.stdin.unpipe();
    this.#sock?.destroy();
    this.#req.destroy();
    this.exitCode = code;
    this.emit("exit", code);
    setImmediate(() => this.emit("close", code));
  }

  kill(): boolean {
    if (this.#done) return false;
    this.#finish(null);
    return true;
  }
}

/** The claude box through the launcher at `url`, with the control key `key()` reads. */
export function launcherClaudeBox(o: { url: string; key(): string }) {
  const url = new URL(o.url);
  if (url.protocol !== "http:") throw new Error(`the launcher is reached over http on the host, not ${url.protocol}`);
  return { spawn: (run: ClaudeRun): BoxProcess => new LauncherProcess(url, o.key(), run) };
}
