// A per-company address guessed from the owner's email (a setting's `suggest`, e.g. https://{company}.lightdash.cloud/api/v1/mcp):
// `{company}` is the first label of the email's domain, and a free mail provider's domain is never a company's.

/** Mail providers anyone can sign up to, by the name their domains start with in every country (yahoo.co.uk, gmx.de). */
const FREE_MAIL_NAMES = new Set(["gmail", "googlemail", "outlook", "hotmail", "yahoo", "ymail", "icloud", "aol", "protonmail", "gmx", "yandex", "zoho", "fastmail", "tutanota", "qq", "163", "naver"]);
/** Free mail domains whose name is a common word, matched whole. */
const FREE_MAIL = new Set(["live.com", "msn.com", "me.com", "mac.com", "proton.me", "pm.me", "mail.com", "hey.com", "web.de", "mail.ru"]);

/** The template filled from `email`'s domain, when that is a company's and the result fits `pattern`; else undefined. */
export function suggestAddress(template: string | undefined, pattern: string | undefined, email: string | undefined): string | undefined {
  const domain = email?.toLowerCase().split("@")[1];
  const company = domain?.split(".")[0] ?? "";
  if (!template || !domain || FREE_MAIL.has(domain) || FREE_MAIL_NAMES.has(company)) return undefined;
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(company) || !domain.includes(".")) return undefined;
  const value = template.replace("{company}", company);
  if (pattern === undefined) return value;
  try {
    return new RegExp(pattern).test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}
