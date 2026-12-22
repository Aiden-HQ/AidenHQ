// What the two places that add a connection share (the gallery and the custom form): its name, and the one press that saves
// it and opens its sign-in. A connection is saved with no tools, so agents get nothing until the owner confirms them.
import { launchSignIn, type Launch } from "./Connect";
import { addedApi } from "./kernel-added";

/** The connection's id for a name in words: lower-case letters, digits and underscores, starting with a letter. */
export const slugOf = (label: string) => label.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "_").replace(/^[^a-z]+/, "").slice(0, 31).replace(/_+$/, "");

/** A name from an address: "https://mcp.acme.io/mcp" is "Acme"; nothing until the address has a host. */
export function nameFromUrl(url: string): string {
  let host: string;
  try {
    host = new URL(url.trim()).hostname;
  // ignore: a half-typed address names nothing yet
  } catch {
    return "";
  }
  const parts = host.split(".").filter((p) => !["www", "mcp", "api", "app"].includes(p));
  const word = parts.length > 1 ? parts[0]! : "";
  return /^[a-z]/i.test(word) ? word[0]!.toUpperCase() + word.slice(1) : "";
}

export interface Started {
  name: string;
  label: string;
  /** The sign-in under way; none for a key or no sign-in. */
  launch?: Launch;
}

/** Saves (after `check`, when given) and, for a service sign-in, opens it in the same press. */
export function saveAndSignIn(body: Parameters<typeof addedApi.save>[0], check?: () => Promise<void>): { saved: Promise<unknown>; started: Started } {
  const label = body.label || body.name;
  const saved = check ? check().then(() => addedApi.save(body)) : addedApi.save(body);
  const launch = body.auth.mode === "oauth" ? launchSignIn({ id: body.name, label }, undefined, false, saved) : undefined;
  // The caller shows why a save failed; the sign-in that waited on it says nothing of its own.
  launch?.result.catch(() => {});
  return { saved, started: { name: body.name, label, ...(launch ? { launch } : {}) } };
}
