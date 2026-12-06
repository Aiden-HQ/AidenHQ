import { z } from "zod";
import { AgentId, refuse, type Refusal } from "../kinds/index.ts";

// The pure half of settings: declarations, value rules, subjects, the authority table, the autonomy gate and undo
// planning. `SettingDecl` moves verbatim into the SDK's manifest schema (core/sdk/src/manifest.ts) when phase 3a lands.

const Scalar = z.union([z.string(), z.number(), z.boolean()]);
type Scalar = z.infer<typeof Scalar>;

/**
 * One setting's declaration, as module manifests and the core declare it. A missing `type` is inferred from `default`.
 * `max` on a `type: string` is its size in bytes and makes it multi-line text; other strings are one plain line of at
 * most 500 characters. `when` shows and applies the setting only while every named setting has that value. `writers`
 * holds `owner` or the writer tools `<connection>.<tool>` that may change it; `apply: host` also pushes it to the updater.
 */
export const SettingDecl = z.strictObject({
  title: z.string().min(1),
  doc: z.string().optional(),
  type: z.enum(["string", "number", "boolean", "url", "object", "array"]).optional(),
  default: z.unknown().optional(),
  values: z.array(Scalar).optional(),
  pattern: z.string().optional(),
  host: z.string().optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  whole: z.boolean().optional(),
  exclusiveMin: z.boolean().optional(),
  entry: z.string().optional(),
  editable: z.boolean().optional(),
  writers: z.array(z.string().min(1)).optional(),
  required: z.boolean().optional(),
  install: z.boolean().optional(),
  apply: z.enum(["live", "host"]).optional(),
  when: z.record(z.string(), Scalar).optional(),
});
export type SettingDecl = z.infer<typeof SettingDecl>;

export const SETTING_KEY = /^[a-z][a-z0-9_]{0,60}$/;
export const SECRET_LOOKING = /token|secret|password/i;
const NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;

// ---- Values.

const bound = (n: number) => n.toLocaleString("en-US");
type NumberBounds = Pick<SettingDecl, "min" | "max" | "whole" | "exclusiveMin">;

/** Why `value` can't be this setting's number, or null when it can (ported unchanged from kernel/sdk/src/number-setting.ts). */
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
const hostMatches = (host: string, pattern: string) => {
  const h = host.toLowerCase();
  const p = pattern.toLowerCase();
  return p.startsWith("*.") ? h.endsWith(p.slice(1)) && h.length > p.length - 1 : h === p;
};

/** Why `value` can't be this URL setting, or null (ported from kernel/sdk/src/url-setting.ts). Empty means not set. */
function urlProblem(value: unknown, host?: string): string | null {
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
  if (host && !hostMatches(name, host)) return `the host must be ${host.startsWith("*.") ? `a ${host.slice(2)} address (${host})` : host}`;
  const secret = [...u.searchParams.keys()].find((k) => SECRET_PARAM.test(k));
  if (secret) return `no credentials in the URL (the "${secret}" parameter): connections sign in with Connect, and secrets live in the vault`;
  return null;
}

/** The declared type, or the one `default` (or a number range) implies; otherwise one line of text. */
export function typeOf(d: SettingDecl): NonNullable<SettingDecl["type"]> {
  if (d.type) return d.type;
  if (Array.isArray(d.default)) return "array";
  if (typeof d.default === "boolean") return "boolean";
  if (typeof d.default === "number" || d.min !== undefined || d.max !== undefined || d.whole || d.exclusiveMin) return "number";
  if (d.default !== null && typeof d.default === "object") return "object";
  return "string";
}

const plain = (s: string) => !/[\x00-\x1f\x7f$]/.test(s);
const isMap = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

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

