// Shared access at compile: the gate's config and cloudflared's ingress from `edge` + the instance apps' share, and the
// apply-time refusal of any ingress that doesn't target the gate.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { compile } from "../modules.ts";
import { splitApp } from "../compiler/apps-move.ts";
import { adminProof, checkCompiled, checkIngress, edgeConfig, hasFrontDoor, AUTH_PORT, GATE_PORT, GATE_SOCKET_URL, GATE_URL, TEST_LISTENER_ADDRESS, TEST_LISTENER_PORT } from "../edge.ts";

const mods = join(dirname(fileURLToPath(import.meta.url)), "fixtures/mods");
const TUNNEL = "6ff42ae2-765d-4adf-8112-31c55c1551ef";
const edge = { team_domain: "acme.cloudflareaccess.com", tunnel_id: TUNNEL, my_apps: { host: "apps.acme.com", aud: "aud-apps-0001" } };
const roadmap = { name: "roadmap", repo: "acme/roadmap", owner: "a", description: "d", port: 4100, share: { host: "roadmap.acme.com", aud: "aud-roadmap-0001", default_role: "member" } };

/** An instance whose apps each live in a local module of their name, with share and panel as the owner's instance.yaml settings. */
function inst(settings, apps) {
  const dir = mkdtempSync(join(tmpdir(), "inst-"));
  const owned = {};
  for (const a of apps) {
    const { app, settings: s } = splitApp(a);
    mkdirSync(join(dir, "modules", a.name), { recursive: true });
    writeFileSync(join(dir, "modules", a.name, "module.yaml"), YAML.stringify({ name: a.name, description: "d", apps: [app] }));
    if (s) owned[a.name] = s;
  }
  writeFileSync(join(dir, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules: ["core"], settings: { timezone: "Europe/London", owner_name: "Sam", owner_email: "Owner@Acme.com", ...settings }, ...(Object.keys(owned).length ? { apps: owned } : {}) }));
  mkdirSync(join(dir, "agents"));
  return dir;
}

test("edge on: every share.host goes to the gate with its own aud, then a 404; the gate and cloudflared run", () => {
  const out = compile(mods, inst({ edge }, [roadmap, { name: "notes", repo: "acme/notes", owner: "a", description: "d", port: 4200 }]));
  assert.deepEqual(out.edge.gate.hosts, { "roadmap.acme.com": { app: "roadmap", port: 4100, aud: "aud-roadmap-0001", default_role: "member" } });
  assert.equal(out.edge.gate.identity_key_file, "/secrets/identity_key");
  assert.equal(out.edge.gate.issuer, "https://acme.cloudflareaccess.com");
  assert.equal(out.edge.gate.owner_email, "owner@acme.com");
  assert.deepEqual(out.edge.cloudflared.ingress, [
    { hostname: "roadmap.acme.com", service: GATE_SOCKET_URL, originRequest: { access: { required: true, teamName: "acme", audTag: ["aud-roadmap-0001"] } } },
    { hostname: "apps.acme.com", service: GATE_SOCKET_URL, originRequest: { access: { required: true, teamName: "acme", audTag: ["aud-apps-0001"] } } },
    { service: "http_status:404" },
  ]);
  assert.equal(out.edge.cloudflared.tunnel, TUNNEL);
  checkIngress(out.edge.cloudflared);
  assert.equal(out.compose.services.gate.network_mode, "host");
  assert.ok(out.compose.services.gate.volumes.includes("${AIDENHQ_SECRETS_DIR}/identity/gate.pem:/secrets/identity_key:ro"));
  assert.ok(!out.compose.services.gate.volumes.some((v) => v.includes("/apps/") || v.includes("apps.pem"))); // no app secrets, no agent key
  assert.deepEqual(out.compose.services.cloudflared.secrets, ["cloudflared_credentials"]);
  // cloudflared reads its config once: a changed ingress must change the service so compose recreates it
  const hash = (o) => o.compose.services.cloudflared.labels["aidenhq.ingress-sha256"];
  const wider = compile(mods, inst({ edge }, [{ ...roadmap, share: { ...roadmap.share, host: "plan.acme.com" } }]));
  assert.notEqual(hash(out), hash(wider));
  assert.equal(hash(out), hash(compile(mods, inst({ edge }, [roadmap]))));
});

