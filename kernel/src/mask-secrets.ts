// One secret detector for every place external or owner-typed text becomes task or model content (summon.ts, the chat lane,
// channel owner messages, the board's owner-typed routes). High-signal patterns only, gitleaks-style, so ordinary text, hashes
// and ids pass untouched. A match becomes MASK in the returned copy. On Telegram and Slack the raw key is already stored by the
// service once sent: masking keeps it out of our tasks and the model only.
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

// `password=…`, `secret: …`, `api_key = "…"`, and a name that only ends in one of them (`AWS_SECRET_ACCESS_KEY=…`,
// `SECRET_KEY=…`): the value (16+ chars; quoted values may hold anything but their quote) is masked, the name and the
// delimiters stay.
const ASSIGNMENT = /\b([A-Za-z0-9_-]*(?:password|passwd|secret|token|api[_-]?key)[A-Za-z0-9_-]*["'`]?\s*[:=]\s*)("[^"\n]{16,}"|'[^'\n]{16,}'|`[^`\n]{16,}`|[^\s"'`,;]{16,})/gi;

// An owner quoting code or a placeholder is not handing over a credential: `token: ${process.env.GITHUB_TOKEN}`,
// `password: <your-password-here>`, `secret: "{{ .Values.secret }}"`, `api_key: config.apiKey`. The value is kept as typed.
const REFERENCE = /^(?:\$\{[^{}]*\}$|\$[A-Z_][A-Z0-9_]*$|\$\(|%[A-Za-z_]\w*%|\{\{|<[^<>]*>$|(?:process|import|os|env|config|settings|options|props|this|ctx|context|secrets|secret|vars)\.[A-Za-z_$][\w$.]*$)/;
const isReference = (value: string) => REFERENCE.test(/^["'`]/.test(value) ? value.slice(1, -1) : value);

export function maskSecrets(text: string): string {
  let out = text;
  for (const p of PATTERNS) out = out.replace(p, MASK);
  return out.replace(ASSIGNMENT, (m, name: string, value: string) => {
    if (value.includes(MASK) || isReference(value)) return m;
    const q = /^["'`]/.test(value) ? value[0]! : "";
    return `${name}${q}${MASK}${q}`;
  });
}

/**
 * Mask, then cut to `max` characters. The whole text is scanned first so a key straddling the limit is masked rather than cut
 * in half and posted; a cut that lands inside a mask marker drops that marker instead of leaving half of it.
 */
export function maskSecretsCut(text: string, max: number): string {
  const masked = maskSecrets(text);
  if (masked.length <= max) return masked;
  const cut = masked.slice(0, max);
  for (let n = Math.min(MASK.length - 1, cut.length); n > 0; n--) if (cut.endsWith(MASK.slice(0, n))) return cut.slice(0, cut.length - n);
  return cut;
}
