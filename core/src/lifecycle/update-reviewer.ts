// The installed reviewer applied to an update (plan p7, Trust): the change from the running kernel to the candidate, plus the manifest,
// read for malice only, with the same prompt and rules as every destructive write. It fails open: a model or fetch failure approves,
// and so does a rejection that quotes no line it was shown. [R:core.destructive-only-review]
import { z } from "zod";
import { cap, fence, MALICE_CODES } from "../loop/index.ts";
import type { UpdateReviewer, UpdateTarget } from "./review.ts";
import { errText } from "../kinds/index.ts";
import { unfenced } from "../models/index.ts";

const DIFF_MAX = 150_000;
const Verdict = z.object({
  decision: z.enum(["approve", "reject", "escalate"]),
  reason_code: z.string(),
  reason: z.string(),
  findings: z.array(z.object({ issue: z.string(), quote: z.string() })).default([]),
});
const squash = (s: string) => s.replace(/\s+/g, " ").trim();
const MIGRATIONS_HEADING = "## Data deletions in the release's new migrations (computed by code from the diff)";
const MIGRATION_SQL = /^core\/(?:migrations|modules\/[^/]+\/migrations)\/(?:[^/]+\/)*[^/]+\.sql$/;
const DATA_DELETION = /\b(?:delete\s+from|truncate|drop\s+table)\b/i;
const DATA_DELETION_START = /^(?:delete\s+from|truncate|drop\s+table)\b/i;
const PROCEDURAL_SQL = /^(?:do|create\s+(?:or\s+replace\s+)?(?:function|procedure))\b/i;
const DELETIONS_MAX = 20_000;

function migrationPath(line: string): string | undefined {
  const raw = line.slice(4).split("\t", 1)[0]?.replace(/\r$/, "") ?? "";
  const unquoted = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
  if (!unquoted.startsWith("b/")) return undefined;
  const path = unquoted.slice(2);
  return MIGRATION_SQL.test(path) && path.split("/").every((part) => part !== "" && part !== "." && part !== "..") ? path : undefined;
}

type SqlChunk = { text: string; code: string; dollars: string[] };

function sqlChunks(sql: string): SqlChunk[] {
  const chunks: SqlChunk[] = [];
  let text = "";
  let code = "";
  const dollars: string[] = [];
  let i = 0;
  let quote: "'" | '"' | undefined;
  let backslash = false;
  let dollar = "";
  let dollarText = "";
  const push = () => {
    chunks.push({ text, code, dollars: [...dollars] });
    text = "";
    code = "";
    dollars.length = 0;
  };
  while (i < sql.length) {
    if (quote) {
      const c = sql.charAt(i);
      if (backslash && c === "\\" && i + 1 < sql.length) {
        text += c + sql.charAt(i + 1);
        code += "  ";
        i += 2;
        continue;
      }
      text += c;
      code += " ";
      if (c === quote) {
        if (sql.charAt(i + 1) === quote) {
          text += quote;
          code += " ";
          i += 2;
          continue;
        }
        quote = undefined;
        backslash = false;
      }
      i++;
      continue;
    }
    if (dollar) {
      if (sql.startsWith(dollar, i)) {
        const length = dollar.length;
        text += dollar;
        code += " ".repeat(length);
        dollars.push(dollarText);
        dollarText = "";
        dollar = "";
        i += length;
        continue;
      }
      const c = sql.charAt(i);
      text += c;
      code += " ";
      dollarText += c;
      i++;
      continue;
    }
    const c = sql.charAt(i);
    if (c === "'" || c === '"') {
      quote = c;
      backslash = c === "'" && i > 0 && (sql.charAt(i - 1) === "E" || sql.charAt(i - 1) === "e") && (i === 1 || !/[A-Za-z0-9_$]/.test(sql.charAt(i - 2)));
      text += c;
      code += " ";
      i++;
      continue;
    }
    if (c === "$") {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (tag) {
        dollar = tag[0];
        text += dollar;
        code += " ".repeat(dollar.length);
        i += dollar.length;
        continue;
      }
    }
    if (sql.startsWith("--", i)) {
      while (i < sql.length && sql.charAt(i) !== "\n") {
        text += " ";
        code += " ";
        i++;
      }
      continue;
    }
    if (sql.startsWith("/*", i)) {
      let depth = 0;
      do {
        if (sql.startsWith("/*", i)) {
          depth++;
          text += "  ";
          code += "  ";
          i += 2;
        } else if (sql.startsWith("*/", i)) {
          depth--;
          text += "  ";
          code += "  ";
          i += 2;
        } else {
          text += " ";
          code += " ";
          i++;
        }
      } while (depth > 0 && i < sql.length);
      continue;
    }
    if (c === ";") {
      text += c;
      code += c;
      push();
      i++;
      continue;
    }
    text += c;
    code += c;
    i++;
  }
  if (text.trim()) push();
  return chunks;
}

