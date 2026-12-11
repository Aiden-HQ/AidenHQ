// What a GitHub thread (outside the instance) must not carry: a tailnet host, home path or address. One scan shared by reviewer.ts's code check, the kernel's write.filed check on code review's posts and the code-review service that scrubs its own text (copied by scripts/sync-shared.ts).

export function instanceDetailsIn(text: string, versions = new Set<string>()): string[] {
  const found = [
    // An IPv6 address, by shape: eight groups (never a MAC address, six groups, or a clock time), or a compressed form that holds a
    // digit (`2001:db8::1`, `fd12::34`; never a scoped name like `DB::Feed`); loopback (`::1`) is not.
    ...[...text.matchAll(/(?<![\w:])(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,7}(?::[0-9a-f]{1,4}){1,7}|(?:[0-9a-f]{1,4}:){1,7}:|::(?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{1,4})(?!\w|:[\w:])/gi)].filter((m) => !/^(?:0{0,4}:){1,7}0{0,3}1$/.test(m[0]) && (!m[0].includes("::") || /\d/.test(m[0]))),
    // Hosts are the tailnet's MagicDNS names (`*.ts.net`), the only host shape an instance has: a bare short name is ordinary text.
    ...text.matchAll(/\b[\w-]+(?:\.[\w-]+)*\.ts\.net\b/gi),
    ...text.matchAll(/(?<![\w])[A-Za-z]:\\Users\\[\w.-]+(?:\\\S*)?/g),
    ...text.matchAll(/(?<![\w.~])\/(?:home|Users|root)(?![\w-])(?:\/[\w.-]+(?:\/\S*)?)?/g),
    ...[...text.matchAll(/(?<![\w.])\d{1,3}(?:\.\d{1,3}){3}(?!\w|\.\d)/g)]
      .filter((m) => m[0].split(".").every((o) => Number(o) <= 255))
      .filter((m) => !/^(127\.|0\.0\.0\.0$)/.test(m[0]) && !(versions.has(m[0]) && !addressShaped(text, m.index ?? 0, m[0].length))),
  ].map((m) => m[0].replace(/[`'"),.\\]+$/, ""));
  return [...new Set(found)];
}

/** Whether a quad is used as an address rather than a number (URL host, host:port, or bare host after a scheme or `@`); a version argument is still refused when used to reach something. */
function addressShaped(text: string, at: number, length: number): boolean {
  const before = text.slice(Math.max(0, at - 8), at), after = text.slice(at + length, at + length + 2);
  // A scheme or user part right before it (`https://`, `user@`), or a port right after it (`:8443`), means a host.
  return /(?:\/\/|@)$/.test(before) || /^:\d/.test(after);
}

/** Keys whose string values a review or reply publishes as comment text; a finding's path and the repo are the PR's own names, not read. */
const TEXT_KEYS = new Set(["title", "why", "evidence", "fix_brief", "option", "incomplete", "body", "stale_guidance"]);
/** Text as GitHub receives it: invisible format and control characters dropped (the poster's `plain` does the same), so none can hide a match. */
const normal = (t: string) => t.replace(/[^\P{Cc}\n\t]|\p{Cf}/gu, "");
export function publishedText(args: unknown): string[] {
  const out: string[] = [];
  const read = (x: unknown) => { if (typeof x === "string") out.push(normal(x)); else if (Array.isArray(x)) x.forEach(read); };
  JSON.parse(JSON.stringify(args ?? null), (k, x) => { if (TEXT_KEYS.has(k)) read(x); return x; });
  return out;
}
/** Every instance detail in `text` replaced, longest match first, repeated until none is left (a removed host can expose a path), by a marker shorter than any match so no field outgrows its schema limit. Nothing else in the text changes. */
export function withoutInstanceDetailsIn(text: string): string {
  let out = text;
  for (let i = 0; i < 3; i++) {
    const found = instanceDetailsIn(out).sort((a, b) => b.length - a.length);
    if (!found.length) break;
    out = out.replace(new RegExp(found.map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g"), "[x]");
  }
  return out;
}
/** The args with instance details removed from comment text (invisible format characters dropped too, so none can hide a match). */
export function withoutInstanceDetails<T>(args: T): T {
  const cleanAll = (x: unknown): unknown => (typeof x === "string" ? withoutInstanceDetailsIn(normal(x)) : Array.isArray(x) ? x.map(cleanAll) : x);
  return JSON.parse(JSON.stringify(args), (k, x) => (TEXT_KEYS.has(k) ? cleanAll(x) : x));
}
