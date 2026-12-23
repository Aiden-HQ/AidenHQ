// The signed-in account's address and name, from the account button Google puts on its own pages. Runs in the page.
import { all, label } from "./dom.ts";

const EMAIL = /[^\s@()<>]+@[^\s@()<>]+\.[^\s@()<>]+/g;

/** Only when the button names exactly one address. It reads "Google Account: Ann Lee (ann@example.com)". */
export function account(): { address: string; name?: string } | undefined {
  if (location.hostname !== "myaccount.google.com") return undefined;
  const labels = all('a[href*="accounts.google.com/SignOutOptions"]').map(label);
  const [address, another] = new Set(labels.flatMap((l) => l.match(EMAIL) ?? []));
  if (!address || another) return undefined;
  const name = labels.map((l) => /^[^:]+: *(.+?) *\([^()]*@[^()]*\)$/.exec(l)?.[1]).find(Boolean);
  return { address, ...(name ? { name } : {}) };
}
