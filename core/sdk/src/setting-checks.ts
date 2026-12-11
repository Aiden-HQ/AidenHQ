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

// ---- A setting's value: the one rule the kernel refuses by and the Board form checks before Save.

/** The parts of a setting's declaration (`SettingDecl`) its value rules read. */
export type ValueDecl = {
  type?: "string" | "number" | "boolean" | "url" | "timezone" | "object" | "array" | undefined;
  default?: unknown;
  values?: readonly (string | number | boolean)[] | undefined;
  pattern?: string | undefined;
  host?: string | undefined;
  entry?: string | undefined;
} & NumberBounds;

/** The declared type, or the one `default` (or a number range) implies; otherwise one line of text. */
export function typeOf(d: ValueDecl): NonNullable<ValueDecl["type"]> {
  if (d.type) return d.type;
  if (Array.isArray(d.default)) return "array";
  if (typeof d.default === "boolean") return "boolean";
  if (typeof d.default === "number" || d.min !== undefined || d.max !== undefined || d.whole || d.exclusiveMin) return "number";
  if (d.default !== null && typeof d.default === "object") return "object";
  return "string";
}

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const plain = (s: string) => !/[\x00-\x1f\x7f$]/.test(s);

/** Whether `tz` is a named IANA zone (Asia/Dubai, UTC), never a numeric offset: Postgres reads offsets with the opposite sign to Intl. */
export function ianaZone(tz: string): boolean {
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// A structured value: at most 8 levels and 2,000 values, keys of letters, digits, _ . - / or *, plain strings.
function boundedProblem(v: unknown): string | null {
  let n = 0;
  const walk = (x: unknown, depth: number): string | null => {
    if (++n > 2000 || depth > 8) return "at most 8 levels and 2000 values";
    if (x === null || typeof x === "boolean" || (typeof x === "number" && Number.isFinite(x))) return null;
    if (typeof x === "string") return x.length <= 500 && plain(x) ? null : "plain text of at most 500 characters, no control characters or $";
    if (Array.isArray(x)) {
      for (const y of x) {
        const p = walk(y, depth + 1);
        if (p) return p;
      }
      return null;
    }
    if (!isMap(x)) return "plain values only";
    for (const [k, y] of Object.entries(x)) {
      if (!/^[\w./*-]{1,64}$/.test(k)) return `${k.slice(0, 40)} isn't a key`;
      const p = walk(y, depth + 1);
      if (p) return p;
    }
    return null;
  };
  return walk(v, 0);
}

/** Why `v` can't be this setting's value, in words that follow "<key>: " (the form: "Needs …"), or null. `null` (reset) always passes. */
export function settingProblem(d: ValueDecl, v: unknown): string | null {
  if (v === null) return null;
  const type = typeOf(d);
  if (type === "object") return !isMap(v) ? "a map" : boundedProblem(v);
  const like = d.pattern === undefined ? undefined : new RegExp(d.pattern);
  const wanted = `a value like ${d.pattern}`;
  if (d.entry) {
    if (!Array.isArray(v)) return "a list of entries";
    const entry = d.entry;
    const name = (x: unknown) => (isMap(x) ? x[entry] : x);
    if (v.length > 50 || v.some((x) => typeof name(x) !== "string")) return `at most 50 entries, each a name or a map with its ${entry}`;
    const p = boundedProblem(v);
    if (p) return p;
    return like && v.some((x) => !like.test(String(name(x)))) ? wanted : null;
  }
  if (type === "string" && d.max !== undefined) {
    if (typeof v !== "string") return "text";
    if (new TextEncoder().encode(v).length > d.max) return `at most ${bound(d.max)} bytes`;
    return /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(v) ? "text without control characters" : null;
  }
  if (type === "array" ? !Array.isArray(v) : Array.isArray(v)) return type === "array" ? "a list" : "one value, not a list";
  const each: unknown[] = Array.isArray(v) ? v : [v];
  if (each.length > 50 || each.some((x) => !(typeof x === "string" || typeof x === "number" || typeof x === "boolean") || (typeof x === "string" && (x.length > 500 || !plain(x))))) return "plain values only";
  if (type === "boolean" && typeof v !== "boolean") return "true or false";
  if (type === "string" && typeof v !== "string") return "text";
  const allowed: readonly unknown[] | undefined = d.values;
  if (allowed && each.some((x) => !allowed.includes(x))) return `one of ${allowed.join(", ")}`;
  if (type === "timezone" && (typeof v !== "string" || !ianaZone(v))) return "an IANA time zone, such as Asia/Dubai";
  if (type === "url") {
    const p = urlProblem(v, d.host);
    if (p) return p;
  }
  if (type === "number" || hasBounds(d)) {
    const p = numberProblem(v, d);
    if (p) return p;
  }
  // A pattern describes text: a list under one holds only text (a `true` is not the name "true").
  if (like && Array.isArray(v) && v.some((x) => typeof x !== "string")) return `a list of text matching ${d.pattern}`;
  return like && each.some((x) => !(x === "" && !Array.isArray(v)) && !like.test(String(x))) ? wanted : null;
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
