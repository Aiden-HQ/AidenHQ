import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import type { Config } from "../config.js";
import { ConflictError, UserFacingError } from "../util/errors.js";
import { sha256 } from "../util/ids.js";
import { isWithin, resolveVaultPath, walkMarkdown } from "../util/paths.js";

interface NoteSnapshot {
  path: string;
  content: string;
  version: string;
}

interface VaultEntry {
  path: string;
  mtime: string; // ISO 8601 UTC
  size: number; // bytes
  hash?: string; // sha256 hex, only when requested
}

interface ListOptions {
  /** Only notes whose mtime is at or after this instant (ISO 8601). */
  since?: string;
  /** Only notes whose vault-relative path starts with this prefix. */
  prefix?: string;
  /** Only notes whose path sorts strictly after this one (paging). */
  after?: string;
  /** Include a sha256 of each note's bytes (reads every listed file). */
  hash?: boolean;
  limit?: number;
}

const DEFAULT_LIST_LIMIT = 200;
const MAX_LIST_LIMIT = 1000;

export interface Heading {
  level: number;
  text: string;
  line: number; // 0-based
}

export type AppendResult =
  | { status: "written"; version: string; attempts: number }
  | { status: "exists" };

/** Hook for tests: runs after the pre-image is read and before the commit check. */
type BeforeCommitHook = (absPath: string, attempt: number) => void;

const MAX_NOTE_BYTES = 5 * 1024 * 1024;

/**
 * Restricted Obsidian vault access. All writes go through this class:
 *  - paths must be inside configured write roots (symlinks resolved);
 *  - new notes are created exclusively (never overwrite);
 *  - existing notes only receive insertions, applied with an optimistic version check
 *    and an atomic rename, and verified to preserve every byte of the pre-image.
 * There is no delete, move or replace operation.
 */
export class Vault {
  beforeCommit?: BeforeCommitHook;

  constructor(private readonly cfg: Config["vault"]) {}

  get root(): string {
    return this.cfg.root;
  }

  available(): boolean {
    try {
      return statSync(this.cfg.root).isDirectory();
    } catch {
      return false;
    }
  }

  private resolveRead(rel: string): { abs: string; rel: string } {
    return resolveVaultPath(this.cfg.root, rel, this.cfg.read_roots);
  }

  private resolveWrite(rel: string): { abs: string; rel: string } {
    if (!rel.toLowerCase().endsWith(".md")) throw new UserFacingError("Only .md notes can be written", "path_rejected");
    return resolveVaultPath(this.cfg.root, rel, this.cfg.write_roots);
  }

  exists(rel: string): boolean {
    return existsSync(this.resolveRead(rel).abs);
  }

  read(rel: string): NoteSnapshot {
    const { abs, rel: normalized } = this.resolveRead(rel);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(abs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new UserFacingError("Not found", "not_found");
      throw err;
    }
    if (!st.isFile()) throw new UserFacingError("Not a file", "not_found");
    if (st.size > MAX_NOTE_BYTES) throw new UserFacingError("Note too large", "too_large");
    const content = readFileSync(abs, "utf8");
    return { path: normalized, content, version: sha256(content) };
  }

  documentMap(rel: string): { path: string; version: string; headings: Heading[]; frontmatter: boolean } {
    const snap = this.read(rel);
    return { path: snap.path, version: snap.version, headings: parseHeadings(snap.content), frontmatter: snap.content.startsWith("---\n") };
  }

  search(query: string, limit = this.cfg.max_search_results): { path: string; matches: { line: number; text: string }[] }[] {
    const q = query.trim().toLowerCase();
    if (q.length < 2) throw new UserFacingError("Query too short", "bad_request");
    const results: { path: string; matches: { line: number; text: string }[] }[] = [];
    const realRoot = realpathSync(this.cfg.root);
    for (const dir of this.cfg.read_roots) {
      const candidate = join(realRoot, dir);
      if (!existsSync(candidate)) continue;
      const absDir = realpathSync(candidate);
      if (!isWithin(realRoot, absDir)) continue;
      for (const file of walkMarkdown(absDir)) {
        if (results.length >= limit) return results;
        const rel = relative(realRoot, file).split("\\").join("/");
        const nameHit = basename(file).toLowerCase().includes(q);
        let content: string;
        try {
          if (statSync(file).size > MAX_NOTE_BYTES) continue;
          content = readFileSync(file, "utf8");
        } catch {
          continue;
        }
        const matches: { line: number; text: string }[] = [];
        const lines = content.split("\n");
        for (let i = 0; i < lines.length && matches.length < 3; i++) {
          if (lines[i]!.toLowerCase().includes(q)) matches.push({ line: i + 1, text: lines[i]!.slice(0, 240) });
        }
        if (nameHit || matches.length) results.push({ path: rel, matches });
      }
    }
    return results;
  }

