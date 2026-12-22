// The one secret masker for free text: vendor token shapes and one linear assignment scanner, at two strengths.
// `maskOwnerText` is high-signal (owner-typed text: tokens and credential assignments, references kept); `maskLog` adds signed
// links, bearer and basic values and credential-named JSON members (a run log, a published log tail, a recorded tape).
export const MASK = "[secret masked]";

// Values shorter than this are never tracked as secrets: they are ordinary words ("false", "none") as often as not, and
// a short secret sent back by a replayed mapper misses its recorded answer loudly.
const TRACKED = 8;

const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g; // found by jwtSpans, in linear time
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;

// The vendor token shapes: high-signal only, so ordinary text, hashes and ids pass.
const VENDOR_TOKENS: readonly RegExp[] = [
  PRIVATE_KEY,
  /\b(?:Private|Preshared)Key\s*=\s*[A-Za-z0-9+/]{42,44}={0,2}/gi, // WireGuard
  /\bsk-ant-[A-Za-z0-9_-]{20,}/g,
  /\bsk-or-[A-Za-z0-9_-]{20,}/g,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{50,}/g,
  /\bxox[abprs]-[A-Za-z0-9_-]{10,}/g,
  /\bxapp-[A-Za-z0-9-]{10,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bAIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g,
  /\bahq[a-z]_[A-Za-z0-9_.-]{16,}/g, // the kernel's own agent, capability, sandbox, session and device tokens
  JWT,
  /\b\d{8,10}:AA[A-Za-z0-9_-]{33}(?![A-Za-z0-9_-])/g, // Telegram bot token
];

// The tape strength's list, frozen as the capture scrubbed with it. Its output keys the recorded tapes, so a
// new shape joins VENDOR_TOKENS, and joins this list only together with a deliberate re-record.
const TAPE_TOKENS: readonly RegExp[] = [
  PRIVATE_KEY,
  /\bPrivateKey\s*=\s*[A-Za-z0-9+/]{42,44}={0,2}/gi,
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
  /\bahq[a-z]_[A-Za-z0-9_.-]{16,}/g,
  JWT,
  /\b\d{8,10}:AA[A-Za-z0-9_-]{33}(?![A-Za-z0-9_-])/g,
];

type Hide = (original: string) => string;
const NAME_RUN = /[A-Za-z0-9_-]*/y;

// JWT's spans in linear time. The pattern retried at every `eyJ` of a long `eyJ…-eyJ…-` run scans to the run's end each time;
// but its first part can only end where its name run does (the `.` follows), so only the run's first `eyJ` can start one: a
// later one spans less of the same run. A JWT after a `-` still starts at its `eyJ`.
function* jwtSpans(text: string): Generator<[number, number]> {
  const start = /\beyJ/g;
  const run = new RegExp(NAME_RUN);
  const rest = /\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/y;
  while (start.exec(text)) {
    run.lastIndex = start.lastIndex;
    run.exec(text);
    rest.lastIndex = run.lastIndex;
    if (run.lastIndex - start.lastIndex >= 8 && rest.test(text)) {
      yield [start.lastIndex - 3, rest.lastIndex];
      start.lastIndex = rest.lastIndex;
    } else start.lastIndex = run.lastIndex;
  }
}

function maskJwts(text: string, hide: Hide): string {
  let out = "";
  let from = 0;
  for (const [at, end] of jwtSpans(text)) {
    out += `${text.slice(from, at)}${hide(text.slice(at, end))}`;
    from = end;
  }
  return out + text.slice(from);
}

const maskTokens = (text: string, tokens: readonly RegExp[], hide: Hide) => tokens.reduce((out, p) => (p === JWT ? maskJwts(out, hide) : out.replace(p, (m: string) => hide(m))), text);

/** `text` with every vendor token shape replaced by `mask` (agent memory keeps its own marker). */
export const maskVendorTokens = (text: string, mask: string): string => maskTokens(text, VENDOR_TOKENS, () => mask);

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

// A placeholder naming a credential is not one: `token: ${process.env.GITHUB_TOKEN}`, `password: <your-password>`,
// `secret: "{{ .Values.secret }}"`. In proposed code, neither is an unquoted property read: `api_key: config.apiKey`,
// `token = page.nextPageToken`, `Token: z.string().optional()` (masking text has no such exemption).
const SYNTAX = String.raw`\$[A-Z_][A-Z0-9_]*$|\$\(|%[A-Za-z_]\w*%|\{\{|<[^<>]*>$`;
// Owner text keeps only real placeholder syntax; proposed code also passes an interpolation glued to punctuation or escapes.
const OWNER_PLACEHOLDER = new RegExp(String.raw`^(?:\$\{[^{}]*\}$|${SYNTAX})`);
const PLACEHOLDER = new RegExp(String.raw`^(?:(?:\$\{[^{}]*\}|\\[nrt]|[^\w\s${"$"}{}])+$|${SYNTAX})`);
const PROPERTY = /^[A-Za-z_$][\w$]*(?:\([^()]*\))*(?:\??\.[A-Za-z_$][\w$]*(?:\([^()]*\))*)+(?:\(.*)?$/;
const COERCED = /^(?:String|Number|Boolean)\([A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*(?:\([^()]*\))*)+\)$/;
const unquoted = (value: string) => (/^["'`]/.test(value) ? value.slice(1, -1) : value);
const isReference = (value: string) => PLACEHOLDER.test(unquoted(value)) || (!/^["'`]/.test(value) && (PROPERTY.test(value) || COERCED.test(value)));

// `password=…`, `secret: …`, `api_key = "…"`, and a name that only ends in one (`AWS_SECRET_ACCESS_KEY=…`): an assignment to a
// name holding a credential word, whose value is `min`+ chars (a quoted one may hold anything but its quote). Found in linear
// time: one attempt per name run that holds a credential word (a pattern retrying its leading name class at every word
// boundary of a run is quadratic on long hyphenated text).
const CREDENTIAL_WORD = /password|passwd|secret|token|api[_-]?key/gi;
// `escapes`: a double-quoted value runs past a backslash-escaped quote (`"abc\"def"`), and as typed when that finds no end.
const assignedAt = (min: number, escapes: boolean) => new RegExp(`[A-Za-z0-9_-]*["'\`]?\\s*[:=]\\s*(${escapes ? `"(?:[^"\\\\\\n]|\\\\.){${min},}"|` : ""}"[^"\\n]{${min},}"|'[^'\\n]{${min},}'|\`[^\`\\n]{${min},}\`|[^\\s"'\`,;]{${min},})`, "y");
function* assignments(text: string, min: number, escapes = false): Generator<{ at: number; value: string }> {
  const word = new RegExp(CREDENTIAL_WORD);
  const assigned = assignedAt(min, escapes);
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

// Each assigned value hidden, quotes kept, unless `kept` says it stays (`plain` is the value without its quotes).
type Kept = (value: string, plain: string, at: number, text: string) => boolean;
// A value already holding or starting the mask stays (the tape's rule, and a later pass meeting earlier masks).
const masked: Kept = (value, _plain, at, text) => value.includes(MASK) || text.startsWith(MASK, at);
// A value only partly masked (a token inside a longer password) is masked whole.
const whole: Kept = (value, plain, at, text) => plain === MASK || (!/^["'`]/.test(value) && masked(value, plain, at, text));
function maskAssigned(text: string, o: { min: number; hide: Hide; kept?: Kept; escapes?: boolean }): string {
  const kept = o.kept ?? masked;
  let out = "";
  let from = 0;
  for (const { at, value } of assignments(text, o.min, o.escapes)) {
    const q = /^["'`]/.test(value) ? value.charAt(0) : "";
    const plain = q ? value.slice(1, -1) : value;
    if (kept(value, plain, at, text)) continue;
    out += `${text.slice(from, at)}${q}${o.hide(plain)}${q}`;
    from = at + value.length;
  }
  return out + text.slice(from);
}

/** Owner-typed text (the Board, the owner's MCP, an attested channel) with a key the owner types or pastes masked before it
 *  becomes task, comment or model content: the vendor token shapes and a credential-named assignment's value. */
export const maskOwnerText = (text: string): string => maskAssigned(maskVendorTokens(text, MASK), { min: 16, hide: () => MASK, kept: (_value, plain) => plain === MASK || OWNER_PLACEHOLDER.test(plain), escapes: true });

/** A credential-named assignment's value of `min`+ chars masked (a log masks short ones too). */
export const maskAssignments = (text: string, min: number): string => maskAssigned(text, { min, hide: () => MASK });

// A pre-authenticated link (a signed download URL) carries its credential in its query: the value is masked.
const SIGNED = /((?:^|[?&])(?:sig|signature|tempauth|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature|x-goog-credential|access_token|token|code)=)((?!\[secret masked\])[^&"'\s<>]+)/gi;
const BEARER = /\b(Bearer|Basic)\s+((?!\[secret masked\])[A-Za-z0-9._~+/=-]{16,})/gi;
const SECRET_KEYS = "(?:authori[sz]ation|set-cookie|cookie|passw(?:or)?d|secret|client_secret|api[_-]?key|private[_-]?key|(?:access_|refresh_|auth_|id_)?token)";
const JSON_SECRET = new RegExp(`("${SECRET_KEYS}"\\s*:\\s*)("(?:[^"\\\\]|\\\\.)*?")`, "gi");
// A JSON document serialized inside a log line's string escapes its members' quotes: `\"password\":\"...\"` is a member too.
const ESCAPED_JSON_SECRET = new RegExp(String.raw`(\\+"${SECRET_KEYS}\\+"\s*:\s*\\+")((?:[^"\\]|\\.)*?)(\\+")(?=\s*[,}]|$)`, "gi");

// `scheme://user:password@host`: the password only, so the host the line connects to stays readable. A password is
// printed raw with `/` or `@` in it, so the delimiter is the `@` a host can follow (the last one), not the first. The scheme is
// bounded so a long hyphenated run is not rescanned from each of its word boundaries.
const USERINFO = /\b([a-z][a-z0-9+.-]{0,31}:\/\/[^/\s:@"']+:)((?!\[secret masked\])[^\s"']+)(@)(?=(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9_.-]+)(?::\d+)?(?:[/?#\s"',;)}\]&]|$))/gi;
// Outside a tape an escaped member's closing escaped quote also ends its value whatever follows it (`]`, `)`, `&`, the end).
const ESCAPED_ANY_END = new RegExp(String.raw`(\\+"${SECRET_KEYS}\\+"\s*:\s*\\+")((?:[^"\\]|\\.)*?)(\\+")`, "gi");

/** Log text masked: the token shapes, a signed link's parameters, a bearer or basic value, a credential-named JSON member, a
 *  connection string's password and a credential assignment of 16+ chars. `tape` is the tape scrubber's strength: the frozen
 *  token list, no connection-string rule and its fixed order (assignments before bearer values and members), which keys the
 *  recordings. `found`, when given, hears each original value masked (a tape uses it to mask a value wherever it comes back). */
export function maskLog(text: string, o: { found?: ((original: string) => void) | undefined; tape?: boolean } = {}): string {
  const hide = (original: string) => {
    o.found?.(original);
    return MASK;
  };
  // A link's signed parameters first, so no later rule swallows the parameters after them.
  const out = maskTokens(text, o.tape ? TAPE_TOKENS : VENDOR_TOKENS, hide).replace(SIGNED, (_m, name: string, value: string) => `${name}${hide(value)}`);
  const bearer = (t: string) => t.replace(BEARER, (_m, scheme: string, value: string) => `${scheme} ${hide(value)}`);
  const member = (t: string, p: RegExp) => t.replace(p, (_m, name: string, value: string, close: string) => `${name}${hide(value)}${close}`);
  const json = (t: string) => t.replace(JSON_SECRET, (_m, name: string, value: string) => `${name}"${hide(value.slice(1, -1))}"`);
  if (o.tape) return json(member(bearer(maskAssigned(out, { min: 16, hide })), ESCAPED_JSON_SECRET));
  // Bearer values and members before assignments, so an assigned value never swallows a scheme or an escaped quote.
  const userinfo = out.replace(USERINFO, (_m, lead: string, pw: string, at: string) => `${lead}${hide(pw)}${at}`);
  return maskAssigned(json(member(member(bearer(userinfo), ESCAPED_JSON_SECRET), ESCAPED_ANY_END)), { min: 16, hide, kept: whole, escapes: true });
}

/** Whether `value`, parsed from under the key `name`, is a literal credential: a credential name, and 16 characters or more
 *  that are no placeholder or property read (the assignment rule, for a parsed document's fields). */
export const literalCredential = (name: string, value: string) => new RegExp(CREDENTIAL_WORD.source, "i").test(name) && value.length >= 16 && !isReference(value);

/** Whether text holds a literal credential: a known key shape, a bearer or basic value, or
 *  an assignment to a credential name whose value is not a reference. `declared` are the names a module manifest's
 *  reference fields hold (`secret: slack_bot_token`, an OAuth endpoint): one assigned, or as a key (`secrets:` then
 *  `slack_bot_token:`), names a credential rather than holding one. */
export function secretIn(text: string, o: { declared?: ReadonlySet<string> } = {}): boolean {
  if (!jwtSpans(text).next().done || VENDOR_TOKENS.some((p) => p !== JWT && new RegExp(p.source, p.flags.replace("g", "")).test(text))) return true;
  for (const m of text.matchAll(BEARER)) if (!isReference(m[2] ?? "")) return true;
  const declared = (v: string) => o.declared?.has((/^["'`]/.test(v) ? v.slice(1, -1) : v).replace(/:$/, "")) === true;
  for (const { value: v } of assignments(text, 16)) if (!isReference(v) && !declared(v)) return true;
  return false;
}
