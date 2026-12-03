// A per-company address guessed from the signed-in person's email (module.yaml `setup.suggest`, e.g.
// https://{company}.lightdash.cloud/api/v1/mcp): {company} is the first label of the email's domain.

/** Mail providers anyone can sign up to: their domain names no company. */
const FREE_MAIL = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "yahoo.com", "ymail.com", "icloud.com", "me.com", "mac.com",
  "aol.com", "proton.me", "protonmail.com", "pm.me", "gmx.com", "gmx.net", "mail.com", "zoho.com", "yandex.com", "yandex.ru", "fastmail.com", "hey.com", "tutanota.com",
]);

/** The template filled from `email`'s domain, when that is a company's and the result fits the field's pattern; else undefined. */
export function suggestAddress(template: string | undefined, pattern: string, email: string | undefined): string | undefined {
  const domain = email?.toLowerCase().split("@")[1];
  if (!template || !domain || FREE_MAIL.has(domain)) return undefined;
  const company = domain.split(".")[0] ?? "";
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(company) || !domain.includes(".")) return undefined;
  const value = template.replace("{company}", company);
  try {
    return new RegExp(pattern).test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}
