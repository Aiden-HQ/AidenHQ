// The tape scrubber: the capture's pinned secret detector (kernel/src/mask-secrets.ts at the instance's pin, as
// docs/product-history/baselines/capture.md scrubs), plus the bearer and basic-auth values and JSON members under a
// credential-named key, which it misses. A recorded vendor exchange passes it before it is written, and a replayed
// request's key passes it before it is looked up, so both sides match.
export const MASK = "[secret masked]";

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
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWT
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

// Code or a placeholder naming a credential is not one: `token: ${process.env.GITHUB_TOKEN}`, `password: <your-password>`,
// `secret: "{{ .Values.secret }}"`, `api_key: config.apiKey` (legacy kernel/src/mask-secrets.ts); nor is a manifest's
// secret name (`secret: slack_bot_token`) or a plain endpoint (`token: https://oauth2.googleapis.com/token`).
const REFERENCE = /^(?:[a-z][a-z0-9]*(?:_[a-z0-9]+)+$|https?:\/\/[^\s@?#]+$|\$\{[^{}]*\}$|\$[A-Z_][A-Z0-9_]*$|\$\(|%[A-Za-z_]\w*%|\{\{|<[^<>]*>$|(?:process|import|os|env|config|settings|options|props|this|ctx|context|secrets|secret|vars)\.[A-Za-z_$][\w$.]*$)/;
const isReference = (value: string) => REFERENCE.test(/^["'`]/.test(value) ? value.slice(1, -1) : value);

/** Whether text holds a literal credential (legacy's gate on proposed code): a known key shape, or a bearer/basic value
 *  or an assignment to a credential name whose value is not a reference. */
export function secretIn(text: string): boolean {
  if (PATTERNS.some((p) => new RegExp(p.source, p.flags.replace("g", "")).test(text))) return true;
  // A value on the next line is a YAML block (`secrets:` then its keys), not the one assigned.
  for (const m of text.matchAll(ASSIGNMENT)) if (!m[1]?.includes("\n") && !isReference(m[2] ?? "")) return true;
  for (const m of text.matchAll(BEARER)) if (!isReference(m[2] ?? "")) return true;
  return false;
}
