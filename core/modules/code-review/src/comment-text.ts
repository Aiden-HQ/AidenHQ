// Comment text both a review post and a failure cause write: model text made inert in a GitHub comment.

/** Model text made inert in a GitHub comment: control characters dropped, `<` escaped (no forged marker or tag), brackets, `://` and `www.` written as entities (no link, image or autolink in any spelling), every `@name` an entity so nobody is pinged (the github tool's scrub keeps entities and strips invisible characters). */
export function plain(s: string, max: number): string {
  const t = s
    .replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === "\n" || c === "\t" ? c : ""))
    .replace(/</g, "&lt;")
    .replace(/\[/g, "&#91;")
    .replace(/\]/g, "&#93;")
    .replace(/:\/\//g, ":&#47;&#47;")
    .replace(/\bwww\./gi, "www&#46;")
    .replace(/@(?=[A-Za-z0-9_-])/g, "&#64;")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (t.length <= max) return t;
  let end = max - 1;
  // Never cut a surrogate pair; a partial escaped entity would render literally.
  const last = t.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  const amp = t.lastIndexOf("&", end - 1);
  if (amp >= 0 && /^&(?:lt|gt|amp|#\d{0,4})?$/.test(t.slice(amp, end))) end = amp;
  return `${t.slice(0, end)}…`;
}

/** `s` in a code fence longer than any backtick run inside it, so it cannot close early. */
export const fence = (s: string, info = ""): string => {
  const ticks = "`".repeat(Math.max(3, ...[...s.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${ticks}${info}\n${s}\n${ticks}`;
};