/** Today's value rules for a setting (`settings-change.ts` `checkSettingValue`, `boundedValue`); `null` (reset) always passes. */
export function validateValue(key: string, d: SettingDecl, v: unknown): Refusal | undefined {
  if (v === null) return undefined;
  const bad = (why: string) => refuse("invalid", `${key}: ${why}`);
  const type = typeOf(d);
  if (type === "object") {
    if (!isMap(v)) return bad("a map");
    const p = boundedProblem(v);
    return p ? bad(p) : undefined;
  }
  if (d.entry) {
    if (!Array.isArray(v)) return bad("a list of entries");
    const entry = d.entry;
    const name = (x: unknown) => (isMap(x) ? x[entry] : x);
    if (v.length > 50 || v.some((x) => typeof name(x) !== "string")) return bad(`at most 50 entries, each a name or a map with its ${entry}`);
    const p = boundedProblem(v);
    if (p) return bad(p);
    const shape = d.pattern === undefined ? undefined : new RegExp(d.pattern);
    if (shape && v.some((x) => !shape.test(String(name(x))))) return bad(`must match ${d.pattern}`);
    return undefined;
  }
  if (type === "string" && d.max !== undefined) {
    if (typeof v !== "string") return bad("text");
    if (Buffer.byteLength(v) > d.max) return bad(`at most ${bound(d.max)} bytes`);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(v)) return bad("text without control characters");
    return undefined;
  }
  if (type === "array" ? !Array.isArray(v) : Array.isArray(v)) return bad(type === "array" ? "a list" : "one value, not a list");
  const each: unknown[] = Array.isArray(v) ? v : [v];
  if (each.length > 50 || each.some((x) => !(typeof x === "string" || typeof x === "number" || typeof x === "boolean") || (typeof x === "string" && (x.length > 500 || !plain(x))))) {
    return bad("plain values only");
  }
  if (type === "boolean" && typeof v !== "boolean") return bad("true or false");
  if (type === "string" && typeof v !== "string") return bad("text");
  if (d.values && each.some((x) => !d.values?.includes(z.union([z.string(), z.number(), z.boolean()]).parse(x)))) return bad(`one of ${d.values.join(", ")}`);
  if (type === "url") {
    const p = urlProblem(v, d.host);
    if (p) return bad(p);
  }
  if (type === "number" || d.min !== undefined || d.max !== undefined || d.whole || d.exclusiveMin) {
    const p = numberProblem(v, d);
    if (p) return refuse("invalid", `${key} must be ${p}`);
  }
  const shape = d.pattern === undefined ? undefined : new RegExp(d.pattern);
  if (shape && each.some((x) => !(x === "" && !Array.isArray(v)) && !shape.test(String(x)))) return refuse("invalid", `${key} must match ${d.pattern}`);
  return undefined;
}

/** A setting applies, and shows, only while every setting its `when` names has that value. */
export const whenActive = (d: SettingDecl, valueOf: (key: string) => unknown): boolean =>
  Object.entries(d.when ?? {}).every(([k, want]) => valueOf(k) === want);

// ---- Secrets: a pasted value is checked here, in the kernel, and never reaches a module's worker.

export const SecretShape = z.strictObject({
  pattern: z.string().optional(),
  fields: z.array(z.strictObject({ name: z.string().min(1), pattern: z.string().optional(), maxLength: z.number().int().positive().optional() })).optional(),
});
export type SecretShape = z.infer<typeof SecretShape>;

/** Why a pasted secret breaks its declared shape (field names only, never the value), or undefined. */
export function shapeProblem(name: string, shape: SecretShape | undefined, value: unknown): Refusal | undefined {
  const bad = (field: string, message: string) => ({ ...refuse("invalid", `${name}: ${field ? `${field} ` : ""}${message}`), errors: [{ field: field || name, message }] });
  if (!shape?.fields) {
    if (typeof value !== "string" || !value) return bad("", "paste the value as text");
    if (shape?.pattern && !new RegExp(shape.pattern).test(value)) return bad("", "doesn't have the expected format");
    return undefined;
  }
  if (!isMap(value)) return bad("", `fill in ${shape.fields.map((f) => f.name).join(", ")}`);
  const known = new Set(shape.fields.map((f) => f.name));
  const extra = Object.keys(value).find((k) => !known.has(k));
  if (extra !== undefined) return bad(extra.slice(0, 40), "isn't a field of this secret");
  for (const f of shape.fields) {
    const v = value[f.name];
    if (typeof v !== "string" || !v) return bad(f.name, "is empty");
    if (f.maxLength !== undefined && v.length > f.maxLength) return bad(f.name, `is longer than ${f.maxLength} characters`);
    if (f.pattern && !new RegExp(f.pattern).test(v)) return bad(f.name, "doesn't have the expected format");
  }
  return undefined;
}

// ---- Subjects: what one change names.

