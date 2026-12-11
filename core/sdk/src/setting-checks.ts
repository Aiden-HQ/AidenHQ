// Setting-value and host checks shared by the kernel, the manifest loader and the Board. This file imports nothing: the Board web bundles it.

const bound = (n: number) => n.toLocaleString("en-US");
type NumberBounds = { min?: number | undefined; max?: number | undefined; whole?: boolean | undefined; exclusiveMin?: boolean | undefined };

export const hasBounds = (b: NumberBounds | undefined): b is NumberBounds => Boolean(b && (b.min !== undefined || b.max !== undefined || b.whole || b.exclusiveMin));

/** Why `value` can't be this setting's number, or null when it can: one check for the loader, the kernel and the Board. */
export function numberProblem(value: unknown, b: NumberBounds): string | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return "a number";
  if (b.whole && !Number.isInteger(value)) return "a whole number";
  const { min, max } = b;
  const lo = min === undefined ? undefined : bound(min);
  const hi = max === undefined ? undefined : bound(max);
  if (min !== undefined && (b.exclusiveMin ? value <= min : value < min)) {
    if (hi === undefined) return b.exclusiveMin ? `a number above ${lo}` : `a number ${lo} or more`;
    return b.exclusiveMin ? `a number above ${lo} and at most ${hi}` : `a number from ${lo} to ${hi}`;
  }
  if (max !== undefined && value > max) {
    if (lo === undefined) return `a number at most ${hi}`;
    return b.exclusiveMin ? `a number above ${lo} and at most ${hi}` : `a number from ${lo} to ${hi}`;
  }
  return null;
}

const SECRET_PARAM = /token|key|secret|sig|password|passwd|auth|code|session|credential/i;
// One reading of a host pattern (`api.example.com`, `*.example.com`, either with `:port`) and two policies over it.
const hostPattern = (pattern: string) => {
  const [host = "", port] = pattern.toLowerCase().split(":");
  return { host, port, suffix: host.startsWith("*.") ? host.slice(1) : undefined };
};
const covers = (p: ReturnType<typeof hostPattern>, host: string, nested: boolean) => {
  const h = host.toLowerCase();
  if (p.suffix === undefined) return p.host !== "" && p.host === h;
  return h.endsWith(p.suffix) && h.length > p.suffix.length && (nested || !h.slice(0, -p.suffix.length).includes("."));
};
/** Where a credential or a module's request may go: `*.example.com` covers exactly one more label, and a written port must be `port` ("" for the scheme's own). */
export function hostMatches(pattern: string, host: string, port: string): boolean {
  const p = hostPattern(pattern);
  return (p.port === undefined || p.port === port) && covers(p, host, false);
}
// A URL setting's `host:` is the looser policy: `*.example.com` covers any depth of subdomain, and a pattern never names a port.
const settingHostMatches = (host: string, pattern: string) => {
  const p = hostPattern(pattern);
  return p.port === undefined && covers(p, host, true);
};


/** Why `value` can't be this URL setting, or null . Empty means not set. */
export function urlProblem(value: unknown, host?: string): string | null {
  if (value === "" || value == null) return null;
  if (typeof value !== "string") return "a URL is text";
  if (value.length > 500) return "at most 500 characters";
  if (/[\s\x00-\x1f\x7f$]/.test(value)) return "no spaces, control characters or $";
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return "not a URL (it starts with https://)";
  }
  if (u.protocol !== "https:") return "https:// only";
  if (u.username || u.password) return "no user name or password in the URL: sign in with Connect instead";
  if (u.hash) return "no #fragment";
  if (u.hostname.endsWith(".")) return "a host name without a trailing dot";
  const name = u.hostname.toLowerCase();
  if (!name.includes(".") || /^\[|^[\d.]+$/.test(name) || /(^|\.)(localhost|local|internal|home|lan)$/i.test(name)) return "a public host name (not an IP address or a local name)";
  if (host && !settingHostMatches(name, host)) return `the host must be ${host.startsWith("*.") ? `a ${host.slice(2)} address (${host})` : host}`;
  const secret = [...u.searchParams.keys()].find((k) => SECRET_PARAM.test(k));
  if (secret) return `no credentials in the URL (the "${secret}" parameter): connections sign in with Connect, and secrets live in the vault`;
  return null;
}

// A teammate's name (module default or the owner's rename, overrides.agents.<key>.name). It must be addressable: chat's @name and the task tools match agents by name or key, so it may not collide with any other agent's, hidden ones included; a task comment's @handle is the name without spaces: letters, digits and - only, and unique.
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
// One space between words: chat's @name parser takes a single separator.
const SHAPE = /^[A-Za-z][A-Za-z0-9 -]{0,23}$/;
// What a task's assignee text reads before it looks for an agent (loop/assignee.ts `resolveHolder`): a name spelled so would never reach its agent.
const RESERVED = new Set(["owner", "user", "me", "self"]);
const handle = (s: string) => s.replace(/\s+/g, "").toLowerCase();

/** Why `name` can't be the name of the agent `key` given the other `agents` (by key), or undefined. With no agents it checks the shape alone. */
export function teammateNameProblem(name: unknown, key: string, agents: Record<string, { name: string }>): string | undefined {
  if (typeof name !== "string" || !SHAPE.test(name) || name.trim() !== name || name.includes("  ") || name.split(" ").length > 4) return "a name is 1 to 24 letters, digits, spaces or -, at most 4 words";
  const n = norm(name);
  const h = handle(name);
  if (RESERVED.has(name.toLowerCase())) return `${name} is a word tasks use for the owner or the agent itself`;
  for (const [k, a] of Object.entries(agents)) {
    if (k === key) continue;
    if (norm(String(a.name ?? "")) === n || handle(String(a.name ?? "")) === h) return `${name} is already an agent's name`;
    if (norm(k) === n) return `${n} is an agent's key`;
  }
  return undefined;
}
