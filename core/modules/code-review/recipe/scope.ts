// The changed files of a change and the scope's decision on each: one definition for review.ts and self-review.ts.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { join, posix } from "node:path";
import { hasLocation, identityText, type Cleaned, type Excluded, type Placed } from "./findings.ts";
import { plain, readSmall } from "./proc.ts";
import { GENERATED, LOCKS } from "./tiers.ts";

type Git = (args: string[]) => string;
/** A glob as an anchored regex: `**` any path segments, `*` within one segment, `?` one character. */
export function globRe(glob: string) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*" && glob[i + 1] === "*") {
      i++;
      if (glob[i + 1] === "/") (i++, (re += "(?:.*/)?"));
      else re += ".*";
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

export interface Changed { path: string; added: number; removed: number; binary: boolean }

// Excluded unless the reviewer's globs say otherwise: lockfiles, generated code, build output, minified bundles. Vendored code is reviewed (a repo ignores it with its own globs).
// Lockfiles: never a coverage gap. Generated and bundled code: a gap when the change adds it (a place to hide code). Both lists are tiers.ts's.

/** A repo's `.gitattributes` linguist-generated rules from the merge base (the PR's own copy is its author's to write), in file order: the last matching rule wins, as in git (`-` or `!` exempts). A slash-less pattern matches at any depth, a leading slash anchors it, a folder pattern sets nothing on its files. */
export function generatedRules(text: string): { glob: string; on: boolean }[] {
  const out: { glob: string; on: boolean }[] = [];
  for (const line of text.split("\n")) {
    const [pattern, ...attrs] = line.trim().split(/\s+/);
    if (!pattern || pattern.startsWith("#") || pattern.startsWith('"') || pattern.endsWith("/")) continue; // git sets no attribute on a folder's files by a folder pattern
    const last = attrs.filter((a) => /^[-!]?linguist-generated(=|$)/.test(a)).pop();
    if (!last) continue;
    const p = pattern.replace(/^\//, "");
    out.push({ glob: pattern.startsWith("/") || p.includes("/") ? p : `**/${p}`, on: last === "linguist-generated" || last === "linguist-generated=true" });
  }
  return out;
}

export function changed(git: Git, from: string, to = "HEAD"): Changed[] {
  const out = git(["-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=none", "--numstat", "-z", from, to]);
  return out.split("\0").filter(Boolean).map((l) => {
    const [a, r, ...p] = l.split("\t");
    return { path: p.join("\t"), added: a === "-" ? 0 : Number(a), removed: r === "-" ? 0 : Number(r), binary: a === "-" };
  });
}

/** Which files a review reports on and which it leaves out, with why. Left out means no findings there, never unread. `gap`: a left-out file the change could hide code in (a new file under a generated path): the review is incomplete, never a clean pass. Size never leaves a file out; the repo's ignore globs and binary files are no gap. `added`: the paths this change adds. */
export function scope(files: Changed[], ignore: unknown[] = [], prChanged = new Set<string>(), declared: { glob: string; on: boolean }[] = [], added = new Set<string>()) {
  const mine = [...ignore].map(String).map(globRe), gen = GENERATED.map(globRe), locks = LOCKS.map(globRe), marked = declared.map((d) => ({ re: globRe(d.glob), on: d.on }));
  const reviewed: string[] = [], excluded: Excluded[] = [];
  for (const f of files) {
    // A change to how git reads files is always reviewed, whatever the globs say.
    const attrs = posix.basename(f.path) === ".gitattributes";
    const why = attrs ? undefined : f.binary ? "binary" : mine.some((re) => re.test(f.path)) ? "ignored" : !added.has(f.path) && marked.findLast((m) => m.re.test(f.path))?.on ? "generated (.gitattributes)" : locks.some((re) => re.test(f.path)) ? "lockfile" : gen.some((re) => re.test(f.path)) ? (prChanged.has(f.path) ? "generated, changed by this PR" : "generated") : undefined;
    // as: an untyped JSON value read for the fields this code uses; each is checked where it is used
    ((why ? excluded : reviewed) as (Excluded | string)[]).push(why ? { path: f.path, why, gap: why === "generated, changed by this PR" } : f.path);
  }
  return { reviewed, excluded };
}


function entryAt(root: string, at: string, path: string) {
  try { return execFileSync("git", ["ls-tree", "-z", at, "--", `:(literal)${path}`], { cwd: root, stdio: ["ignore", "pipe", "ignore"] }).toString("utf8"); } catch { return ""; }
}
function linesAt(root: string, at: string, path: string) {
  try {
    if (!/^100(644|755) /.test(entryAt(root, at, path))) return undefined;
    return execFileSync("git", ["show", `${at}:${path}`], { cwd: root, maxBuffer: 8 << 20, stdio: ["ignore", "pipe", "ignore"] }).toString("utf8").split("\n");
  } catch { return undefined; }
}
function linesOf(root: string, path: string, reviewed: Set<string>, head?: string | undefined) {
  if (head) return linesAt(root, head, path); // the reviewed commit's file (the work tree may have moved on)
  if (!reviewed.has(path) && !existsSync(join(root, path))) return undefined;
  if (path.split("/").includes(".git") || !plain(root, path)) return undefined;
  const t = readSmall(join(root, path), 8 << 20);
  return t === undefined ? undefined : t.split("\n");
}


const sha = (t: string) => createHash("sha256").update(t).digest("hex").slice(0, 16);

/** Whether `path` is a regular file git would treat as binary (a NUL byte in its first 8000 bytes), read from `head` when given
 * (the reviewed commit, not a work tree the engine may have touched) or from the work tree otherwise. */
export function binaryAt(root: string, path: string, head?: string | undefined): boolean {
  if (path.split("/").includes(".git")) return false;
  if (head) {
    if (!/^100(644|755) /.test(entryAt(root, head, path))) return false;
    try {
      const buf = execFileSync("git", ["show", `${head}:${path}`], { cwd: root, maxBuffer: 8 << 20, stdio: ["ignore", "pipe", "ignore"] });
      return buf.subarray(0, 8000).includes(0);
    } catch { return false; }
  }
  if (!plain(root, path)) return false;
  let fd: number;
  try { fd = openSync(join(root, path), "r"); } catch { return false; }
  try {
    const buf = Buffer.alloc(8000);
    return buf.subarray(0, readSync(fd, buf, 0, buf.length, 0)).includes(0);
  } catch { return false; } finally { closeSync(fd); }
}

/** Findings at a real place (an existing file, a line in range) or, for an important one without a usable place, a no-line finding
 * (`line: 0`, with a safe relative path kept as context). `anchor`: the place an answer is matched by (path and the line's trimmed
 * text, so an edit elsewhere in the file never moves it); `id`: stable from the anchor and how many earlier lines of the file read
 * the same; `alt`: the older id, hash(path, title, anchor line text), for when `id` collides. A no-line finding's anchor and ids come
 * from its available path and normalized title (its explanation may be reworded), with identical no-line findings told apart by a count. Any line of a changed file
 * counts, old code as much as new; a finding in an unchanged file (outside `own`, the PR's files the scope keeps) is a nit since
 * GitHub gives it no thread; one in a file the scope leaves out (`left`) is dropped. The result keeps `lost: 0` for callers; no
 * important finding without a place is lost now. `head`: read files from that commit, not the work tree. */
export function place(findings: Cleaned[], root: string, reviewed: Set<string>, own: Set<string> = reviewed, left = new Set<string>(), head?: string | undefined) {
  const out: Placed[] = [];
  const noLine = new Map<string, number>();
  const addNoLine = (f: Cleaned) => {
    const key = `${f.path}\n(no line)\n${identityText(f.title)}`;
    const k = noLine.get(key) ?? 0;
    noLine.set(key, k + 1);
    const { end_line: _e, ...rest } = f;
    out.push({ ...rest, line: 0, id: sha(`${key}\n${k}\nid`), anchor: sha(key), alt: sha(`${key}\nalt`) });
  };
  for (const f of findings) {
    if (left.has(f.path)) continue; // a file the scope leaves out (ignored, generated, a lockfile): no findings asked for
    if (!hasLocation(f)) { if (f.severity === "important") addNoLine(f); continue; }
    const lines = linesOf(root, f.path, reviewed, head);
    // (A regular file at the commit that merely couldn't be read, too large say, is neither deleted nor a link: it is dropped below.)
    if (!lines && reviewed.has(f.path) && !(head && /^100(644|755) /.test(entryAt(root, head, f.path)))) {
      // A file in the change with nothing to read at the head (deleted, or a link): file-level finding at line 1 (the post needs a line). A path outside the change stays dropped.
      const severity = f.severity === "important" && !own.has(f.path) ? "nit" : f.severity;
      const id = sha(`${f.path}\n${f.title.toLowerCase().replace(/\W+/g, " ").trim()}\n`);
      const { end_line: _e, ...rest } = f;
      out.push({ id, anchor: sha(`${f.path}\n(file)`), alt: id, ...rest, line: 1, why: `[on a file this change deletes or makes a link] ${f.why}`, severity });
      continue;
    }
    if (!lines || f.line > lines.length) { if (f.severity === "important") addNoLine(f); continue; }
    const severity = f.severity === "important" && !own.has(f.path) ? "nit" : f.severity;
    const text = lines[f.line - 1]!.trim();
    const k = lines.slice(0, f.line - 1).filter((l) => l.trim() === text).length;
    const alt = sha(`${f.path}\n${f.title.toLowerCase().replace(/\W+/g, " ").trim()}\n${text}`);
    out.push({ id: sha(`${f.path}\n${text}\n${k}\nid`), anchor: sha(`${f.path}\n${text}`), alt, ...f, severity, ...(f.end_line && f.end_line > lines.length ? { end_line: lines.length } : {}) });
  }
  return { placed: out, lost: 0 };
}


/** A diff header's path: git ends an unquoted one holding a space with a tab, and C-quotes one with special characters. */
function headerPath(h: string): string {
  const p = h.replace(/\t$/, "");
  if (!p.startsWith('"')) return p;
  // as: parsed JSON read as its declared shape; its fields are used through defaults and checks
  try { return JSON.parse(p) as string; } catch { return p; }
}

/** The new-side lines a unified diff shows for `path` (added and context lines): where GitHub takes a line comment on the pull request. Only that file's section counts (a pathspec may match more). */
function newSideLines(diff: string, path: string): Set<number> {
  const out = new Set<number>();
  let at = 0, mine = false;
  for (const l of diff.split("\n")) {
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h) at = mine ? Number(h[1]) : 0;
    else if (at && (l.startsWith("+") || l.startsWith(" "))) out.add(at++);
    else if (at && (l.startsWith("-") || l.startsWith("\\"))) continue;
    else {
      at = 0;
      if (l.startsWith("+++ ")) mine = headerPath(l.slice(4)) === `b/${path}`;
      else if (l.startsWith("diff --git ")) mine = false;
    }
  }
  return out;
}