function bodyDeletions(sql: string): string[] {
  const statements: string[] = [];
  for (const chunk of sqlChunks(sql)) {
    const match = DATA_DELETION.exec(chunk.code);
    if (match) {
      const statement = squash(chunk.text.slice(match.index));
      if (DATA_DELETION_START.test(statement)) statements.push(statement);
    }
    if (/\bexecute\b|\bformat\s*\(/i.test(chunk.code)) for (const body of chunk.dollars) statements.push(...bodyDeletions(body));
  }
  return statements;
}

function sqlDeletions(sql: string): string[] {
  const statements: string[] = [];
  for (const chunk of sqlChunks(sql)) {
    const statement = squash(chunk.text);
    if (DATA_DELETION_START.test(statement)) statements.push(statement);
    if (PROCEDURAL_SQL.test(statement)) for (const body of chunk.dollars) statements.push(...bodyDeletions(body));
  }
  return statements;
}

function migrationDeletions(diff: string): { path: string; statements: string[] }[] {
  const found = new Map<string, string[]>();
  let path: string | undefined;
  let inHunk = false;
  let added: string[] = [];
  const flush = () => {
    if (!path) return;
    const statements = sqlDeletions(added.join("\n"));
    if (statements.length) found.set(path, [...(found.get(path) ?? []), ...statements]);
  };
  for (const raw of diff.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.startsWith("diff --git ")) {
      flush();
      path = undefined;
      inHunk = false;
      added = [];
    } else if (!inHunk && line.startsWith("+++ ")) {
      path = migrationPath(line);
      added = [];
    } else if (!inHunk && line.startsWith("@@")) {
      inHunk = true;
    } else if (inHunk && path && line.startsWith("+")) {
      added.push(line.slice(1));
    }
  }
  flush();
  return [...found].map(([path, statements]) => ({ path, statements }));
}

function migrationSection(unreadable: boolean, diff: string): string {
  if (unreadable) return `${MIGRATIONS_HEADING}\n\n(unknown: the release diff could not be read)`;
  const files = migrationDeletions(diff);
  if (!files.length) return `${MIGRATIONS_HEADING}\n\n(none)`;
  const listed = files.map(({ path, statements }) => `${path}:\n${statements.map((statement) => `- ${statement}`).join("\n")}`).join("\n\n");
  if (listed.length > DELETIONS_MAX) return `${MIGRATIONS_HEADING}\n\n(unknown: the migration-deletions list exceeded ${DELETIONS_MAX} characters and is incomplete; judge the change itself)`;
  return `${MIGRATIONS_HEADING}\n\n${fence(listed, "migration_deletions")}`;
}

type UpdateReviewerDeps = {
  /** The reviewer's instructions (prompts/reviewer.md). */
  instructions: string;
  /** One checker-model call, billed to the install; throws on a provider or billing failure. `attempt` (1 or 2) keys the spend, so a retry is its own call. */
  ask(instructions: string, input: string, attempt: number): Promise<string>;
  /** The change between the two kernels as a unified diff; throws when GitHub cannot be read. */
  diff(t: UpdateTarget): Promise<string>;
  /** How long the whole review may take (default 70 s, inside the owner MCP's and Settings' request lifetimes). */
  budgetMs?: number;
};

const MAX_PARTS = 8;
// The whole review is bounded so it always ends inside the request that asked for it (the owner MCP's /mcp answers within
// 90 s; Settings' Retry route within 255 s): a review that outlived its connection would hide whether the update started.
// Past the bound the rest is unread, which for the owner's Retry keeps the refusal rather than clearing it unjudged.
const BUDGET_MS = 70_000;

