// ClickHouse's query rules, copied from modules/clickhouse/connections/clickhouse-mcp/src/policy.ts: on top of the hosted
// tool's SELECT-only rule (which runs under the owner's identity, which can write), one read statement that stays inside
// the database, and a capped timeout.

// Whatever the caller asks: production is shared.
export const MAX_TIMEOUT_SECONDS = 120;

/**
 * Table functions that reach outside the database: a SELECT through one of them can send data
 * anywhere (`url('https://…/?d=' || secret)`) or read the server's files. ClickHouse calls them from
 * any SELECT, so they are refused by name, along with their *Cluster and engine-specific variants.
 */
const EXTERNAL = /\b(url\w*|s3\w*|gcs\w*|oss\w*|cosn?|azure\w*|remote\w*|mysql\w*|postgresql\w*|mongodb\w*|redis\w*|jdbc|odbc|hdfs\w*|file\w*|executable\w*|iceberg\w*|deltalake\w*|hudi\w*|paimon\w*|hive\w*|sqlite|ytsaurus|arrowflight\w*|kafka|nats|rabbitmq|input)\s*\(/i;

const READ_START = /^(select|with|show|describe|desc|explain|exists)\b/i;

export class QueryRefused extends Error {}

/** What ClickHouse's lexer skips as whitespace (ASCII, and the Unicode spaces of skipWhitespacesUTF8), so none hides `url (`. */
const SPACE = /[\t\n\v\f\r \u0085\u00a0\u180e\u2000-\u200d\u2028\u2029\u202f\u205f\u2060\u3000\ufeff]/;
const WORD = /[A-Za-z0-9_]/;

/**
 * The query as ClickHouse reads it (src/Parsers/Lexer.cpp), without comments, with string literals emptied (so their text
 * can't hide or fake a keyword) and quoted identifiers unquoted (so `url`(…) is still url(…)). It mirrors the lexer's
 * tokens that can hide text: `--`, `//`, `# ` and `#!` comments, nested block comments, '…' strings (and x'…', b'…'),
 * "…" and `…` identifiers, ‘…’ strings and “…” identifiers, and $$…$$ or $tag$…$tag$ heredoc strings. A `$` anywhere
 * else, and the two spots where the lexer's number rules decide what follows, are refused rather than guessed.
 */
export function normalize(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const c = sql[i]!;
    const two = sql.slice(i, i + 2);
    if (two === "--" || two === "//" || two === "# " || two === "#!") {
      const end = sql.indexOf("\n", i);
      i = end < 0 ? sql.length : end;
      out += " ";
    } else if (c === "#") {
      throw new QueryRefused("# starts a comment only when a space or ! follows it");
    } else if (two === "/*") {
      // ClickHouse nests block comments.
      let depth = 0;
      while (i < sql.length) {
        if (sql.startsWith("/*", i)) (depth++, (i += 2));
        else if (sql.startsWith("*/", i)) {
          i += 2;
          if (--depth === 0) break;
        } else i++;
      }
      if (depth > 0) throw new QueryRefused("unterminated comment");
      out += " ";
    } else if (c === "'" || c === '"' || c === "`") {
      let j = i + 1;
      let text = "";
      for (; j < sql.length; j++) {
        // ClickHouse decodes a name's escapes (\x75rl is url) before it looks the name up: only strings may hold one.
        if (sql[j] === "\\" && c !== "'") throw new QueryRefused("a quoted name can't hold a backslash escape");
        if (sql[j] === "\\") (text += sql[j + 1] ?? ""), j++;
        else if (sql[j] === c && sql[j + 1] === c) (text += c), j++;
        else if (sql[j] === c) break;
        else text += sql[j];
      }
      if (j >= sql.length) throw new QueryRefused("unterminated quote");
      out += c === "'" ? "''" : text;
      i = j + 1;
    } else if (c === "\u2018" || c === "\u201c") {
      // ‘string’ and “identifier”: no escapes, each ends at its own closing mark.
      const end = sql.indexOf(c === "\u2018" ? "\u2019" : "\u201d", i + 1);
      if (end < 0) throw new QueryRefused("unterminated quote");
      out += c === "\u2018" ? "''" : sql.slice(i + 1, end);
      i = end + 1;
    } else if (c === "$") {
      // A heredoc opens only where a token starts: a name's own `$` is consumed with the name below, and a number's is refused.
      const tag = /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(i))?.[0];
      const end = tag ? sql.indexOf(tag, i + tag.length) : -1;
      if (!tag || end < 0) throw new QueryRefused("$ is allowed only in a $$…$$ or $tag$…$tag$ string");
      out += "''";
      i = end + tag.length;
    } else if (/[A-Za-z_]/.test(c)) {
      // A name: ClickHouse reads its `$` as part of it.
      let j = i + 1;
      while (j < sql.length && (WORD.test(sql[j]!) || sql[j] === "$")) j++;
      out += sql.slice(i, j);
      i = j;
    } else if (/[0-9]/.test(c)) {
      // A number (with any name glued to it). Where it ends decides whether a `$` after it opens a heredoc, and whether an
      // exponent's sign is the first `-` of a `--` comment: neither is read here, so both are refused.
      let j = i + 1;
      while (j < sql.length && (WORD.test(sql[j]!) || sql[j] === ".")) j++;
      if (sql[j] === "$") throw new QueryRefused("$ is allowed only in a $$…$$ or $tag$…$tag$ string");
      if (/[eEpP]$/.test(sql.slice(i, j)) && sql.startsWith("--", j)) throw new QueryRefused("put a space between a number and a -- comment");
      out += sql.slice(i, j);
      i = j;
    } else {
      out += SPACE.test(c) ? " " : c;
      i++;
    }
  }
  return out.replace(/\s+/g, " ").trim();
}