/**
 * Where each finding can sit on the pull request, read from the PR's own diff (merge base to the head, GitHub's three lines of
 * context, renames followed as GitHub shows them): `line` on a line the diff shows, `file` on another line of a file the PR
 * changes (a file-level comment), none for a file the PR doesn't change (the review's body carries it). One diff per file
 * with a finding.
 */
export function placeAll<T extends { path: string; line: number }>(git: Git, base: string, findings: T[]): (T & { place?: "line" | "file" })[] {
  const status = git(["-c", "core.quotePath=false", "diff", "--no-ext-diff", "-M", "--name-status", "-z", base, "HEAD"]).split("\0");
  const from = new Map<string, string | undefined>();
  for (let i = 0; i < status.length; ) {
    const s = status[i] ?? "";
    if (!s) { i++; continue; }
    if (s.startsWith("R") || s.startsWith("C")) { from.set(status[i + 2] ?? "", status[i + 1]); i += 3; }
    else { from.set(status[i + 1] ?? "", undefined); i += 2; }
  }
  const lines = new Map<string, Set<number>>();
  const linesOf = (path: string) => {
    let got = lines.get(path);
    if (!got) {
      const old = from.get(path);
      const paths = [...(old ? [old] : []), path].map((p) => `:(literal)${p}`);
      got = newSideLines(git(["-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-textconv", "--no-color", "-M", "-U3", base, "HEAD", "--", ...paths]), path);
      lines.set(path, got);
    }
    return got;
  };
  return findings.map((f) => (!hasLocation(f) || !from.has(f.path) ? f : { ...f, place: linesOf(f.path).has(f.line) ? ("line" as const) : ("file" as const) }));
}