  /** Read-only listing of every note under the read roots: path, mtime, size, and an opt-in content hash. Sorted by path; page with `after` when `more`. */
  list(options: ListOptions = {}): { entries: VaultEntry[]; more: boolean } {
    const limit = options.limit ?? DEFAULT_LIST_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) throw new UserFacingError("Limit out of range", "bad_request");
    let sinceMs: number | undefined;
    if (options.since !== undefined) {
      sinceMs = Date.parse(options.since);
      if (!Number.isFinite(sinceMs)) throw new UserFacingError("since is not an ISO 8601 instant", "bad_request");
    }
    const prefix = options.prefix === undefined ? undefined : normalizePrefix(options.prefix);
    const after = options.after === undefined ? undefined : options.after.split("\\").join("/");
    const realRoot = realpathSync(this.cfg.root);
    const found: { rel: string; abs: string }[] = [];
    for (const dir of this.cfg.read_roots) {
      const candidate = join(realRoot, dir);
      if (!existsSync(candidate)) continue;
      const absDir = realpathSync(candidate);
      if (!isWithin(realRoot, absDir)) continue;
      for (const file of walkMarkdown(absDir)) {
        if (!isWithin(realRoot, file)) continue;
        const rel = relative(realRoot, file).split("\\").join("/");
        if (prefix !== undefined && !rel.startsWith(prefix)) continue;
        found.push({ rel, abs: file });
      }
    }
    found.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
    const out: VaultEntry[] = [];
    for (const { rel, abs } of found) {
      if (out.length > limit) break;
      if (after !== undefined && rel <= after) continue;
      let st: ReturnType<typeof statSync>;
      try {
        st = statSync(abs);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      if (sinceMs !== undefined && st.mtimeMs < sinceMs) continue;
      const entry: VaultEntry = { path: rel, mtime: new Date(st.mtimeMs).toISOString(), size: st.size };
      if (options.hash) {
        try {
          entry.hash = sha256(readFileSync(abs));
        } catch {
          continue;
        }
      }
      out.push(entry);
    }
    return { entries: out.slice(0, limit), more: out.length > limit };
  }

