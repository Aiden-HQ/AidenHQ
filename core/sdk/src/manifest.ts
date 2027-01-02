import { z } from "zod";
import { ToolName } from "./protocol.ts";
import { hostMatches, numberProblem } from "./setting-checks.ts";
import { fromApi2 } from "./api2.ts";
import { isMap } from "./util.ts";
import { SIGN_AS } from "./signature.ts";

export { numberProblem } from "./setting-checks.ts";

// The module manifest (`core/modules/<m>/manifest.yaml`). One schema validates official, local and third-party modules;
// `parseManifest` adds the tier powers after the schema parse. This package imports nothing from core/src.

export type Tier = "official" | "local" | "third-party";

/**
 * What each tier may do, in one place: every capability decision reads this table, never `tier === …`. A local or
 * third-party module has every official power the owner grants it, except owner identity (`mayAttest`, `ownerNotices`)
 * and third-party isolation (`ownWorker`, `buildInSandbox`, `plannedCredentialedCalls`).
 */
export const TIER: Record<Tier, {
  // Its code runs in a worker of its own, never beside another module's.
  ownWorker: boolean;
  // Its bundle is built inside the sandbox (no network, its source read-only), and runs only where untrusted code may.
  buildInSandbox: boolean;
  // A credentialed token call or read POST is planned and sent by the kernel, never on the module's own word that it reads.
  plannedCredentialedCalls: boolean;
  // Its words may reach the owner as a kernel notice (a connection's need, an incident's severity, an owner filing).
  ownerNotices: boolean;
  // It may speak with the owner's authority: a connection's `attests`, `identity`, `channel`, `returns: trusted`, `owner_words`.
  mayAttest: boolean;
  // The product's release ships it: the release may pin its service images, make its credentials and decide how it starts.
  shipped: boolean;
}> = {
  official: { ownWorker: false, buildInSandbox: false, plannedCredentialedCalls: false, ownerNotices: true, mayAttest: true, shipped: true },
  local: { ownWorker: false, buildInSandbox: false, plannedCredentialedCalls: false, ownerNotices: true, mayAttest: false, shipped: false },
  "third-party": { ownWorker: true, buildInSandbox: true, plannedCredentialedCalls: true, ownerNotices: false, mayAttest: false, shipped: false },
};
export type Access = "read" | "write" | "destructive";

export const DESTRUCTIVE_NAME = /delete|trash|remove|purge/i;

const name = z.string().regex(/^[a-z0-9][a-z0-9_-]*$/, "use lowercase letters, digits, - and _");
// A module's own name: no `_`, so its `mod_<name>` schema and roles (each `-` written `_`) name one module only.
export const MODULE_NAME = /^[a-z0-9][a-z0-9-]*$/;
const moduleName = z.string().regex(MODULE_NAME, "a module name is lowercase letters, digits and -");

/**
 * The module API this SDK provides (SemVer, `core/sdk/package.json`'s version): the manifest schema, `HostApi`, the
 * helpers and the zod major the SDK re-exports. A manifest's `core:` range must cover it.
 */
export const MODULE_API = "3.35.0";
/** The header a manifest the kernel writes for a new module starts with: `core` stays at the base API a new module uses, so any kernel of this major can load it. */
export const MANIFEST_HEADER = { protocol: 2, version: "1.0.0", core: "^3.0.0" } as const;
// semver.org's grammar.
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
// One or more caret ranges (`^1.2.0`, or `^1.4.0 || ^2.0.0` across a deprecation window): a major from a minimum version.
const CORE_RANGE = /^\^\d+\.\d+\.\d+( \|\| \^\d+\.\d+\.\d+)*$/;
const triple = (v: string) => {
  const [major = 0, minor = 0, patch = 0] = v.split(/[.-]/).map(Number);
  return { major, minor, patch };
};
/** What each major changed, named in the refusal of a module declaring an older major: there is no shim, so the module must be updated. */
const API_BREAKS: Record<number, string> = {
  2: "parseFeed is now splitFeed, and a source passes the records it could not read as Page.invalid",
  3: "manifests changed shape (run `bun core/scripts/codemod-api3.ts <module dir>` from an AidenHQ checkout) and event handlers do database work only; docs/design/module-api-3.md lists every change",
};
/**
 * Why a `core:` range that misses `api` is refused, with the fix: a module made for an older major is told what that major
 * changed and the range to declare once it works with it; one made for a newer API needs a newer AidenHQ.
 */
export function coreMiss(range: string, api: string = MODULE_API): string {
  const major = triple(api).major;
  const head = `core: this module works with module API ${range}, and this AidenHQ provides ${api}`;
  if (!range.split(" || ").every((term) => triple(term.slice(1)).major < major)) return `${head}: update AidenHQ, or use a version of the module made for module API ${api}`;
  const change = API_BREAKS[major];
  return `${head}${change ? ` (module API ${major} changed: ${change})` : ""}: once the module works with module API ${major}, set \`core: ^${major}.0.0\` in its manifest.yaml, or use a version of it made for module API ${major}`;
}
/** Whether a `core:` range names the major before this API's (read through its translation, `fromApi2`, for one window). */
export const previousMajor = (range: string, api: string = MODULE_API): boolean => range.split(" || ").some((t) => triple(t.slice(1)).major === triple(api).major - 1);
/** Whether a `core:` range covers a module API version: some caret term has its major and is at or below it. */
export function coreCovers(range: string, api: string = MODULE_API): boolean {
  const a = triple(api);
  return range.split(" || ").some((term) => {
    const t = triple(term.slice(1));
    return t.major === a.major && (t.minor < a.minor || (t.minor === a.minor && t.patch <= a.patch));
  });
}
/** The Board's own page names under its agent paths: an agent (teammate) key can't be one. */
export const RESERVED_AGENT_KEYS = new Set(["agents", "all", "library", "costs", "flow", "decisions", "hire", "modules", "m"]);

const text = z.string().min(1);
const reason = z.string().min(10, "give a reason of at least 10 characters");
const secretName = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_-]*$/, "a plain secret name: letters, digits, _ and -");
// Vendor-issued values saved as the module's own secrets: the JSON pointer of each field in the answer, and the secret it becomes.
const Saves = z.record(z.string().regex(/^(\/[^/]+)+$/, "a JSON pointer such as /credentials/client_id"), secretName);
const settingsRef = z.string().regex(/^\$\{settings\.[A-Za-z0-9_.-]+\}$/);

const validRegex = (source: string): boolean => {
  try {
    new RegExp(source);
    return true;
  } catch {
    return false;
  }
};
const Regex = z.string().refine(validRegex, "not a valid regular expression");
const AppPermission = z.string().regex(/^[a-z_]{1,40}$/);

// `*.example.com` is the widest wildcard: one leading label, then at least two labels.
const Host = text.superRefine((h, ctx) => {
  if (h.includes("*")) {
    if (!/^\*(\.[a-z0-9-]+){2,}$/i.test(h)) ctx.addIssue({ code: "custom", message: `host "${h}" is too broad: a wildcard is one leading label before a full domain, like *.example.com` });
  } else if (!/^[a-z0-9][a-z0-9.-]*(:\d{1,5})?$/i.test(h)) {
    ctx.addIssue({ code: "custom", message: `host "${h}" must be a bare host name (no scheme or path)` });
  }
});

const Shape = z.strictObject({
  pattern: Regex.optional(),
  // `optional`: an entry may leave the field out (a TOTP seed); every other field must be filled in.
  fields: z.array(z.strictObject({ name: text, pattern: Regex.optional(), maxLength: z.number().int().positive().optional(), optional: z.literal(true).optional() })).optional(),
});
/** A secret's declared shape: the kernel checks a pasted value against it before it is stored. */
export type SecretShape = z.infer<typeof Shape>;
// `box`: a map of logins the owner supplied for sites (never a vendor connection's credential), whose entries the module's box
// op may have the kernel sign in with for a session's box, which gets only the signed-in session (core/src/runtime/box-ops.ts).
// `service`: a map the owner supplied for one of the module's own containers (SSH keys), which the module's worker may have the kernel
// send that service as a request body (`services.call` `body_secret`) without the worker ever reading it.
const Secret = z.strictObject({ header: text, prefix: z.string().optional(), hosts: z.array(Host).min(1), shape: Shape.optional(), box: z.literal(true).optional(), service: name.optional() });

// A kernel-side check of a pasted secret with its vendor, before it is stored: the kernel POSTs `form` (`${value}` stands for the
// pasted value) to `url`, a host this module's `http.hosts` covers, and refuses the save when the JSON answer's `field` is `equals`.
// Any other answer, and a network failure, lets the value save. The value never reaches the module's worker. Not a
// sandboxed (third-party) module's: the request is the kernel's own, outside the module network policy.
const SecretProbe = z.strictObject({
  url: z.string().regex(/^https:\/\//, "an https address"),
  form: z.record(z.string(), z.string()),
  refuse: z.strictObject({ field: text, equals: text, message: text }),
});
export type SecretProbe = z.infer<typeof SecretProbe>;

const HeaderPrefix = z.string().regex(/ $/, "a prefix ends with a space, like \"Bearer \"");
const Auth = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("none") }),
  z.strictObject({
    kind: z.literal("oauth"),
    register: z.enum(["dynamic", "preregistered"]),
    // Names of the module's own vault secrets, one plain name each (no path). A public client (GitHub's device flow)
    // may ship its id as `id`, a literal or `${settings.x}`; a pasted `id_secret` overrides it.
    client: z
      .strictObject({ id_secret: secretName.optional(), id: text.optional(), secret_secret: secretName.optional() })
      .refine((c) => c.id_secret !== undefined || c.id !== undefined, "give the client's id_secret, its public id, or both")
      .optional(),
    // `optional` groups are what the owner picks at Connect (never asked unless picked): `labels` says each in plain words (the id when none), `recommended`
    // names the ones the picker starts ticked.
    scopes: z
      .strictObject({
        always: z.array(z.string()),
        optional: z.record(z.string(), z.array(z.string())).optional(),
        labels: z.record(z.string(), z.string().min(1).max(120)).optional(),
        recommended: z.array(z.string()).optional(),
      })
      .superRefine((s, ctx) => {
        const groups = Object.keys(s.optional ?? {});
        for (const k of [...Object.keys(s.labels ?? {}), ...(s.recommended ?? [])]) if (!groups.includes(k)) ctx.addIssue({ code: "custom", message: `${k} is not one of the optional scope groups` });
      }),
    resource: z.boolean().optional(),
    device: z.boolean().optional(),
    // The grant belongs to the app it was made with: when the owner pastes another client id, the saved accounts read as
    // signed out and Connect again signs in with the new app (Microsoft: an Entra app of the owner's own).
    client_bound: z.literal(true).optional(),
    // A vendor's own sign-in dialect: how its scopes are joined (default a space), extra authorization parameters
    // (Google's `access_type: offline` asks for a refresh token) and where its token answer nests the user's token
    // (Slack's `authed_user`).
    scope_separator: z.enum([" ", ","]).optional(),
    authorize_params: z.record(z.string(), z.string()).optional(),
    token_in: z.literal("authed_user").optional(),
    // The authorization parameter the scopes go in (Slack's `user_scope`; default `scope`).
    scope_param: z.literal("user_scope").optional(),
    // An install the same consent adds while the module's setting `when` is set (Slack's bot, in the app AidenHQ made): its
    // `params` go on the authorization address, only for an https redirect and the module's own client, and the token answer's
    // `save` fields become the module's secrets on the default account.
    install: z.strictObject({ when: name, params: z.record(z.string(), z.string()), save: Saves }).optional(),
    // Fixed endpoints for a vendor that publishes no discovery metadata (GitHub's device flow, Google over http);
    // without them they are discovered from the MCP address (RFC 9728, then RFC 8414). `revoke` is where disconnect
    // revokes the grant for a vendor with no RFC 7009 metadata (Slack's auth.revoke); discovery reads the standard one.
    endpoints: z.strictObject({ authorize: z.url({ protocol: /^https$/ }), token: z.url({ protocol: /^https$/ }), device: z.url({ protocol: /^https$/ }).optional(), revoke: z.url({ protocol: /^https$/ }).optional() }).optional(),
  }),
  // The prefix ends with a space, so the key is the header's last word and is redacted on its own when a vendor echoes it.
  z.strictObject({ kind: z.literal("header"), header: text, secret: text, prefix: HeaderPrefix.optional() }),
  // One entry of a module's JSON-map secret (`secrets.<name>.shape.fields`), sent as a header: the account names the entry (an
  // agent's own app, by its key), `field` the value. Nothing is signed in to; a write is a plan the kernel sends with it.
  z.strictObject({ kind: z.literal("secret_map"), header: text, secret_map: secretName, field: text, prefix: HeaderPrefix.optional() }),
  // `reads`: the methods module code may read with the token (`<base>/bot<token>/<method>`, e.g. getUpdates); every other
  // call is a planned write, since a token API may act on a plain GET. `files`: module code may also download a file the
  // vendor names (`<base>/file/bot<token>/<file path>`, a GET answered in bytes).
  z.strictObject({ kind: z.literal("path_token"), path_token: text, reads: z.array(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/)).optional(), files: z.literal(true).optional(), read_queries: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/), z.array(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/))).optional() }),
  // Signs in through another connection of the same module and sends its token (GitHub's REST and MCP connections).
  z.strictObject({ kind: z.literal("credential"), credential: name }),
]);
const Transport = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("mcp"), url: text, auth: Auth, headers: z
      .record(z.string(), z.string())
      .refine((h) => new Set(Object.keys(h).map((k) => k.toLowerCase())).size === Object.keys(h).length, "header names must differ in more than case")
      .optional() }),
  z.strictObject({ kind: z.literal("http"), base: text, auth: Auth }),
  // `on_demand`: the release's adapter runs only once the owner starts linking this connection, and while it stays linked.
  z.strictObject({ kind: z.literal("adapter"), service: text, on_demand: z.literal(true).optional() }),
  z.strictObject({ kind: z.literal("worker") }),
]);
type Transport = z.infer<typeof Transport>;
// A transport's credential, and its OAuth sign-in: an adapter or worker transport has neither.
const authOf = (t: Transport) => (t.kind === "mcp" || t.kind === "http" ? t.auth : undefined);
const oauthOf = (t: Transport) => {
  const a = authOf(t);
  return a?.kind === "oauth" ? a : undefined;
};

