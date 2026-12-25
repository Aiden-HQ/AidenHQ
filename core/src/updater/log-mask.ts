import { MASK as LOG_MASK, maskAssignments, maskLog } from "../kinds/index.ts";

// A container's log tail becomes a metric label, so it leaves the host: every agent the monitoring connection serves can
// query it and Prometheus keeps it. The values a log line leaks are masked before the tail is published: kinds' log strength,
// plus short assigned values and the values a PostgreSQL error repeats. It masks values, never a whole line: the error class
// and the column still name the cause.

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
  return maskSql(maskAssignments(maskLog(text), 1));
}