const AGENT_FIELDS = ["name", "models", "enabled", "handbook", "rules", "max_parallel"] as const;
const SCHEDULE_FIELDS = ["cron", "tz", "paused", "model"] as const;
export const Subject = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("setting"), key: z.string().regex(SETTING_KEY) }),
  z.strictObject({ kind: z.literal("agent"), agent: AgentId, field: z.enum(AGENT_FIELDS) }),
  z.strictObject({ kind: z.literal("grant"), agent: AgentId, connection: z.string().regex(NAME) }),
  z.strictObject({ kind: z.literal("schedule"), schedule: z.uuid(), field: z.enum(SCHEDULE_FIELDS) }),
  z.strictObject({ kind: z.literal("module"), module: z.string().regex(NAME) }),
]);
export type Subject = z.infer<typeof Subject>;

export function subjectKey(s: Subject): string {
  switch (s.kind) {
    case "setting":
      return `setting:${s.key}`;
    case "agent":
      return `agent:${s.agent}:${s.field}`;
    case "grant":
      return `grant:${s.agent}:${s.connection}`;
    case "schedule":
      return `schedule:${s.schedule}:${s.field}`;
    case "module":
      return `module:${s.module}`;
    default: {
      const never: never = s;
      return never;
    }
  }
}

const Marketplace = z.strictObject({ marketplace: z.string().min(1).max(200), sha: z.string().regex(/^[0-9a-f]{40}$/) });
const LocalPin = z.strictObject({
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  path: z.string().regex(/^modules\/[a-z0-9][a-z0-9_-]{0,62}$/),
  sha: z.string().regex(/^[0-9a-f]{40}$/),
  digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
});
/** A module's on/off and, for a third-party or local module, the pinned source it runs. */
export const ModuleValue = z.strictObject({ on: z.boolean(), source: z.union([Marketplace, LocalPin]).optional() });
export type ModuleValue = z.infer<typeof ModuleValue>;
export type Tier = "official" | "local" | "third-party";

// ---- Who may change what (Decision 6).

export type Rating = "plain" | "authority" | "owner_only";
const RANK: Record<Rating, number> = { plain: 0, authority: 1, owner_only: 2 };
export const higher = (a: Rating, b: Rating): Rating => (RANK[b] > RANK[a] ? b : a);

/** One change as `classify` sees it: the effective before and after, read under the subject's lock, never the agent's claim. */
export type ClassifyInput = {
  subject: Subject;
  before: unknown;
  after: unknown;
  decl?: SettingDecl;
  tier?: Tier;
  // A module turned off whose closure over `requires` stops a write check, the AI reviewer or an executor provider.
  dropsSafeguard: boolean;
  // The agent making the change, when it is an agent.
  selfAgent?: string;
};

const Tools = z.array(z.string());
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** The rating of one change by an actor; an owner always rates `plain`. A `Refusal` means the generic tools may not make it. */
export function classify(c: ClassifyInput, actor: { owner: boolean }): Rating | Refusal {
  if (actor.owner) return "plain";
  const s = c.subject;
  switch (s.kind) {
    case "setting": {
      const writers = c.decl?.writers ?? [];
      const tools = writers.filter((w) => w !== "owner");
      if (tools.length) return refuse("writer_tool", `${s.key} changes only through ${tools.join(" or ")}`);
      return writers.includes("owner") ? "owner_only" : "plain";
    }
    case "agent":
      if (s.field === "enabled") return c.before === false && c.after === true ? "authority" : "plain";
      if (s.field === "handbook" || s.field === "rules") return c.selfAgent === s.agent ? "plain" : "authority";
      return "plain";
    case "grant": {
      const before = new Set(Tools.catch([]).parse(c.before));
      return Tools.catch([]).parse(c.after).some((t) => !before.has(t)) ? "owner_only" : "plain";
    }
    case "schedule":
      return s.field === "paused" && c.before === true && c.after === false ? "authority" : "plain";
    case "module": {
      const b = ModuleValue.catch({ on: false }).parse(c.before);
      const a = ModuleValue.catch({ on: false }).parse(c.after);
      let r: Rating = "plain";
      if (!b.on && a.on) r = higher(r, c.tier === "third-party" ? "owner_only" : "authority");
      if (b.on && !a.on && c.dropsSafeguard) r = higher(r, "owner_only");
      if (!sameJson(b.source, a.source)) {
        const thirdPartyNewSha = c.tier === "third-party" && b.source?.sha !== a.source?.sha;
        r = higher(r, thirdPartyNewSha ? "owner_only" : "authority");
      }
      return r;
    }
    default: {
      const never: never = s;
      return never;
    }
  }
}

