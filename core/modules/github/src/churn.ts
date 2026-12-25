// Code churn (docs/design/flow.md): how much of each merged PR's code is rewritten soon after it landed. Pure over PRs'
// unified diffs in merge order: every line is tracked by identity (adding PR, when) through later hunks and renames,
// counting once as added and, when a later PR removes it inside the window, as rewritten. A hunk removed in one place and
// added unchanged in another is a move: lines keep their owner and count as neither. The diffs here are GitHub's per-file patches (`diffOf`), not `git diff`.

export const DEFAULT_CHURN_EXCLUDE = ["**/package-lock.json", "**/bun.lock", "**/dist/**", "**/vendor/**", "**/*.min.*"];
export const WINDOW_DAYS = 30;
type ChurnPr = { pr: string; mergedAt: string; diff: string };
type ChurnRewrite = { pr: string; by_pr: string; lines: number; days: number };
export type ChurnCell = { text: string; owner: { pr: string; at: number } | null };
/** The file state a churn step reads and updates, so the window can be replayed across passes. */
export type ChurnFiles = { get(path: string): ChurnCell[] | undefined; set(path: string, cells: ChurnCell[]): void; delete(path: string): void };
type ChurnOpts = { windowDays: number; exclude: string[] };
/** One PR's rewritten lines, before the mean age is rounded to whole days. */
type ChurnStepRewrite = { pr: string; by_pr: string; lines: number; sum: number };
export type ChurnStep = { added: number; rewritten: ChurnStepRewrite[] };

const DAY = 86_400_000;
/** Shortest trimmed line a move may match on: `}` and `return;` appear everywhere and prove nothing. */
const MIN_MOVE = 8;

const globRe = (g: string) => new RegExp(`^${g.replace(/[.+^${}()|[\]\\?]/g, "\\$&").replace(/\*\*\//g, "\u0000").replace(/\*\*/g, "\u0001").replace(/\*/g, "[^/]*").replace(/\u0000/g, "(?:.*/)?").replace(/\u0001/g, ".*")}$`);

type Line = { op: string; text: string };
type ChurnFileDiff = { from: string | null; to: string | null; hunks: { start: number; count: number; lines: Line[] }[] };
export function parseDiff(diff: string): ChurnFileDiff[] {
  const out: ChurnFileDiff[] = [];
  const lines = diff.split("\n");
  let f: ChurnFileDiff | undefined;
  const strip = (p: string) => (p === "/dev/null" ? null : p.replace(/^[ab]\//, "").replace(/\t.*$/, ""));
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i] ?? "";
    if (l.startsWith("diff --git ")) {
      const m = /^diff --git a\/(.*) b\/(.*)$/.exec(l);
      f = { from: m?.[1] ?? null, to: m?.[2] ?? null, hunks: [] };
      out.push(f);
    } else if (f && l.startsWith("rename from ")) f.from = l.slice(12);
    else if (f && l.startsWith("rename to ")) f.to = l.slice(10);
    else if (f && l.startsWith("new file mode ")) f.from = null;
    else if (f && l.startsWith("deleted file mode ")) f.to = null;
    else if (f && l.startsWith("--- ") && !f.hunks.length) f.from = strip(l.slice(4));
    else if (f && l.startsWith("+++ ") && !f.hunks.length) f.to = strip(l.slice(4));
    else if (f && l.startsWith("@@ ")) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(l);
      if (!m) continue;
      let old = m[2] === undefined ? 1 : Number(m[2]);
      let neu = m[3] === undefined ? 1 : Number(m[3]);
      const h: { start: number; count: number; lines: Line[] } = { start: Number(m[1]), count: old, lines: [] };
      // The counts say where the hunk ends, so a removed line that starts with `--` isn't a header.
      while ((old > 0 || neu > 0) && i + 1 < lines.length) {
        const t = lines[++i] ?? "";
        const op = t[0] ?? " ";
        if (op === "\\") continue;
        if (op === "-") old--;
        else if (op === "+") neu--;
        else {
          old--;
          neu--;
        }
        h.lines.push({ op: op === "-" || op === "+" ? op : " ", text: t.slice(1) });
      }
      f.hunks.push(h);
    }
  }
  return out;
}