test("share and panel are the owner's: a module setting one is refused, naming instance.yaml; settings for no app are refused", () => {
  const dir = inst({ edge }, []);
  mkdirSync(join(dir, "modules", "roadmap"), { recursive: true });
  writeFileSync(join(dir, "modules", "roadmap", "module.yaml"), YAML.stringify({ name: "roadmap", description: "d", apps: [roadmap] }));
  assert.throws(() => compile(mods, dir), /app roadmap: share is the owner's setting: set it in instance\.yaml apps\.roadmap\.share/);
  assert.throws(() => compile(mods, inst({ edge }, [{ name: "notes", repo: "acme/notes", owner: "a", description: "d", port: 4200, share: { host: "notes.acme.com", aud: "aud-notes-0001", viewers: [] } }])), /instance\.yaml apps\.notes\.share: viewers is not a share setting/);
  const ghost = inst({ edge }, []);
  writeFileSync(join(ghost, "instance.yaml"), YAML.stringify({ ...YAML.parse(readFileSync(join(ghost, "instance.yaml"), "utf8")), apps: { ghost: { panel: "Ghost" } } }));
  assert.throws(() => compile(mods, ghost), /instance\.yaml apps\.ghost: no module has an app ghost/);
  // What an app declares is checked as apps-mcp reads it: a bare key (null) would stop every app there.
  for (const bad of [{ sources: null }, { actions: [{ name: "Nudge!", does: "x" }] }, { calls: { github: [] } }, { api: { reads: ["/api/stats"] } }, { repo: "https://github.com/acme/notes" }]) assert.throws(() => compile(mods, inst({}, [{ name: "notes", repo: "acme/notes", owner: "a", description: "d", ...bad }])), /module notes: app notes: (sources|actions|calls|api needs callers|own_repo is)/);
  // What it reaches is literal outside the product: a setting can't change it unseen by the card.
  assert.throws(() => compile(mods, inst({}, [{ name: "notes", repo: "acme/notes", owner: "a", description: "d", sources: ["${settings.timezone}"] }])), /module notes: what it hands out is literal/);
});

test("apply refuses ingress whose target isn't the gate", () => {
  const ok = { tunnel: TUNNEL, "credentials-file": "/run/secrets/cloudflared_credentials", ingress: [{ hostname: "roadmap.acme.com", service: GATE_SOCKET_URL, originRequest: { access: { required: true } } }, { service: "http_status:404" }] };
  checkIngress(ok);
  const board = structuredClone(ok);
  board.ingress[0].service = "http://127.0.0.1:3120";
  assert.throws(() => checkIngress(board), /only unix:\/run\/gate\/gate\.sock, the gate/);
  // The gate's loopback port isn't cloudflared's way in: there CF-Connecting-IP could come from anyone on the host.
  board.ingress[0].service = GATE_URL;
  assert.throws(() => checkIngress(board), /the gate/);
  assert.throws(() => checkIngress({ ...ok, ingress: ok.ingress.slice(0, 1) }), /404 catch-all/);
  assert.throws(() => checkIngress({ ...ok, ingress: [{ service: "http://127.0.0.1:3100" }] }), /404 catch-all/);
  assert.throws(() => checkIngress({ ...ok, "warp-routing": { enabled: true } }), /unexpected key warp-routing/);
});

// Setup's admin proof through the tunnel. /healthz answers before the Host allowlist, so a kernel holding the previous
// exposure's admin host passed it; /auth/sign-in is a page the allowlist gates (auth none), and its CSP form-action names
// the board origin the kernel was compiled with. Cloudflare answers every name with a certificate even with the tunnel down,
// so the answer itself must be this instance's.
const proofOf = (status: number, body: string, csp = "") => {
  const calls: string[] = [];
  const ok = adminProof("board.example.com", "signin.example.com", async (url) => {
    calls.push(url);
    return new Response(body, { status, headers: csp ? { "content-security-policy": csp } : {} });
  });
  return { ok, calls };
};
const cspFor = (board: string) => `default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'self'; form-action 'self' https://${board}; base-uri 'none'; frame-ancestors 'none'`;

test("the tunnel's admin proof is the sign-in page: a 421 Refused fails, as does a page naming another board origin", async () => {
  const refused = proofOf(421, '<!doctype html><html><head><title>Refused · AidenHQ</title></head><body><h1>That didn\'t work</h1><p>unknown host</p></body></html>');
  assert.equal(await refused.ok(), false);
  assert.deepEqual(refused.calls, ["https://signin.example.com/auth/sign-in"]);
  // A 200 for the host but a kernel still holding the previous board origin: the CSP names it, not this run's board.
  assert.equal(await proofOf(200, "<title>Sign in · AidenHQ</title>", cspFor("old.example.com")).ok(), false);
  // The same origin in a multi-source form-action list passes, as does one with the script source beside it.
  assert.equal(await proofOf(200, "<title>Sign in · AidenHQ</title>", cspFor("board.example.com")).ok(), true);
  // A 200 whose body is the Refused page is refused even without a 421 (a proxy can rewrite the status).
  assert.equal(await proofOf(200, "<title>Refused · AidenHQ</title>", cspFor("board.example.com")).ok(), false);
  // login: oidc has no password page: the kernel redirects /auth/sign-in to its provider start, which the allowlist let through.
  const redirect = (to: string) => adminProof("board.example.com", "signin.example.com", async () => new Response(null, { status: 303, headers: { location: to } }));
  assert.equal(await redirect("/auth/oidc/start?next=%2F")(), true);
  assert.equal(await redirect("https://acme.cloudflareaccess.com/authorize?x=1")(), false);
  // A 303 to another path is not proof: only the kernel's own provider start counts.
  assert.equal(await redirect("/auth/totp")(), false);
  // A redirect rule on the sign-in host can answer for it: only this sign-in origin's own provider start is proof.
  assert.equal(await redirect("https://old.example.com/auth/oidc/start?next=%2F")(), false);
});

test("the test user compiles into the gate's test block, with its own listener; absent writes neither", () => {
  const off = compile(mods, inst({ edge }, [roadmap]));
  assert.equal(off.edge.gate.test_user, undefined);
  assert.equal(off.edge.gate.test_listener, undefined);

  const on = compile(mods, inst({ edge: { ...edge, test_user: { email: "Canary@AidenHQ.Test", apps: ["roadmap"] } } }, [roadmap]));
  assert.deepEqual(on.edge.gate.test_user, { email: "canary@aidenhq.test", apps: ["roadmap"] });
  assert.deepEqual(on.edge.gate.test_listener, { address: TEST_LISTENER_ADDRESS, port: TEST_LISTENER_PORT });
  // The listener's own port is reserved, and never one of the gate's or the sign-in listener's.
  assert.notEqual(TEST_LISTENER_PORT, GATE_PORT);
  assert.notEqual(TEST_LISTENER_PORT, AUTH_PORT);
});

test("a test user that isn't a real, separate, once-named shared app is refused", () => {
  const bad = (test_user) => assert.throws(() => compile(mods, inst({ edge: { ...edge, test_user } }, [roadmap, { name: "notes", repo: "acme/notes", owner: "a", description: "d", port: 4200 }])));
  bad({ email: "owner@acme.com", apps: ["roadmap"] }); // the owner's own address
  bad({ email: "canary@aidenhq.test", apps: [] }); // no app
  bad({ email: "canary@aidenhq.test", apps: ["notes"] }); // not shared: no share.host
  bad({ email: "canary@aidenhq.test", apps: ["ghost"] }); // no such app
  bad({ email: "canary@aidenhq.test", apps: ["roadmap", "roadmap"] }); // named twice
  bad({ email: "not an email", apps: ["roadmap"] });
  bad({ email: "canary@aidenhq.test", apps: ["roadmap"], extra: true });
});

test("cloudflare exposure: the board and sign-in hostnames are two ingress exceptions ahead of the gate's rules", () => {
  const cf = { exposure: "cloudflare", board_hostname: "board.acme.com", admin_hostname: "signin.acme.com" };
  const out = compile(mods, inst({ edge, ...cf }, [roadmap]));
  assert.deepEqual(out.edge.cloudflared.ingress.slice(0, 3), [
    { hostname: "board.acme.com", service: "http://127.0.0.1:3121", originRequest: { httpHostHeader: "board.acme.com" } },
    { hostname: "signin.acme.com", service: "http://127.0.0.1:3120", originRequest: { httpHostHeader: "signin.acme.com" } },
    { hostname: "roadmap.acme.com", service: GATE_SOCKET_URL, originRequest: { access: { required: true, teamName: "acme", audTag: ["aud-roadmap-0001"] } } },
  ]);
  checkIngress(out.edge.cloudflared, { exposure: "cloudflare" });
  // apply's check: the portal rules only in cloudflare mode, and both together
  assert.throws(() => checkIngress(out.edge.cloudflared), /only in cloudflare mode/);
  assert.throws(() => checkIngress({ ...out.edge.cloudflared, ingress: out.edge.cloudflared.ingress.filter((r) => r.hostname !== "signin.acme.com") }, { exposure: "cloudflare" }), /together/);
  const bad = structuredClone(out.edge.cloudflared);
  bad.ingress[0].service = "http://127.0.0.1:3100";
  assert.throws(() => checkIngress(bad, { exposure: "cloudflare" }), /the gate/);
  // collisions with an app, My apps or (previews) a host under a shared one are refused; one hostname alone is too
  assert.throws(() => compile(mods, inst({ edge, ...cf, board_hostname: "roadmap.acme.com" }, [roadmap])), /collides with the shared host/);
  assert.throws(() => compile(mods, inst({ edge, ...cf, admin_hostname: "apps.acme.com" }, [roadmap])), /collides/);
  assert.throws(() => compile(mods, inst({ edge: { ...edge, previews: true }, ...cf, admin_hostname: "pr-1.roadmap.acme.com" }, [roadmap])), /collides/);
  assert.throws(() => compile(mods, inst({ edge, exposure: "cloudflare", board_hostname: "board.acme.com" }, [roadmap])), /set together/);
  assert.throws(() => compile(mods, inst({ edge, ...cf, exposure: "public" }, [roadmap])), /exposure cloudflare/);
});

test("without board_hostname and admin_hostname the ingress is unchanged", () => {
  const plain = compile(mods, inst({ edge }, [roadmap]));
  const cf = compile(mods, inst({ edge, exposure: "cloudflare" }, [roadmap]));
  assert.deepEqual(cf.edge.cloudflared, plain.edge.cloudflared);
});

test("setup's cloudflare domain: board, sign-in, My apps and the module door exact, every other name to the gate, then 404", () => {
  const cf = { exposure: "cloudflare", domain: "acme.com", board_hostname: "board.acme.com", admin_hostname: "signin.acme.com", app_login: "password", owner_email: "owner@acme.com", edge: { tunnel_id: TUNNEL, my_apps: { host: "apps.acme.com" } } };
  const primer = { name: "primer", service: "primer", port: 3141, share: {} };
  const out = edgeConfig(cf, [primer])!;
  assert.deepEqual(out.cloudflared!.ingress.slice(2), [
    { hostname: "apps.acme.com", service: GATE_SOCKET_URL },
    { hostname: "door.acme.com", service: GATE_SOCKET_URL },
    { hostname: "*.acme.com", service: GATE_SOCKET_URL },
    { service: "http_status:404" },
  ]);
  assert.deepEqual(out.gate.hosts, { "door.acme.com": { app: "primer", port: 3141, door: true, origin: "https://door.acme.com" } });
  assert.deepEqual(out.gate.doors, { base: "acme.com", file: "/previews/doors.json", reserved: ["apps", "board", "door", "signin"] });
  assert.equal(out.gate.signin, "https://signin.acme.com");
  assert.equal(out.urls.primer, "https://door.acme.com");
  assert.ok(!hasFrontDoor(out.gate)); // no 8447 anywhere
  assert.ok(out.compose.services.gate.volumes.includes("${AIDENHQ_DATA_DIR:-./data}/previews:/previews:ro")); // the doors file
  const opts = { login: "password", exposure: "cloudflare", domain: "acme.com" };
  checkCompiled(out.cloudflared, out.gate, "cloudflare"); // compile's and apply's own check
  assert.deepEqual(edgeConfig(cf, [])!.gate.doors.reserved, ["apps", "board", "door", "signin"]); // door is setup's name, module or not
  // Exactly this shape: the domain's wildcard last, without Access, password, cloudflare; any other wildcard covers an exact host.
  const ing = out.cloudflared!.ingress;
  const swap = [...ing.slice(0, 2), ing[4], ing[2], ing[3], ing[5]];
  assert.throws(() => checkIngress({ ...out.cloudflared, ingress: swap }, opts), /last rule/);
  assert.throws(() => checkIngress(out.cloudflared, { ...opts, login: "access" }), /Access|last rule/);
  assert.throws(() => checkIngress(out.cloudflared, { ...opts, domain: "" }), /covers an exact gate host/);
  assert.throws(() => checkIngress({ ...out.cloudflared, ingress: [...ing.slice(0, 4), { hostname: "*.com", service: GATE_SOCKET_URL }, ing[5]] }, opts), /hostname \*\.com/);
  assert.throws(() => edgeConfig({ ...cf, app_login: "access", edge: { ...cf.edge, team_domain: "acme.cloudflareaccess.com", my_apps: { host: "apps.acme.com", aud: "a" } } }, [primer]), /app_login password/);
  assert.throws(() => edgeConfig({ ...cf, exposure: "public" }, [primer]), /exposure cloudflare/);
  // The fallback to local keeps the tunnel's My apps and the module door (the gate's own port), with no domain routes.
  const local = edgeConfig({ ...cf, exposure: "local", domain: undefined, board_hostname: undefined, admin_hostname: undefined }, [primer])!;
  assert.deepEqual(local.cloudflared!.ingress, [{ hostname: "apps.acme.com", service: GATE_SOCKET_URL }, { service: "http_status:404" }]);
  assert.deepEqual(local.gate.hosts, { localhost: { app: "primer", port: 3141, door: true, origin: `http://localhost:${GATE_PORT}`, frame: ["http://localhost:3121"] } });
  assert.equal(local.gate.doors, undefined); // local app doors' http origin would be every shared host's too
});
