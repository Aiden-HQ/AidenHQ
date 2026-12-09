import { execFile } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SAMPLE_FILE } from "../../launcher/protocol.ts";
import { redact } from "./harness.ts";

// A memory kill leaves no process behind to ask, so every few seconds the runner records the box's top processes by memory
// (`pid pgid RSS-kB command`) where the launcher reads them after a kill. The sample kept is the one whose top process is
// largest of the last few: a kill can land between ticks, and the tick after it must not hide the allocator.
const KEEP = 3;
const TOP = 3;
const ROW = 300;

// The legacy sampler's blanking: long-form secret options (`--token x`, `--password=x`) and `NAME_TOKEN=value` words.
const SECRET_OPTION = /--(credential|token|password|passwd|pass|secret|api-key|apikey|auth|access-token|client-secret)[= ][^ ]*/g;
const SECRET_WORD = /[A-Za-z0-9_]*(TOKEN|KEY|SECRET|PASSWORD|PASS)=[^ ]*/g;
const blank = (s: string) => redact(s).replace(SECRET_OPTION, "--$1 REDACTED").replace(SECRET_WORD, "REDACTED");

/** The processes `ps -eo pid,pgid,rss,args --sort=-rss` lists, largest first: header and malformed rows dropped, credentials blanked, rows cut. */
export const parseTop = (text: string, top = TOP): { rss: number; row: string }[] =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^\d+\s+\d+\s+\d+\s/.test(l))
    .slice(0, top)
    .map((l) => ({ rss: Number(l.split(/\s+/)[2]), row: blank(l).slice(0, ROW) }));

/** The retained sample whose top process is largest, as the rows to record. */
export const bestOf = (samples: { rss: number; row: string }[][]): string[] =>
  samples.filter((s) => s.length).sort((a, b) => b[0]!.rss - a[0]!.rss)[0]?.map((p) => p.row) ?? [];

/** Starts the sampler writing `out/SAMPLE_FILE` every `everyMs`; returns its stop. Never keeps the process alive, and a failed tick is skipped. */
export function startSampler(out: string, everyMs = 5000): () => void {
  const samples: { rss: number; row: string }[][] = [];
  const file = join(out, SAMPLE_FILE);
  const tick = () =>
    execFile("ps", ["-eo", "pid,pgid,rss,args", "--sort=-rss"], { timeout: 4000, maxBuffer: 1 << 20 }, (err, stdout) => {
      if (err) return;
      samples.push(parseTop(stdout));
      if (samples.length > KEEP) samples.shift();
      try {
        writeFileSync(`${file}.tmp`, JSON.stringify(bestOf(samples)));
        renameSync(`${file}.tmp`, file);
      } catch {
        // ignore: a full or read-only out folder; the next tick tries again
      }
    });
  tick();
  const timer = setInterval(tick, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
