import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { manifestSchema, SCHEMA_FILE } from "../../scripts/manifest-schema.ts";
import { coreCovers, MODULE_API, OWNER_IDENTITY_ONLY, parseManifest, toolsOf, type Tier } from "../src/index.ts";

const conn = (over: Record<string, unknown> = {}) => ({
  transport: { kind: "worker" },
  tools: { read: ["list"], write: ["post"], destructive: [] },
  sends: { post: { signs: "text" } },
  ...over,
});
const base = (over: Record<string, unknown> = {}) => ({
  protocol: 2,
  version: "1.0.0",
  core: "^3.0.0",
  name: "demo",
  title: "Demo",
  description: "A demo module",
  connections: { demo: conn() },
  ...over,
});
const errorsOf = (raw: unknown, tier: Tier = "official") => {
  const r = parseManifest(raw, tier);
  return r.ok ? [] : r.errors;
};

describe("manifest", () => {
  test("sign_as is the format of a signed field, the same on both legs of a routed send", () => {
    const sends = (post: Record<string, unknown>) => base({ connections: { demo: conn({ sends: { post } }) } });
    expect(errorsOf(sends({ signs: "text", sign_as: "mrkdwn" }))).toEqual([]);
    expect(errorsOf(sends({ signs: "text", sign_as: "html" })).join()).toContain("sign_as");
    expect(errorsOf(sends({ none: "no text", sign_as: "plain" })).join()).toContain("sign_as");
    const routed = (leg: Record<string, unknown>) =>
      base({
        connections: {
          demo: conn({ tools: { read: ["list"], write: [], destructive: ["post"] }, sends: { post: { signs: "text", sign_as: "mrkdwn", route: { first: "leg.post", then: "leg.post" } } } }),
          leg: conn({ tools: { read: ["list"], write: [], destructive: ["post"] }, sends: { post: { signs: "text", ...leg } } }),
        },
      });
    expect(errorsOf(routed({ sign_as: "mrkdwn" }))).toEqual([]);
    expect(errorsOf(routed({})).join()).toContain("must declare sign_as mrkdwn");
  });
  test("allowed body values apply to body formats, and a sweep is a read on a many-account connection", () => {
    const withVerify = (verify: Record<string, unknown>) => base({ connections: { demo: conn({ sends: { post: { signs: "text", verify } } }) } });
    expect(errorsOf(withVerify({ format: "json", content: { arg: "text", at: "/text" }, allowed: { "/labels": ["UNREAD"] } }))).toEqual([]);
    // A body field may be scoped to one route: a write that creates a record with a title and only reopens it with a state.
    expect(errorsOf(withVerify({ format: "json", routes: ["POST /v1/issues", "PATCH /v1/issues/[^/]+"], only: { body: [{ at: "state", route: "PATCH /v1/issues/[^/]+" }] } }))).toEqual([]);
    expect(errorsOf(withVerify({ format: "json", routes: ["POST /v1/issues"], only: { body: [{ at: "state" }] } })).join()).toContain("only.body.0");
    for (const format of ["mime", "webpush"]) expect(errorsOf(withVerify({ format, content: { arg: "text", at: "text" }, allowed: { "/labels": ["UNREAD"] } })).join()).toContain("allowed");
    expect(errorsOf(base({ connections: { demo: conn({ tools: { read: ["list"], write: ["post"], destructive: [], sweep: ["post"] } }) } })).join()).toContain("sweep tool post must be a read tool");
    expect(errorsOf(base({ connections: { demo: conn({ tools: { read: ["list"], write: ["post"], destructive: [], sweep: ["list"] } }) } })).join()).toContain("accounts: many");
  });
  test("a sign-in's callback stays out of the kernel's own route namespaces", () => {
    const signin = (over: Record<string, unknown>) => base({ signins: [{ id: "demo", label: "Demo", connection: "demo", route: {}, missing: "x", stopped: "y", ...over }] });
    expect(errorsOf(signin({ callback_path: "/callback" }))).toEqual([]);
    expect(errorsOf(signin({}))).toEqual([]);
    for (const callback_path of ["/auth/oidc/callback", "/api/session", "/c/demo/auth/start", "/oauth2/token", "/mcp"]) expect(errorsOf(signin({ callback_path })).length).toBeGreaterThan(0);
    expect(errorsOf(signin({ id: "api" })).length).toBeGreaterThan(0);
    for (const callback_path of ["/live", "/ready"]) expect(errorsOf(signin({ callback_path })).join()).toContain("health probe");
    expect(errorsOf(signin({ id: "ready" }))).toEqual([]);
  });

  test("a source's webhook path stays out of the kernel's own route namespaces", () => {
    const source = (webhook: Record<string, unknown>) => base({ connections: { demo: conn({}) }, sources: { feed: { connection: "demo", webhook: { verify: { scheme: "hmac-sha256", header: "x-sig", secret: "s" }, ...webhook } } } });
    expect(errorsOf(source({ path: "/feed/hook" }))).toEqual([]);
    expect(errorsOf(source({}))).toEqual([]);
    for (const path of ["/v1/hooks", "/api/x", "/c/demo/hook", "/mcp", "/auth/x", "/apps/x", "/oauth2/x", "/sandbox/mcp"]) expect(errorsOf(source({ path })).join()).toContain("would shadow");
    expect(errorsOf(source({ path: "/hooks/feed/team" })).join()).toContain("default webhook route");
    expect(errorsOf(source({ path: "/hooks/vendor" }))).toEqual([]);
  });

  test("a setup step may carry a heading and instructions, kept as written, and no other prose key", () => {
    const flow = (step: Record<string, unknown>) => base({ setup_flows: [{ id: "demo", label: "Demo", steps: [{ id: "token", kind: "paste", secret: "demo_token", ...step }] }] });
    const text = "1. {#client} Add `{redirect_url}` as the redirect, then {callback_note}";
    const r = parseManifest(flow({ title: "Make the app", text }), "official");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.manifest.setup_flows?.[0]?.steps[0]).toMatchObject({ title: "Make the app", text });
    expect(errorsOf(flow({}))).toEqual([]);
    expect(errorsOf(flow({ text: "" })).join()).toContain("text");
    expect(errorsOf(flow({ text: "x".repeat(6001) })).join()).toContain("text");
    expect(errorsOf(flow({ help: "no such key" })).length).toBeGreaterThan(0);
  });

  test("a send's saved fields go into the module's own secrets, and its outcome keeps only other fields", () => {
    const saving = (send: Record<string, unknown>, secrets: Record<string, unknown> = { made_id: { header: "x-id", hosts: ["api.example.test"] } }) => base({ secrets, connections: { demo: conn({ tools: { read: ["list"], write: ["post"], destructive: [] }, sends: { post: { none: "makes the owner's own app", ...send } } }) } });
    expect(errorsOf(saving({ keep: ["ok", "app_id"], save: { "/credentials/id": "made_id" } }))).toEqual([]);
    expect(errorsOf(saving({ save: { "/credentials/id": "made_id" } })).join()).toContain("keep");
    expect(errorsOf(saving({ keep: ["ok", "credentials"], save: { "/credentials/id": "made_id" } })).join()).toContain("keep");
    expect(errorsOf(saving({ keep: ["ok"], save: { "/credentials/id": "other_secret" } })).join()).toContain("other_secret is saved but is not one of this module's secrets");
  });

  test("a routed send signs, is destructive, and names two destructive tools of the module's other connections that sign the same field", () => {
    const leg = (signs = "text") => conn({ tools: { read: [], write: [], destructive: ["post"] }, sends: { post: { signs } } });
    const routed = (route: Record<string, string>, over: Record<string, unknown> = {}) =>
      base({ connections: { demo: conn({ tools: { read: [], write: [], destructive: ["post"] }, sends: { post: { signs: "text", route } }, ...over }), app: leg(), owner: leg(), other: leg("body") } });
    expect(errorsOf(routed({ first: "app.post", then: "owner.post" }))).toEqual([]);
    expect(errorsOf(routed({ first: "app.post", then: "other.post" })).join("\n")).toContain("must sign text");
    expect(errorsOf(routed({ first: "app.post", then: "demo.post" })).join("\n")).toContain("another connection of this module");
    expect(errorsOf(routed({ first: "app.post", then: "nowhere.post" })).join("\n")).toContain("is not a destructive tool");
    expect(errorsOf(routed({ first: "app.post", then: "owner.post" }, { tools: { read: [], write: ["post"], destructive: [] } })).join("\n")).toContain("list post under tools.destructive");
    expect(errorsOf(base({ connections: { demo: conn({ tools: { read: [], write: [], destructive: ["post"] }, sends: { post: { none: "it is only a test send", route: { first: "app.post", then: "owner.post" } } } }), app: leg(), owner: leg() } })).join("\n")).toContain("a routed send signs its text");
    expect(errorsOf(routed({ first: "app.post", then: "owner.post" }, { tools: { read: [], write: [], destructive: ["post"], review: { post: "owner" } } })).join("\n")).toContain("declare its review on each leg");
    const nested = base({ connections: { demo: conn({ tools: { read: [], write: [], destructive: ["post"] }, sends: { post: { signs: "text", route: { first: "app.post", then: "owner.post" } } } }), app: conn({ tools: { read: [], write: [], destructive: ["post"] }, sends: { post: { signs: "text", route: { first: "x.post", then: "owner.post" } } } }), owner: leg(), x: leg() } });
    expect(errorsOf(nested).join("\n")).toContain("is routed itself");
  });
  test("a no-effect rejection names a status or an error, with the vendor's doc", () => {
    expect(errorsOf(base({ connections: { demo: conn({ no_effect: [{ status: [400], error: "^chat not found", doc: "https://vendor.test/errors" }] }) } }))).toEqual([]);
    expect(errorsOf(base({ connections: { demo: conn({ no_effect: [{ doc: "https://vendor.test/errors" }] }) } })).join()).toContain("give a status list, an error pattern or both");
    expect(errorsOf(base({ connections: { demo: conn({ no_effect: [{ status: [400] }] }) } })).join()).toContain("no_effect.0.doc");
  });
  test("a page holds its shape and one of the module's own connections", () => {
    const page = (over: Record<string, unknown>) => base({ pages: { home: { title: "Home", icon: "chat", order: 1, connection: "demo", ...over } } });
    expect(errorsOf(page({}))).toEqual([]);
    expect(errorsOf(page({ connection: "other" })).join()).toContain("not one of this module's connections");
    expect(errorsOf(page({ colour: "red" })).join()).toContain("colour");
    expect(errorsOf(base({ pages: { "Bad Id": { title: "x", icon: "chat", order: 1, connection: "demo" } } })).join()).toContain("Bad Id");
  });

  test("MCP header names differ in more than case", () => {
    const mcp = (headers: Record<string, string>) => base({ connections: { demo: conn({ transport: { kind: "mcp", url: "https://mcp.example.com/mcp", auth: { kind: "none" }, headers } }) } });
    expect(errorsOf(mcp({ "X-Tenant": "a" }))).toEqual([]);
    expect(errorsOf(mcp({ "X-Tenant": "a", "x-tenant": "b" })).join("\n")).toContain("header names must differ in more than case");
  });

  test("a connection's auth names its kind: module API 2's forms are refused", () => {
    const http = (auth: unknown) => base({ connections: { demo: conn({ transport: { kind: "http", base: "https://api.example.com", auth } }) } });
    expect(errorsOf(http({ kind: "none" }))).toEqual([]);
    for (const old of ["none", { oauth: { register: "dynamic", scopes: { always: [] } } }, { header: "authorization", secret: "key" }]) expect(errorsOf(http(old)).join("\n")).toContain("connections.demo.transport.auth");
  });

  test("a write tool without a send declaration fails", () => {
    const errors = errorsOf(base({ connections: { demo: conn({ sends: {} }) } }));
    expect(errors.join("\n")).toContain("sends.post: add sends.post: { signs: <field> } or { none: <why> }");
    // An inherited property is no declaration.
    const inherited = errorsOf(base({ connections: { demo: conn({ tools: { write: ["toString"] }, sends: {} }) } }));
    expect(inherited.join("\n")).toContain("add sends.toString");
  });

  test("a source names its own connection and that connection's read tools", () => {
    expect(errorsOf(base({ sources: { demo: { connection: "demo", reads: ["list"] } } }))).toEqual([]);
    expect(errorsOf(base({ sources: { demo: { connection: "demo", coverage: { settings: ["orgs"] } } }, settings: { orgs: { title: "Orgs" } } }))).toEqual([]);
    expect(errorsOf(base({ sources: { demo: { connection: "demo", coverage: { settings: ["missing"] } } }, settings: { orgs: { title: "Orgs" } } })).join("\n")).toContain("sources.demo.coverage.settings: missing is not one of this module's settings");
    expect(errorsOf(base({ sources: { demo: { connection: "other" } } })).join("\n")).toContain("names connection other, which this module does not declare");
    expect(errorsOf(base({ sources: { demo: { connection: "demo", reads: ["post"] } } })).join("\n")).toContain("post is not a read tool");
    expect(errorsOf(base({ sources: { "bad-name": { connection: "demo" } } })).join("\n")).toContain("src_<name> schema");
    // A summon with no reaction is allowed, but two sources on one connection may not both declare summon.
    expect(errorsOf(base({ sources: { demo: { connection: "demo", summon: {} } } }))).toEqual([]);
    expect(errorsOf(base({ sources: { one: { connection: "demo", summon: {} }, two: { connection: "demo", summon: { react: "post" } } } })).join("\n")).toContain("both declare summon on connection demo");
    // A reaction may be a write tool of another connection of the module, as `<connection>.<tool>`; it must exist there.
    const two = (react: string) => base({ connections: { demo: conn(), bot: conn({ tools: { read: [], write: ["react"], destructive: [] }, sends: { react: { none: "an emoji reaction, no text" } } }) }, sources: { demo: { connection: "demo", summon: { react } } } });
    expect(errorsOf(two("bot.react"))).toEqual([]);
    expect(errorsOf(two("bot.nope")).join("\n")).toContain("bot.nope is not a write tool of a connection of this module");
    expect(errorsOf(two("ghost.react")).join("\n")).toContain("ghost.react is not a write tool");
  });

  test("a secret map's entries are sent by an http connection to the secret's own hosts, one account each", () => {
    const secrets = { apps: { header: "authorization", prefix: "Bearer ", hosts: ["slack.com"], shape: { fields: [{ name: "bot_token" }] } } };
    const map = (over: Record<string, unknown> = {}, transport: Record<string, unknown> = {}) =>
      base({
        secrets,
        connections: { demo: conn({ transport: { kind: "http", base: "https://slack.com/api", auth: { kind: "secret_map", header: "authorization", prefix: "Bearer ", secret_map: "apps", field: "bot_token" }, ...transport }, accounts: "many", ...over }) },
      });
    expect(errorsOf(map())).toEqual([]);
    expect(errorsOf(map({ accounts: "one" })).join("\n")).toContain("set accounts: many");
    expect(errorsOf(map({}, { base: "https://evil.example/api" })).join("\n")).toContain("is declared for slack.com");
    // The runtime's own host matching: a named port is the one used, and a wildcard is one label.
    const hostsOf = (hosts: string[], to: string) =>
      errorsOf(
        base({
          secrets: { apps: { ...secrets.apps, hosts } },
          connections: { demo: conn({ transport: { kind: "http", base: to, auth: { kind: "secret_map", header: "authorization", secret_map: "apps", field: "bot_token" } }, accounts: "many" }) },
        }),
      ).join("\n");
    expect(hostsOf(["slack.com:8443"], "https://slack.com:8443/api")).toBe("");
    expect(hostsOf(["slack.com:8443"], "https://slack.com:9000/api")).toContain("is declared for");
    expect(hostsOf(["*.slack.com"], "https://wss.slack.com/api")).toBe("");
    expect(hostsOf(["*.slack.com"], "https://a.b.slack.com/api")).toContain("is declared for");
    // The connection's other origins are held to the secret's hosts too, not only its base.
    const extra = base({ secrets, connections: { demo: conn({ transport: { kind: "http", base: "https://slack.com/api", auth: { kind: "secret_map", header: "authorization", secret_map: "apps", field: "bot_token" } }, hosts: ["other.example"], accounts: "many" }) } });
    expect(errorsOf(extra).join("\n")).toContain("other.example is not one of the hosts apps is declared for");
    expect(errorsOf(map({}, { kind: "mcp", url: "https://slack.com/mcp" })).join("\n")).toContain("sent by an http connection");
    const field = base({ secrets, connections: { demo: conn({ transport: { kind: "http", base: "https://slack.com/api", auth: { kind: "secret_map", header: "authorization", secret_map: "apps", field: "nope" } }, accounts: "many" }) } });
    expect(errorsOf(field).join("\n")).toContain("not a map secret of this module with a field nope");
    // Another connection may not borrow such an entry as if it were a sign-in.
    const borrow = base({
      secrets,
      connections: {
        demo: conn({ transport: { kind: "http", base: "https://slack.com/api", auth: { kind: "secret_map", header: "authorization", secret_map: "apps", field: "bot_token" } }, accounts: "many" }),
        other: conn({ transport: { kind: "http", base: "https://slack.com/api", auth: { kind: "credential", credential: "demo" } } }),
      },
    });
    expect(errorsOf(borrow).join("\n")).toContain("is not another connection of this module with an OAuth sign-in or header key");
  });

  test("third-party may not attest", () => {
    const raw = base({ connections: { demo: conn({ attests: true }) } });
    expect(errorsOf(raw, "official")).toEqual([]);
    expect(errorsOf(raw, "third-party").join("\n")).toContain("attests: true speaks as the owner (OWNER_IDENTITY_ONLY)");
  });

  test("the legacy shape is refused with protocol 2 missing", () => {
    const { protocol: _protocol, ...legacy } = base({ kernel: { reviewer: 1 } });
    const errors = errorsOf(legacy).join("\n");
    expect(errors).toContain("protocol");
    expect(errors).toContain("kernel: unknown key");
  });

  test("a refused send needs its reason", () => {
    const raw = base({ connections: { demo: conn({ tools: { read: [], write: ["telegram_forward"], destructive: [] }, sends: { telegram_forward: { refuse: "" } } }) } });
    expect(errorsOf(raw).join("\n")).toContain("telegram_forward");
    const ok = base({ connections: { demo: conn({ tools: { read: [], write: ["telegram_forward"], destructive: [] }, sends: { telegram_forward: { refuse: "forwards send someone else's words unsigned" } } }) } });
    expect(errorsOf(ok)).toEqual([]);
  });

  test("an unknown key and the loader's own are refused", () => {
    const strict = errorsOf(base({ nonsense: 1 })).join("\n");
    expect(strict).toContain("nonsense: unknown key");
    expect(errorsOf(base({ tier: "official" })).join("\n")).toContain("tier is set by the loader");
  });

  test("tier powers are read from TIER: owner identity is official-only, isolation keys are refused for third-party only, the rest is open", () => {
    const svc = (over: Record<string, unknown>) => ({ image: `ghcr.io/x/y@sha256:${"a".repeat(64)}`, port: 8080, limits: { memory: "256m", cpus: 1 }, ...over });
    // One manifest fragment per owner-identity key: a new key needs its own row here.
    const identity: Record<(typeof OWNER_IDENTITY_ONLY)[number], [string, Record<string, unknown>]> = {
      "connections.<name>.returns: trusted": ["returns: trusted", { connections: { demo: conn({ returns: "trusted" }) } }],
      "connections.<name>.channel": ["channel", { connections: { demo: conn({ channel: { send: "post" } }) } }],
      "connections.<name>.attests: true": ["attests: true", { connections: { demo: conn({ attests: true }) } }],
      "connections.<name>.tools.owner_granted": ["connections.demo.tools.owner_granted", { connections: { demo: conn({ tools: { read: ["list"], write: ["post"], destructive: [], owner_granted: ["list"] } }) } }],
      "connections.<name>.identity": ["connections.demo.identity", { connections: { demo: conn({ attests: true, identity: "list" }) } }],
      "powers: owner_words": ["powers: owner_words", { powers: ["owner_words"] }],
      "powers: answers": ["powers: answers", { powers: ["answers"] }],
      "powers: owner_questions": ["powers: owner_questions", { powers: ["owner_questions"] }],
      "powers: speech": ["powers: speech", { powers: ["speech"] }],
      "services.<name>.share": ["services.web.share", { services: { web: svc({ share: true }) } }],
      "services.<name>.env: settings.door_url": ["services.web.env.DOOR", { services: { web: svc({ env: { DOOR: "${settings.door_url}" } }) } }],
      "services.<name>.sockets": ["services.web.sockets", { services: { web: svc({ sockets: { screen: { path: "/screen", query: ["viewer"] } } }) } }],
    };
    for (const [key, over] of Object.values(identity)) {
      const raw = base(over);
      expect(errorsOf(raw, "official")).toEqual([]);
      for (const tier of ["local", "third-party"] as const) {
        const errors = errorsOf(raw, tier).join("\n");
        expect(errors).toContain(key);
        expect(errors).toContain("OWNER_IDENTITY_ONLY");
      }
    }
    // Isolation: what would run code or a request outside the sandbox. Open to local modules, refused for third-party ones.
    const isolation: [string, Record<string, unknown>][] = [
      ["adapter_env", { adapter_env: { X: "${settings.x}" }, settings: { x: { title: "X", type: "string" } } }],
      ["secret_probes", { http: { hosts: ["api.example.com"] }, secret_probes: { tok: { url: "https://api.example.com/check", form: { id: "${value}" }, refuse: { field: "error", equals: "bad", message: "no such id" } } } }],
      ["transport.kind: adapter", { connections: { demo: { transport: { kind: "adapter", service: "wa" }, tools: { read: ["list"], write: [], destructive: [] } } } }],
      ["apps.web.caps", { agents: { bot: { name: "Bot" } }, apps: [{ name: "web", description: "A web app", owner: "bot", caps: ["NET_ADMIN"] }] }],
      ["apps.web.isolation", { agents: { bot: { name: "Bot" } }, apps: [{ name: "web", description: "A web app", owner: "bot", isolation: "untrusted" }] }],
    ];
    for (const [key, over] of isolation) {
      const raw = base(over);
      expect(errorsOf(raw, "official")).toEqual([]);
      expect(errorsOf(raw, "local")).toEqual([]);
      const errors = errorsOf(raw, "third-party").join("\n");
      expect(errors).toContain(key);
      expect(errors).toContain("runs outside the sandbox");
    }
    // The formerly official-only keys parse for every tier.
    const open: [string, Record<string, unknown>][] = [
      ["review none", { connections: { demo: conn({ tools: { read: [], write: [], destructive: ["wipe"], review: { wipe: "none" } }, sends: { wipe: { none: "no outward words here" } } }) } }],
      ["review owner", { connections: { demo: conn({ tools: { read: [], write: [], destructive: ["wipe"], review: { wipe: "owner" } }, sends: { wipe: { none: "no outward words here" } } }) } }],
      ["gated", { connections: { demo: conn({ transport: { kind: "http", base: "https://api.example.com", auth: { kind: "none" } }, tools: { read: [], write: [], destructive: ["wipe"], gated: ["wipe"] }, sends: { wipe: { recheck: true, none: "no outward words here" } } }) } }],
      ["owner_actions", { connections: { demo: conn({ tools: { read: [], write: ["post"], destructive: [], owner_actions: { post: ["pinned"] } } }) } }],
      ["app", { connections: { demo: conn({ transport: { kind: "http", base: "https://api.example.com", auth: { kind: "none" } }, app: { target: "/repos/([^/]+/[^/]+)/.*", routes: [{ path: "/repos/[^/]+/[^/]+/issues", permission: "issues" }] } }) } }],
      ["egress", { connections: { demo: conn({ tools: { read: ["list"], write: ["post"], destructive: [], egress: ["list"] } }) } }],
      ["provides", { provides: ["fleet_ops"] }],
      ["publish_scope", { publish_scope: { holder_tool: "demo.list" } }],
      ["powers", { powers: ["hub", "apps_host", "local_repos"] }],
      ["app_seed", { app_seed: "starter" }],
      ["checks.images", { checks: { scan: { recipe: "recipe", argv: ["bun", "/aidenhq-judge/scan.ts"], timeout_min: 30, title: "the scan", images: true } } }],
      ["checks.cache", { checks: { scan: { recipe: "recipe", argv: ["bun", "/aidenhq-judge/scan.ts"], timeout_min: 30, title: "the scan", cache: true } } }],
      ["prompt for every agent", { prompts: [{ id: "p", text: "Be brief." }] }],
      ["prompt for another module", { prompts: [{ id: "p", text: "Be brief.", when: { fields: { module: "other" } } }] }],
      ["default grant for every agent", { default_grants: [{ id: "g", tools: ["demo.list"] }] }],
      ["closes_labelled", { closes_labelled: ["waiting-on"] }],
      ["agent_skills", { agent_skills: { engineer: ["demo.review"] } }],
      ["app owned by another module's agent", { apps: [{ name: "web", description: "A web app", owner: "engineer" }] }],
      ["outside", { connections: { demo: conn({ outside: { list: { version: 1, max: "team", credential: "owner", release: "conversation", args: {}, releases: "what it shows", result: {} } } }) } }],
      ["service owner settings and a connected-key when", { services: { web: svc({ env: { WHO: "${settings.owner_email}", NAME: "${settings.owner_name}" }, when: { connected_slack: "true" } }) } }],
    ];
    for (const [what, over] of open) for (const tier of ["official", "local", "third-party"] as const) expect([what, tier, errorsOf(base(over), tier)]).toEqual([what, tier, []]);
    expect(errorsOf(base({ connections: { demo: conn({ tools: { read: ["list"], write: ["post"], destructive: [], owner_actions: { list: ["pinned"] } } }) } })).join()).toContain("not a write or destructive tool");
    expect(errorsOf(base({ connections: { demo: conn({ tools: { read: [], write: ["post"], destructive: [], owner_actions: { post: ["pinned", "pinned"] } } }) } })).join()).toContain("repeats an action");
  });

  test("load-time refusals", () => {
    const refuse = (c: Record<string, unknown>, text: string) => expect(errorsOf(base({ connections: { demo: c } })).join("\n")).toContain(text);
    refuse(conn({ tools: { read: ["list"], write: ["list"], destructive: [] }, sends: { list: { signs: "t" } } }), "listed under read and write");
    refuse(conn({ tools: { read: [], write: ["x"], destructive: [], named: ["x"] }, sends: { x: { signs: "t" } } }), "tool x is listed under read and write");
    refuse(conn({ tools: { read: ["list"], write: [], destructive: [], review: { list: "none" } }, sends: {} }), "destructive tools only");
    refuse(conn({ tools: { read: ["delete_item"], write: [], destructive: [] }, sends: {} }), "tag it under tools.destructive");
    refuse(conn({ tools: { read: [], write: [], destructive: ["wipe"], gated: ["wipe"] }, sends: { wipe: { none: "no outward words here" } } }), "gated tool wipe must be destructive and declare sends.wipe.recheck");
    refuse(conn({ transport: { kind: "http", base: "https://api.example.com", auth: { kind: "none" } }, tools: { read: [], write: [], destructive: ["wipe"], gated: ["wipe"], review: { wipe: "owner" } }, sends: { wipe: { recheck: true, none: "no outward words here" } } }), "a gated tool takes only `none`");
    refuse(conn({ transport: { kind: "http", base: "https://api.example.com", auth: { kind: "none" } }, tools: { read: [], write: [], destructive: ["book"] }, sends: { book: { none: "a booking notice", serial: "slots" } } }), "declare recheck: true with it");
    refuse(conn({ timeout_s: 301 }), "at most 300");
    expect(errorsOf(base({ calls: { as: "x", paused_by: "nope" } })).join("\n")).toContain("nope must be one of this module's own settings, with a boolean default");
    refuse(conn({ deny: "(" }), "regular expression");
    refuse(conn({ sends: { post: { signs: "t" }, list: { none: "not a write tool at all" } } }), "not a write or destructive tool");
    for (const hosts of [["*"], ["*.com"], ["**.x.com"]]) expect(errorsOf(base({ http: { hosts } })).join("\n")).toContain("too broad");
    expect(errorsOf(base({ http: { hosts: ["*.example.com", "api.example.com"] } }))).toEqual([]);
  });

  test("a bad settings declaration refuses its module", () => {
    const refusal = (settings: Record<string, unknown>) => errorsOf(base({ connections: { demo: conn() }, settings })).join("\n");
    expect(refusal({ Mode: { title: "Mode" } })).toContain("isn't a setting key");
    expect(refusal({ api_token: { title: "Token" } })).toContain("looks like a secret");
    expect(refusal({ mode: { title: "Mode", apply: "host" } })).toContain("apply: host");
    expect(refusal({ mode: { title: "Mode", writers: ["demo.configure"] } })).toContain("names writer tool demo.configure");
    expect(refusal({ mode: { title: "Mode", writers: ["owner", "demo.post"] } })).toBe("");
  });

  test("a named tool is a read tool listed once: under named alone or in both lists, it reads the same", () => {
    const rows = (tools: Record<string, unknown>) => {
      const r = parseManifest(base({ connections: { demo: conn({ tools: { write: [], destructive: [], ...tools }, sends: {} }) } }), "official");
      if (!r.ok) throw new Error(r.errors.join("; "));
      return toolsOf(r.manifest.connections!.demo!).map(({ tool, access, named }) => ({ tool, access, named }));
    };
    const want = [{ tool: "list", access: "read" as const, named: false }, { tool: "secret_list", access: "read" as const, named: true }];
    expect(rows({ read: ["list"], named: ["secret_list"] })).toEqual(want);
    expect(rows({ read: ["list", "secret_list"], named: ["secret_list"] })).toEqual(want);
  });

  test("alternate tool names are read families, a shared name is listed once, and only alternates may share a name", () => {
    const rows = (tools: Record<string, unknown>) => {
      const r = parseManifest(base({ connections: { demo: conn({ tools: { write: [], destructive: [], ...tools }, sends: {} }) } }), "official");
      if (!r.ok) throw new Error(r.errors.join("; "));
      return toolsOf(r.manifest.connections!.demo!).map(({ tool, access, named }) => ({ tool, access, named }));
    };
    const read = { access: "read" as const, named: false };
    expect(rows({ read: ["list_issues"], alternates: { list_issues: ["ListIssues", "ListAllIssues"] } })).toEqual([
      { tool: "list_issues", ...read },
      { tool: "ListIssues", ...read },
      { tool: "ListAllIssues", ...read },
    ]);
    expect(rows({ read: ["list_issues", "list_users"], alternates: { list_issues: ["Shared"], list_users: ["Shared"] } })).toEqual([
      { tool: "list_issues", ...read },
      { tool: "list_users", ...read },
      { tool: "Shared", ...read },
    ]);
    const refuse = (tools: Record<string, unknown>, text: string) => expect(errorsOf(base({ connections: { demo: conn({ tools: { write: [], destructive: [], ...tools }, sends: {} }) } })).join("\n")).toContain(text);
    refuse({ read: [], alternates: { list: ["List"] } }, "alternate family list must be a read tool");
    refuse({ read: ["list"], alternates: { list: ["list"] } }, "alternate family list lists itself");
    refuse({ read: ["list"], alternates: { list: ["List", "List"] } }, "repeats an alternate");
    refuse({ read: ["list", "List"], alternates: { list: ["List"] } }, "listed under read and alternates.list");
    refuse({ read: ["list", "other"], alternates: { list: ["other"] } }, "tool other is listed under read and alternates.list");
    refuse({ read: ["list"], alternates: { list: ["DeleteAll"] } }, "looks destructive");
  });

  test("an agent key can't be one of the board's page names", () => {
    for (const key of ["agents", "all", "library", "costs", "flow", "decisions", "hire", "modules", "m"]) expect(errorsOf(base({ agents: { [key]: { name: "Agent" } } })).join("\n")).toContain("page names");
    expect(errorsOf(base({ agents: { "mailer": { name: "Agent" } } }))).toEqual([]);
  });
});