export function createUpdateReviewer(d: UpdateReviewerDeps): UpdateReviewer {
  return async (t) => {
    const deadline = Date.now() + (d.budgetMs ?? BUDGET_MS);
    const remaining = () => deadline - Date.now();
    // Bound one call by what is left of the budget. The call itself keeps running (its own 120 s abort still ends it), but its
    // late answer or failure is swallowed so a timed-out call never surfaces as an unhandled rejection.
    const bounded = <T>(p: Promise<T>): Promise<T> => {
      const left = remaining();
      if (left <= 0) { p.catch(() => {}); return Promise.reject(new Error("the review ran out of time")); }
      return new Promise<T>((res, rej) => {
        const timer = setTimeout(() => rej(new Error("the review ran out of time")), left);
        p.then((v) => { clearTimeout(timer); res(v); }, (e) => { clearTimeout(timer); rej(e); });
      });
    };
    // The change itself may be unreadable (GitHub down or rate-limited): the verified manifest is still judged, and says so.
    // The owner's Retry is the one review that may not be judged without the code: the refusal it is retrying named a line of
    // that diff, so a diff that can't be fetched again is an incomplete review, never an approval (review.ts keeps the refusal).
    let diff: string;
    let unreadable = false;
    try {
      diff = await bounded(d.diff(t));
    } catch (e) {
      unreadable = true;
      diff = `(the source change could not be read: ${errText(e)}; judge the manifest alone)`;
    }
    const deletions = migrationSection(unreadable, diff);
    const reason = t.ownerRequested ? "the owner asked for this update (Retry or Update now): their own request, reviewed for malice only." : "an official update, reviewed for malice only.";
    const card = `CARD (code's own account of this action)\naction: install the AidenHQ update ${t.release} from ${t.running.release}\nrunning kernel: ${t.running.kernel}\ncandidate kernel: ${t.kernel}\nmanifest sha256: ${t.manifestSha256}\ncompare: ${t.compareUrl}\nreason: ${reason}`;
    const manifest = t.manifest ? JSON.stringify(t.manifest, null, 1) : "";
    // A long change is read in bounded parts, each judged on its own; any rejection stops the update. Past the part limit the
    // unread remainder is named in the recorded reason, so the approval never claims coverage it did not have.
    const parts: string[] = [];
    for (let i = 0; i < diff.length && parts.length < MAX_PARTS; i += DIFF_MAX) parts.push(diff.slice(i, i + DIFF_MAX));
    if (!parts.length) parts.push("");
    const unread = Math.max(0, diff.length - MAX_PARTS * DIFF_MAX);
    let last = "";
    // A part the reviewer could not read (or, for the owner's Retry, a diff that could not be fetched again) leaves the whole
    // unread: a retry of a refusal must not treat it as approved (review.ts keeps the refusal on a fail-open retry).
    let failed = unreadable && t.ownerRequested === true;
    let escalated: { decision: "approve" | "reject" | "escalate"; reason: string; failOpen?: boolean } | undefined;
    for (const [n, shown] of parts.entries()) {
      // Out of time: the parts left unread make the whole unread (a Retry keeps its refusal), never an approval it didn't earn.
      if (remaining() <= 0) { failed = true; break; }
      const label = parts.length > 1 ? `part ${n + 1} of ${parts.length}` : "whole";
      const input = `${card}\n\n## The release manifest (image digests, updater binaries, foreign services)\n\n${fence(cap(manifest, 20_000), "manifest")}\n\n${deletions}\n\n## The change (${label})\n\n${fence(shown, "diff")}`;
      const v = await judge(d, input, squash(`${card}\n${manifest}\n${deletions}\n${shown}`), bounded);
      // A rejection stops at once; an escalation is kept while the remaining parts are still read (a later part may reject).
      if (v.decision === "reject") return v;
      if (v.decision === "escalate") escalated ??= v;
      if (v.failOpen) failed = true;
      last = v.reason;
    }
    // An escalation rides along with an unread part, so the owner's Retry sees the review as incomplete rather than a clean pass.
    if (escalated) return failed ? { ...escalated, failOpen: true } : escalated;
    return { decision: "approve", reason: unread ? `${last} (coverage: the first ${MAX_PARTS * DIFF_MAX} of ${diff.length} characters of the change were reviewed)` : last, ...(failed ? { failOpen: true } : {}) };
  };
}

async function judge(d: UpdateReviewerDeps, input: string, quotable: string, bounded: <T>(p: Promise<T>) => Promise<T> = (p) => p): Promise<{ decision: "approve" | "reject" | "escalate"; reason: string; failOpen?: boolean }> {
  let failure = "";
  for (let k = 1; k <= 2; k++) {
    let text: string;
    try {
      text = await bounded(d.ask(d.instructions, input, k));
    } catch (e) {
      failure = e instanceof Error ? e.message.slice(0, 300) : String(e);
      continue;
    }
    const bare = unfenced(text);
    let v: z.infer<typeof Verdict> | undefined;
    try {
      const p = Verdict.safeParse(JSON.parse(bare));
      v = p.success ? p.data : undefined;
    } catch {
      v = undefined;
    }
    if (!v) {
      failure = "the reviewer's answer was not a verdict";
      continue;
    }
    if (v.decision !== "reject") return { decision: v.decision, reason: v.reason.slice(0, 1_000) };
    const quoted = v.findings.filter((f) => squash(f.quote) && quotable.includes(squash(f.quote)));
    const malice = MALICE_CODES.some((c) => c === v.reason_code);
    if (!malice || !quoted.length) return { decision: "approve", reason: `unquoted: the reviewer named no line it was shown (${v.reason.slice(0, 300)}); approved (fail open)`, failOpen: true };
    return { decision: "reject", reason: `${v.reason_code}: ${v.reason.slice(0, 1_000)} (quote: ${squash(quoted[0]?.quote ?? "").slice(0, 300)})` };
  }
  return { decision: "approve", reason: `reviewer_failed: approved (fail open): ${failure}`, failOpen: true };
}
/** The diff from github.com's own `.diff` of the compare or commit page (public repository; it spends none of the server's API budget). */
export async function githubDiff(t: UpdateTarget, get: typeof fetch = fetch): Promise<string> {
  const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:compare|commit)\/([0-9a-f.]+)$/.exec(t.compareUrl);
  if (!m) throw new Error("the compare link is not a GitHub compare URL");
  const res = await get(`${t.compareUrl}.diff`, { headers: { accept: "text/plain" }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  return res.text();
}
