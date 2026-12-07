// Code churn (docs/design/flow.md): how much of each merged PR's code is rewritten soon after it landed. Pure over PRs'
// unified diffs in merge order: every line is tracked by identity (adding PR, when) through later hunks and renames,
// counting once as added and, when a later PR removes it inside the window, as rewritten. A hunk removed in one place and
// added unchanged in another is a move: lines keep their owner and count as neither. Ported from the legacy SDK's
// `churn.ts`; the diffs here are GitHub's per-file patches (`diffOf`), not `git diff`.

export const DEFAULT_CHURN_EXCLUDE = ["**/package-lock.json", "**/bun.lock", "**/dist/**", "**/vendor/**", "**/*.min.*"];
export const WINDOW_DAYS = 30;
type ChurnPr = { pr: string; mergedAt: string; diff: string };
type Rewrite = { pr: string; by_pr: string; lines: number; days: number };

type Owner = { pr: string; at: number } | null;
type Cell = { text: string; owner: Owner };
const DAY = 86_400_000;
/** Shortest trimmed line a move may match on: `}` and `return;` appear everywhere and prove nothing. */
const MIN_MOVE = 8;

const globRe = (g: string) => new RegExp(`^${g.replace(/[.+^${}()|[\]\\?]/g, "\\$&").replace(/\*\*\//g, "\u0000").replace(/\*\*/g, "\u0001").replace(/\*/g, "[^/]*").replace(/\u0000/g, "(?:.*/)?").replace(/\u0001/g, ".*")}$`);

type Line = { op: string; text: string };
type FileDiff = { from: string | null; to: string | null; hunks: { start: number; count: number; lines: Line[] }[] };
function parse(diff: string): FileDiff[] {
  const out: FileDiff[] = [];
  const lines = diff.split("\n");
  let f: FileDiff | undefined;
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

/** Per-PR survival from `prs` in merge order. A removed line counts as rewritten when added at most `windowDays` earlier; `exclude`: ignored path globs. `added[pr]`: non-move lines added. `rewritten`: per (pr, by_pr) the lines of `pr` that `by_pr` removed, with their mean age in whole days. */
export function churn(prs: ChurnPr[], opts: { windowDays: number; exclude: string[] }): { added: Record<string, number>; rewritten: Rewrite[] } {
  const skip = opts.exclude.map(globRe);
  const excluded = (p: string) => skip.some((r) => r.test(p));
  const files = new Map<string, Cell[]>();
  const added: Record<string, number> = {};
  const rewritten = new Map<string, Rewrite & { sum: number }>();
  for (const p of prs) {
    const at = Date.parse(p.mergedAt);
    const removed: Cell[] = [];
    const fresh: Cell[] = [];
    for (const d of parse(p.diff)) {
      const path = d.to ?? d.from;
      if (!path) continue;
      if (excluded(path) || (d.from && excluded(d.from))) {
        if (d.from) files.delete(d.from);
        continue;
      }
      const cells = (d.from ? files.get(d.from) : undefined) ?? [];
      if (d.from) files.delete(d.from);
      let shift = 0;
      for (const h of d.hunks) {
        let i = (h.count === 0 ? h.start : h.start - 1) + shift;
        for (const l of h.lines) {
          if (l.op === " ") i++;
          else if (l.op === "-") {
            while (cells.length <= i) cells.push({ text: "", owner: null });
            const [gone] = cells.splice(i, 1);
            // A tracked line that is not the text the patch removes means the history here was not replayed (a direct push): no one owns it.
            if (gone) removed.push({ text: l.text, owner: gone.text !== "" && gone.text !== l.text ? null : gone.owner });
            shift--;
          } else {
            const c: Cell = { text: l.text, owner: { pr: p.pr, at } };
            // Untracked history before the insertion: pad so it lands where it is, as a removal does.
            while (cells.length < i) cells.push({ text: "", owner: null });
            cells.splice(i, 0, c);
            fresh.push(c);
            i++;
            shift++;
          }
        }
      }
      if (d.to) files.set(d.to, cells);
    }
    // Moves: an identical line removed and added by this one PR stays its first owner's.
    const gone = new Map<string, Cell[]>();
    for (const r of removed) {
      const k = r.text.trim();
      if (k.length < MIN_MOVE) continue;
      const list = gone.get(k) ?? [];
      list.push(r);
      gone.set(k, list);
    }
    const moved = new Set<Cell>();
    for (const c of fresh) {
      const r = gone.get(c.text.trim())?.pop();
      if (!r) continue;
      c.owner = r.owner;
      moved.add(r);
      moved.add(c);
    }
    added[p.pr] = (added[p.pr] ?? 0) + fresh.filter((c) => !moved.has(c)).length;
    for (const r of removed) {
      if (moved.has(r) || !r.owner || r.owner.pr === p.pr) continue;
      const age = (at - r.owner.at) / DAY;
      if (age > opts.windowDays) continue;
      const k = `${r.owner.pr}|${p.pr}`;
      const e = rewritten.get(k) ?? { pr: r.owner.pr, by_pr: p.pr, lines: 0, days: 0, sum: 0 };
      e.lines++;
      e.sum += age;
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