// `each`: the value at `at` is a list of objects, read as the list of each one's value at `each` (Graph's
// `toRecipients: [{ emailAddress: { address } }]` against a list of addresses).
// `route`: the pointer holds only on requests on this `METHOD /path` pattern (a plan that also posts other requests, such as
// GitHub's issue then its project board); a given argument must reach at least one such request. `required` (a `member`
// pointer): every request with a body carries the field, so a plan can't leave out what binds it (a merge's head commit).
const Pointer = z.strictObject({ arg: text, at: text, each: text.optional(), route: Regex.optional(), required: z.literal(true).optional() });
// `recipient` lists several pointers for a message with To, Cc and Bcc; `raw` names the JSON body field that carries a
// `mime` message as base64url; `related` is a multipart/related upload ({ metadata, media } as base64); a `fixed` key
// `?name` pins a query parameter.
const ArgWhen = z.strictObject({ arg: text, in: z.array(z.union([z.string(), z.number(), z.boolean()])).min(1) });
// A tool that sends two shapes names a raw per route (Gmail's messages/send at /raw, its drafts/send at /message/raw).
const RoutedRaw = z.strictObject({ at: text, route: Regex });
// A body field a request may carry: a bare name allows it on every request, and `{ at, route }` only on requests on that
// route (GitHub's product report creates an issue with a title and edits nothing but the state when it reopens it).
const Field = z.union([text, z.strictObject({ at: text, route: Regex })]);
const Verify = z.strictObject({
  format: z.enum(["json", "mime", "form", "webpush", "related"]),
  recipient: z.union([Pointer, z.array(Pointer).min(1)]).optional(),
  // `clip`: the request carries the argument cut to that many bytes by `clipText` (a webpush payload's size limit).
  content: Pointer.extend({ clip: z.number().int().min(64).optional() }).optional(),
  raw: z.union([text, z.array(RoutedRaw).min(1)]).optional(),
  // The route whose mime message may carry attachments after its text part (a send through a draft the owner attached files to), and
  // the argument that lists them ({ name, sha256 } each): the message carries exactly those files, in that order.
  attachments: z.strictObject({ route: Regex, arg: text }).optional(),
  // `METHOD /path` patterns (regular expressions, whole match) each request must fit: a tool reaches only its own routes.
  // An entry `{ route, when: { arg, in } }` holds only when the argument has one of those values; `{ route, when: { present } }`
  // only while that argument is given (a draft's send only with a draft id, its plain send without).
  routes: z.array(z.union([Regex, z.strictObject({ route: Regex, when: z.union([ArgWhen, z.strictObject({ present: text }), z.strictObject({ absent: text })]) })])).min(1).optional(),
  // A recipient the vendor resolves first (Slack's DM with a user): an earlier request on `route` whose body is exactly
  // `{ <at>: <the recipient argument> }`, and the recipient field of the request after it is a reference to that
  // request's answer at `answer`. The opening request carries nothing else.
  via: z.strictObject({ route: Regex, at: text, answer: text }).optional(),
  // The top-level body fields and query parameters a request may carry at all.
  only: z.strictObject({ body: z.array(Field).optional(), query: z.array(text).optional() }).optional(),
  // A body value, when present, must equal the argument or be one of its items; `when` names an argument it holds only while given.
  member: z.array(Pointer.extend({ when: text.optional() })).optional(),
  // A path segment (`at`: its 0-based index in the path as sent) that must be the argument itself: a delete acts on the one
  // draft its argument names, and a plan naming another id is refused. `route` limits the pin to that route's requests.
  path: z.array(z.strictObject({ arg: text, at: z.number().int().min(0), route: Regex.optional() })).min(1).optional(),
  // The plan holds exactly this many requests (a call that deletes one draft sends one DELETE).
  requests: z.number().int().min(1).max(20).optional(),
  // Patterns (regular expressions, whole match) for the values a body field may hold: a scalar or each item of a list.
  allowed: z.record(z.string(), z.array(Regex)).optional(),
  fixed: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  // The pins hold only on requests whose body value at `at` is one of `in`.
  fixed_when: z.strictObject({ at: text, in: z.array(z.union([z.string(), z.number(), z.boolean()])).min(1) }).optional(),
}).refine((v) => (v.allowed === undefined && v.member === undefined && v.only?.body === undefined) || ["json", "form", "related"].includes(v.format) || (v.format === "mime" && v.raw !== undefined), { message: "allowed, member and only.body check body fields: they apply to json, form and related requests, or a mime message carried in a JSON body (raw)", path: ["allowed"] })
  .refine((v) => v.content?.clip === undefined || v.format === "webpush", { message: "content.clip fits a push payload's size limit: it applies to webpush only", path: ["content", "clip"] });

// Exactly one of signs, none, refuse; a flat object keeps the error path on the tool.
// `recheck`: right before the first request the kernel asks the module's `hook:args` again with the stored arguments; a
// refusal or any change sends nothing (a merge whose PR changed while it waited for a decision).
const Send = z
  .strictObject({
    // The signed text fields: one path, or a list (`[body, comments[].body]`; `[]` after a key is every item of that list),
    // kept as one comma-separated string. The first is the tool's main text.
    signs: z.union([text, z.array(text).min(1)]).transform((v) => (typeof v === "string" ? v : v.join(","))).optional(),
    // The text format the signed fields are written in (`mrkdwn`: Slack, `plain`: a plain-text email); the kernel signs in it so the
    // footer's link renders in the channel. Default `markdown`.
    sign_as: z.enum(SIGN_AS).optional(),
    // The signed text goes to a person (a chat or an email): the kernel refuses an agent's text that tells them to run a command.
    to_person: z.literal(true).optional(),
    none: z.string().optional(),
    refuse: z.string().optional(),
    verify: Verify.optional(),
    // A fact for the AI reviewer: whether the argument `arg` is in the owner's list setting `setting` (a destination the
    // owner allowed ahead), so it can weigh it.
    listed: z.strictObject({ arg: text, setting: text }).optional(),
    // The top-level fields of the vendor's answer the write keeps as its outcome; the rest (newly issued secrets) is
    // never stored.
    keep: z.array(text).min(1).optional(),
    // Fields of the answer saved as the module's secrets, never recorded (Slack's new app's client id and signing secret).
    save: Saves.optional(),
    recheck: z.literal(true).optional(),
    // `serial`: writes of this connection naming the same group are checked again and sent one at a time, so two rechecks never
    // both pass on a state the other is about to change (two people booking the same free time). Needs `recheck`.
    serial: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/).optional(),
    // Who can see what the write makes, for every tier alike; a write with none is `external`.
    visibility: z.enum(["workspace", "external"]).optional(),
    // An optional scope group the account must have granted at Connect for this write to be sent: the executor refuses
    // before the first request when its grant lacks any scope in the group. `detail` says what works without it.
    requires_scope: z.strictObject({ group: text, detail: text }).optional(),
    // One logical send made through two writes of other connections of this module (`<connection>.<tool>`): `first` is tried,
    // and `then` sends the same arguments only when the vendor proved `first` could not reach the destination (a `reach`
    // refusal of its `no_effect`, or no credential at all). The logical tool has no plan of its own: each leg is reviewed,
    // signed and recorded as its own write.
    route: z.strictObject({ first: text, then: text }).optional(),
  })
  .superRefine((s, ctx) => {
    if (s.route && s.signs === undefined) ctx.addIssue({ code: "custom", path: ["route"], message: "a routed send signs its text: declare signs, which both legs sign too" });
    if (s.sign_as !== undefined && s.signs === undefined) ctx.addIssue({ code: "custom", path: ["sign_as"], message: "sign_as is the format of the signed field: declare signs" });
    const set = (["signs", "none", "refuse"] as const).filter((k) => s[k] !== undefined);
    if (set.length !== 1) ctx.addIssue({ code: "custom", message: "declare exactly one of { signs: <field> }, { none: <why> } or { refuse: <why> }" });
    // A saved field is a new credential: the outcome keeps named fields only, never one holding a saved value.
    const saved = Object.keys(s.save ?? {}).map((p) => (p.split("/")[1] ?? "").replace(/~1/g, "/").replace(/~0/g, "~"));
    if (s.save && (!s.keep || s.keep.some((k) => saved.includes(k)))) ctx.addIssue({ code: "custom", path: ["keep"], message: "a send that saves fields keeps only other fields of the answer: list them in keep" });
    for (const k of ["none", "refuse"] as const) {
      if (s[k] !== undefined && s[k].trim().length < 10) ctx.addIssue({ code: "custom", path: [k], message: `${k} needs a reason of at least 10 characters` });
    }
  });

const Tools = z.strictObject({
  read: z.array(ToolName).default([]),
  // Read tools the vendor may offer under another name in some sessions (Linear's snake_case and PascalCase sets): each
  // `primary: [alternate, ...]` family is one capability, and an absent name is not drift while any name of the family is listed.
  alternates: z.record(ToolName, z.array(ToolName).min(1)).optional(),
  write: z.array(ToolName).default([]),
  destructive: z.array(ToolName).default([]),
  // Read tools a grant reaches only by name (a bare `read` grant leaves them out): listed here alone, they join `read`.
  named: z.array(ToolName).optional(),
  app: z.array(ToolName).optional(),
  // Read tools that, called with no `account`, run across every connected account (the kernel binds each one).
  sweep: z.array(ToolName).optional(),
  // Read tools the module's `hook:answer` sees first, with the call's account bound: it may serve one itself (a call the
  // vendor can't answer, such as Slack's filters-only reaction search) or let it through to the vendor.
  answer: z.array(ToolName).optional(),
  review: z.record(z.string(), z.union([z.enum(["owner", "none"]), settingsRef])).optional(),
  // Destructive tools gated in code by their own deterministic check, made again right before sending
  // (`sends.<tool>.recheck: true`): a module that lists one under its own `calls.tools` may make it with no agent and no review.
  gated: z.array(ToolName).optional(),
  // Action values only the owner may set through a write or destructive tool (github's `agent-build` label), named as
  // the `need` an owner call carries. The module still refuses those values to agents; owner routing reads this
  // declaration so the owner is asked instead of the agents that hold the tool.
  owner_actions: z.record(ToolName, z.array(text).min(1)).optional(),
  // Tools an agent holding the key tool also holds (the tool is useless without them, such as the read of a result the key tool may
  // leave running): the grant seed adds them beside it, so an existing grant of the key tool needs no edit.
  companions: z.record(ToolName, z.array(ToolName).min(1)).optional(),
  // Read tools that fetch arbitrary addresses (an app's web_view): they count with web.search and web.fetch.
  egress: z.array(ToolName).optional(),
  // Tools (read or write) an agent uses freely once the owner granted them to it directly, and only in work with the owner's own
  // authority and no request policy behind it: such a write runs with no review and no hold in every autonomy mode. No manifest,
  // seed or agent grants one, and turning the module on is the owner's (OWNER_IDENTITY_ONLY).
  owner_granted: z.array(ToolName).min(1).optional(),
  // The owner's own page actions: no agent can be granted them.
  owner_only: z.array(ToolName).min(1).optional(),
}).transform((t) => ({ ...t, read: [...t.read, ...(t.named ?? []).filter((n) => !t.read.includes(n))] }));

// What a connection lets an outside asker's agent reach: one tool's audience ceiling, credential, release rule and the only shapes the kernel passes.
const JsonSchemaObject = z.record(z.string(), z.unknown());
export const OutsideCapability = z.strictObject({
  version: z.number().int().positive(),
  max: z.enum(["team", "anyone"]),
  credential: z.enum(["owner", "service"]),
  release: z.enum(["conversation", "requester_only"]),
  consequential: z.boolean().default(false),
  transitions: z.array(text).default([]),
  args: JsonSchemaObject,
  releases: text,
  result: JsonSchemaObject,
});
export type OutsideCapability = z.infer<typeof OutsideCapability>;

