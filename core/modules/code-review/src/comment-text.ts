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
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}