/** A save's rating is the highest of its changes; the first refusal wins. */
export function classifySave(cs: ClassifyInput[], actor: { owner: boolean }): Rating | Refusal {
  let r: Rating = "plain";
  for (const c of cs) {
    const one = classify(c, actor);
    if (typeof one !== "string") return one;
    r = higher(r, one);
  }
  return r;
}

// ---- Autonomy (Decision 15).

export const AUTONOMY = ["off", "tier0", "full"] as const;
export type Autonomy = (typeof AUTONOMY)[number];
export type Gate = "run" | "review" | "review_then_owner";

/** How a write goes at this autonomy: run it, have the AI reviewer decide, or have the reviewer read it and the owner decide. */
export function gateOf(access: "write" | "destructive", autonomy: Autonomy): Gate {
  if (autonomy === "off") return "review_then_owner";
  if (access === "write") return "run";
  return autonomy === "full" ? "review" : "review_then_owner";
}

// ---- Undo (Decision 4).

export type JournalChange = { key: string; subject: Subject; before: unknown; beforeInherited: boolean; rev: number };

/** Undo applies each change's `before` (an inherited one as a reset) only while no later save touched any subject. */
export function planUndo(changes: JournalChange[], current: Map<string, number>): { changes: { subject: Subject; value: unknown; base: number }[] } | (Refusal & { subject: string }) {
  const touched = changes.filter((c) => current.get(c.key) !== c.rev).map((c) => c.key);
  if (touched.length) return { ...refuse("changed_since", `a later save changed ${touched.join(", ")}: undo that first, or change it again`), subject: touched.join(",") };
  return { changes: changes.map((c) => ({ subject: c.subject, value: c.beforeInherited ? null : c.before, base: c.rev })) };
}

// ---- The owner profile: one standing decision per line under "Owner decisions" (settings-change.ts `withDecision`).

const PROFILE_MAX = 20_000;
const normalise = (line: string) =>
  line
    .trim()
    .replace(/^-\s+/, "")
    .replace(/\(\s*\d{4}-\d{1,2}-\d{1,2}\s*,\s*[A-Za-z][A-Za-z0-9]*-\d+\s*\)\s*$/, "")
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
    .filter(Boolean)
    .join(" ");

/** The profile with one decision added (or `replaces` swapped); an already-present decision is refused, naming the line. */
export function withDecision(profile: string, decision: string, replaces?: string): string | Refusal {
  const lines = profile.replace(/\n+$/, "").split("\n");
  if (lines.length === 1 && lines[0] === "") lines.pop();
  const entry = `- ${decision.trim().replace(/^-\s+/, "")}`;
  const done = (): string | Refusal => {
    const out = `${lines.join("\n")}\n`;
    if (Buffer.byteLength(out.trim()) > PROFILE_MAX) return refuse("invalid", `profile: with this decision the profile is over ${PROFILE_MAX} bytes, past what agents read: shorten it first`);
    return out;
  };
  let head = lines.findIndex((l) => /^#{1,6}\s+Owner decisions\s*$/i.test(l));
  const sectionEnd = () => {
    const e = lines.findIndex((l, i) => i > head && /^#{1,6}\s/.test(l));
    return e < 0 ? lines.length : e;
  };
  const isDecision = (l: string, i: number) => i > head && i < sectionEnd() && /^-\s/.test(l.trim());
  if (replaces !== undefined) {
    const old = replaces.trim().replace(/^-\s+/, "");
    const at = head < 0 ? -1 : lines.findIndex((l, i) => isDecision(l, i) && l.trim().replace(/^-\s+/, "") === old);
    if (at < 0) return refuse("invalid", 'profile: the decision `replaces` names isn\'t under "Owner decisions" now: read it again');
    lines[at] = entry;
    return done();
  }
  const key = normalise(decision);
  const dup = head < 0 ? undefined : lines.find((l, i) => isDecision(l, i) && normalise(l) === key);
  if (dup !== undefined) return refuse("duplicate", `profile: that decision is already under "Owner decisions" as \`${dup.trim()}\`; to change it, send \`replaces\` with that line`);
  if (head < 0) {
    if (lines.length && lines.at(-1)?.trim()) lines.push("");
    lines.push("## Owner decisions");
    head = lines.length - 1;
  }
  let end = sectionEnd();
  while (end > head + 1 && !lines[end - 1]?.trim()) end--;
  lines.splice(end, 0, ...(end === head + 1 ? ["", entry] : [entry]));
  return done();
}

export type { Scalar };
