// The release train (owner, 2026-11-18): the instance's `product:` pin moves to the product repo's green main by code, batched, one apply card (official modules are the product's modules/, so the pin carries them). At most one bump in flight (card filed) and one open (collecting merges, its task listing them); a bump files only at a CI-green tip; a source tip already tried (applied, rejected or reverted) is never retried: only a newer merge starts the next. The service reads and writes; this file decides. No dependencies.

const SHA = /^[0-9a-f]{40}$/;

/** One poll of one target: `tip` (source main), `green` (CI passed there), `pinned`, `lastTried`, `open` ({ since }: the task collecting merges), `flight` ({ to }: a filed bump not over), `now`, `windowMinutes`. A merge opens its bump at once (so a waiter finds the task listing it); the card waits for the window, a green tip and the bump in flight to end. → { do: "idle" | "open" | "wait" | "file" | "close", why? } */
export function trainStep({ tip, green, pinned, lastTried, open, flight, now, windowMinutes }: {
  tip?: string;
  green?: boolean;
  pinned?: string;
  lastTried?: string;
  open?: { since: string };
  flight?: { to?: string; identifier?: string };
  now: string;
  windowMinutes: number;
}) {
  if (!SHA.test(tip ?? "")) return { do: open ? "wait" : "idle", why: "the source's main couldn't be read" };
  // A target with no plain pin to move (an instance on a `release:`, say) is not this train's.
  if (!SHA.test(pinned ?? "")) return { do: open ? "wait" : "idle", why: "the target has no pin this train can move" };
  // The tip a bump in flight carries counts as tried: merges after it open the next bump, which files once that one is over.
  const due = tip !== pinned && tip !== (flight?.to ?? lastTried);
  if (!due) return open && !flight ? { do: "close", why: tip === pinned ? "the target already pins it" : "nothing new to carry" } : { do: "idle" };
  if (!open) return { do: "open" };
  if (flight) return { do: "wait", why: `it files once ${flight.identifier ?? "the bump in flight"} is over` };
  if (!green) return { do: "wait", why: "CI hasn't passed on the source's main yet" };
  return Date.parse(now) - Date.parse(open.since) >= windowMinutes * 60_000 ? { do: "file" } : { do: "wait", why: "the batch window is open" };
}

/** instance.yaml with its `product:` pin moved, every other byte kept; throws when that line isn't in the plain form (a `release:` instance, say). */
export function bumpInstance(text: unknown, { product }: { product: string }) {
  if (!SHA.test(product)) throw new Error("a pin is a full commit sha");
  // Split into each line's body and its own ending (\n or \r\n), so a CRLF file's `\r` never rides onto the next line:
  // the pin matches on the body alone and the file comes back with every other byte as it was.
  const lines = String(text).split(/(\r?\n)/);
  const hits = lines.flatMap((l, i) => (i % 2 === 0 && /^product:[ \t]*["']?[0-9a-f]{40}["']?[ \t]*(#.*)?$/.test(l) ? [i] : []));
  if (hits.length !== 1) throw new Error(`instance.yaml has ${hits.length} \`product: <sha>\` lines, not one`);
  lines[hits[0]!] = lines[hits[0]!]!.replace(/[0-9a-f]{40}/, product);
  return lines.join("");
}

export function trainDescription({ what, carries, windowMinutes, marker }: { what: string; carries: { repo: string; sha: string; subject: string }[]; windowMinutes: number; marker: string }) {
  const list = carries.length ? carries.map((c) => `- ${c.repo} \`${c.sha}\` ${c.subject}`).join("\n") : "- (nothing yet)";
  return [
    `${what} Written by the code host's release train, batched over ${windowMinutes} minutes from the first merge it carries, then filed as one card for the AI reviewer. No agent works on this task; it closes when the bump is live (the apply succeeded).`,
    "",
    "Carries these merged commits:",
    list,
    "",
    "Waiting on one of them? Block on this task: it finishes when they are live, or with a \"Not landed\" note and its reason when they aren't; then search for the next bump that lists your commit.",
    "",
    `<!-- source:${marker} -->`,
  ].join("\n");
}
