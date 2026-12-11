// The tape scrubber: the capture's pinned secret detector (kernel/src/mask-secrets.ts at the instance's pin, as
// docs/product-history/baselines/capture.md scrubs), plus the bearer and basic-auth values and JSON members under a
// credential-named key, which it misses. A recorded vendor exchange passes it before it is written, and a replayed
// request's key passes it before it is looked up, so both sides match.
export const MASK = "[secret masked]";

// Values shorter than this are never tracked as secrets: they are ordinary words ("false", "none") as often as not, and
// a short secret sent back by a replayed mapper misses its recorded answer loudly.
export const TRACKED = 8;

/** Replaces each known value in `text` with the mask, in its plain and its JSON-escaped spelling, longest first (a short
 *  one may sit inside a longer one). Text is never re-serialized, so a vendor's numbers and spelling stay exact. */
export function maskValues(text: string, values: Iterable<string>): string {
  let out = text;
  for (const m of [...new Set(values)].filter((x) => x.length >= TRACKED).sort((x, y) => y.length - x.length)) {
    out = out.split(m).join(MASK);
    const escaped = JSON.stringify(m).slice(1, -1);
    if (escaped !== m) out = out.split(escaped).join(MASK);
  }
  return out;
}

/** The values a stored secret holds: a JSON document's string leaves, or the value itself (a plain one, or a number no
 *  leaf carries). */
export function secretValues(raw: string): string[] {
  const out: string[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) for (const x of v) walk(x);
    else if (v !== null && typeof v === "object") for (const x of Object.values(v)) walk(x);
  };
  try {
    walk(JSON.parse(raw));
  } catch {
    out.push(raw);
  }
  if (!out.length) out.push(raw);
  return out;
}

