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

export function maskSecrets(text: string): string {
  let out = text;
  for (const p of PATTERNS) out = out.replace(p, MASK);
  return out.replace(ASSIGNMENT, (m, name: string, value: string) => {
    if (value.includes(MASK)) return m;
    const q = /^["'`]/.test(value) ? value[0]! : "";
    return `${name}${q}${MASK}${q}`;
  });
}
