// "stale-pr-nudge" → "Stale PR nudge": sentence case, with the short words people write in capitals (PR, CI, CRM). The kernel has no twin of it.
import { cap } from "../format";

export const titleOf = (name: string) => cap(name.replace(/-/g, " ")).replace(/\b(prs?|ai|ci|crm|cto|ceo|api)\b/gi, (m) => m.toUpperCase());