const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
const PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\bPrivateKey\s*=\s*[A-Za-z0-9+/]{42,44}={0,2}/gi, // WireGuard (also PresharedKey below)
  /\bPresharedKey\s*=\s*[A-Za-z0-9+/]{42,44}={0,2}/gi,
  /\bsk-ant-[A-Za-z0-9_-]{20,}/g,
  /\bsk-or-[A-Za-z0-9_-]{20,}/g,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{50,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bxapp-[A-Za-z0-9-]{10,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bAIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g,
  // The kernel's own credentials (an agent, capability, sandbox, invite or job token): never a log's to keep.
  /\bahq[a-z]_[A-Za-z0-9_.-]{16,}/g,
  JWT,
  /\b\d{8,10}:AA[A-Za-z0-9_-]{33}(?![A-Za-z0-9_-])/g, // Telegram bot token
];

// A pre-authenticated link (a signed download URL) carries its credential in its query: the value is masked.
const SIGNED = /((?:^|[?&])(?:sig|signature|tempauth|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature|x-goog-credential|access_token|token|code)=)((?!\[secret masked\])[^&"'\s<>]+)/gi;
const BEARER = /\b(Bearer|Basic)\s+((?!\[secret masked\])[A-Za-z0-9._~+/=-]{16,})/gi;
const KEYS = "(?:authori[sz]ation|set-cookie|cookie|passw(?:or)?d|secret|client_secret|api[_-]?key|private[_-]?key|(?:access_|refresh_|auth_|id_)?token)";
const JSON_SECRET = new RegExp(`("${KEYS}"\\s*:\\s*)("(?:[^"\\\\]|\\\\.)*?")`, "gi");
// A JSON document serialized inside a log line's string escapes its members' quotes: `\"password\":\"...\"` is a member too.
const ESCAPED_JSON_SECRET = new RegExp(String.raw`(\\+"${KEYS}\\+"\s*:\s*\\+")((?:[^"\\]|\\.)*?)(\\+")(?=\s*[,}]|$)`, "gi");

// `found`, when given, hears each original value masked (a tape uses it to mask the same value wherever it comes back).
export function maskSecrets(text: string, found?: (original: string) => void): string {
  const hide = (original: string) => {
    found?.(original);
    return MASK;
  };
  let out = text;
  for (const p of PATTERNS) out = out.replace(p, hide);
  // A link's signed parameters first, so the generic assignment rule never swallows the parameters after them.
  out = out.replace(SIGNED, (_m, name: string, value: string) => `${name}${hide(value)}`);
  let masked = "";
  let from = 0;
  for (const { at, value } of assignments(out)) {
    if (value.includes(MASK)) continue;
    const q = /^["'`]/.test(value) ? value[0] : "";
    masked += `${out.slice(from, at)}${q}${hide(q ? value.slice(1, -1) : value)}${q}`;
    from = at + value.length;
  }
  out = masked + out.slice(from);
  return out
    .replace(BEARER, (_m, scheme: string, value: string) => `${scheme} ${hide(value)}`)
    .replace(ESCAPED_JSON_SECRET, (_m, name: string, value: string, close: string) => `${name}${hide(value)}${close}`)
    .replace(JSON_SECRET, (_m, name: string, value: string) => `${name}"${hide(value.slice(1, -1))}"`);
}

// A placeholder naming a credential is not one: `token: ${process.env.GITHUB_TOKEN}`, `password: <your-password>`,
// `secret: "{{ .Values.secret }}"` (legacy kernel/src/mask-secrets.ts); nor, unquoted, is code reading one:
// `api_key: config.apiKey`, `token = page.nextPageToken`, `Token: z.string().optional()`.
const PLACEHOLDER = /^(?:(?:\$\{[^{}]*\}|\\[nrt]|[^\w\s${}])+$|\$[A-Z_][A-Z0-9_]*$|\$\(|%[A-Za-z_]\w*%|\{\{|<[^<>]*>$)/;
const PROPERTY = /^[A-Za-z_$][\w$]*(?:\([^()]*\))*(?:\??\.[A-Za-z_$][\w$]*(?:\([^()]*\))*)+(?:\(.*)?$/;
const isReference = (value: string) => (/^["'`]/.test(value) ? PLACEHOLDER.test(value.slice(1, -1)) : PLACEHOLDER.test(value) || PROPERTY.test(value));

// `password=…`, `secret: …`, `api_key = "…"`: an assignment to a name holding a credential word, whose value is 16+ chars. Found in
// linear time on agent-supplied text: one attempt per name run that holds a credential word (a pattern retrying its leading name
// class at every word boundary of a run is quadratic on long hyphenated text).
const CREDENTIAL_WORD = /password|passwd|secret|token|api[_-]?key/gi;
const ASSIGNED = /[A-Za-z0-9_-]*["'`]?\s*[:=]\s*("[^"\n]{16,}"|'[^'\n]{16,}'|`[^`\n]{16,}`|[^\s"'`,;]{16,})/y;
const NAME_RUN = /[A-Za-z0-9_-]*/y;
function* assignments(text: string): Generator<{ at: number; value: string }> {
  const word = new RegExp(CREDENTIAL_WORD);
  const assigned = new RegExp(ASSIGNED);
  const run = new RegExp(NAME_RUN);
  while (word.exec(text)) {
    assigned.lastIndex = word.lastIndex;
    const m = assigned.exec(text);
    if (m) {
      const value = m[1] ?? "";
      yield { at: assigned.lastIndex - value.length, value };
      word.lastIndex = assigned.lastIndex;
    } else {
      // Every later credential word in this run ends at the same place and fails the same way.
      run.lastIndex = word.lastIndex;
      run.exec(text);
      word.lastIndex = run.lastIndex;
    }
  }
}

// JWT's test in linear time: only a run's first `eyJ` is tried (a later one in the same run spans less of it).
function jwtIn(text: string): boolean {
  const start = /\beyJ/g;
  const run = new RegExp(NAME_RUN);
  const rest = /\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8}/y;
  while (start.exec(text)) {
    run.lastIndex = start.lastIndex;
    run.exec(text);
    rest.lastIndex = run.lastIndex;
    if (run.lastIndex - start.lastIndex >= 8 && rest.test(text)) return true;
    start.lastIndex = run.lastIndex;
  }
  return false;
}

/** Whether `value`, parsed from under the key `name`, is a literal credential: a credential name, and 16 characters or more
 *  that are no placeholder or property read (the assignment rule, for a parsed document's fields). */
export const literalCredential = (name: string, value: string) => new RegExp(CREDENTIAL_WORD.source, "i").test(name) && value.length >= 16 && !isReference(value);

/** Whether text holds a literal credential (legacy's gate on proposed code): a known key shape, a bearer or basic value, or
 *  an assignment to a credential name whose value is not a reference. `declared` are the names a module manifest's
 *  reference fields hold (`secret: slack_bot_token`, an OAuth endpoint): one assigned, or as a key (`secrets:` then
 *  `slack_bot_token:`), names a credential rather than holding one. */
export function secretIn(text: string, o: { declared?: ReadonlySet<string> } = {}): boolean {
  if (jwtIn(text) || PATTERNS.some((p) => p !== JWT && new RegExp(p.source, p.flags.replace("g", "")).test(text))) return true;
  for (const m of text.matchAll(BEARER)) if (!isReference(m[2] ?? "")) return true;
  const declared = (v: string) => o.declared?.has((/^["'`]/.test(v) ? v.slice(1, -1) : v).replace(/:$/, "")) === true;
  for (const { value: v } of assignments(text)) if (!isReference(v) && !declared(v)) return true;
  return false;
}
