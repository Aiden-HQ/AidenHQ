// The tape scrubber: the capture's pinned secret detector (kernel/src/mask-secrets.ts at the instance's pin, as
// docs/product-history/baselines/capture.md scrubs), plus the bearer and basic-auth values and JSON members under a
// credential-named key, which it misses. A recorded vendor exchange passes it before it is written, and a replayed
// request's key passes it before it is looked up, so both sides match.
export const MASK = "[secret masked]";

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
  JWT,
  /\b\d{8,10}:AA[A-Za-z0-9_-]{33}(?![A-Za-z0-9_-])/g, // Telegram bot token
];

// `password=…`, `secret: …`, `api_key = "…"`: the value (16+ chars) is masked, the name and the delimiters stay.
const ASSIGNMENT = /\b([A-Za-z0-9_-]*(?:password|passwd|secret|token|api[_-]?key)[A-Za-z0-9_-]*["'`]?\s*[:=]\s*)("[^"\n]{16,}"|'[^'\n]{16,}'|`[^`\n]{16,}`|[^\s"'`,;]{16,})/gi;
// A pre-authenticated link (a signed download URL) carries its credential in its query: the value is masked.
const SIGNED = /((?:^|[?&])(?:sig|signature|tempauth|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature|x-goog-credential|access_token|token|code)=)((?!\[secret masked\])[^&"'\s<>]+)/gi;
const BEARER = /\b(Bearer|Basic)\s+((?!\[secret masked\])[A-Za-z0-9._~+/=-]{16,})/gi;
const KEYS = "(?:authori[sz]ation|set-cookie|cookie|passw(?:or)?d|secret|client_secret|api[_-]?key|private[_-]?key|(?:access_|refresh_|auth_|id_)?token)";
const JSON_SECRET = new RegExp(`("${KEYS}"\\s*:\\s*)("(?:[^"\\\\]|\\\\.)*?")`, "gi");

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
  out = out.replace(ASSIGNMENT, (m, name: string, value: string) => {
    if (value.includes(MASK)) return m;
    const q = /^["'`]/.test(value) ? value[0] : "";
    return `${name}${q}${hide(q ? value.slice(1, -1) : value)}${q}`;
  });
  return out
    .replace(BEARER, (_m, scheme: string, value: string) => `${scheme} ${hide(value)}`)
    .replace(JSON_SECRET, (_m, name: string, value: string) => `${name}"${hide(value.slice(1, -1))}"`);
}

// A placeholder naming a credential is not one: `token: ${process.env.GITHUB_TOKEN}`, `password: <your-password>`,
// `secret: "{{ .Values.secret }}"` (legacy kernel/src/mask-secrets.ts); nor, unquoted, is code reading one:
// `api_key: config.apiKey`, `token = page.nextPageToken`, `Token: z.string().optional()`.
const PLACEHOLDER = /^(?:(?:\$\{[^{}]*\}|\\[nrt]|[^\w\s${}])+$|\$[A-Z_][A-Z0-9_]*$|\$\(|%[A-Za-z_]\w*%|\{\{|<[^<>]*>$)/;
const PROPERTY = /^[A-Za-z_$][\w$]*(?:\([^()]*\))*(?:\??\.[A-Za-z_$][\w$]*(?:\([^()]*\))*)+(?:\(.*)?$/;
const isReference = (value: string) => (/^["'`]/.test(value) ? PLACEHOLDER.test(value.slice(1, -1)) : PLACEHOLDER.test(value) || PROPERTY.test(value));

// ASSIGNMENT's matches (name, separator, value), found in linear time on agent-supplied text: one attempt per name run that holds a credential word
// (ASSIGNMENT itself retries its leading class at every word boundary of a run, which is quadratic).
const CREDENTIAL_WORD = /password|passwd|secret|token|api[_-]?key/gi;
const ASSIGNED = /([A-Za-z0-9_-]*)(["'`]?\s*[:=]\s*)("[^"\n]{16,}"|'[^'\n]{16,}'|`[^`\n]{16,}`|[^\s"'`,;]{16,})/y;
const NAME_RUN = /[A-Za-z0-9_-]*/y;
const NAME_CHAR = /[A-Za-z0-9_-]/;
type Assigned = { name: string; sep: string; value: string };
function* assignments(text: string): Generator<Assigned> {
  const word = new RegExp(CREDENTIAL_WORD);
  const assigned = new RegExp(ASSIGNED);
  const run = new RegExp(NAME_RUN);
  let done = 0;
  for (let w = word.exec(text); w; w = word.exec(text)) {
    assigned.lastIndex = word.lastIndex;
    const m = assigned.exec(text);
    if (m) {
      // The name's start, never before the last match's end, so each character is walked once.
      let start = w.index;
      while (start > done && NAME_CHAR.test(text[start - 1] ?? "")) start--;
      yield { name: text.slice(start, word.lastIndex) + (m[1] ?? ""), sep: m[2] ?? "", value: m[3] ?? "" };
      done = word.lastIndex = assigned.lastIndex;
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

// A manifest's fields that hold a secret's name (the SDK's grammar for one) or, `token`, an OAuth endpoint; and a nested key
// (`secrets:` then `slack_bot_token:` on the next line), which names rather than holds.
const MANIFEST_NAMED = new Set(["secret", "id_secret", "secret_secret", "path_token", "secret_map"]);
const SECRET_NAME = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;
const ENDPOINT = /^https:\/\/[^\s@?#]+$/;
const manifestName = (a: Assigned) =>
  (MANIFEST_NAMED.has(a.name) && SECRET_NAME.test(a.value)) || (a.name === "token" && ENDPOINT.test(a.value)) || (a.sep.includes("\n") && /^[A-Za-z0-9_][A-Za-z0-9_-]*:$/.test(a.value));

/** Whether text holds a literal credential (legacy's gate on proposed code): a known key shape, a bearer or basic value, or
 *  an assignment to a credential name whose value is not a reference. In a module `manifest`, the fields that name a
 *  secret or an endpoint are references too. */
export function secretIn(text: string, o: { manifest?: boolean } = {}): boolean {
  if (jwtIn(text) || PATTERNS.some((p) => p !== JWT && new RegExp(p.source, p.flags.replace("g", "")).test(text))) return true;
  for (const m of text.matchAll(BEARER)) if (!isReference(m[2] ?? "")) return true;
  for (const a of assignments(text)) if (!isReference(a.value) && !(o.manifest && manifestName(a))) return true;
  return false;
}
