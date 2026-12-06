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
const BEARER = /\b(Bearer|Basic)\s+(?!\[secret masked\])[A-Za-z0-9._~+/=-]{16,}/gi;
const KEYS = "(?:authori[sz]ation|set-cookie|cookie|passw(?:or)?d|secret|client_secret|api[_-]?key|private[_-]?key|(?:access_|refresh_|auth_|id_)?token)";
const JSON_SECRET = new RegExp(`("${KEYS}"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*?"`, "gi");

export function maskSecrets(text: string): string {
  let out = text;
  for (const p of PATTERNS) out = out.replace(p, MASK);
  out = out.replace(ASSIGNMENT, (m, name: string, value: string) => {
    if (value.includes(MASK)) return m;
    const q = /^["'`]/.test(value) ? value[0] : "";
    return `${name}${q}${MASK}${q}`;
  });
  return out.replace(BEARER, `$1 ${MASK}`).replace(JSON_SECRET, `$1"[redacted]"`);
}
