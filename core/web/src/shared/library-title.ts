// "stale-pr-nudge" → "Stale PR nudge": sentence case, with the short words people write in capitals (PR, CI, CRM).
// Copied from the legacy board server's library.ts (titleOf and the text.ts `cap` it uses), because core/web imports nothing outside core/.
const cap = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

export const titleOf = (name: string) => cap(name.replace(/-/g, " ")).replace(/\b(prs?|ai|ci|crm|cto|ceo|api)\b/gi, (m) => m.toUpperCase());
