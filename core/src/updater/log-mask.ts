// A container's log tail becomes a metric label, so it leaves the host: every agent the monitoring connection serves can
// query it and Prometheus keeps it. The values a log line leaks are masked before the tail is published. The updater is
// compiled on its own (it imports only its own files and core/src/kinds), so this holds the shapes core/src/sources/mask.ts
// scrubs, plus a connection string's password and the values a PostgreSQL error repeats; a new credential shape there belongs
// here too. It masks values, never a whole line: the error class and the column still name the cause.
const LOG_MASK = "[secret masked]";

const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
const PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:Private|Preshared)Key\s*=\s*[A-Za-z0-9+/]{42,44}={0,2}/gi,
  /\bsk-ant-[A-Za-z0-9_-]{20,}/g,
  /\bsk-or-[A-Za-z0-9_-]{20,}/g,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{50,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bxapp-[A-Za-z0-9-]{10,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bAIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g,
  /\bahq[a-z]_[A-Za-z0-9_.-]{16,}/g, // the kernel's own agent, capability and sandbox tokens
  JWT,
  /\b\d{8,10}:AA[A-Za-z0-9_-]{33}(?![A-Za-z0-9_-])/g, // a Telegram bot token
];

// A pre-authenticated link carries its credential in its query.
const SIGNED = /((?:^|[?&])(?:sig|signature|tempauth|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature|x-goog-credential|access_token|token|code)=)((?!\[secret masked\])[^&"'\s<>]+)/gi;
// `scheme://user:password@host`: the password only, so the host the line connects to stays readable. A password is
// printed raw with `/` or `@` in it, so the delimiter is the `@` a host can follow (the last one), not the first.
const USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/[^/\s:@"']+:)((?!\[secret masked\])[^\s"']+)(@)(?=(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9_.-]+)(?::\d+)?(?:[/?#\s"',;)}\]&]|$))/gi;
const BEARER = /\b(Bearer|Basic)\s+((?!\[secret masked\])[A-Za-z0-9._~+/=-]{16,})/gi;
const KEYS = "(?:authori[sz]ation|set-cookie|cookie|passw(?:or)?d|secret|client_secret|api[_-]?key|private[_-]?key|(?:access_|refresh_|auth_|id_)?token)";
const JSON_SECRET = new RegExp(`("${KEYS}"\\s*:\\s*)("(?:[^"\\\\]|\\\\.)*?")`, "gi");
// A JSON document serialized inside a log line escapes its members' quotes: `\"password\":\"...\"` is a member too. The
// closing escaped quote ends the value, whatever follows it (`}`, `]`, `)`, `&` or the line's end).
const ESCAPED_JSON_SECRET = new RegExp(String.raw`(\\+"${KEYS}\\+"\s*:\s*\\+")((?:[^"\\]|\\.)*?)(\\+")`, "gi");

// `password=…`, `secret: …`, `api_key = "…"` (any value, quoted ones may hold anything but their quote): the value is
// masked, the name and the delimiters stay. Found in linear time: a single regex retries its leading class at every word
// boundary of a run, which is quadratic on a long hyphenated line.
const CREDENTIAL_WORD = /password|passwd|secret|token|api[_-]?key/gi;
const ASSIGNED = /[A-Za-z0-9_-]*["'`]?\s*[:=]\s*("[^"\n]+"|'[^'\n]+'|`[^`\n]+`|[^\s"'`,;]+)/y;
const NAME_RUN = /[A-Za-z0-9_-]*/y;
// A placeholder or code reference is not a credential: `token: ${process.env.GITHUB_TOKEN}`, `password: <your-password>`.
const REFERENCE = /^(?:\$\{[^{}]*\}$|\$[A-Z_][A-Z0-9_]*$|\$\(|%[A-Za-z_]\w*%|\{\{|<[^<>]*>$|(?:process|import|os|env|config|settings|options|props|this|ctx|context|secrets|secret|vars)\.[A-Za-z_$][\w$.]*$)/;

function maskAssigned(text: string): string {
  const word = new RegExp(CREDENTIAL_WORD);
  const assigned = new RegExp(ASSIGNED);
  const run = new RegExp(NAME_RUN);
  let done = "";
  let from = 0;
  while (word.exec(text)) {
    assigned.lastIndex = word.lastIndex;
    const m = assigned.exec(text);
    if (!m) {
      run.lastIndex = word.lastIndex;
      run.exec(text);
      word.lastIndex = run.lastIndex;
      continue;
    }
    const value = m[1] ?? "";
    const start = assigned.lastIndex - value.length;
    word.lastIndex = assigned.lastIndex;
    const plain = /^["'`]/.test(value) ? value.slice(1, -1) : value;
    if (value.includes(LOG_MASK) || REFERENCE.test(plain)) continue;
    const q = /^["'`]/.test(value) ? value.charAt(0) : "";
    done += `${text.slice(from, start)}${q}${LOG_MASK}${q}`;
    from = assigned.lastIndex;
  }
  return done + text.slice(from);
}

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
  let out = text;
  for (const p of PATTERNS) out = out.replace(p, LOG_MASK);
  out = out
    .replace(SIGNED, (_m, name: string) => `${name}${LOG_MASK}`)
    .replace(USERINFO, (_m, lead: string, _pw: string, at: string) => `${lead}${LOG_MASK}${at}`)
    .replace(BEARER, (_m, scheme: string) => `${scheme} ${LOG_MASK}`)
    .replace(ESCAPED_JSON_SECRET, (_m, name: string, _value: string, close: string) => `${name}${LOG_MASK}${close}`)
    .replace(JSON_SECRET, (_m, name: string) => `${name}"${LOG_MASK}"`);
  return maskSql(maskAssigned(out));
}