/** One PR's step of the churn replay: `files` is updated in place and the PR's own added lines and rewrites are returned. */
export function churnStep(pr: ChurnPr, files: ChurnFiles, opts: ChurnOpts, parsed: ChurnFileDiff[] = parseDiff(pr.diff)): ChurnStep {
  const skip = opts.exclude.map(globRe);
  const excluded = (p: string) => skip.some((r) => r.test(p));
  const at = Date.parse(pr.mergedAt);
  const removed: ChurnCell[] = [];
  const fresh: ChurnCell[] = [];
  for (const d of parsed) {
    const path = d.to ?? d.from;
    if (!path) continue;
    if (excluded(path) || (d.from && excluded(d.from))) {
      if (d.from) files.delete(d.from);
      continue;
    }
    const old = (d.from ? files.get(d.from) : undefined) ?? [];
    if (d.from) files.delete(d.from);
    // One forward rebuild in old-file coordinates: every tracked line is copied once and every diff line touched
    // once, so a large PR costs its file's lines plus its diff's lines rather than shifting the tail per edit.
    const cells: ChurnCell[] = [];
    let curOld = 0;
    let shift = 0;
    for (const h of d.hunks) {
      const start = h.count === 0 ? h.start : h.start - 1;
      for (let k = curOld; k < Math.min(start, old.length); k++) {
        const cell = old[k];
        if (cell) cells.push(cell);
      }
      if (start > curOld) curOld = start;
      for (const l of h.lines) {
        const i = curOld + shift;
        if (l.op === " ") {
          const cell = old[curOld];
          if (cell) cells.push(cell);
          curOld++;
        } else if (l.op === "-") {
          let gone: ChurnCell;
          if (curOld < old.length) {
            gone = old[curOld] ?? { text: "", owner: null };
          } else {
            while (cells.length <= i) cells.push({ text: "", owner: null });
            gone = cells.pop() ?? { text: "", owner: null };
          }
          // A tracked line that is not the text the patch removes means the history here was not replayed (a direct push): no one owns it.
          removed.push({ text: l.text, owner: gone.text !== "" && gone.text !== l.text ? null : gone.owner });
          curOld++;
          shift--;
        } else {
          const c: ChurnCell = { text: l.text, owner: { pr: pr.pr, at } };
          // Untracked history before the insertion: pad so it lands where it is, as a removal does.
          while (cells.length < i) cells.push({ text: "", owner: null });
          cells.push(c);
          fresh.push(c);
          shift++;
        }
      }
    }
    for (let k = curOld; k < old.length; k++) {
      const cell = old[k];
      if (cell) cells.push(cell);
    }
    if (d.to) files.set(d.to, cells);
  }
  // Moves: an identical line removed and added by this one PR stays its first owner's.
  const gone = new Map<string, ChurnCell[]>();
  for (const r of removed) {
    const k = r.text.trim();
    if (k.length < MIN_MOVE) continue;
    const list = gone.get(k) ?? [];
    list.push(r);
    gone.set(k, list);
  }
  const moved = new Set<ChurnCell>();
  for (const c of fresh) {
    const r = gone.get(c.text.trim())?.pop();
    if (!r) continue;
    c.owner = r.owner;
    moved.add(r);
    moved.add(c);
  }
  const rewritten = new Map<string, ChurnStepRewrite>();
  for (const r of removed) {
    if (moved.has(r) || !r.owner || r.owner.pr === pr.pr) continue;
    const age = (at - r.owner.at) / DAY;
    if (age > opts.windowDays) continue;
    const e = rewritten.get(r.owner.pr) ?? { pr: r.owner.pr, by_pr: pr.pr, lines: 0, sum: 0 };
    e.lines++;
    e.sum += age;
    rewritten.set(r.owner.pr, e);
  }
  return { added: fresh.filter((c) => !moved.has(c)).length, rewritten: [...rewritten.values()] };
}

/** Per-PR survival from `prs` in merge order. A removed line counts as rewritten when added at most `windowDays` earlier; `exclude`: ignored path globs. `added[pr]`: non-move lines added. `rewritten`: per (pr, by_pr) the lines of `pr` that `by_pr` removed, with their mean age in whole days. */
export function churn(prs: ChurnPr[], opts: ChurnOpts): { added: Record<string, number>; rewritten: ChurnRewrite[] } {
  const filesMap = new Map<string, ChurnCell[]>();
  const files: ChurnFiles = {
    get: (path) => filesMap.get(path),
    set: (path, cells) => void filesMap.set(path, cells),
    delete: (path) => void filesMap.delete(path),
  };
  const added: Record<string, number> = {};
  const rewritten = new Map<string, ChurnStepRewrite>();
  for (const p of prs) {
    const step = churnStep(p, files, opts);
    added[p.pr] = (added[p.pr] ?? 0) + step.added;
    for (const r of step.rewritten) {
      const k = `${r.pr}|${r.by_pr}`;
      const e = rewritten.get(k) ?? { pr: r.pr, by_pr: r.by_pr, lines: 0, sum: 0 };
      e.lines += r.lines;
      e.sum += r.sum;
      rewritten.set(k, e);
    }
  }
  return { added, rewritten: [...rewritten.values()].map(({ sum, ...e }) => ({ ...e, days: Math.round(sum / e.lines) })) };
}

/** One PR file as GitHub lists it (`GET /pulls/{n}/files`). `patch` is missing for a binary or very large file, which counts as nothing. */
export type PrFile = { filename: string; status: string; previous_filename?: string | undefined; patch?: string | undefined };

/** The PR's files as one unified diff in the shape `churn` reads. */
export function diffOf(files: PrFile[]): string {
  return files
    .filter((f) => f.patch || (f.status === "renamed" && f.previous_filename))
    .map((f) => {
      const from = f.status === "added" ? null : (f.status === "renamed" ? f.previous_filename : undefined) ?? f.filename;
      const to = f.status === "removed" ? null : f.filename;
      const head = `diff --git a/${from ?? f.filename} b/${to ?? f.filename}`;
      // A pure rename has no hunks: its lines only change path.
      if (!f.patch) return [head, `rename from ${from}`, `rename to ${to}`].join("\n");
      return [head, `--- ${from === null ? "/dev/null" : `a/${from}`}`, `+++ ${to === null ? "/dev/null" : `b/${to}`}`, f.patch].join("\n");
    })
    .join("\n");
}
