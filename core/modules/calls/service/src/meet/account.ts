// The signed-in account's address, from the account button Google puts on its own pages. Runs in the page.
import { all, label } from "./dom.ts";

const EMAIL = /[^\s@()<>]+@[^\s@()<>]+\.[^\s@()<>]+/g;

/** Only when the button names exactly one. */
export function address(): string | undefined {
  if (location.hostname !== "myaccount.google.com") return undefined;
  const found = new Set(all('a[href*="accounts.google.com/SignOutOptions"]').flatMap((a) => label(a).match(EMAIL) ?? []));
  return found.size === 1 ? [...found][0] : undefined;
}