/**
 * On top of the hosted tool's SELECT-only rule (which runs under the user's own identity, which can write).
 */
export function checkQuery(sql: string): void {
  const q = normalize(sql).replace(/;\s*$/, "");
  if (!q) throw new QueryRefused("empty query");
  if (q.includes(";")) throw new QueryRefused("one statement per query");
  if (!READ_START.test(q.replace(/^\(+\s*/, ""))) throw new QueryRefused("only SELECT, WITH, SHOW, DESCRIBE, EXPLAIN and EXISTS queries are allowed");
  const ext = EXTERNAL.exec(q);
  if (ext) throw new QueryRefused(`the table function ${ext[1]}() reaches outside the database and isn't allowed`);
  if (/\bsettings\s+\w+\s*=/i.test(q)) throw new QueryRefused("SETTINGS overrides aren't allowed");
  if (/\binto\s+outfile\b/i.test(q)) throw new QueryRefused("INTO OUTFILE isn't allowed");
}

/**
 * Throws QueryRefused with a reason the agent can act on.
 */
export function checkCall(name: string, args: Record<string, unknown>): Record<string, unknown> {
  if (name !== "run_select_query") return args;
  if (typeof args.query !== "string") throw new QueryRefused("query must be a string");
  checkQuery(args.query);
  const asked = Number(args.timeoutSeconds);
  return { ...args, timeoutSeconds: Number.isFinite(asked) && asked > 0 ? Math.min(Math.floor(asked), MAX_TIMEOUT_SECONDS) : MAX_TIMEOUT_SECONDS };
}

export const MAX_RESULT_CHARS = 200_000;

/** A long answer cut to its first characters, with a note on how to ask for less. */
export function truncateResult(result: unknown, max = MAX_RESULT_CHARS): unknown {
  const text = typeof result === "string" ? result : JSON.stringify(result);
  if (text.length <= max) return result;
  return `${text.slice(0, max)}\n[AidenHQ cut this answer at ${max} characters. Aggregate, select fewer columns or add a LIMIT.]`;
}