const Connection = z
  .strictObject({
    // What the owner sees on the Connections page when the module's own title would repeat (`Slack (your account)`): the
    // vendor's own words.
    title: z.string().min(1).max(60).optional(),
    // The line under the connection's name in a list: what it is for, a few words (`Chat with Aiden in Telegram`).
    about: z.string().min(1).max(40).optional(),
    // The sentence that asks the owner to set it up, shown on its page.
    why: z.string().min(1).max(200).optional(),
    // An extra the module works without (Slack's app setup token, an agent's own app): never set up, it asks nothing of the owner.
    optional: z.literal(true).optional(),
    transport: Transport,
    // `compute`: a worker connection whose read tools only compute on what they are given, on this server, and keep
    // nothing (Voice notes' transcribe). Another module's source may then call them, as itself, from
    // its `calls.tools`, with no agent grant.
    compute: z.literal(true).optional(),
    accounts: z.enum(["one", "many"]).default("one"),
    hosts: z.array(Host).optional(),
    instructions: z.string().optional(),
    guide: z.string().optional(),
    lead: z.record(z.string(), z.string()).optional(),
    deny: Regex.optional(),
    timeout_s: z.number().int().positive().max(300, "timeout_s is at most 300").optional(),
    returns: z.enum(["trusted", "untrusted"]).default("untrusted"),
    read_hint: z.enum(["trust", "ignore"]).default("trust"),
    attests: z.boolean().optional(),
    // With `attests`: a read tool (`tool`, or `connection.tool` of another connection of this module) that answers `{ link, label? }`, the
    // address the owner opens to send the pairing code from their own account. Without a `label` the link is the base the code is
    // appended to (Telegram's `https://t.me/<bot>?start=`); with one it opens the conversation as it is (the label names the button)
    // and the owner sends the code as a message (Slack's DM with the bot). The Board shows it as a button and a QR code.
    pair_link: text.optional(),
    // With `attests`: a read tool (named like `pair_link`) the kernel asks, with `{ since }` (when the code was shown), once a code has
    // gone a minute unused. It answers `{ observed: string[] }`: what the module can see of why nothing paired, shown on the setup page.
    pair_stalled: text.optional(),
    // With `attests`: the message the owner sends from their own account to pair, `{code}` filled in (Telegram's `/start {code}`); shown when no link can be made.
    pair_command: text.regex(/\{code\}/).optional(),
    health: z.strictObject({ tool: text, args: z.record(z.string(), z.unknown()).optional() }).optional(),
    // The install's code-host App as this connection's account `app` (docs/design/github-identity.md): a request whose path
    // under the base names a `target` (its one capture group, whole match) and a `routes` entry (the first whose `path`
    // matches whole, and whose `methods`, when named, include the request's) goes as the App, with that permission or every one of a list (read for GET and HEAD, else write), where it is installed on
    // the target and has accepted it. Product-only. `identity`: which of the install's Apps signs (the code host's own, or the
    // second one `checker`, whose key only an `only` connection reaches); `only`: the connection is the App's alone, so a read
    // or write the App can't send is refused, never sent as the owner.
    app: z
      .strictObject({
        identity: z.enum(["install", "checker"]).optional(),
        only: z.literal(true).optional(),
        target: Regex,
        routes: z.array(z.strictObject({ path: Regex, methods: z.array(z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"])).min(1).optional(), permission: z.union([AppPermission, z.array(AppPermission).min(1).max(5)]) })).min(1),
      })
      .optional(),
    tools: Tools,
    sends: z.record(z.string(), Send).default({}),
    // With `attests`: a read tool (`tool`, or `connection.tool` of another connection of this module) that answers
    // `{ member, guest, org, email }` for a vendor user id (OWNER_IDENTITY_ONLY).
    identity: text.optional(),
    // Per tool, what an outside asker's agent may be offered.
    outside: z.record(z.string(), OutsideCapability).optional(),
    // `typing`: the tool that shows the owner an answer is being written (no input), sent when a chat run starts on the
    // owner's word from this connection. `unpaired`: the tool that tells a chat that isn't the owner's this channel is
    // private (`{ chat_id }`), sent for each `unpaired` event the connection logs (its module limits how often).
    // `by_entry`: a notice into a thread that came in through another of the module's identities sends through that one
    // (`slack:app:<id>`: the agent's own app, the only bot in that DM), named `<connection>.<tool>`: it is a write tool of
    // the module, and its plan routes to the credential that identity's own account names. `settle`: the channel's `send` shows a
    // `question`'s buttons (`{ id, options, quote? }`: no options where only the Board answers; `quote` is the `{ offset, length }` of someone
    // else's words in the text, to show as they are), and this tool makes that message say how it ended (`{ text, ended, sent, question }`,
    // `sent`: what the vendor answered to the message); without it the owner is pointed to the Board. `order`: its place in the owner's
    // channel order while the `channels` setting is unsaved (lower first; none last).
    channel: z.strictObject({ send: text, silent: z.boolean().optional(), typing: text.optional(), unpaired: text.optional(), settle: text.optional(), by_entry: z.record(text, text).optional(), order: z.number().int().min(0).max(1000).optional() }).optional(),
    // A vendor that answers every call with a success status and says in the body whether it acted (Slack's `"ok":
    // true`): a 2xx answer whose body does not match is not proof of delivery, so it is `unknown` unless a `no_effect`
    // entry names it.
    delivered: Regex.optional(),
    // Vendor rejections documented to change nothing (with the vendor's doc link): only these, a 401 or 403, or a
    // JSON-RPC parameter error make a write that reached the vendor `failed`; any other error after sending is `unknown`.
    // On a `worker` connection an `error` pattern names the module's own `{ ok: false }` answers that changed nothing
    // (matched on its `error`, `detail` or `why`): such a write is `failed` in those words, never `delivered`.
    no_effect: z
      .array(
        z
          // `reach`: the refusal proves this connection's identity cannot reach the destination at all (not in the channel, no
          // such conversation for it, or a dead token), so a routed send may try its next leg (`sends.<tool>.route`).
          .strictObject({ status: z.array(z.number().int().min(200).max(599)).optional(), error: Regex.optional(), doc: text, reach: z.literal(true).optional() })
          .refine((n) => n.status !== undefined || n.error !== undefined, "give a status list, an error pattern or both")
          // A vendor that answers a refusal with a success status (Slack's `{"ok":false}`) is matched by its body alone.
          .refine((n) => !n.status?.some((s) => s < 400) || n.error !== undefined, "a success status needs an error pattern for the refusal's body"),
      )
      .optional(),
  })
  .superRefine((c, ctx) => {
    if (c.app && c.transport.kind !== "http") ctx.addIssue({ code: "custom", path: ["app"], message: "app signs planned http requests: only an http connection can declare it" });
    if (c.app?.only && !(c.transport.kind === "http" && c.transport.auth.kind === "none")) ctx.addIssue({ code: "custom", path: ["app", "only"], message: "an App-only connection has no credential of its own: declare auth: { kind: none }" });
    for (const [t, send] of Object.entries(c.sends)) {
      if (send.recheck && c.transport.kind !== "http") ctx.addIssue({ code: "custom", path: ["sends", t, "recheck"], message: "recheck runs before an http plan is sent: only an http connection's tool can declare it" });
      if (send.serial && !send.recheck) ctx.addIssue({ code: "custom", path: ["sends", t, "serial"], message: "serial orders a write's recheck and send: declare recheck: true with it" });
      // A connection borrowing a sibling's sign-in (`auth: credential`) is checked against the lender with the module's connections.
      if (send.requires_scope && !(c.transport.kind === "http" && c.transport.auth.kind === "credential")) {
        const oauth = c.transport.kind === "http" ? oauthOf(c.transport) : undefined;
        if (!oauth) ctx.addIssue({ code: "custom", path: ["sends", t, "requires_scope"], message: "requires_scope is checked against an http connection's sign-in: only an http oauth connection (or one borrowing an oauth sign-in) can declare it" });
        else if (!Object.hasOwn(oauth.scopes.optional ?? {}, send.requires_scope.group)) ctx.addIssue({ code: "custom", path: ["sends", t, "requires_scope", "group"], message: `requires_scope names ${send.requires_scope.group}, which is not one of the connection's optional scope groups` });
      }
    }
    const { read, write, destructive, review = {}, gated = [] } = c.tools;
    const fail = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });
    for (const t of gated) if (!destructive.includes(t) || c.sends?.[t]?.recheck !== true) fail(["tools", "gated"], `gated tool ${t} must be destructive and declare sends.${t}.recheck: true`);
    // An agent's call to a gated tool is still reviewed by its `tools.review` rule; only `none` may sit beside the gate.
    for (const t of gated) if (Object.hasOwn(review, t) && review[t] !== "none") fail(["tools", "gated"], `gated tool ${t} declares a tools.review rule: a gated tool takes only \`none\` (its own check gates a module's call)`);
    const lists = { read, write, destructive };
    const where = new Map<string, string[]>();
    for (const [access, tools] of Object.entries(lists)) for (const t of tools) where.set(t, [...(where.get(t) ?? []), access]);
    for (const [primary, alts] of Object.entries(c.tools.alternates ?? {})) {
      if (!read.includes(primary)) fail(["tools", "alternates", primary], `alternate family ${primary} must be a read tool`);
      if (alts.includes(primary)) fail(["tools", "alternates", primary], `alternate family ${primary} lists itself: name another tool`);
      if (new Set(alts).size !== alts.length) fail(["tools", "alternates", primary], `alternate family ${primary} repeats an alternate: keep each name once`);
      for (const t of alts) where.set(t, [...(where.get(t) ?? []), `alternates.${primary}`]);
    }
    for (const [t, accesses] of where) {
      // One alternate name may serve several read families (a vendor's generic entity read); any other reuse is a conflict.
      const onlyAlternates = accesses.every((a) => a.startsWith("alternates."));
      if (accesses.length > 1 && !onlyAlternates) fail(["tools"], `tool ${t} is listed under ${accesses.join(" and ")}: keep it in one list`);
    }
    for (const t of c.tools.sweep ?? []) if (!read.includes(t)) fail(["tools", "sweep"], `sweep tool ${t} must be a read tool: a write acts as exactly one account`);
    for (const t of c.tools.answer ?? []) if (!read.includes(t)) fail(["tools", "answer"], `answer tool ${t} must be a read tool: a write is sent as signed`);
    if (c.tools.sweep?.length && c.accounts !== "many") fail(["tools", "sweep"], "sweep runs across several accounts: set accounts: many");
    for (const t of Object.keys(review)) if (!destructive.includes(t)) fail(["tools", "review", t], `review applies to destructive tools only, and ${t} is not one: remove it or move the tool to destructive`);
    for (const t of [...read, ...Object.values(c.tools.alternates ?? {}).flat(), ...write]) if (DESTRUCTIVE_NAME.test(t)) fail(["tools"], `tool ${t} looks destructive: tag it under tools.destructive`);
    for (const t of [...write, ...destructive]) if (!Object.hasOwn(c.sends, t)) fail(["sends", t], `add sends.${t}: { signs: <field> } or { none: <why> }`);
    for (const t of Object.keys(c.sends)) if (!write.includes(t) && !destructive.includes(t)) fail(["sends", t], `sends.${t} names a tool that is not a write or destructive tool: remove it`);
    for (const [t, actions] of Object.entries(c.tools.owner_actions ?? {})) {
      if (!write.includes(t) && !destructive.includes(t)) fail(["tools", "owner_actions", t], `owner_actions.${t} names a tool that is not a write or destructive tool: remove it`);
      if (new Set(actions).size !== actions.length) fail(["tools", "owner_actions", t], `owner_actions.${t} repeats an action: keep each once`);
    }
    if (c.compute && c.transport.kind !== "worker") fail(["compute"], "compute is for a worker connection: its tools run in the module's own worker");
    // The kernel sends these on its own, unreviewed: only a plain write tool qualifies.
    for (const k of ["typing", "unpaired", "settle"] as const) {
      const t = c.channel?.[k];
      if (t !== undefined && !write.includes(t)) fail(["channel", k], `channel.${k} ${t} must be a write tool`);
    }
    // A bare name is a read tool of this connection; a `connection.tool` one is checked with the module's other connections.
    for (const k of ["pair_link", "pair_stalled"] as const) {
      const t = c[k];
      if (t !== undefined && (c.attests !== true || (t.indexOf(".") <= 0 && !read.includes(t)))) fail([k], `${k} ${t} must be a read tool of an attesting connection`);
    }
    for (const t of c.tools.egress ?? []) if (!read.includes(t)) fail(["tools", "egress"], `egress tool ${t} must be a read tool`);
    if (c.identity !== undefined && (c.attests !== true || (c.identity.indexOf(".") <= 0 && !read.includes(c.identity)))) fail(["identity"], `identity ${c.identity} must be a read tool of an attesting connection`);
    for (const list of ["owner_granted", "owner_only"] as const) {
      for (const t of c.tools[list] ?? []) {
        if (!read.includes(t) && !write.includes(t) && !destructive.includes(t)) fail(["tools", list], `${list} tool ${t} must be a tool of this connection`);
        if (c.outside && Object.hasOwn(c.outside, t)) fail(["tools", list], `${list} tool ${t} is never offered to an outside asker: remove outside.${t}`);
      }
    }
    for (const t of c.tools.owner_granted ?? []) {
      if (c.tools.owner_only?.includes(t)) fail(["tools", "owner_granted"], `tool ${t} is listed under owner_granted and owner_only: keep it in one list`);
      // A signed send is also reached through a route or a summons' reply, which no grant of its own stands behind.
      if ((write.includes(t) || destructive.includes(t)) && c.sends[t]?.none === undefined) fail(["tools", "owner_granted"], `owner_granted tool ${t} runs with no review: only a tool that sends nothing (sends.${t}.none) can be one`);
    }
    for (const [t, cap] of Object.entries(c.outside ?? {})) {
      if (!read.includes(t) && !write.includes(t) && !destructive.includes(t)) {
        fail(["outside", t], `outside.${t} must name a tool of this connection`);
        continue;
      }
      if (!cap.consequential) continue;
      if (!write.includes(t) && !destructive.includes(t)) fail(["outside", t, "consequential"], `outside.${t} is consequential: it must name a write or destructive tool of this connection`);
      if (cap.transitions.length === 0) fail(["outside", t, "transitions"], `outside.${t} is consequential: name the connector transitions it makes`);
    }
    if (c.health && !read.includes(c.health.tool)) fail(["health", "tool"], `health.tool ${c.health.tool} must be a read tool: the owner's Check runs it`);
  });
export type Connection = z.infer<typeof Connection>;
/**
 * The tool a reference names: `<connection>.<tool>` a tool of that connection of the module (none when it declares no such
 * connection), a bare name one of `own`; undefined for a bare name with no `own`. Each declaration checks the access it needs.
 */
function toolRef(m: { connections?: Record<string, Connection> | undefined }, ref: string, own?: string): { connection: Connection | undefined; tool: string } | undefined {
  const dot = ref.indexOf(".");
  if (dot > 0) return { connection: m.connections?.[ref.slice(0, dot)], tool: ref.slice(dot + 1) };
  return own === undefined ? undefined : { connection: m.connections?.[own], tool: ref };
}

/** A read tool a reference names: an exact read tool of `own` first (a tool name may hold dots), else as `toolRef` resolves it. */
function readRef(m: { connections?: Record<string, Connection> | undefined }, ref: string, own: string): { connection: Connection | undefined; tool: string } | undefined {
  const local = m.connections?.[own];
  return local?.tools.read.includes(ref) ? { connection: local, tool: ref } : toolRef(m, ref, own);
}

const SettingScalar = z.union([z.string(), z.number(), z.boolean()]);

/**
 * One setting's declaration, as module manifests and the core declare it. A missing `type` is inferred from `default`.
 * `max` on a `type: string` is its size in bytes and makes it multi-line text; other strings are one plain line of at
 * most 500 characters. `when` shows and applies the setting only while every named setting has that value. `writers`
 * holds `owner` or the writer tools `<connection>.<tool>` that may change it; `apply: host` also pushes it to the updater.
 */
export const SettingDecl = z.strictObject({
  title: z.string().min(1),
  doc: z.string().optional(),
  type: z.enum(["string", "number", "boolean", "url", "timezone", "object", "array"]).optional(),
  default: z.unknown().optional(),
  values: z.array(SettingScalar).optional(),
  pattern: Regex.optional(),
  // The setting holds GitHub repositories (a text of space-separated `owner/name`s, or a list of them): a pasted github.com address is saved as `owner/name` before `pattern` is checked.
  repo: z.boolean().optional(),
  host: z.string().optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  whole: z.boolean().optional(),
  exclusiveMin: z.boolean().optional(),
  entry: z.string().optional(),
  writers: z.array(z.string().min(1)).optional(),
  // An agent's change to it is an authority change: it goes through core.change_authority and the AI reviewer reads it.
  authority: z.boolean().optional(),
  required: z.boolean().optional(),
  // A per-company address with one `{company}` (https://{company}.vendor.example): the Board offers it, filled from the owner's email domain, when that fits `pattern`.
  suggest: z.string().regex(/^https:\/\/[^\s{}]*\{company\}[^\s{}]*$/, "an https address with one {company}").optional(),
  install: z.boolean().optional(),
  apply: z.enum(["live", "host"]).optional(),
  // Modules that may also read it through settings.read: the change feed reads the repos a feature turns on.
  read_by: z.array(z.string().min(1)).optional(),
  // The repositories this setting lists, at this JSON pointer in its value (an array of `owner/name` strings or `{ repo }` objects, or an
  // object keyed by `owner/name`): while its module is loaded they are the install's listed repos, where fleet work may clone, merge, close and push.
  repos: z.string().regex(/^(\/[^/]*)*$/, "a JSON pointer such as /repos").optional(),
  // The module whose being loaded the listing also needs (the Maintainer's list sits in the github module's settings).
  repos_while: z.string().min(1).optional(),
  // Where this setting lists the repositories a feed should cover (`owner/name`, at this JSON pointer, `""` for the whole value): a
  // module named in `read_by` reads them through `settings.feed_repos`. Unlike `repos`, it gives no fleet reach.
  feed_repos: z.string().regex(/^(\/[^/]*)*$/, "a JSON pointer such as /repos").optional(),
  when: z.record(z.string(), SettingScalar).optional(),
});
export type SettingDecl = z.infer<typeof SettingDecl>;
/** A setting's key, and a key that names a secret (which belongs under `secrets`, never settings). */
export const SETTING_KEY = /^[a-z][a-z0-9_]{0,60}$/;
export const SECRET_LOOKING = /token|secret|password/i;

// First path segments the kernel's own listener serves (the Board's API, its sign-in and OAuth, the owner MCP, the
// first run, 3a's `/c/`): a sign-in's callback outside them can never shadow one of their routes.
const RESERVED_SEGMENTS = new Set(["c", "api", "apps", "auth", "oauth2", "mcp", "v1"]);
// A webhook is a POST route: the sandbox listener's POST namespace joins the kernel's (a sign-in callback is a GET, so its set stays as shipped).
const WEBHOOK_RESERVED = new Set([...RESERVED_SEGMENTS, "sandbox"]);
const Signin = z.strictObject({
  id: name,
  label: text,
  connection: name,
  // `loopback_only`: the vendor's client takes only the loopback address (a Desktop client). `callback_under`, with it: one of
  // this module's settings holding the vendor's reserved domain; a board whose https host is one label under it (no port)
  // returns to the board's own callback instead.
  route: z.strictObject({ named_host: z.boolean().optional(), also_loopback: z.boolean().optional(), loopback_only: z.boolean().optional(), callback_under: name.optional() }),
  // The path the vendor returns to, as its client registered it (default `/<id>/callback`; Glean's is `/callback`).
  callback_path: z.string().regex(/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/, "a path like /callback or /<id>/callback").optional(),
  secrets: z.array(text).optional(),
  missing: text,
  stopped: text,
  disconnect: z.boolean().optional(),
  // An adapter's sign-in that can also link by a code typed in the vendor's app for the owner's number, instead of a QR code.
  phone: z.boolean().optional(),
  // What signing in here gives, by kind (`mail`): a chat that needs that kind offers this sign-in on its Connect card. `label` is
  // the owner's word for it, `scopes` the grants of which an account holds at least one (none named: any account), and `before`
  // what the owner should know before leaving to set it up.
  access: z.record(name, z.strictObject({ label: text.max(40), scopes: z.array(z.string().min(1)).max(12).optional(), before: text.max(300).optional() })).optional(),
}).superRefine((s, ctx) => {
  const first = (s.callback_path ?? `/${s.id}/callback`).split("/")[1] ?? "";
  if (RESERVED_SEGMENTS.has(first)) ctx.addIssue({ code: "custom", path: [s.callback_path ? "callback_path" : "id"], message: `a callback under /${first}/ would shadow the kernel's own routes: pick another path` });
  // The health probes are whole paths (`/live`, `/ready`): `/ready/callback` is free, `/ready` itself is the kernel's GET route.
  if (s.callback_path === "/live" || s.callback_path === "/ready") ctx.addIssue({ code: "custom", path: ["callback_path"], message: `${s.callback_path} is the kernel's own health probe: pick another path` });
});

// One step of a setup flow, its keys by kind. What the Board shows for any step: a heading and markdown instructions (where to
// click, what to copy). Text is data, never run: the host fills `{redirect_url}`, `{callback_note}` and `{scopes}` and marks a
// step's list items `{#id}`.
const stepText = { id: name, title: text.max(120).optional(), text: z.string().min(1).max(6000).optional() };
// An action's or a redirect's inputs the owner types before pressing it (each sent as the press's input under that name).
const ask = z.array(name).max(4).optional();
// An action's (or a redirect's `finish`) answer fields saved as the module's settings ({ app_id: slack_app_id }), as the owner's own change.
const remember = z.record(name, name).optional();
const SetupStep = z.discriminatedUnion("kind", [
  z
    .strictObject({
      ...stepText,
      kind: z.literal("paste"),
      // The secret the pasted value is saved as.
      secret: text.optional(),
      // The vendor hands this client out as a downloaded file (Google's OAuth client JSON, a Web application client): the step also
      // takes that file, saving its client id as this step's secret and its client secret as the one named here.
      client_file: name.optional(),
      // A paste needed only while its secret is unsaved (Slack's bot token, which an https Allow saves): done once saved.
      if_unsaved: z.literal(true).optional(),
    })
    .refine((st) => !st.if_unsaved || st.secret !== undefined, { path: ["if_unsaved"], message: "if_unsaved is for a paste step that names its secret" }),
  // The owner picks one of `values`; the pick is the press's input to `op`.
  z.strictObject({ ...stepText, kind: z.literal("choose"), values: z.array(z.string()).optional(), op: text.optional() }),
  z.strictObject({
    ...stepText,
    kind: z.literal("action"),
    op: text.optional(),
    ask,
    remember,
    /** An action's fixed arguments; the press's own input adds to them. A string `{signin_url}` becomes the board's sign-in address (dropped when the board has no https address). */
    args: z.record(z.string(), z.unknown()).optional(),
    // Secrets an action makes stale (a new app's bot token): cleared when it succeeds, so their paste steps ask again.
    forget: z.array(name).max(8).optional(),
  }),
  z
    .strictObject({
      ...stepText,
      kind: z.literal("wait"),
      // `pairs: <attesting connection>` shows that connection's owner pairing: a code to send from the owner's own account (with
      // `pair_link`, its link and QR code); the step ends when the pairing lands.
      pairs: text.optional(),
      // `pending_on`, with `pairs`: the connection whose tile reads "Finish pairing" until this pairing lands (default: the attesting
      // connection itself). Slack's owner pairs on the sign-in connection, but it is the bot's tile that waits for the pairing.
      pending_on: text.optional(),
      // What the owner can check themselves when nothing has paired after a minute (a list of short lines the module cannot see for
      // them); shown with what `pair_stalled` observed.
      check: z.array(text.max(300)).max(8).optional(),
      // A wait that does not pair, for something the module cannot see happen: `link` opens a Board page where the owner does it (a
      // phone's settings), and `confirm` is a button the owner presses once they have (the words on it: "I reinstalled it"); it ends the step.
      link: z.strictObject({ label: text.max(60), href: z.string().regex(/^#\/[\w./?=&-]{1,200}$/) }).optional(),
      confirm: text.max(60).optional(),
    })
    .superRefine((st, ctx) => {
      if (st.pairs === undefined && (st.pending_on !== undefined || st.check !== undefined)) ctx.addIssue({ code: "custom", path: [], message: "pending_on and check belong to a step that pairs" });
      if (st.pairs !== undefined && (st.link !== undefined || st.confirm !== undefined)) ctx.addIssue({ code: "custom", path: [], message: "link and confirm belong to a wait step that does not pair" });
    }),
  // The press sends the owner's browser to the vendor (`op` answers where, given `return_url` and the asked inputs) and the vendor
  // sends it back to `return_url`, where `finish` (an op given the vendor's `query`) reads the answer; the browser then returns to
  // this flow's next step. The kernel binds the round trip to the owner, once.
  z.strictObject({ ...stepText, kind: z.literal("redirect"), op: text, finish: text, ask, remember }),
]);

const SetupFlow = z.strictObject({
  id: name,
  label: text,
  // The settings this way fits (`slack_events: socket` vs `http`): a way whose `when` does not hold for the module's settings now
  // is not offered, and a connection whose secret several ways paste opens the one that fits.
  when: z.record(name, SettingScalar).optional(),
  steps: z.array(SetupStep).min(1),
});

// The module's own calls outside an attempt. `as`: the agent they run as, through its grants. `paused_by`: one of the module's
// own boolean settings; while it is true the kernel refuses the module's own writes, when they are decided and again right
// before they are sent (a kill switch that holds work already filed). `tools`: per connection, the tools its code calls.
// `migrate_from`: the agent these calls ran as before a split; on the first publish that creates `as`, its owner-set
// enablement and grant restrictions carry over to it, and the calls' tools leave the old agent.
const Calls = z.strictObject({
  as: z.string().optional(),
  paused_by: z.string().optional(),
  migrate_from: z.string().optional(),
  tools: z.record(z.string(), z.array(z.string())).optional(),
});

// A source the module's code implements (phase 4): the one connection of this module whose credential and attestation
// it uses, the read tools that let an agent see its events, and optionally a verified webhook and the summon reaction.
const SOURCE_NAME = /^[a-z][a-z0-9_]{0,39}$/;
const SourceEntry = z.strictObject({
  connection: name,
  reads: z.array(ToolName).default([]),
  webhook: z
    .strictObject({
      path: z.string().regex(/^\/[a-z0-9/_-]+$/).optional(),
      verify: z.strictObject({ scheme: z.enum(["hmac-sha256", "slack-v0"]), header: text, secret: text }),
      challenge: z.literal("slack-url-verification").optional(),
    })
    .refine((w) => w.path === undefined || !WEBHOOK_RESERVED.has(w.path.split("/")[1] ?? ""), { message: "a webhook under a path the kernel's own listener serves would shadow its routes: pick another path", path: ["path"] })
    // `/hooks/<source>/:account` is every source's default route: an explicit path of that shape could overlap another source's.
    .refine((w) => w.path === undefined || !/^\/hooks\/[^/]+\/[^/]+$/.test(w.path), { message: "/hooks/<name>/<x> is the shape of each source's default webhook route: pick another path", path: ["path"] })
    .optional(),
  // `react`: the write tool that adds the source's own acknowledgement of a summons (Slack's 👀), `<connection>.<tool>` when it is
  // another connection's of the same module. A source with no such thing
  // (mail) declares `summon: {}`: its summonses are filed without a reaction.
  // `by_entry`: the reaction for conversations that came in through a named entry point (Slack's `slack:bot`: the instance's bot
  // received it, so only the bot can react), in place of `react`.
  // `reply`: the signed write tool that posts a summoned agent's answer into the conversation it was summoned in (the kernel
  // composes its arguments: `account`, `conversation`, `message` and `text`); `reply_by_entry` names it per entry point, as
  // `by_entry` does the reaction. A conversation with no reply tool is answered only on its task.
  // `reply_first`: a tool tried before `reply` for a conversation with no entry point (the owner's own), or one whose entry names
  // the same tool: where the vendor refuses it (Slack's bot, not in that channel), `reply` answers, so the bot answers wherever it
  // can post and the owner's account only elsewhere.
  // `check` (default true): the source answers `summon_check` (whether the summoned conversation is one the owner excluded), asked before
  // the reaction. A source that never stores an excluded chat (Telegram, WhatsApp) declares `check: false`: its 👀 goes out at once, and a
  // summons whose 👀 did not land is still filed (the chat's eligibility was settled at ingest).
  // `vocative` (default true): whether the owner's message opening with the agent's name (`<Name>, …` or `Hi <Name>, …`) summons it.
  // Mail declares `vocative: false`: a salutation never summons, and an agent is named only by `cc <Name>`, `@<Name>` or `<Name>@AidenHQ`.
  summon: z.strictObject({ react: text.optional(), check: z.boolean().optional(), by_entry: z.record(text, text).optional(), reply: text.optional(), reply_first: text.optional(), reply_by_entry: z.record(text, text).optional(), audience: text.optional(), vocative: z.boolean().optional() }).optional(),
  // `audience`: the read tool that answers who is in the summoned conversation (`<connection>.<tool>` or the source's own).
  // `chats`: a conversation's messages are one chat with the agent, so each source thread (a Slack thread) opens its own chat
  // and the answer goes back there. A source without it (mail) files an ordinary task, whatever thread its `resource` names.
  chats: z.boolean().optional(),
  // The module's settings that say what bulk warehouse coverage it copies (its scopes that walk history): when none is set,
  // the source has nothing to copy yet, and a resync or the Connections page names these settings.
  coverage: z.strictObject({ settings: z.array(z.string().regex(SETTING_KEY)).min(1) }).optional(),
});

// A module's grant on one connection: `read` (its read tools), `write` (reads and writes) or a list of tools; named and
// destructive tools only by name. A connection key ending in `?` is held only while that connection is loaded.
const GrantKey = z.string().regex(/^[a-z0-9][a-z0-9_-]*\??$/, "a connection name, with ? when optional");
const Grant = z.union([z.literal("read"), z.literal("write"), z.array(ToolName).min(1)]);
const Grants = z.record(GrantKey, Grant);

// A recipe (the block makes the module one): one routine on an existing agent, held to the tools in `uses` (plus the web search
// when `web_search`). `needs`: connections, or connection modules, its slots wait on; a `name?` one is never waited on. `group`
// and `sample`: its Library grouping and a sample of what it sends (the install consent shows it).
const Recipe = z.strictObject({
  needs: z.array(z.string().regex(/^[a-z0-9][a-z0-9_-]*\??$/, "a connection or module name, with ? when optional")).optional(),
  uses: Grants.refine((u) => Object.keys(u).length > 0, "a recipe lists the tools its run calls under uses"),
  web_search: z.literal(true).optional(),
  group: z.string().optional(),
  sample: z.string().max(400).optional(),
});

// A prompt's or default grant's selectors (`when` holds and `unless` doesn't): tools as `<connection>.<tool>`, loaded
// module names, the agent's fields. The loop reads the same shape from core.module_prompts.
const Test = z.strictObject({
  tools: z.array(z.string()).optional(),
  tools_any: z.array(z.string()).optional(),
  modules: z.array(z.string()).optional(),
  fields: z.record(z.string(), z.unknown()).optional(),
});
const Selectors = { when: Test.optional(), unless: Test.optional() };

// A service an agent offers outside its team: `uses` cells (`<connection>.<tool>`) are each at most the offer's `to`.
const AUDIENCE_RANK = { off: 0, team: 1, anyone: 2 } as const;
export const Offer = z
  .strictObject({
    version: z.number().int().positive(),
    when: z.enum(["addressed", "owner_addressed"]).default("addressed"),
    to: z.enum(["team", "anyone"]),
    brief: text,
    gate: z.enum(["none", "useful"]).default("none"),
    context: z.enum(["conversation", "asker"]).default("conversation"),
    uses: z.record(z.string().regex(/^[a-z0-9][a-z0-9_-]*\.\S+$/, "a tool is <connection>.<tool>"), z.enum(["off", "team", "anyone"])).default({}),
  })
  .superRefine((o, ctx) => {
    for (const [tool, cell] of Object.entries(o.uses)) {
      if (AUDIENCE_RANK[cell] > AUDIENCE_RANK[o.to]) ctx.addIssue({ code: "custom", path: ["uses", tool], message: `uses.${tool} is ${cell}, wider than the offer's to: ${o.to}: narrow the cell or widen to` });
    }
  });
export type Offer = z.infer<typeof Offer>;

const Agent = z.strictObject({
  name: text,
  title: z.string().optional(),
  description: z.string().optional(),
  // A literal model id or a workload role (`role:default`); `models` holds per-provider picks.
  model: text.optional(),
  models: z.partialRecord(z.enum(["openrouter", "chatgpt", "claude"]), z.strictObject({ model: text, effort: z.string() })).optional(),
  effort: z.string().optional(),
  reports_to: name.optional(),
  skills: z.array(z.string().regex(/^[a-z0-9][a-z0-9_-]*\.[a-z0-9][a-z0-9-]*\??$/, "a skill id is <module>.<skill>, or <module>.<skill>? to hold it only while that skill is loaded")).optional(),
  connections: Grants.optional(),
  // It only reads: of every connection it holds the read tools alone, whatever a default grant would add (AidenHQ's own tools, for its
  // chat, memory and tasks, stay). Naming a tool that writes under `connections` refuses the module.
  read_only: z.literal(true).optional(),
  max_parallel: z.number().int().min(1).max(2_147_483_647).optional(),
  // What the agent does for people outside its team, by offer name.
  offers: z.record(name, Offer).optional(),
  // Every agent may search and read the web (web.search, web.fetch) unless this says `disabled`: an agent that reads
  // untrusted outside text and private data keeps the web off, so nothing it read can send data out by a query or a URL.
  web_search: z.literal("disabled").optional(),
  enabled: z.boolean().optional(),
  // A module's own identity (its `calls.as`): enabled so its calls run, but never listed or assigned as a work target.
  internal: z.boolean().optional(),
  // What the owner meets the agent as (the Board's teammate card): a one-line job, what it does in one plain line, a sample of its work, a face-kit spec,
  // the agents it brings along (`key?` when optional) and its place in the hiring list. Hidden staff have none.
  teammate: z
    .strictObject({
      job: text,
      does: z.string().max(200).optional(),
      sample: z.string().optional(),
      face: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
      staff: z.array(z.string()).optional(),
      first: z.number().int().optional(),
    })
    .optional(),
});
export type AgentDecl = z.infer<typeof Agent>;

// The one event selector of the log's readers (a module's `subscribes:`, a routine's `event:`): `connection` is a name or
// "*"; `resource` "*" or a list (case-insensitive); every other set key must hold: a list is any of its values, `contains` a
// case-insensitive substring, `data` equality on flat keys.
const SelectorValue = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export const Selector = z.strictObject({
  connection: z.string().min(1),
  resource: z.union([z.literal("*"), z.array(z.string())]).default("*"),
  kind: z.array(z.string()).optional(),
  author: z.array(z.string()).optional(),
  label: z.array(z.string()).optional(),
  contains: z.array(z.string()).optional(),
  bot: z.boolean().optional(),
  data: z.record(z.string(), SelectorValue).optional(),
});
export type Selector = z.infer<typeof Selector>;
// A routine's `event:`: the selector its runs wake on, `history` to start from the oldest retained event instead of the head. One
// kind or one resource may be written bare (`resource: velocity`); "*" stays every resource.
const bare = z.string().transform((s) => [s]);
const RoutineEvent = Selector.extend({
  kind: z.union([z.array(z.string()), bare]).optional(),
  resource: z.union([z.literal("*"), z.array(z.string()), bare]).default("*"),
  history: z.boolean().optional(),
});

/**
 * A scheduled slot's pre-check, made in code before any model run. `open_work`: the agent has an open task of its own. Otherwise
 * a read tool (`<connection>.<tool>`, no arguments) the routine's agent holds: the slot files a run only unless the tool answers
 * with every listed key present and empty (an empty list, 0 or false). A refusal, an error or any other answer files the run.
 */
export const OnlyIf = z.union([
  z.literal("open_work"),
  z.strictObject({ tool: z.string().regex(/^[a-z0-9][a-z0-9_-]*\.[a-z0-9_]+$/, "name the check as <connection>.<tool>"), nonempty: z.array(z.string().min(1)).min(1) }),
]);
export type OnlyIf = z.infer<typeof OnlyIf>;

const SettingsRef = z.string().regex(/^\$\{settings\.timezone\}$/, "a routine's timezone is an IANA name or ${settings.timezone}");
/** A routine's manifest entry (`routines.<key>`): also the schema `code.library_change` advertises for a routine_def. */
export const Routine = z.strictObject({
  title: text,
  agent: name,
  description: text,
  // Each a five-field cron line (core/src/schedule); several lines become rows `<module>.<routine>#<n>`.
  schedules: z.array(z.strictObject({ schedule: text, timezone: z.union([SettingsRef, text]).optional(), label: z.string().optional() })).optional(),
  event: RoutineEvent.optional(),
  status: z.enum(["active", "paused"]).optional(),
  // Connections its slots wait on: a slot passes unrun, with its reason, while one is not connected; a `name?` one is never waited on.
  needs: z.array(z.string().regex(/^[a-z0-9][a-z0-9_-]*\??$/, "a connection name, with ? when optional")).optional(),
  after_connect: name.optional(),
  after_setup: z.boolean().optional(),
  trial: z.boolean().optional(),
  // Upkeep AidenHQ runs to look after itself: the Board lists it under Maintenance, after the owner's own routines.
  maintenance: z.boolean().optional(),
  model: text.optional(),
  // `skip_if_active` and `coalesce_if_active`: a scheduled slot files nothing while an earlier run of the routine is still
  // running (every slot carries the same task, so coalescing it into the open run is skipping it); `always_enqueue` files it.
  concurrency: z.enum(["skip_if_active", "coalesce_if_active", "always_enqueue"]).optional(),
  // What a pass does with several slots due at once (a kernel down across them): `each` (default) files one run per slot, each rendering its own
  // date, for work specific to its period; `latest` files only the newest (a digest); `none` files a slot only when it is on time (a reminder).
  catch_up: z.enum(["latest", "each", "none"]).optional(),
  // A slot files a run only while its pre-check finds something to do (`OnlyIf`); otherwise the slot passes with one
  // `schedule.skipped` event saying so, so a routine that has nothing to do costs no model run.
  only_if: OnlyIf.optional(),
  // The tools its runs are held to, as a recipe's `recipe.uses` (resolved against its agent's grants): what a run of this routine
  // may call, whatever else its agent holds.
  uses: Grants.optional(),
  // Each scheduled run's final message is posted in its agent's own chat with the owner, instead of staying on the run's task.
  report: z.literal("chat").optional(),
});
export type RoutineDecl = z.infer<typeof Routine>;
// A tick: the scheduler posts `<module>.tick` (body `{ name, slot }`) at each slot, with no agent and no task, for the
// module's own subscriber (`subscribes: { <module>: { handler, filter: { kind: [<module>.tick] } } }`). One schedule line.
const Tick = z.strictObject({ schedule: text, timezone: z.union([SettingsRef, text]).optional() });

// A worklist: rows a module's own dispatcher owes work on, `due` (a timestamptz column of `table` in the module's own schema)
// null when nothing is owed. Fleet status lists the module when a row has been due past `grace_min` (default 10) minutes, or
// when `fails` (an integer column: how often the row's work was asked for and not done) has reached 5 on a row still owed.
const SqlIdent = z.string().regex(/^[a-z][a-z0-9_]{0,62}$/, "a plain lowercase SQL identifier");
const Worklist = z.strictObject({ table: SqlIdent, due: SqlIdent, fails: SqlIdent.optional(), grace_min: z.number().int().min(1).max(1440).default(10) });

// Retention: the kernel's hourly pass deletes rows of `table` whose `time_column` (a timestamptz column of the module's own
// schema) is older than `days`, in short batches. For a log-like table (event receipts, run history) nothing else prunes.
const Retention = z.strictObject({ table: SqlIdent, time_column: SqlIdent, days: z.number().int().min(1).max(3650) });

const Prompt = z
  .strictObject({ id: name, file: text.optional(), text: text.optional(), order: z.enum(["first", "last"]).optional(), ...Selectors })
  .refine((p) => (p.file === undefined) !== (p.text === undefined), "a prompt has exactly one of file or text");
// `listed`: only the agents a list setting of the install names (entries `{ <field>: <agent key> }`, or bare keys): an agent added to
// the list holds the grant from that save, one removed loses it.
const DefaultGrant = z.strictObject({
  id: name.optional(),
  tools: z.array(z.string().regex(/^[a-z0-9][a-z0-9_-]*\.\S+$/, "a tool is <connection>.<tool>")).min(1),
  listed: z.strictObject({ setting: text, field: text }).optional(),
  ...Selectors,
});
const Label = z.strictObject({ name: text, color: z.string().regex(/^#[0-9a-fA-F]{6}$/, "a colour is #rrggbb") });
const Point = z.strictObject({ schema: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_./-]*\.json$/, "a point's schema is a .json file in the module") });
// `<module>.<point>`, with `?` when the contribution is dropped while that module is off. Each entry carries its id.
const ContributionKey = z.string().regex(/^[a-z0-9][a-z0-9_-]*\.[a-z0-9][a-z0-9_-]*\??$/, "a contribution goes to <module>.<point>, with ? when optional");
const Entry = z.looseObject({ id: name });

// A module's own foreign-runtime container (decisions.md, 2026-12-06), open to every tier. It never holds a credential:
// its environment is literals or the module's own settings, its image is pinned by digest, and it states its limits. The
// kernel places it (official modules through the release's foreign runtimes, others through module_services).
// Core settings a service may read besides its module's own (the kernel fills them for every tier).
export const SERVICE_OWNER_SETTINGS: readonly string[] = ["owner_name", "owner_email", "speech"];
/** `${settings.door_url}` in a service's environment: where the module door serves a `share` service, filled by the updater from the install's exposure (never a setting). */
const SERVICE_DOOR_SETTING = "door_url";
/** A service's `when` may test `connected_<connection>`: "true" while that connection (any module's) is connected, else "false", as the host reads it
 * at each push. A service that only serves a connection (Whisper for the Telegram bot's voice notes) runs only while one exists. */
export const CONNECTED_KEY = /^connected_([a-z][a-z0-9_]{0,40})$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SECRET_NAME = /(^|_)(SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|CREDENTIALS?)(_|$)/i;
/** A service's `when`: settings that must all hold, or a list of such clauses of which one must hold (Whisper serves a connected bot or on-server dictation). */
export type ServiceWhen = Record<string, string> | Record<string, string>[];
const whenClauses = (when: ServiceWhen | undefined): Record<string, string>[] => (Array.isArray(when) ? when : [when ?? {}]);
/** Every setting key a `when` tests. */
export const whenKeys = (when: ServiceWhen | undefined): string[] => [...new Set(whenClauses(when).flatMap(Object.keys))];
/** Whether a `when` holds for the settings `get` reads; no `when` always holds. */
export const whenHolds = (when: ServiceWhen | undefined, get: (key: string) => string | undefined): boolean =>
  whenClauses(when).some((clause) => Object.entries(clause).every(([k, v]) => get(k) === v));
/** One of a module's own foreign-runtime containers (`services:`): the kernel reads the stored declarations with it too. */
export const Service = z.strictObject({
  // Required unless the module ships in the product release (RELEASE_ONLY), whose release pins the image it built.
  image: z.string().regex(/^[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}$/, "pin the image by digest: <repository>@sha256:<64 hex digits>").optional(),
  port: z.number().int().min(1).max(65535),
  command: z.array(z.string()).optional(),
  env: z
    .record(z.string().regex(ENV_NAME, "an environment name is letters, digits and _"), z.string())
    .superRefine((env, ctx) => {
      for (const [k, v] of Object.entries(env)) {
        if (SECRET_NAME.test(k)) ctx.addIssue({ code: "custom", path: [k], message: `${k} looks like a secret: a module service holds no credentials, so reach the vendor through the kernel's tools instead` });
        for (const ref of v.match(/\$\{[^}]*\}/g) ?? []) {
          if (!/^\$\{settings\.[A-Za-z0-9_.-]+\}$/.test(ref)) ctx.addIssue({ code: "custom", path: [k], message: `${ref} is not allowed: a service's environment is literals or \${settings.<key>}, never a secret` });
        }
      }
    })
    .optional(),
  // Runs only once the owner starts setting it up (module API 3.32): while `connection` is linked or being connected from the Board, or
  // while `setting` holds something. Until then the service is not placed.
  on_demand: z.union([z.strictObject({ connection: text }), z.strictObject({ setting: text })]).optional(),
  // The settings that must hold for the service to run (`primer_mode: self-host`), or a list of clauses any of which places it; otherwise it is not placed.
  when: z.union([z.record(z.string(), z.string()), z.array(z.record(z.string(), z.string())).min(1)]).optional(),
  volume: z.boolean().optional(),
  // WebSocket endpoints of the service that the owner's Board page opens through the kernel's relay, by id
  // (`/api/sockets/<module>/<service>/<id>`). `query` names the parameters passed on (each an opaque id), all required.
  // Official modules only (OWNER_IDENTITY_ONLY): what passes through is the owner's own screen and input.
  sockets: z
    .record(name, z.strictObject({ path: z.string().regex(/^(\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)+$/, "a plain path on the service, like /screen"), query: z.array(z.string().regex(/^[a-z][a-z0-9_]{0,30}$/)).max(4).default([]) }))
    .optional(),
  // The service is the module's own web app: AidenHQ admins open it at the module door (the gate's door host for the install's exposure).
  // Official modules only (OWNER_IDENTITY_ONLY): the door serves at the Board's origin; the kernel serves one door per install.
  share: z.literal(true).optional(),
  // A bearer made per install that only the service (/run/secrets/credential) and the kernel read: the kernel puts it on every
  // request it sends the service, so no module code ever holds it (RELEASE_ONLY).
  credential: z.literal(true).optional(),
  limits: z.strictObject(
    {
      memory: z.string().regex(/^[1-9][0-9]{0,5}[mg]$/, "memory is a whole number of megabytes or gigabytes (at most 6 digits), like 512m or 2g"),
      // Without it the service may use every processor of the host.
      cpus: z.number().positive().max(64).optional(),
      pids: z.number().int().min(16).max(32768).optional(),
    },
    { error: "give the service its limits: { memory: <like 512m> }, and cpus: <number> to cap its processors" },
  ),
});
export type Service = z.infer<typeof Service>;

// An app the module declares (the apps platform runs it), open to every tier.
// (apps-mcp registry.ts) less what the compiler or the owner set: its name is also its database schema `app_<name>`.
const badSegment = (s: string) => s.startsWith(";") || /^(\.|\.\.)(;|$)/.test(s);
const PLAIN_PATH = /^\/[A-Za-z0-9._~!$&'()*+,;=:@/-]*$/;
const plainPath = (p: string) => PLAIN_PATH.test(p) && !p.includes("//") && !p.split("/").some(badSegment);
const ROUTE_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
// `METHOD /path` with `{name}` for one whole segment; never a traversal.
const isRoute = (entry: string) => {
  const [method = "", path = "", ...rest] = entry.split(" ");
  return !rest.length && ROUTE_METHODS.has(method) && path.startsWith("/") && path.slice(1).split("/").every((s) => /^(?:[A-Za-z0-9._~!$&'()*+,;=:@-]+|\{[a-z][a-z0-9_]*\})$/.test(s) && !badSegment(s));
};
const Prefix = z.string().refine(plainPath, "a plain absolute path prefix, like /api/agent");
const CallerPath = z.string().refine((p) => plainPath(p) || isRoute(p), "a plain absolute path prefix, or one exact route as 'METHOD /path' with {name} for one segment");
const Repo = z.string().regex(/^[\w.-]+\/[\w.-]+$/, "a repository as <owner>/<repo>");
const APP_NAME = /^[a-z][a-z0-9-]{1,30}$/;
const App = z
  .strictObject({
    name: z.string().regex(APP_NAME, "an app name is 2-31 lowercase letters, digits and -, starting with a letter").refine((n) => !/-pr-\d+$/.test(n), "names ending -pr-<number> are previews'"),
    title: z.string().min(1).max(80).optional(),
    description: text,
    // The agent the app acts as and that answers its Ask: any agent key, this module's or another's.
    owner: name,
    // Where its code lives: its own repository (agent-maintained), another repository, or a folder of this module.
    own_repo: Repo.optional(),
    repo: Repo.optional(),
    path: z.string().refine((p) => !p.startsWith("/") && !p.split(/[\\/]/).includes(".."), "a folder relative to the repository or module, without ..").optional(),
    branch: z.string().min(1).optional(),
    // Its compose file in the folder (default compose.yaml): the service's build and container settings.
    compose: z.string().regex(/^[A-Za-z0-9._-]{1,100}$/, "a file name in the app's folder").refine((n) => n !== "." && n !== "..", "a file name").optional(),
    port: z.number().int().min(1024).max(65535).optional(),
    expose: z.boolean().optional(),
    health: z.strictObject({ url: z.url().optional(), grace_sec: z.number().int().positive().optional() }).optional(),
    database: z.literal("warehouse").optional(),
    stateful: z.boolean().optional(),
    // Deploys itself when its branch moves. Default: on unless stateful. (A stateless app gets its first deploy either way.)
    auto_deploy: z.boolean().optional(),
    secrets: z.array(z.string().regex(/^[A-Z][A-Z0-9_]*$/, "a secret name is env-style (A-Z, 0-9, _)").refine((k) => !k.startsWith("AIDENHQ_"), "AIDENHQ_* names are the platform's")).optional(),
    // The `src_<source>` sources its own database login reads (USAGE and SELECT on their views, nothing else).
    sources: z.array(z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, "a source is named as its src_<name> schema, without src_")).optional(),
    // Connection tools the app's own code calls as its owner agent: connection -> tool names.
    calls: z.record(name, z.array(ToolName).min(1)).optional(),
    actions: z
      .array(z.strictObject({ name: z.string().regex(/^[a-z][a-z0-9_]{1,40}$/, "an action name is 2-41 lowercase letters, digits and _"), inputs: z.array(z.string().regex(/^[a-z][a-z0-9_]{0,40}$/)).default([]), does: z.string().min(1).max(200) }))
      .optional(),
    api: z
      .strictObject({
        callers: z.array(z.union([name, z.strictObject({ agent: name, paths: z.array(CallerPath).min(1) })])).min(1),
        paths: z.array(Prefix).min(1),
        member_paths: z.array(Prefix).optional(),
        reads: z.array(Prefix).optional(),
      })
      .optional(),
    // The app's own people roles beside the core blocked, member and admin: each a name and one line of plain text that says what it
    // lets a person do. Assignable on the app's Access page and by its maintainer; `app_roles` and the page show the meanings.
    roles: z
      .array(
        z.strictObject({
          name: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/, "a role name is lowercase letters, digits and -").refine((n) => !["blocked", "member", "admin"].includes(n), "blocked, member and admin are core roles"),
          meaning: z.string().min(1).max(120).refine((m) => !/[\p{Cc}<>]/u.test(m), "a meaning is one line of plain text"),
        }),
      )
      .max(10)
      .optional(),
    // app_check's pages to render and agent-API paths to read, instead of the inferred `/` and `<first api path>/schema`; []
    // turns a kind off. Declared paths are judged strictly.
    checks: z.strictObject({ render: z.array(Prefix).max(5).optional(), agent: z.array(Prefix).max(5).optional() }).optional(),
    limits: z.strictObject({ memory: z.string().regex(/^[1-9][0-9]{0,5}[mg]$/, "memory like 512m or 2g"), cpus: z.number().positive().max(64), pids: z.number().int().min(16).max(32768) }).optional(),
    // Official and local modules only: third-party code is the sandboxed tier.
    caps: z.array(z.string().regex(/^[A-Z_]+$/, "a capability name like NET_ADMIN")).optional(),
    isolation: z.enum(["trusted", "untrusted"]).optional(),
  })
  .superRefine((a, ctx) => {
    const fail = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
    if (a.own_repo && a.repo) fail("repo", "give own_repo or repo, not both");
    if (a.sources?.length && !a.database) fail("sources", "sources are read through the app's own database login: set database: warehouse");
    if (a.api && !a.health?.url) fail("api", "api needs health.url: its origin is where agents' calls go");
    if (a.checks?.agent?.length && !a.api) fail("checks", "checks.agent reads the app's agent API: declare api");
    for (const p of a.checks?.agent ?? []) if (a.api && !a.api.paths.some((r) => p === r || p.startsWith(r.endsWith("/") ? r : `${r}/`))) fail("checks", `checks.agent ${p} isn't under api.paths`);
    const actions = (a.actions ?? []).map((x) => x.name);
    if (new Set(actions).size !== actions.length) fail("actions", "action names are unique");
    const roles = (a.roles ?? []).map((x) => x.name);
    if (new Set(roles).size !== roles.length) fail("roles", "role names are unique");
  });

/** One field of a secret-map entry the owner types on a module page. */
export const SecretField = z.strictObject({ name: z.string().min(1), label: z.string().min(1), kind: z.enum(["text", "password", "key", "totp"]), maxLength: z.number().int().positive().optional() });
/** One module page (`pages:`, keyed by page id). A page without `view` serves `ui://<module>/page`; `connection` is one of the module's own. */
export const PageEntry = z.strictObject({
  title: text,
  icon: text,
  order: z.number(),
  connection: name,
  view: z.string().startsWith("ui://").optional(),
  // The view's HTML is the same for every open of one build of the module (its data comes through `tools`): the Board keeps the first
  // answer until the module's code changes, instead of asking the worker each time.
  static: z.boolean().optional(),
  tools: z.array(text).default([]),
  settings: z.array(text).optional(),
  secret_maps: z.array(z.strictObject({ secret: text, keys_from: text, fields: z.array(SecretField) })).optional(),
});
export type PageEntry = z.infer<typeof PageEntry>;
/** Pages the Board draws itself on their module's tools (no module serves a frame for them), and whose page each is. */
export const NATIVE_APPS_PAGE = "apps";
const NATIVE_PAGES: Record<string, (m: { name: string; powers?: readonly string[] | undefined }) => boolean> = {
  [NATIVE_APPS_PAGE]: (m) => m.powers?.includes("apps_host") === true,
  browser: (m) => m.name === "browser",
  calls: (m) => m.name === "calls",
};
/** `own`: the Board draws this module's page `id`. `taken`: the id is the Board's and this module may not have it. */
export function nativePage(id: string, m: { name: string; powers?: readonly string[] | undefined }): "own" | "taken" | undefined {
  const owns = Object.hasOwn(NATIVE_PAGES, id) ? NATIVE_PAGES[id] : undefined;
  return owns && (owns(m) ? "own" : "taken");
}
export const isNativePageId = (id: string) => Object.hasOwn(NATIVE_PAGES, id);
export const PAGE_ID = /^[a-z][a-z0-9-]{0,30}$/;
const Pages = z.record(z.string().regex(PAGE_ID, "a page id: lowercase letters, digits and -, starting with a letter"), PageEntry);

// `subscribes: { <connection>: { handler, filter } }`: the worker handler the connection's events matching `filter` are
// handed to (the connection is the key; `name?` is optional), `history` to start from the log's start rather than its head.
// `on_behind: resync`: when retention overtakes it, the subscription moves past the gap itself instead of stopping until the
// owner or the Fleet Steward resyncs it. Only for a handler that converges from level events (`github.pr_state`); one that needs every event never.
const Subscribes = z
  .record(z.string().regex(/^([a-z0-9][a-z0-9_-]*\??|\*)$/, "a connection name, with ? when optional"), z.strictObject({ handler: z.string().regex(/^[a-z][a-z0-9_]{0,62}$/, "a handler name: lowercase letters, digits and _"), filter: Selector.omit({ connection: true }), history: z.boolean().optional(), on_behind: z.literal("resync").optional() }))
  .refine((s) => new Set(Object.values(s).map((e) => e.handler)).size === Object.keys(s).length, "one handler per connection: two connections naming one handler would overwrite each other's selector");
/**
 * `journeys:` (the Board's Flow): per journey, the event kind that starts it and the one that ends it, among the events the
 * module and its own connections record. `phases` split it into steps: a step runs from the first event of its kinds to
 * the next step's first event (or to an `until` event). `waits` are spans where the item waits on something (`reason`),
 * from one event kind to another. A step or wait with `where` takes only start events whose body holds those values at
 * those dotted paths; with `by` (a body path) its end pairs with the start that has the same value there. `subjects` names
 * where a kind that does not carry its subject in its id finds it: a template over the event body (`{resource}#{data.number}`;
 * a `[]` fans out over a list), or the subject of an earlier event of another kind with the same value at `by`. `reopen`
 * lists the kinds that bring a finished item back to in progress. `author_kind` is the body path that says an author is an agent.
 */
const kinds = z.array(z.string()).min(1);
const where = z.record(z.string(), z.string()).default({});
export const Journeys = z.record(
  name,
  z.strictObject({
    label: text,
    start: text,
    end: text,
    reopen: z.array(z.string()).default([]),
    phases: z.array(z.strictObject({ name: text, label: text, from: kinds, until: z.array(z.string()).default([]), where, by: z.string().nullable().default(null) })).default([]),
    waits: z.array(z.strictObject({ reason: text, label: text, from: kinds, to: z.array(z.string()).default([]), where, end_where: where, by: z.string().nullable().default(null) })).default([]),
    subjects: z.record(z.string(), z.union([z.string(), z.strictObject({ from: z.string(), by: z.string() })])).default({}),
    author_kind: z.string().optional(),
  }),
);
// What a module answers for the kernel: `publish_facts` is the op `codehost:facts`, who owns a branch's open
// PRs, which the push gate reads; `review_gate` is the op `review:gate`, code review's verdict on a PR's head, which the
// code host's merge rule reads; `security_prs` is the op `maintained:security_prs`; `fleet_ops` makes the module's one agent
// the fleet's settler (the questions and failures nobody nearer answers, and the monitoring alerts); `ci_runners` is the op
// `runners:plan`, the self-hosted CI runners each org asks for, which the kernel's runner reconciler reads; `pr_origin` is the op
// `codehost:published` (the call speaks for the module's first connection), told the branch of each pull request the kernel opens for the owner's own app code, so the code host records
// that a PR from it is the install's own (what Ship adopts); `linked_state` is the op `linked:state`, the state of the items a task
// links to (a pull request's merge or close, the account's own reviews), asked with the module's first connection's credential.
const Provides = z.array(z.enum(["publish_facts", "review_gate", "security_prs", "fleet_ops", "ci_runners", "pr_origin", "linked_state"])).min(1);
// Who may publish where, enforced by the kernel over its own tables: work created or held (itself or an ancestor) by an
// agent granted `holder_tool` publishes only where the install's security fix PRs may go.
const PublishScope = z.strictObject({ holder_tool: z.string().regex(/^[a-z0-9][a-z0-9_-]*\.\S+$/, "connection.tool") });

// How a check's spec field is written: a commit, a repo, a policy hash, a folder in the
// workspace, a whole number, dollars, short text, a JSON object, an uploaded input's sha256. `merge_base`: a commit the head
// is compared against, or a branch (its tip read from the code host when the check is laid, so a PR's base is never stale);
// the kernel lays the merge base of it and the head.
export const CHECK_SPEC_KINDS = ["sha", "merge_base", "slug", "policy", "dir", "int", "usd", "text", "json", "input"] as const;
export type CheckSpecKind = (typeof CHECK_SPEC_KINDS)[number];
// A check recipe the kernel runs in a credential-free box (phase 6's `runCheck`), started through the host function `checks.run`:
// `recipe` is the module's folder laid read-only at /aidenhq-judge, `argv` the command, `spec` the typed inputs the box reads at
// $AIDENHQ_SPEC (every field always given, beside the run's own `repo` and `head`). `model`: a model credential for this check alone, billed to its own envelope;
// `result`: the recipe writes one JSON object to $AIDENHQ_RESULT, whose sha256 the receipt binds; `cwd_from`: the `dir` field
// naming the folder it runs in; `images`: the box also reads an SBOM of every running image; `cache`:
// the box mounts its module's own check cache at /aidenhq-cache; `keep`: one file the recipe leaves at /aidenhq-out/keep, served once
// the run finished to its own module only (`checks.kept`).
export const CheckRecipe = z.strictObject({
  recipe: z.string().regex(/^[\w.-]+(\/[\w.-]+)*$/, "a folder inside the module").refine((d) => !d.split("/").includes(".."), "a folder inside the module"),
  argv: z.array(text).min(1),
  timeout_min: z.number().int().positive().max(24 * 60),
  title: text,
  spec: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,40}$/, "a spec field: lowercase letters, digits and _"), z.enum(CHECK_SPEC_KINDS)).optional(),
  model: z.literal(true).optional(),
  result: z.literal(true).optional(),
  keep: z.literal(true).optional(),
  cwd_from: z.string().optional(),
  images: z.literal(true).optional(),
  cache: z.literal(true).optional(),
});
export type CheckRecipe = z.infer<typeof CheckRecipe>;
const Checks = z.record(name, CheckRecipe).superRefine((cs, ctx) => {
  for (const [id, c] of Object.entries(cs)) {
    if (c.cwd_from !== undefined && c.spec?.[c.cwd_from] !== "dir") ctx.addIssue({ code: "custom", path: [id, "cwd_from"], message: `cwd_from names a dir field of ${id}'s spec` });
    // spec.json carries the run's own repo and head under these names.
    for (const f of ["repo", "head"]) if (c.spec?.[f] !== undefined) ctx.addIssue({ code: "custom", path: [id, "spec", f], message: `${f} is the run's own (spec.json carries it): name the field otherwise` });
  }
});

export const Manifest = z.strictObject({
  protocol: z.literal(2, { error: "set protocol: 2 (a legacy module.yaml is not a protocol 2 manifest)" }),
  name: moduleName,
  // The module's own release (SemVer), and the module API versions it works with (`core:`, caret ranges over MODULE_API).
  version: z.string({ error: "set version: the module's own SemVer, such as 1.0.0" }).regex(SEMVER, "a SemVer version, such as 1.0.0"),
  core: z.string({ error: `set core: the module API versions this module works with, such as ^${MODULE_API}` }).regex(CORE_RANGE, `the module API versions this module works with, as a caret range such as "^${MODULE_API}"`),
  title: text,
  description: text,
  // What turning it on costs or allows (memory, downloads, acting as the owner): the Board says it and asks first
  // (RELEASE_ONLY: the Board reads an off module's manifest only from the ones it ships).
  turn_on_note: z.string().min(1).max(400).optional(),
  // A module that starts off, until the owner switches it on: one whose containers or cost nobody should get unasked (RELEASE_ONLY).
  opt_in: z.literal(true).optional(),
  // Not offered anywhere yet (the Modules page leaves it out): one the release carries before its parts are complete (RELEASE_ONLY).
  unlisted: z.literal(true).optional(),
  requires: z.array(text).optional(),
  connections: z.record(name, Connection).optional(),
  secrets: z.record(z.string(), Secret).optional(),
  // A secret name (declared, or a sign-in client's or a paste step's) to the vendor check run when the owner pastes it.
  secret_probes: z.record(z.string(), SecretProbe).optional(),
  settings: z.record(z.string(), SettingDecl).optional(),
  signins: z.array(Signin).optional(),
  setup_flows: z.array(SetupFlow).optional(),
  http: z.strictObject({ hosts: z.array(Host), read_posts: z.array(z.strictObject({ host: Host, path: text, graphql: z.array(text).optional() })).optional() }).optional(),
  events: z.strictObject({ kinds: z.array(text) }).optional(),
  // The streams this module needs ingested while it is loaded and enabled, as `<connection>.<stream>` (a source's table name, or a
  // scope's name before its `:`), even with bulk ingest off. Counts only where the module's agents or subscriptions can read the connection.
  feeds: z.array(z.string().regex(/^[a-z0-9][a-z0-9_-]*\.[A-Za-z_][A-Za-z0-9_]*$/, "a connection and a stream, such as github.feed")).optional(),
  calls: Calls.optional(),
  migrations: z.boolean().optional(),
  worker: z.strictObject({ entry: text }).optional(),
  license: text.optional(),
  replaces: z.array(name).optional(),
  agents: z.record(name, Agent).optional(),
  routines: z.record(name, Routine).optional(),
  ticks: z.record(name, Tick).optional(),
  worklist: z.array(Worklist).max(10).optional(),
  retention: z.array(Retention).max(10).optional(),
  // Task labels whose open tasks this module may end by a filing key it did not file (`close_keyed`), and attach an owner
  // filing to (an adoption): the module that owns those tasks' lifecycle (Open Loops: `waiting-on`). Closing by key is open to
  // every tier; an adoption is an owner filing, so only a module whose words may reach the owner (TIER.ownerNotices) makes one.
  closes_labelled: z.array(z.string().trim().min(1).max(60)).max(10).optional(),
  prompts: z.array(Prompt).optional(),
  default_grants: z.array(DefaultGrant).optional(),
  // Skills this module adds to other agents' lists, by agent key: how a local `library` module's skills reach the agents that use them.
  agent_skills: z.record(name, z.array(z.string().regex(/^[a-z0-9][a-z0-9_-]*\.[a-z0-9][a-z0-9-]*$/, "a skill id is <module>.<skill>"))).optional(),
  labels: z.array(Label).optional(),
  points: z.record(name, Point).optional(),
  contributes: z.record(ContributionKey, z.array(Entry)).optional(),
  recipe: Recipe.optional(),
  sources: z.record(z.string(), SourceEntry).optional(),
  // Host powers: `hub`, the module library's (export an instance module's tree for sharing, read
  // marketplace advisories); `apps_host`, the apps platform's (run the declared apps on the launcher: start, stop, status, logs,
  // images); `owner_words`, reading the owner's own comment a tool carries (`owner.words`: a tool that files something in the
  // owner's words, official modules only: OWNER_IDENTITY_ONLY); `local_repos`, the local code host's (create repos of org `local`, open and merge their change requests);
  // `answers`, a short model answer that may draw on an agent's memory (`model.answer`), and `owner_questions`, a short question to the owner with buttons (`owner.question`), official modules only.
  // `speech`, a short text read aloud with the install's voice (`speech.say`), official modules only.
  powers: z.array(z.enum(["hub", "apps_host", "owner_words", "local_repos", "answers", "owner_questions", "speech"])).min(1).optional(),
  // The folder at the module's root a new app's repository is seeded from: the apps platform's (`apps_host`) first, then the
  // other modules' by name (the ci template).
  app_seed: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/, "a folder at the module's root").optional(),
  services: z.record(name, Service).optional(),
  // An official adapter's environment from its module's settings (`NAME: ${settings.<key>}`): the host-apply body carries the values and the updater puts them in the adapter's container (a chat exclusion list).
  adapter_env: z.record(z.string().regex(ENV_NAME, "an environment name is letters, digits and _"), z.string().regex(/^\$\{settings\.[A-Za-z0-9_.-]+\}$/, "a single ${settings.<key>}")).optional(),
  apps: z.array(App).optional(),
  pages: Pages.optional(),
  provides: Provides.optional(),
  publish_scope: PublishScope.optional(),
  checks: Checks.optional(),
  subscribes: Subscribes.optional(),
  journeys: Journeys.optional(),
}).superRefine((m, ctx) => {
  const fail = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });
  if (m.worklist?.length && m.migrations !== true) fail(["worklist"], "a worklist names a table of the module's own schema: it needs migrations: true");
  if (m.retention?.length && m.migrations !== true) fail(["retention"], "a retention names a table of the module's own schema: it needs migrations: true");
  for (const [k, p] of Object.entries(m.secret_probes ?? {})) {
    const u = URL.canParse(p.url) ? new URL(p.url) : undefined;
    if (!u || !(m.http?.hosts ?? []).some((h) => hostMatches(h, u.hostname, u.port))) fail(["secret_probes", k, "url"], "the probe's host must be one of this module's http.hosts");
  }
  const pausedBy = m.calls?.paused_by;
  if (pausedBy !== undefined && typeof m.settings?.[pausedBy]?.default !== "boolean") fail(["calls", "paused_by"], `${pausedBy} must be one of this module's own settings, with a boolean default`);
  const migrateFrom = m.calls?.migrate_from;
  if (migrateFrom !== undefined && (m.calls?.as === undefined || m.calls.as === migrateFrom)) fail(["calls", "migrate_from"], "migrate_from names the agent the calls ran as before: set calls.as to a different agent key");
  for (const [i, s] of (m.signins ?? []).entries()) {
    const under = s.route.callback_under;
    if (under !== undefined && (!s.route.loopback_only || !m.settings?.[under])) fail(["signins", i, "route", "callback_under"], `callback_under lifts loopback_only: it needs loopback_only: true and names one of this module's own settings (${under})`);
  }
  if (m.recipe) {
    for (const k of ["agents", "connections", "worker"] as const) if (m[k] !== undefined) fail([k], `a recipe has no ${k} of its own: it runs one routine as an existing agent`);
    if (Object.keys(m.routines ?? {}).length !== 1) fail(["routines"], "a recipe has exactly one routine");
    for (const [r, x] of Object.entries(m.routines ?? {})) if (x.uses !== undefined) fail(["routines", r, "uses"], "a recipe's run is held to its recipe.uses: its routine names none of its own");
  }
  // A module is one channel in the owner's `channels` order, so it names one connection to deliver through.
  const channels = Object.entries(m.connections ?? {}).filter(([, c]) => c.channel).map(([n]) => n);
  if (channels.length > 1) fail(["connections", channels[1] ?? ""], "a module has at most one channel connection");
  // An entry's own transport is a write tool of another connection of the module: it exists, or the module is refused.
  for (const [c, def] of Object.entries(m.connections ?? {})) {
    for (const [entry, tool] of Object.entries(def.channel?.by_entry ?? {})) {
      const ref = toolRef(m, tool);
      if (!ref) fail(["connections", c, "channel", "by_entry", entry], `${tool} names no connection: write <connection>.<tool>`);
      else if (!ref.connection?.tools.write.includes(ref.tool)) fail(["connections", c, "channel", "by_entry", entry], `${tool} is not a write tool of a connection of this module`);
    }
  }
  for (const [id, pg] of Object.entries(m.pages ?? {})) if (!Object.hasOwn(m.connections ?? {}, pg.connection)) fail(["pages", id, "connection"], `page ${id} names ${pg.connection}, which is not one of this module's connections`);
  for (const [r, x] of Object.entries(m.routines ?? {})) if (x.event && x.report) fail(["routines", r, "report"], "report: chat is for a routine that runs on a schedule: an event's runs share one task and post nothing");
  for (const [key, a] of Object.entries(m.agents ?? {})) {
    if (a.reports_to === key) fail(["agents", key, "reports_to"], "an agent does not report to itself");
    if (RESERVED_AGENT_KEYS.has(key)) fail(["agents", key], `an agent key can't be one of the board's page names (${[...RESERVED_AGENT_KEYS].join(", ")})`);
  }
  // One agent represents the owner per manifest: the first owner_addressed offer's agent.
  const representatives = Object.entries(m.agents ?? {}).filter(([, a]) => Object.values(a.offers ?? {}).some((o) => o.when === "owner_addressed")).map(([k]) => k);
  if (representatives.length > 1) fail(["agents", representatives[1] ?? ""], `agents ${representatives.join(" and ")} both offer when: owner_addressed: a manifest has one representative of the owner, so keep it on one agent`);
  for (const [fi, f] of (m.setup_flows ?? []).entries()) {
    for (const [k, want] of Object.entries(f.when ?? {})) {
      const d = m.settings?.[k];
      if (!d) fail(["setup_flows", fi, "when", k], `when names no setting of this module: ${k}`);
      else if (d.values !== undefined && !d.values.some((v) => v === want)) fail(["setup_flows", fi, "when", k], `when ${k}: ${String(want)} is not one of its values (${d.values.map(String).join(", ")})`);
    }
    for (const [si, st] of f.steps.entries()) {
      if (st.kind === "action" || st.kind === "redirect") for (const k of Object.values(st.remember ?? {})) if (!m.settings?.[k]) fail(["setup_flows", fi, "steps", si, "remember"], `remember saves into one of this module's settings: ${k}`);
      if (st.kind === "action" && st.forget) {
        const asked = new Set((m.setup_flows ?? []).flatMap((x) => x.steps.flatMap((y) => (y.kind === "paste" && y.secret ? [y.secret] : []))));
        for (const k of st.forget) if (!asked.has(k)) fail(["setup_flows", fi, "steps", si, "forget"], `forget ${k} has no paste step in this module's setup flows, so nothing would ask for it again`);
      }
      if (st.kind !== "wait" || st.pairs === undefined) continue;
      if (m.connections?.[st.pairs]?.attests !== true) fail(["setup_flows", fi, "steps", si, "pairs"], `${st.pairs} must be one of this module's attesting connections`);
      if (st.pending_on !== undefined && !Object.hasOwn(m.connections ?? {}, st.pending_on)) fail(["setup_flows", fi, "steps", si, "pending_on"], `${st.pending_on} must be one of this module's connections`);
    }
  }
  // Saved values go only into secrets the module declares: host-bound ones or a sign-in client's.
  const own = new Set([...Object.keys(m.secrets ?? {}), ...Object.values(m.connections ?? {}).flatMap((c) => [oauthOf(c.transport)?.client?.id_secret, oauthOf(c.transport)?.client?.secret_secret])]);
  for (const [cn, c] of Object.entries(m.connections ?? {})) {
    const install = oauthOf(c.transport)?.install;
    if (install && !m.settings?.[install.when]) fail(["connections", cn, "transport", "auth", "install", "when"], `${install.when} is not one of this module's settings`);
    const saves = [...Object.values(install?.save ?? {}), ...Object.values(c.sends ?? {}).flatMap((x) => Object.values(x.save ?? {}))];
    for (const k of saves) if (!own.has(k)) fail(["connections", cn], `${k} is saved but is not one of this module's secrets`);
  }
  for (const [cn, c] of Object.entries(m.connections ?? {})) {
    const lender = c.transport.kind === "http" && c.transport.auth.kind === "credential" ? m.connections?.[c.transport.auth.credential] : undefined;
    for (const [t, send] of Object.entries(c.sends)) {
      if (send.requires_scope && lender) {
        const oauth = oauthOf(lender.transport);
        if (!oauth) fail(["connections", cn, "sends", t, "requires_scope"], "requires_scope is checked against the sign-in this connection borrows, and that one is not an oauth sign-in");
        else if (!Object.hasOwn(oauth.scopes.optional ?? {}, send.requires_scope.group)) fail(["connections", cn, "sends", t, "requires_scope", "group"], `requires_scope names ${send.requires_scope.group}, which is not one of the borrowed sign-in's optional scope groups`);
      }
      if (!send.route) continue;
      if (!c.tools.destructive.includes(t)) fail(["connections", cn, "sends", t, "route"], `a routed send is destructive: list ${t} under tools.destructive`);
      // Each leg is reviewed by its own rule: a rule on the routed tool would be one nothing enforces.
      if (Object.hasOwn(c.tools.review ?? {}, t)) fail(["connections", cn, "tools", "review", t], `${t} is routed: declare its review on each leg, not on it`);
      for (const leg of ["first", "then"] as const) {
        const ref = toolRef(m, send.route[leg]);
        const legSend = ref?.connection?.sends[ref.tool];
        if (!ref || send.route[leg].startsWith(`${cn}.`)) fail(["connections", cn, "sends", t, "route", leg], `${send.route[leg]} must name a tool of another connection of this module: <connection>.<tool>`);
        else if (!ref.connection?.tools.destructive.includes(ref.tool)) fail(["connections", cn, "sends", t, "route", leg], `${send.route[leg]} is not a destructive tool of a connection of this module`);
        else if (legSend?.signs !== send.signs) fail(["connections", cn, "sends", t, "route", leg], `${send.route[leg]} must sign ${send.signs ?? "the same field"}, as the routed send does`);
        else if ((legSend?.sign_as ?? "markdown") !== (send.sign_as ?? "markdown")) fail(["connections", cn, "sends", t, "route", leg], `${send.route[leg]} must declare sign_as ${send.sign_as ?? "markdown"}, as the routed send does`);
        else if (legSend?.route) fail(["connections", cn, "sends", t, "route", leg], `${send.route[leg]} is routed itself: a leg is a send of its own`);
      }
    }
  }
  for (const [name, c] of Object.entries(m.connections ?? {}))
    for (const k of ["pair_link", "pair_stalled", "identity"] as const) {
      const ref = c[k] === undefined ? undefined : k === "identity" ? readRef(m, c[k], name) : toolRef(m, c[k]);
      if (ref && !ref.connection?.tools.read.includes(ref.tool)) fail(["connections", name, k], `${k} ${c[k]} must be a read tool of one of this module's connections`);
    }
  const once = (path: string, ids: (string | undefined)[]) => {
    const seen = new Set<string>();
    for (const id of ids) {
      if (id === undefined) continue;
      if (seen.has(id)) fail([path], `${path} declares ${id} twice`);
      seen.add(id);
    }
  };
  for (const [k, v] of Object.entries(m.adapter_env ?? {})) {
    const key = /^\$\{settings\.(.+)\}$/.exec(v)?.[1] ?? "";
    if (!m.settings || !Object.hasOwn(m.settings, key)) fail(["adapter_env", k], `${v} names no setting of this module: declare it under settings`);
  }
  for (const [svc, def] of Object.entries(m.services ?? {})) {
    for (const [k, v] of Object.entries(def.env ?? {})) {
      for (const [, key = ""] of v.matchAll(/\$\{settings\.([A-Za-z0-9_.-]+)\}/g)) {
        // The owner's name and email are the core's, filled for every tier's service; the door address is the updater's.
        if (SERVICE_OWNER_SETTINGS.includes(key) || key === SERVICE_DOOR_SETTING) continue;
        if (!m.settings || !Object.hasOwn(m.settings, key)) fail(["services", svc, "env", k], `\${settings.${key}} names no setting of this module: declare it under settings, or write the value`);
      }
    }
    if (def.on_demand && "setting" in def.on_demand && !Object.hasOwn(m.settings ?? {}, def.on_demand.setting)) fail(["services", svc, "on_demand", "setting"], `${def.on_demand.setting} names no setting of this module`);
    if (def.on_demand && "connection" in def.on_demand && !Object.hasOwn(m.connections ?? {}, def.on_demand.connection)) fail(["services", svc, "on_demand", "connection"], `${def.on_demand.connection} is not one of this module's connections`);
    for (const key of whenKeys(def.when)) if (!CONNECTED_KEY.test(key) && !SERVICE_OWNER_SETTINGS.includes(key) && (!m.settings || !Object.hasOwn(m.settings, key))) fail(["services", svc, "when", key], `${key} names no setting of this module`);
  }
  // A module's settings join the install's one catalog: each key is a plain setting key, written only by the owner or the module's own write tools.
  const writeTools = new Set(Object.entries(m.connections ?? {}).flatMap(([c, d]) => [...d.tools.write, ...d.tools.destructive].map((t) => `${c}.${t}`)));
  for (const [key, decl] of Object.entries(m.settings ?? {})) {
    if (!SETTING_KEY.test(key)) fail(["settings", key], `${key} isn't a setting key (lowercase letters, digits and _)`);
    else if (SECRET_LOOKING.test(key)) fail(["settings", key], `${key} looks like a secret: declare it under secrets, never settings`);
    if (decl.apply === "host") fail(["settings", key, "apply"], `${key} declares apply: host, which only the core's own host settings use`);
    const missing = (decl.writers ?? []).filter((w) => w !== "owner" && !writeTools.has(w));
    if (missing.length) fail(["settings", key, "writers"], `${key} names writer tool ${missing.join(", ")}, which ${m.name} does not declare as a write tool`);
  }
  for (const [secret, def] of Object.entries(m.secrets ?? {})) {
    if (def.service !== undefined && !Object.hasOwn(m.services ?? {}, def.service)) fail(["secrets", secret, "service"], `${def.service} is not one of this module's services`);
  }
  for (const [c, def] of Object.entries(m.connections ?? {})) {
    const t = def.transport;
    const auth = authOf(t);
    if (auth?.kind === "secret_map") {
      const field = auth.field;
      if (t.kind !== "http") fail(["connections", c, "transport", "auth", "secret_map"], "a secret map's entries are sent by an http connection, whose writes are plans the kernel sends");
      // The secret goes only where it was declared to: this connection's destination is one of the secret's own hosts.
      const hosts = m.secrets?.[auth.secret_map]?.hosts ?? [];
      const to = t.kind === "http" && URL.canParse(t.base) ? new URL(t.base) : undefined;
      // The kernel's own matching of a secret's hosts.
      const matches = (pattern: string) => to !== undefined && hostMatches(pattern, to.hostname, to.port);
      // Every origin the connection may reach is one of the secret's own, not only its base.
      for (const extra of def.hosts ?? []) if (!hosts.some((h) => h.toLowerCase() === extra.toLowerCase())) fail(["connections", c, "hosts"], `${extra} is not one of the hosts ${auth.secret_map} is declared for (${hosts.join(", ")})`);
      if (!hosts.some(matches)) fail(["connections", c, "transport", "base"], `${auth.secret_map} is declared for ${hosts.join(", ")}: this connection's address is none of them`);
      if (!m.secrets?.[auth.secret_map]?.shape?.fields?.some((f) => f.name === field)) fail(["connections", c, "transport", "auth", "secret_map"], `${auth.secret_map} is not a map secret of this module with a field ${field}`);
      if (def.accounts !== "many") fail(["connections", c, "accounts"], "a connection that sends a secret map's entries has one account per entry: set accounts: many");
    }
    if (auth?.kind !== "credential") continue;
    const from = m.connections?.[auth.credential]?.transport;
    // A bearer or header credential, the kinds a request header carries to the borrower's own destination.
    const lent = from && authOf(from);
    const lends = lent?.kind === "oauth" || lent?.kind === "header";
    if (!lends) fail(["connections", c, "transport", "auth", "credential"], `${auth.credential} is not another connection of this module with an OAuth sign-in or header key of its own`);
  }
  once("apps", (m.apps ?? []).map((a) => a.name));
  once("prompts", (m.prompts ?? []).map((p) => p.id));
  once("labels", (m.labels ?? []).map((l) => l.name));
  once("default_grants", (m.default_grants ?? []).map((g) => g.id));
  for (const [s, def] of Object.entries(m.sources ?? {})) {
    if (!SOURCE_NAME.test(s)) ctx.addIssue({ code: "custom", path: ["sources", s], message: "a source name is lowercase letters, digits and _ (at most 40), as its src_<name> schema" });
    const c = m.connections?.[def.connection];
    if (!c) ctx.addIssue({ code: "custom", path: ["sources", s, "connection"], message: `source ${s} names connection ${def.connection}, which this module does not declare` });
    for (const t of def.reads) if (c && !c.tools.read.includes(t)) ctx.addIssue({ code: "custom", path: ["sources", s, "reads"], message: `${t} is not a read tool of connection ${def.connection}` });
    for (const k of def.coverage?.settings ?? []) if (!m.settings || !Object.hasOwn(m.settings, k)) fail(["sources", s, "coverage", "settings"], `${k} is not one of this module's settings`);
  }  // One summon policy per connection: the router resolves a message's reaction from its connection, so two sources on one
  // connection may not declare it differently (a reaction-less one would shadow the other's check).
  const summoners = new Map<string, string>();
  for (const [s, def] of Object.entries(m.sources ?? {})) {
    if (!def.summon) continue;
    const first = summoners.get(def.connection);
    if (first !== undefined) fail(["sources", s, "summon"], `sources ${first} and ${s} both declare summon on connection ${def.connection}: declare it on one`);
    summoners.set(def.connection, s);
    // `<connection>.<tool>`: a reversible write of another connection of this module (the source's own tool needs no prefix).
    // A dotted name is always `<connection>.<tool>`: it names a tool that exists, or the module is refused.
    for (const react of [def.summon.react, ...Object.values(def.summon.by_entry ?? {})]) {
      const ref = react === undefined ? undefined : toolRef(m, react);
      if (ref && !ref.connection?.tools.write.includes(ref.tool)) fail(["sources", s, "summon", "react"], `${react} is not a write tool of a connection of this module`);
    }
    if (def.summon.audience !== undefined) {
      const { connection: c, tool } = readRef(m, def.summon.audience, def.connection) ?? { connection: undefined, tool: def.summon.audience };
      if (!c?.tools.read.includes(tool)) fail(["sources", s, "summon", "audience"], `${def.summon.audience} is not a read tool of a connection of this module`);
    }
    // A reply is a send to people: a write or destructive tool of a connection of this module (the source's own when bare).
    for (const reply of [def.summon.reply, def.summon.reply_first, ...Object.values(def.summon.reply_by_entry ?? {})]) {
      if (reply === undefined) continue;
      const { connection: c, tool } = toolRef(m, reply, def.connection) ?? { connection: undefined, tool: reply };
      if (!c?.tools.write.includes(tool) && !c?.tools.destructive.includes(tool)) fail(["sources", s, "summon", "reply"], `${reply} is not a write tool of a connection of this module`);
      // An agent's words to people always carry its signature: the kernel supplies `text`, and the tool must sign it.
      else if (c.sends?.[tool]?.signs !== "text") fail(["sources", s, "summon", "reply"], `${reply} must declare sends.${tool}.signs: text`);
    }
  }

});
export type Manifest = z.infer<typeof Manifest>;



/**
 * A local module's manifest written before manifests named their version (module API 1.0.0): version 1.0.0 working with
 * the previous major's base range, so a module API 2 shape in it is read through its translation (`fromApi2`) like any
 * other module API 2 manifest; one already in the new form reads unchanged ([R:design.module-api]). A manifest that names
 * either key keeps it.
 */
export function withLegacyLocalHeader(raw: unknown): unknown {
  return isMap(raw) && raw.protocol === 2 ? { version: MANIFEST_HEADER.version, core: `^${triple(MODULE_API).major - 1}.0.0`, ...raw } : raw;
}

const connections = (m: Manifest) => Object.entries(m.connections ?? {});
const onConnection = (field: string, holds: (c: Connection) => boolean) => (m: Manifest) => connections(m).flatMap(([c, def]) => (holds(def) ? [`connections.${c}.${field}`] : []));
const declared = (key: "adapter_env" | "secret_probes" | "opt_in" | "unlisted" | "turn_on_note") => (m: Manifest) => (m[key] === undefined ? [] : [key]);

/**
 * The manifest keys that speak with the owner's authority or reach the owner as the owner's own: only an official module
 * declares them (`TIER.mayAttest`). The module door is here too: it serves at the Board's origin, where a page acts as the owner.
 */
export const OWNER_IDENTITY_ONLY = [
  "connections.<name>.returns: trusted",
  "connections.<name>.channel",
  "connections.<name>.attests: true",
  "connections.<name>.identity",
  "connections.<name>.tools.owner_granted",
  "powers: owner_words",
  "powers: answers",
  "powers: owner_questions",
  "powers: speech",
  "services.<name>.share",
  "services.<name>.env: settings.door_url",
  "services.<name>.sockets",
] as const;
const ownerIdentityUses: Record<(typeof OWNER_IDENTITY_ONLY)[number], (m: Manifest) => string[]> = {
  "connections.<name>.returns: trusted": onConnection("returns: trusted", (c) => c.returns === "trusted"),
  "connections.<name>.channel": onConnection("channel", (c) => c.channel !== undefined),
  "connections.<name>.attests: true": onConnection("attests: true", (c) => c.attests === true),
  "connections.<name>.identity": onConnection("identity", (c) => c.identity !== undefined),
  "connections.<name>.tools.owner_granted": onConnection("tools.owner_granted", (c) => c.tools.owner_granted !== undefined),
  "powers: owner_words": (m) => (m.powers?.includes("owner_words") ? ["powers: owner_words"] : []),
  "powers: answers": (m) => (m.powers?.includes("answers") ? ["powers: answers"] : []),
  "powers: owner_questions": (m) => (m.powers?.includes("owner_questions") ? ["powers: owner_questions"] : []),
  "powers: speech": (m) => (m.powers?.includes("speech") ? ["powers: speech"] : []),
  "services.<name>.share": (m) => Object.entries(m.services ?? {}).flatMap(([svc, def]) => (def.share ? [`services.${svc}.share`] : [])),
  "services.<name>.sockets": (m) => Object.entries(m.services ?? {}).flatMap(([svc, def]) => (def.sockets ? [`services.${svc}.sockets`] : [])),
  "services.<name>.env: settings.door_url": (m) =>
    Object.entries(m.services ?? {}).flatMap(([svc, def]) => Object.entries(def.env ?? {}).flatMap(([k, v]) => (v.includes(`\${settings.${SERVICE_DOOR_SETTING}}`) ? [`services.${svc}.env.${k}`] : []))),
};

/** The manifest keys a sandboxed module (`TIER.buildInSandbox`: third-party) may not declare: each would run its code or a request outside the sandbox. */
const ISOLATION_ONLY: Record<string, (m: Manifest) => string[]> = {
  adapter_env: declared("adapter_env"),
  secret_probes: declared("secret_probes"),
  "connections.<name>.transport.kind: adapter": onConnection("transport.kind: adapter", (c) => c.transport.kind === "adapter"),
  "apps.<name>.caps": (m) => (m.apps ?? []).flatMap((a) => (a.caps !== undefined ? [`apps.${a.name}.caps`] : [])),
  "apps.<name>.isolation": (m) => (m.apps ?? []).flatMap((a) => (a.isolation !== undefined ? [`apps.${a.name}.isolation`] : [])),
};

/** The manifest keys that need the product's own release behind them: only a module it ships may declare them. */
const RELEASE_ONLY: Record<string, (m: Manifest) => string[]> = {
  opt_in: declared("opt_in"),
  turn_on_note: declared("turn_on_note"),
  unlisted: declared("unlisted"),
  "services.<name>.credential": (m) => Object.entries(m.services ?? {}).flatMap(([svc, def]) => (def.credential ? [`services.${svc}.credential`] : [])),
};

/** A tier's own refusals, read from its TIER flags (never from the tier's name): the release's keys, owner identity, then isolation. */
function tierErrors(m: Manifest, tier: Tier): string[] {
  const errors: string[] = [];
  if (!TIER[tier].shipped) {
    for (const use of Object.values(RELEASE_ONLY).flatMap((uses) => uses(m))) errors.push(`${use} is for modules the product ships: remove it`);
    for (const [svc, def] of Object.entries(m.services ?? {})) if (def.image === undefined) errors.push(`services.${svc}.image: pin the image by digest: <repository>@sha256:<64 hex digits>`);
  }
  if (!TIER[tier].mayAttest) {
    for (const use of Object.values(ownerIdentityUses).flatMap((uses) => uses(m))) errors.push(`${use} speaks as the owner (OWNER_IDENTITY_ONLY): only an official module may declare it, so remove it`);
  }
  if (TIER[tier].buildInSandbox) {
    for (const use of Object.values(ISOLATION_ONLY).flatMap((uses) => uses(m))) errors.push(`${use} runs outside the sandbox, so a third-party module may not declare it: remove it`);
  }
  return errors;
}

function issueMessages(issue: z.core.$ZodIssue): string[] {
  const path = issue.path.join(".") || "manifest";
  if (issue.code === "unrecognized_keys") {
    return issue.keys.map((k) => {
      const where = issue.path.length ? `${path}.${k}` : k;
      if (k === "tier") return `${where}: tier is set by the loader, never written: remove it`;
      return `${where}: unknown key: remove it`;
    });
  }
  return [`${path}: ${issue.message}`];
}

export type ParsedManifest = { ok: true; manifest: Manifest } | { ok: false; errors: string[] };

export function parseManifest(raw: unknown, tier: Tier): ParsedManifest {
  // Read before the strict parse: a module written for another module API is told so, not that its newer keys are unknown.
  const core = isMap(raw) ? raw.core : undefined;
  let read = raw;
  if (typeof core === "string" && CORE_RANGE.test(core) && !coreCovers(core)) {
    // A module made for the previous major loads through its one mechanical translation for one deprecation window; what
    // can't be translated is refused below with module API 3's own words. Older majors are refused here.
    if (!isMap(raw) || !previousMajor(core)) return { ok: false, errors: [coreMiss(core)] };
    read = fromApi2(raw);
  }
  const parsed = Manifest.safeParse(read);
  if (!parsed.success) return { ok: false, errors: parsed.error.issues.flatMap(issueMessages) };
  const manifest = parsed.data;
  const errors = tierErrors(manifest, tier);
  if (errors.length) return { ok: false, errors };
  return { ok: true, manifest };
}

/** Who may give an agent a tool: anyone who may change grants, only the owner directly (`tools.owner_granted`), or no one (`tools.owner_only`). */
export type GrantRule = "any" | "owner" | "none";

export function toolsOf(c: Connection): { tool: string; access: Access; signs: string | null; review: "ai" | "owner" | "none" | string; named: boolean; grants: GrantRule }[] {
  const named = new Set(c.tools.named ?? []);
  const row = (tool: string, access: Access) => ({
    tool,
    access,
    signs: Object.hasOwn(c.sends, tool) ? (c.sends[tool]?.signs ?? null) : null,
    review: access === "destructive" && c.tools.review && Object.hasOwn(c.tools.review, tool) ? (c.tools.review[tool] ?? "ai") : "ai",
    named: named.has(tool),
    grants: c.tools.owner_only?.includes(tool) ? ("none" as const) : c.tools.owner_granted?.includes(tool) ? ("owner" as const) : ("any" as const),
  });
  const seen = new Set(c.tools.read);
  const alternates = Object.values(c.tools.alternates ?? {}).flatMap((names) =>
    names.flatMap((t) => {
      if (seen.has(t)) return [];
      seen.add(t);
      return [row(t, "read")];
    }),
  );
  return [
    ...c.tools.read.map((t) => row(t, "read")),
    ...alternates,
    ...c.tools.write.map((t) => row(t, "write")),
    ...c.tools.destructive.map((t) => row(t, "destructive")),
  ];
}