describe("dotted tool references", () => {
  // `<connection>.<tool>` names a tool of another connection of this module; each declaration keeps its own access rule.
  const refs = (demo: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    base({
      connections: {
        demo: conn(demo),
        bot: conn({ tools: { read: ["peek"], write: ["react"], destructive: ["wipe"] }, sends: { react: { none: "an emoji reaction, no text" }, wipe: { signs: "text" } } }),
      },
      ...extra,
    });
  const summon = (s: Record<string, unknown>) => refs({}, { sources: { demo: { connection: "demo", summon: s } } });
  const rows: [string, Record<string, unknown>, string | null][] = [
    ["by_entry bot.react", refs({ channel: { send: "post", by_entry: { e: "bot.react" } } }), null],
    ["by_entry bare", refs({ channel: { send: "post", by_entry: { e: "react" } } }), "connections.demo.channel.by_entry.e: react names no connection: write <connection>.<tool>"],
    ["by_entry leading dot", refs({ channel: { send: "post", by_entry: { e: ".react" } } }), "connections.demo.channel.by_entry.e: .react names no connection: write <connection>.<tool>"],
    ["by_entry a read", refs({ channel: { send: "post", by_entry: { e: "bot.peek" } } }), "connections.demo.channel.by_entry.e: bot.peek is not a write tool of a connection of this module"],
    ["by_entry no connection", refs({ channel: { send: "post", by_entry: { e: "ghost.react" } } }), "connections.demo.channel.by_entry.e: ghost.react is not a write tool of a connection of this module"],
    ["pair_link bare read", refs({ attests: true, pair_link: "list" }), null],
    ["pair_link bare write", refs({ attests: true, pair_link: "post" }), "connections.demo.pair_link: pair_link post must be a read tool of an attesting connection"],
    ["pair_link bot.peek", refs({ attests: true, pair_link: "bot.peek" }), null],
    ["pair_stalled a write", refs({ attests: true, pair_stalled: "bot.react" }), "connections.demo.pair_stalled: pair_stalled bot.react must be a read tool of one of this module's connections"],
    ["pair_link no connection", refs({ attests: true, pair_link: "ghost.peek" }), "connections.demo.pair_link: pair_link ghost.peek must be a read tool of one of this module's connections"],
    ["identity bot.peek", refs({ attests: true, identity: "bot.peek" }), null],
    ["audience bot.peek", summon({ audience: "bot.peek" }), null],
    ["audience bot.react", summon({ audience: "bot.react" }), "sources.demo.summon.audience: bot.react is not a read tool of a connection of this module"],
    ["identity bot.react", refs({ attests: true, identity: "bot.react" }), "connections.demo.identity: identity bot.react must be a read tool of one of this module's connections"],
    ["identity not attesting", refs({ identity: "bot.peek" }), "connections.demo.identity: identity bot.peek must be a read tool of an attesting connection"],
    // A tool name may hold dots: an exact read tool of the declaring connection is matched before any sibling.
    ["identity a dotted local read", refs({ attests: true, identity: "users.info", tools: { read: ["list", "users.info"], write: ["post"], destructive: [] } }), null],
    ["identity a dotted name no connection holds", refs({ attests: true, identity: "users.info" }), "connections.demo.identity: identity users.info must be a read tool of one of this module's connections"],
    ["audience a dotted local read", refs({ tools: { read: ["list", "users.info"], write: ["post"], destructive: [] } }, { sources: { demo: { connection: "demo", summon: { audience: "users.info" } } } }), null],
    ["react bare, unchecked", summon({ react: "nope" }), null],
    ["react bot.react", summon({ react: "bot.react" }), null],
    ["react a read", summon({ react: "bot.peek" }), "sources.demo.summon.react: bot.peek is not a write tool of a connection of this module"],
    ["react by entry", summon({ by_entry: { e: "ghost.react" } }), "sources.demo.summon.react: ghost.react is not a write tool of a connection of this module"],
    ["reply bare, own connection", summon({ reply: "post" }), null],
    ["reply a signed destructive", summon({ reply: "bot.wipe" }), null],
    ["reply unsigned", summon({ reply: "bot.react" }), "sources.demo.summon.reply: bot.react must declare sends.react.signs: text"],
    ["reply a read", summon({ reply_first: "bot.peek" }), "sources.demo.summon.reply: bot.peek is not a write tool of a connection of this module"],
    ["reply bare, missing", summon({ reply_by_entry: { e: "nope" } }), "sources.demo.summon.reply: nope is not a write tool of a connection of this module"],
  ];
  for (const [label, raw, want] of rows) test(label, () => expect(errorsOf(raw)).toEqual(want === null ? [] : [want]));
});

describe("a routine's event", () => {
  // One kind or resource may be written bare; "*" stays every resource; `history` is true or false; the rest is the selector.
  const rows: [Record<string, unknown>, Record<string, unknown> | string][] = [
    [{ connection: "c" }, { connection: "c", resource: "*" }],
    [{ connection: "c", kind: "a.done" }, { connection: "c", resource: "*", kind: ["a.done"] }],
    [{ connection: "c", resource: "velocity" }, { connection: "c", resource: ["velocity"] }],
    [{ connection: "c", resource: "*", kind: ["x", "y"], history: true }, { connection: "c", resource: "*", kind: ["x", "y"], history: true }],
    [{ connection: "c", data: { state: "open" }, bot: false }, { connection: "c", resource: "*", data: { state: "open" }, bot: false }],
    [{ connection: "c", history: "yes" }, "history"],
    [{ connection: "c", kinds: ["x"] }, "kinds: unknown key"],
    [{ kind: "x" }, "connection"],
  ];
  for (const [event, want] of rows) {
    test(JSON.stringify(event), () => {
      const r = parseManifest(base({ routines: { r: { title: "R", agent: "a", description: "Runs on an event.", event } } }), "official");
      if (typeof want === "string") expect(r.ok ? "" : r.errors.join("\n")).toContain(want);
      else expect<unknown>(r.ok ? r.manifest.routines?.r?.event : r.errors).toEqual(want);
    });
  }
});

describe("oauth scope groups", () => {
  const withScopes = (scopes: Record<string, unknown>) =>
    base({ connections: { demo: { transport: { kind: "http", base: "https://api.example.test", auth: { kind: "oauth", register: "dynamic", scopes } }, tools: { read: ["list"], write: [], destructive: [] } } } });
  test("a borrowed sign-in's send is held to the lender's optional groups", () => {
    const lender = { transport: { kind: "http", base: "https://api.example.test", auth: { kind: "oauth", register: "dynamic", scopes: { always: ["read"], optional: { post: ["chat:write"] } } } }, tools: { read: ["list"], write: [], destructive: [] } };
    const borrower = (group: string) => ({ transport: { kind: "http", base: "https://api.example.test", auth: { kind: "credential", credential: "demo" } }, tools: { read: [], write: ["post"], destructive: [] }, sends: { post: { signs: "text", requires_scope: { group, detail: "posts need the post group" } } } });
    expect(errorsOf(base({ connections: { demo: lender, mine: borrower("post") } }))).toEqual([]);
    expect(errorsOf(base({ connections: { demo: lender, mine: borrower("files") } })).join("\n")).toContain("not one of the borrowed sign-in's optional scope groups");
  });
  test("labels and the ticked-by-default groups must name an optional group", () => {
    expect(errorsOf(withScopes({ always: ["read"], optional: { write: ["post"] }, labels: { write: "Post as you" }, recommended: ["write"] }))).toEqual([]);
    expect(errorsOf(withScopes({ always: ["read"], optional: { write: ["post"] }, labels: { nope: "x" } })).join("\n")).toContain("nope is not one of the optional scope groups");
    expect(errorsOf(withScopes({ always: ["read"], optional: { write: ["post"] }, recommended: ["nope"] })).join("\n")).toContain("nope is not one of the optional scope groups");
  });

  test("pairing declarations name read tools of the module, and a pairing step's extras belong to a step that pairs", () => {
    const two = (over: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      base({ connections: { demo: conn({ attests: true, tools: { read: ["list"], write: [], destructive: [] }, sends: {}, ...over }), other: conn({ tools: { read: ["link"], write: [], destructive: [] }, sends: {} }) }, ...extra });
    expect(errorsOf(two({ pair_link: "list", pair_stalled: "other.link" }))).toEqual([]);
    expect(errorsOf(two({ pair_link: "other.nope" })).join()).toContain("pair_link other.nope must be a read tool of one of this module's connections");
    expect(errorsOf(two({ pair_stalled: "missing" })).join()).toContain("pair_stalled missing must be a read tool of an attesting connection");
    expect(errorsOf(base({ connections: { demo: conn({ tools: { read: ["list"], write: [], destructive: [] }, sends: {}, pair_stalled: "list" }) } })).join()).toContain("must be a read tool of an attesting connection");
    const flow = (step: Record<string, unknown>) => ({ setup_flows: [{ id: "f", label: "F", steps: [{ id: "pair", kind: "wait", ...step }] }] });
    expect(errorsOf(two({}, flow({ pairs: "demo", pending_on: "other", check: ["Check the thing"] })))).toEqual([]);
    expect(errorsOf(two({}, flow({ pairs: "demo", pending_on: "nope" }))).join()).toContain("nope must be one of this module's connections");
    expect(errorsOf(two({}, flow({ check: ["Check the thing"] }))).join()).toContain("pending_on and check belong to a step that pairs");
  });

  test("a setup step takes only its kind's keys", () => {
    const step = (st: Record<string, unknown>) => base({ settings: { app_id: { title: "App", default: "" } }, setup_flows: [{ id: "f", label: "F", steps: [{ id: "token", kind: "paste", secret: "demo_token" }, { id: "s", ...st }] }] });
    for (const ok of [
      { kind: "paste", secret: "demo_token", if_unsaved: true },
      { kind: "choose", values: ["own", "org"], op: "setup:f.way" },
      { kind: "action", op: "setup:f.make", ask: ["name"], args: { a: 1 }, remember: { app_id: "app_id" }, forget: ["demo_token"] },
      { kind: "wait", link: { label: "Phone", href: "#/settings/phone" }, confirm: "I did it" },
      { kind: "redirect", op: "setup:f.go", finish: "setup:f.back", ask: ["name"], remember: { app_id: "app_id" } },
    ])
      expect(errorsOf(step(ok))).toEqual([]);
    for (const wrong of [{ kind: "paste", op: "setup:f.x" }, { kind: "wait", secret: "demo_token" }, { kind: "choose", forget: ["demo_token"] }, { kind: "redirect", op: "setup:f.go" }, { kind: "action", finish: "setup:f.back" }, { kind: "paste", if_unsaved: true }]) expect(errorsOf(step(wrong)).length).toBeGreaterThan(0);
    expect(errorsOf(step({ kind: "action", op: "setup:f.make", remember: { app_id: "nope" } })).join()).toContain("remember saves into one of this module's settings: nope");
    expect(errorsOf(step({ kind: "action", op: "setup:f.make", forget: ["other"] })).join()).toContain("forget other has no paste step");
    expect(errorsOf(step({ kind: "wait", pairs: "demo", confirm: "Done" })).join()).toContain("link and confirm belong to a wait step that does not pair");
  });

  test("calls holds as, paused_by, migrate_from and the tools per connection, nothing else", () => {
    expect(errorsOf(base({ settings: { off: { title: "Off", default: false } }, calls: { as: "bot", paused_by: "off", migrate_from: "old-bot", tools: { demo: ["list"] } } }))).toEqual([]);
    expect(errorsOf(base({ calls: { migrate_from: "old-bot" } })).join()).toContain("set calls.as to a different agent key");
    expect(errorsOf(base({ calls: { as: "bot", demo: ["list"] } })).length).toBeGreaterThan(0);
  });

  test("report: chat is for a routine on a schedule, not one an event wakes", () => {
    const r = { title: "R", agent: "assistant", description: "Reads.", report: "chat" };
    expect(errorsOf(base({ routines: { r: { ...r, schedules: [{ schedule: "0 8 * * 1-5" }] } } }))).toEqual([]);
    expect(errorsOf(base({ routines: { r: { ...r, event: { connection: "demo" } } } })).join()).toContain("report: chat is for a routine that runs on a schedule");
  });

  test("a recipe is its recipe block: one routine on an existing agent, held to the tools it uses", () => {
    const routine = { title: "R", agent: "assistant", description: "Reads.", schedules: [{ schedule: "0 8 * * 1-5" }] };
    const recipe = (over: Record<string, unknown> = {}) => base({ connections: undefined, routines: { r: routine }, recipe: { needs: ["demo"], uses: { core: ["notify"] }, web_search: true, group: "g", sample: "Two things.", ...over } });
    expect(errorsOf(recipe())).toEqual([]);
    expect(errorsOf(recipe({ uses: {} })).join()).toContain("a recipe lists the tools its run calls under uses");
    expect(errorsOf(recipe({ kind: "recipe" })).length).toBeGreaterThan(0);
    expect(errorsOf({ ...recipe(), connections: { demo: conn() } }).join()).toContain("a recipe has no connections of its own");
    expect(errorsOf({ ...recipe(), routines: { r: { ...routine, uses: { core: ["notify"] } } } }).join()).toContain("its routine names none of its own");
    // The old top-level keys are gone with `kind: recipe`.
    for (const k of ["kind", "needs", "uses", "web_search", "group", "sample"]) expect(errorsOf(base({ [k]: k === "kind" ? "recipe" : ["x"] })).length).toBeGreaterThan(0);
  });
});

describe("the public module contract", () => {
  test("the module API is the SDK's own SemVer, and the published JSON Schema is generated from the manifest", () => {
    expect(MODULE_API).toBe(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
    expect(readFileSync(SCHEMA_FILE, "utf8")).toBe(manifestSchema());
    // Only JSON Schema's own formats: a strict validator refuses an unknown one.
    expect([...manifestSchema().matchAll(/"format": "([^"]+)"/g)].map((m) => m[1]).filter((f) => f !== "uri")).toEqual([]);
  });
  test("a manifest names its own version and the module API range it works with", () => {
    const { version: _v, core: _c, ...bare } = base();
    expect(errorsOf(bare).join()).toContain("version");
    expect(errorsOf(bare).join()).toContain("set version: the module's own SemVer");
    for (const version of ["1.0", "1.2.3-alpha..1", "01.0.0"]) expect(errorsOf(base({ version })).join()).toContain("SemVer");
    for (const version of ["1.2.3+build.7", "2.0.0-rc.1"]) expect(errorsOf(base({ version }))).toEqual([]);
    for (const core of ["1.0.0", ">=1.0.0", "^1.0", "~1.0.0"]) expect(errorsOf(base({ core })).join()).toContain("caret range");
    // A module made for another major is told so, before the strict parse can call its newer keys unknown.
    const later = errorsOf(base({ core: "^4.0.0", a_key_from_api_4: true }));
    expect(later).toEqual([`core: this module works with module API ^4.0.0, and this AidenHQ provides ${MODULE_API}: update AidenHQ, or use a version of the module made for module API ${MODULE_API}`]);
    // A module made for an older major is told what changed, since there is no shim.
    // A module API 2 `calls` that named a connection `tools` (a list) is translated too.
    const named = parseManifest(base({ core: "^2.4.0", calls: { as: "a", tools: ["t"] } }), "official");
    expect(named.ok && named.manifest.calls).toEqual({ as: "a", tools: { tools: ["t"] } });
    // The previous major loads through its translation for one window; an older one is told what changed.
    expect(errorsOf(base({ core: "^2.4.0", routines: { r: { title: "R", agent: "a", description: "d", wake: "live" } } }))).toEqual([]);
    const older = errorsOf(base({ core: "^1.2.0" })).join();
    expect(older).toContain(`core: this module works with module API ^1.2.0, and this AidenHQ provides ${MODULE_API} (module API 3 changed: manifests changed shape (run \`bun core/scripts/codemod-api3.ts <module dir>\``);
    expect(older).toContain("set `core: ^3.0.0` in its manifest.yaml");
    expect(errorsOf(base({ core: `^${MODULE_API} || ^4.0.0` }))).toEqual([]);
  });
  test("a caret range covers its major from its minimum version", () => {
    expect(coreCovers("^1.0.0", "1.4.2")).toBe(true);
    expect(coreCovers("^1.4.2", "1.4.2")).toBe(true);
    expect(coreCovers("^1.4.3", "1.4.2")).toBe(false);
    expect(coreCovers("^1.5.0", "1.4.9")).toBe(false);
    expect(coreCovers("^1.0.0", "2.0.0")).toBe(false);
    expect(coreCovers("^1.9.0 || ^2.0.0", "2.1.0")).toBe(true);
  });
  test("a module name holds no _, so its mod_<name> schema names one module", () => {
    expect(errorsOf(base({ name: "my_mod" })).join()).toContain("a module name is lowercase letters, digits and -");
    expect(errorsOf(base({ name: "my-mod" }))).toEqual([]);
  });
  test("subscribes and journeys are strict, and the placeholder keys are gone", () => {
    expect(errorsOf(base({ subscribes: { demo: { handler: "on_demo", filter: { kind: ["demo.tick"] } } } }))).toEqual([]);
    expect(errorsOf(base({ subscribes: { demo: { handler: "on_demo", filter: { kinds: ["demo.tick"] } } } })).join()).toContain("kinds");
    expect(errorsOf(base({ subscribes: { demo: { handler: "on", filter: {} }, other: { handler: "on", filter: {} } } })).join()).toContain("one handler per connection");
    expect(errorsOf(base({ journeys: { pr: { label: "PR", start: "pr.opened", end: "pr.closed" } } }))).toEqual([]);
    expect(errorsOf(base({ journeys: { pr: { label: "PR", start: "pr.opened", end: "pr.closed", stages: [] } } })).join()).toContain("stages");
    for (const k of ["teammate", "summon", "codehost", "isolation"]) expect(errorsOf(base({ [k]: {} })).length).toBeGreaterThan(0);
    expect(errorsOf(base({ agents: { helper: { name: "Helper", teammate: { job: "Helps", controls: ["x"] } } } })).join()).toContain("controls");
  });
});

describe("request-policy contracts (module API 3.6)", () => {
  const offer = (over: Record<string, unknown> = {}) => ({ version: 1, to: "team", brief: "offers/x.md", ...over });
  const capability = (over: Record<string, unknown> = {}) => ({ version: 1, max: "team", credential: "owner", release: "conversation", args: { type: "object" }, releases: "A confirmation.", result: { type: "object" }, ...over });
  const withOutside = (outside: Record<string, unknown>, over: Record<string, unknown> = {}) => base({ connections: { demo: conn({ outside, ...over }) } });

  test("an offer cell wider than its to is refused", () => {
    const agent = (o: Record<string, unknown>) => base({ agents: { aria: { name: "Aria", offers: { scheduling: o } } } });
    expect(errorsOf(agent(offer({ uses: { "demo.list": "team", "demo.post": "off" } })))).toEqual([]);
    expect(errorsOf(agent(offer({ to: "anyone", uses: { "demo.list": "anyone" } })))).toEqual([]);
    expect(errorsOf(agent(offer({ uses: { "demo.list": "anyone" } }))).join()).toContain("wider than the offer's to: team");
    const parsed = parseManifest(agent(offer()), "official");
    expect(parsed.ok && parsed.manifest.agents?.aria?.offers?.scheduling).toEqual({ version: 1, when: "addressed", to: "team", brief: "offers/x.md", gate: "none", context: "conversation", uses: {} });
    // One agent represents the owner per manifest.
    const two = base({ agents: { a: { name: "A", offers: { s: offer({ when: "owner_addressed" }) } }, b: { name: "B", offers: { s: offer({ when: "owner_addressed" }) } } } });
    expect(errorsOf(two).join()).toContain("one representative of the owner");
  });
  test("outside loads for every tier", () => {
    const m = withOutside({ list: capability() });
    for (const tier of ["official", "local", "third-party"] as const) expect(errorsOf(m, tier)).toEqual([]);
    expect(errorsOf(withOutside({ lsit: capability() })).join()).toContain("outside.lsit must name a tool of this connection");
  });
  test("a consequential capability must be a write or destructive tool with transitions", () => {
    expect(errorsOf(withOutside({ post: capability({ consequential: true, transitions: ["book"] }) }))).toEqual([]);
    expect(errorsOf(withOutside({ list: capability({ consequential: true, transitions: ["book"] }) })).join()).toContain("must name a write or destructive tool");
    expect(errorsOf(withOutside({ post: capability({ consequential: true }) })).join()).toContain("name the connector transitions");
    expect(errorsOf(withOutside({ post: capability({ version: 0 }) })).length).toBeGreaterThan(0);
  });
  test("visibility workspace is kept for every tier", () => {
    const m = base({ connections: { demo: conn({ sends: { post: { signs: "text", visibility: "workspace" } } }) } });
    for (const tier of ["official", "local", "third-party"] as const) {
      const r = parseManifest(m, tier);
      expect(r.ok ? r.manifest.connections?.demo?.sends.post?.visibility : r.errors).toBe("workspace");
    }
  });
  test("identity is owner identity; tools.egress is open", () => {
    const m = base({ connections: { demo: conn({ attests: true, identity: "list", tools: { read: ["list"], write: ["post"], destructive: [], egress: ["list"] } }) } });
    expect(errorsOf(m, "official")).toEqual([]);
    for (const tier of ["local", "third-party"] as const) {
      expect(errorsOf(m, tier).join()).toContain("connections.demo.identity speaks as the owner");
      expect(errorsOf(m, tier).join()).not.toContain("egress");
    }
    expect(OWNER_IDENTITY_ONLY).toContain("connections.<name>.identity");
    expect(errorsOf(base({ connections: { demo: conn({ attests: true, identity: "post" }) } })).join()).toContain("identity post must be a read tool of an attesting connection");
    expect(errorsOf(base({ connections: { demo: conn({ identity: "list" }) } })).join()).toContain("identity list must be a read tool of an attesting connection");
  });
  test("an owner-granted tool is one of its connection's, sends nothing, and is in one grant list only; owner_only is open to every tier", () => {
    const tools = (over: Record<string, unknown>) => ({ read: ["list"], write: ["post"], destructive: [], ...over });
    const m = (t: Record<string, unknown>, over: Record<string, unknown> = {}) => base({ connections: { demo: conn({ tools: tools(t), ...over }) } });
    const silent = { sends: { post: { none: "clicks in the owner's browser" } } };
    expect(errorsOf(m({ owner_granted: ["list", "post"] }, silent))).toEqual([]);
    expect(errorsOf(m({ owner_granted: ["post"] })).join()).toContain("only a tool that sends nothing");
    expect(errorsOf(m({ owner_granted: ["nope"] })).join()).toContain("owner_granted tool nope must be a tool of this connection");
    expect(errorsOf(m({ owner_granted: ["list"], owner_only: ["list"] })).join()).toContain("keep it in one list");
    expect(errorsOf(m({ owner_granted: ["list"] }, { outside: { list: capability() } })).join()).toContain("never offered to an outside asker");
    for (const tier of ["official", "local", "third-party"] as const) {
      const r = parseManifest(m({ owner_only: ["post"] }), tier);
      if (!r.ok) throw new Error(r.errors.join());
      expect(Object.values(r.manifest.connections ?? {}).flatMap(toolsOf).map((t) => [t.tool, t.grants])).toEqual([["list", "any"], ["post", "none"]]);
    }
  });
  test("a manifest without the new keys parses as before", () => {
    const r = parseManifest(base(), "third-party");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.manifest.agents).toBeUndefined();
    expect(r.manifest.connections?.demo?.outside).toBeUndefined();
    expect(r.manifest.connections?.demo?.identity).toBeUndefined();
    expect(r.manifest.connections?.demo?.tools.egress).toBeUndefined();
    expect(r.manifest.connections?.demo?.sends.post).toEqual({ signs: "text" });
  });
  test("MODULE_API is 3.35.0 and a ^3.0.0 module loads", () => {
    expect(MODULE_API).toBe("3.35.0");
    expect(errorsOf(base({ core: "^3.0.0" }))).toEqual([]);
    expect(errorsOf(base({ core: "^3.7.0" }))).toEqual([]);
    expect(errorsOf(base({ core: "^3.9.0" }))).toEqual([]);
    expect(errorsOf(base({ core: "^3.13.0" }))).toEqual([]);
    expect(errorsOf(base({ core: "^3.14.0" }))).toEqual([]);
    expect(errorsOf(base({ core: "^3.15.0" }))).toEqual([]);
    expect(errorsOf(base({ core: "^3.16.0" }))).toEqual([]);
    expect(errorsOf(base({ core: "^3.17.0" }))).toEqual([]);
    expect(errorsOf(base({ core: "^3.18.0" }))).toEqual([]);
    expect(errorsOf(base({ core: "^3.19.0" }))).toEqual([]);
    expect(errorsOf(base({ core: "^3.20.0" }))).toEqual([]);
    expect(errorsOf(base({ core: "^3.21.0" }))).toEqual([]);
    expect(errorsOf(base({ core: "^3.22.0" }))).toEqual([]);
    expect(errorsOf(base({ core: "^3.23.0" }))).toEqual([]);
    expect(errorsOf(base({ core: "^3.24.0" }))).toEqual([]);
    expect(errorsOf(base({ core: "^3.25.0" }))).toEqual([]);
    expect(errorsOf(base({ core: "^3.26.0" }))).toEqual([]);
    expect(errorsOf(base({ core: "^3.27.0" }))).toEqual([]);
    expect(errorsOf(base({ core: "^3.28.0" }))).toEqual([]);
    expect(errorsOf(base({ core: "^3.29.0" }))).toEqual([]);
    expect(errorsOf(base({ core: "^3.30.0" }))).toEqual([]);
    expect(errorsOf(base({ core: "^3.31.0" }))).toEqual([]);
    expect(errorsOf(base({ core: "^3.32.0" }))).toEqual([]);
    expect(errorsOf(base({ core: "^3.33.0" }))).toEqual([]);
    expect(errorsOf(base({ core: "^3.34.0" }))).toEqual([]);
    expect(errorsOf(base({ core: "^3.35.0" }))).toEqual([]);
    expect(errorsOf(base({ core: "^3.36.0" })).join()).toContain("core:");
    expect(errorsOf(base({ sources: { demo: { connection: "demo", summon: { vocative: false } } } }))).toEqual([]);
  });
});