  createNote(rel: string, content: string): NoteSnapshot {
    const { abs, rel: normalized } = this.resolveWrite(rel);
    mkdirSync(dirname(abs), { recursive: true });
    // Re-validate after mkdir in case a directory symlink was introduced.
    const recheck = this.resolveWrite(normalized);
    if (recheck.abs !== abs) throw new UserFacingError("Path changed during creation", "path_rejected");
    const fd = openSync(abs, "wx", 0o644);
    try {
      writeSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return { path: normalized, content, version: sha256(content) };
  }

  replaceIfUnchanged(rel: string, expectedVersion: string, content: string): NoteSnapshot {
    const { abs, rel: normalized } = this.resolveWrite(rel);
    this.atomicCommit(abs, expectedVersion, content, 1);
    return { path: normalized, content, version: sha256(content) };
  }

  /** Inserts `entry` at the end of the level-2 `heading` section (appended if missing); idempotent via `marker`. On a version conflict: re-read, recompute, retry once, then throw ConflictError. */
  appendUnderHeading(rel: string, heading: string, entry: string, marker: string): AppendResult {
    const { abs } = this.resolveWrite(rel);
    if (!existsSync(abs)) throw new UserFacingError(`Target note does not exist: ${rel}`, "not_found");
    for (let attempt = 1; attempt <= 2; attempt++) {
      const before = readFileSync(abs, "utf8");
      if (before.includes(marker)) return { status: "exists" };
      const { content, insertAt, inserted } = insertUnderHeading(before, heading, entry);
      // Verify the pre-image is preserved byte-for-byte around the insertion.
      if (content.slice(0, insertAt) + content.slice(insertAt + inserted.length) !== before) {
        throw new Error("internal: insertion would alter existing content");
      }
      try {
        this.atomicCommit(abs, sha256(before), content, attempt);
        return { status: "written", version: sha256(content), attempts: attempt };
      } catch (err) {
        if (err instanceof ConflictError && attempt < 2) continue;
        throw err;
      }
    }
    throw new ConflictError("unreachable");
  }

  editNote(rel: string, edit: (content: string) => string): NoteSnapshot | null {
    const { abs, rel: normalized } = this.resolveWrite(rel);
    for (let attempt = 1; attempt <= 2; attempt++) {
      const before = readFileSync(abs, "utf8");
      const after = edit(before);
      if (after === before) return null;
      try {
        this.atomicCommit(abs, sha256(before), after, attempt);
        return { path: normalized, content: after, version: sha256(after) };
      } catch (err) {
        if (err instanceof ConflictError && attempt < 2) continue;
        throw err;
      }
    }
    return null;
  }

  private atomicCommit(abs: string, expectedVersion: string, content: string, attempt: number): void {
    const tmp = join(dirname(abs), `.${basename(abs)}.aidenhq-${randomBytes(6).toString("hex")}.tmp`);
    const mode = statSync(abs).mode & 0o777;
    const fd = openSync(tmp, "wx", mode);
    try {
      writeSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      this.beforeCommit?.(abs, attempt);
      const current = readFileSync(abs, "utf8");
      if (sha256(current) !== expectedVersion) {
        throw new ConflictError(`Note changed while writing: ${basename(abs)}`);
      }
      renameSync(tmp, abs);
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        /* ignore: already renamed or gone */
      }
      throw err;
    }
  }

}

function normalizePrefix(raw: string): string {
  const trimmed = raw.split("\\").join("/").replace(/^\/+/, "");
  const segments = trimmed.split("/").filter((s) => s.length > 0);
  if (segments.some((s) => s === "." || s === "..")) throw new UserFacingError("Invalid prefix", "bad_request");
  return segments.length ? `${segments.join("/")}/` : "";
}

function parseHeadings(content: string): Heading[] {
  const out: Heading[] = [];
  let inFence = false;
  let inFrontmatter = content.startsWith("---\n");
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (inFrontmatter) {
      if (i > 0 && line.trim() === "---") inFrontmatter = false;
      continue;
    }
    if (/^(```|~~~)/.test(line.trim())) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (m) out.push({ level: m[1]!.length, text: m[2]!, line: i });
  }
  return out;
}

function insertUnderHeading(
  content: string,
  heading: string,
  entry: string,
): { content: string; createdHeading: boolean; insertAt: number; inserted: string } {
  const headings = parseHeadings(content);
  const target = headings.find((h) => h.level === 2 && h.text.trim().toLowerCase() === heading.trim().toLowerCase());
  const body = entry.replace(/\s+$/, "") + "\n";

  if (!target) {
    const sep = content.length === 0 ? "" : content.endsWith("\n\n") ? "" : content.endsWith("\n") ? "\n" : "\n\n";
    const inserted = `${sep}## ${heading}\n\n${body}`;
    return { content: content + inserted, createdHeading: true, insertAt: content.length, inserted };
  }

  // End of section = next heading of level <= 2, or end of file.
  const next = headings.find((h) => h.line > target.line && h.level <= 2);
  const lines = content.split("\n");
  const offsetOfLine = (n: number): number => lines.slice(0, n).reduce((acc, l) => acc + l.length + 1, 0);
  let insertAt = next ? offsetOfLine(next.line) : content.length;
  let prefix = content.slice(0, insertAt);
  while (prefix.endsWith("\n\n")) {
    prefix = prefix.slice(0, -1);
    insertAt--;
  }
  const before = content.slice(0, insertAt);
  const lead = before.endsWith("\n") ? "\n" : "\n\n";
  const trail = next && !content.slice(insertAt).startsWith("\n") ? "\n" : "";
  const inserted = `${lead}${body}${trail}`;
  return { content: before + inserted + content.slice(insertAt), createdHeading: false, insertAt, inserted };
}
