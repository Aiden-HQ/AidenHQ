import { MASK as LOG_MASK, SECRET_KEYS, maskAssignments, maskBearer, maskLog } from "../kinds/index.ts";

// A container's log tail becomes a metric label, so it leaves the host: every agent the monitoring connection serves can
// query it and Prometheus keeps it. The values a log line leaks are masked before the tail is published: kinds' log strength,
// plus a connection string's password, short assigned values and the values a PostgreSQL error repeats. It masks values,
// never a whole line: the error class and the column still name the cause.

// `scheme://user:password@host`: the password only, so the host the line connects to stays readable. A password is
// printed raw with `/` or `@` in it, so the delimiter is the `@` a host can follow (the last one), not the first.
const USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/[^/\s:@"']+:)((?!\[secret masked\])[^\s"']+)(@)(?=(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9_.-]+)(?::\d+)?(?:[/?#\s"',;)}\]&]|$))/gi;
// An escaped JSON member's closing escaped quote ends its value, whatever follows it (`]`, `)`, `&` or the line's end).
const ESCAPED_JSON_SECRET = new RegExp(String.raw`(\\+"${SECRET_KEYS}\\+"\s*:\s*\\+")((?:[^"\\]|\\.)*?)(\\+")`, "gi");

/** A value a PostgreSQL error repeats: a quoted literal, `Key (col)=(value)`, `$1 = value`, or a whole failing row. The
 *  error class and the column names name the cause; these values are private even when the error is not. */
function maskSqlValues(body: string): string {
  return body
    .replace(/'([^']|'')*'/g, `'${LOG_MASK}'`)
    .replace(/(Failing row contains\s*)\([^\n]*\)/gi, `$1(${LOG_MASK})`)
    .replace(/(\)=)\([^)]*\)/g, `$1(${LOG_MASK})`)
    .replace(/(\$\d+\s*=\s*)(?!\[secret masked\])[^,\s;]+/g, `$1${LOG_MASK}`);
}

// A STATEMENT may run on past its first line, and Docker may stamp each of those lines; once a line names a PostgreSQL
// marker, every value after it in the tail is private, so masking runs to the end rather than guessing where the entry did.
const SQL_MARKER = /\b(?:DETAIL|STATEMENT|HINT|QUERY|CONTEXT):[ \t]+/i;

function maskSql(text: string): string {
  let inSql = false;
  return text.split("\n").map((line) => {
    const marker = SQL_MARKER.exec(line);
    if (marker) inSql = true;
    if (!inSql) return line;
    const start = marker === null ? 0 : (marker.index ?? 0) + marker[0].length;
    return `${line.slice(0, start)}${maskSqlValues(line.slice(start))}`;
  }).join("\n");
}

/** The text a metric label may carry: every credential shape masked, and a SQL error's values masked. */
export function maskLogText(text: string): string {
  // Bearer values before the assignment rule, so an assigned value never swallows a bearer scheme and leaves its value.
  const out = maskLog(maskBearer(text.replace(USERINFO, (_m, lead: string, _pw: string, at: string) => `${lead}${LOG_MASK}${at}`))).replace(ESCAPED_JSON_SECRET, (_m, name: string, _value: string, close: string) => `${name}${LOG_MASK}${close}`);
  return maskSql(maskAssignments(out, 1));
}
