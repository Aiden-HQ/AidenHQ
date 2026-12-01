// scripts/front-door.ts: the public front door's Caddyfile and service (exposure public; docs/design/access.md).
import assert from "node:assert/strict";
import { test } from "node:test";

import { DOOR_PORT, edgeConfig, hasFrontDoor } from "../edge.ts";
import { caddyfile } from "../front-door.ts";

const site = (file, addr) => file.slice(file.indexOf(`${addr} {`)).split("\n}\n")[0];

test("front door: the board on 443, the admin listener on 8446 with the edge secret, an IP certificate on 443 only", () => {
  const file = caddyfile("203.0.113.7");
  const board = site(file, "https://203.0.113.7"), admin = site(file, "https://203.0.113.7:8446");
  assert.match(board, /reverse_proxy 127\.0\.0\.1:3121 /);
  assert.match(admin, /reverse_proxy 127\.0\.0\.1:3120 /);
  // Only the admin listener believes Caddy's client address, and only beside the secret (read from the compose secret file).
  assert.match(admin, /header_up X-AidenHQ-Client-IP \{remote_host\}\n\t\theader_up X-AidenHQ-Edge \{file\.\/run\/secrets\/edge_board_secret\}/);
  assert.doesNotMatch(admin, /header_up -X-AidenHQ/); // a delete of a name it sets would run after the set and remove it
  assert.doesNotMatch(board, /edge_board_secret/);
  assert.match(board, /header_up -X-AidenHQ-Edge/);
  assert.match(file, /profile shortlived\n\t\t\tdisable_http_challenge/);
  assert.match(file, /admin off/);
  assert.match(admin, /\theader \?Referrer-Policy no-referrer$/); // a default: the admin listener's own same-origin wins (no-referrer posts forms with Origin: null)
  assert.match(board, /\theader >Referrer-Policy no-referrer$/);
  assert.match(file, /auto_https disable_redirects/);
  assert.doesNotMatch(file, /\bdir /); // Let's Encrypt production unless a directory is named
  assert.match(caddyfile("203.0.113.7", "https://acme-staging-v02.api.letsencrypt.org/directory"), /dir https:\/\/acme-staging-v02/);
  for (const bad of ["10.0.0.5", "192.168.1.2", "100.64.0.1", "127.0.0.1", "example.com", "203.0.113.7 {"]) assert.throws(() => caddyfile(bad));
});

test("module door: 8447's Caddy site and flag exist only while a module shares a service with no host", () => {
  const ip = "203.0.113.7", env = { publicIp: ip, boardUrl: `https://${ip}`, adminUrl: `https://${ip}:8446` };
  const primer = { name: "primer", service: "primer", port: 3141, share: {} };
  const withDoor = edgeConfig({ exposure: "public" }, [primer], [], env)!.gate;
  const without = edgeConfig({ exposure: "public" }, [], [], env)!.gate;
  assert.ok(hasFrontDoor(withDoor));
  assert.ok(!hasFrontDoor(without));
  assert.match(caddyfile(ip, undefined, undefined, hasFrontDoor(withDoor)), new RegExp(`https://${ip}:${DOOR_PORT} \\{`));
  assert.doesNotMatch(caddyfile(ip, undefined, undefined, hasFrontDoor(without)), new RegExp(`:${DOOR_PORT}`));
  // A local door is the gate's own port, not 8447.
  assert.ok(!hasFrontDoor(edgeConfig({ exposure: "local" }, [primer], [], {})!.gate));
});

test("host serve: the gate's upstream is kept only while a module door is open", async () => {
  const { strays } = await import("../host-serve.ts");
  const s = { Web: { "host.ts.net:8447": { Handlers: { "/": { Proxy: "http://127.0.0.1:3130" } } } } };
  assert.deepEqual(strays(s, true).ports, []);
  assert.deepEqual(strays(s, false).ports.map((p) => p.port), ["8447"]);
});

test("sign-in name: only the named_host callbacks, redirected to the board at the IP; no upstream, so no cookie or page", () => {
  const ip = "203.0.113.7", name = "https://0-signin.203-0-113-7.sslip.io";
  assert.doesNotMatch(caddyfile(ip), /0-signin/); // no named_host sign-in: no site
  const file = caddyfile(ip, undefined, "203-0-113-7.sslip.io", false, ["/slack/callback", "/hubspot/callback", "/my_vendor/callback"]);
  const signin = site(file, name);
  assert.match(signin, /@callback path \/slack\/callback \/hubspot\/callback \/my_vendor\/callback\n\tredir @callback https:\/\/203\.0\.113\.7\{uri\} 302\n\trespond 404\n/);
  assert.doesNotMatch(signin, /reverse_proxy|on_demand|cookie/i);
  assert.ok(file.indexOf(`${name} {`) > file.indexOf("https://*.203-0-113-7.sslip.io {")); // its own site beside the app doors' wildcard
  for (const bad of ["/slack/callback {", "slack", "/a b", "/x/../y"]) assert.throws(() => caddyfile(ip, undefined, undefined, false, [bad]));
});
