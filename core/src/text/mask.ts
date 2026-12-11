import { maskVendorTokens } from "../kinds/index.ts";

// The one secret detector for owner-typed text (the Board, the owner's MCP and an attested channel): a key the owner types or pastes
// is masked before it becomes task, comment or model content: the vendor token shapes (kinds) and a credential-named
// assignment's value. Ported from legacy kernel/src/mask-secrets.ts. Not the tape scrubber (sources/mask.ts), which is broader.
export const MASK = "[secret masked]";

// `password=…`, `secret: …`, `api_key = "…"`, and a name that only ends in one of them (`AWS_SECRET_ACCESS_KEY=…`,
// `SECRET_KEY=…`): the value (16+ chars; quoted values may hold anything but their quote) is masked, the name and the
// delimiters stay. Found in linear time on pasted text: one attempt per name run that holds a credential word (a single
// regex retries its leading class at every word boundary of a run, which is quadratic on a long hyphenated paste).
const CREDENTIAL_WORD = /password|passwd|secret|token|api[_-]?key/gi;
const ASSIGNED = /[A-Za-z0-9_-]*["'`]?\s*[:=]\s*("[^"\n]{16,}"|'[^'\n]{16,}'|`[^`\n]{16,}`|[^\s"'`,;]{16,})/y;
const NAME_RUN = /[A-Za-z0-9_-]*/y;

// An owner quoting code or a placeholder is not handing over a credential: `token: ${process.env.GITHUB_TOKEN}`,
// `password: <your-password-here>`, `secret: "{{ .Values.secret }}"`, `api_key: config.apiKey`. The value is kept as typed.
const REFERENCE = /^(?:\$\{[^{}]*\}$|\$[A-Z_][A-Z0-9_]*$|\$\(|%[A-Za-z_]\w*%|\{\{|<[^<>]*>$|(?:process|import|os|env|config|settings|options|props|this|ctx|context|secrets|secret|vars)\.[A-Za-z_$][\w$.]*$)/;
const isReference = (value: string) => REFERENCE.test(/^["'`]/.test(value) ? value.slice(1, -1) : value);

export function maskSecrets(text: string): string {
  const out = maskVendorTokens(text, MASK);
  const word = new RegExp(CREDENTIAL_WORD);
  const assigned = new RegExp(ASSIGNED);
  const run = new RegExp(NAME_RUN);
  let done = "";
  let from = 0;
  while (word.exec(out)) {
    assigned.lastIndex = word.lastIndex;
    const m = assigned.exec(out);
    if (!m) {
      // Every later credential word in this run ends at the same place and fails the same way.
      run.lastIndex = word.lastIndex;
      run.exec(out);
      word.lastIndex = run.lastIndex;
      continue;
    }
    const value = m[1] ?? "";
    const start = assigned.lastIndex - value.length;
    word.lastIndex = assigned.lastIndex;
    // A value only partly masked (a token inside a longer password) is masked whole.
    if (value.replace(/^(["'`])(.*)\1$/, "$2") === MASK || isReference(value)) continue;
    const q = /^["'`]/.test(value) ? value.charAt(0) : "";
    done += `${out.slice(from, start)}${q}${MASK}${q}`;
    from = assigned.lastIndex;
  }
  return done + out.slice(from);
}
