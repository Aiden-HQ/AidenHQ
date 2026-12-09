import { execFile } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SAMPLE_FILE } from "../../launcher/protocol.ts";

// A memory kill leaves no process behind to ask, so every few seconds the runner records the box's top processes by memory
// (`pid pgid RSS-kB executable-name`) where the launcher reads them after a kill. The sample kept is the one whose top process is
// largest of the last few: a kill can land between ticks, and the tick after it must not hide the allocator.
const KEEP = 3;
const TOP = 3;
const ROW = 300;

// Only the executable's name is recorded, never its arguments: a command line can carry a credential (a header, a URL) that no
// pattern list catches, and the name with its memory is what says which process held it.

/** The processes `ps -eo pid,pgid,rss,comm --sort=-rss` lists, largest first: header and malformed rows dropped, rows cut on a character boundary. */
export const parseTop = (text: string, top = TOP): { rss: number; row: string }[] =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^\d+\s+\d+\s+\d+\s/.test(l))
    .slice(0, top)
    .map((l) => ({ rss: Number(l.split(/\s+/)[2]), row: Array.from(l).slice(0, ROW).join("") }));

/** The retained sample whose top process is largest, as the rows to record. */
export const bestOf = (samples: { rss: number; row: string }[][]): string[] =>
  samples.filter((s) => s.length).sort((a, b) => b[0]!.rss - a[0]!.rss)[0]?.map((p) => p.row) ?? [];

/** Starts the sampler writing `out/SAMPLE_FILE` every `everyMs`; returns its stop. Never keeps the process alive, and a failed tick is skipped. */
export function startSampler(out: string, everyMs = 5000): () => void {
  const samples: { rss: number; row: string }[][] = [];
  const file = join(out, SAMPLE_FILE);
  const tick = () =>
    execFile("ps", ["-eo", "pid,pgid,rss,comm", "--sort=-rss"], { timeout: 4000, maxBuffer: 1 << 20 }, (err, stdout) => {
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
