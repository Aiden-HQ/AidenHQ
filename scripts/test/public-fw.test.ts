// ops/vm/public-fw.sh: the public interface's open ports follow the exposure mode (docs/design/access.md).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const fw = join(dirname(fileURLToPath(import.meta.url)), "../../ops/vm/public-fw.sh");
// `caddy`: the checkout's live Caddyfile, as a generation from before the flag would leave it (its 8447 site, no module-door).
const open = (exposure, door?: string, caddy?: string) => {
  const dir = mkdtempSync(join(tmpdir(), "door-"));
  const doorFile = join(dir, "module-door");
  if (door) writeFileSync(doorFile, `${door}\n`);
  if (caddy) writeFileSync(join(dir, "Caddyfile"), caddy);
  const out = execFileSync("bash", [fw, "--print"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { PATH: process.env.PATH, PUBLIC_IF: "eth0", DOOR_FILE: doorFile, ...(exposure ? { EXPOSURE: exposure } : {}) } });
  return [...out.matchAll(/iifname "eth0" (tcp|udp) dport (\d+) accept/g)].map((m) => `${m[1]}/${m[2]}`).filter((p) => !["udp/68", "udp/546"].includes(p));
};

test("public-fw: each mode opens exactly its ports; unset is tailscale, an unknown mode SSH only", () => {
  assert.deepEqual(open("public", "open"), ["tcp/22", "tcp/443", "tcp/8446", "tcp/8447"]);
  assert.deepEqual(open("public", "closed"), ["tcp/22", "tcp/443", "tcp/8446"]);
  assert.deepEqual(open("public"), ["tcp/22", "tcp/443", "tcp/8446"]); // no flag file: closed
  assert.deepEqual(open("tailscale"), ["tcp/22", "udp/41641"]);
  assert.deepEqual(open("cloudflare"), ["tcp/22"]);
  assert.deepEqual(open("local"), ["tcp/22"]);
  assert.deepEqual(open(undefined), ["tcp/22", "udp/41641"]);
  assert.deepEqual(open("wide-open"), ["tcp/22"]);
});

// A rollback to a generation from before the flag restores Caddy's 8447 site but writes no config/module-door: the door it
// serves must stay reachable, or the rollback's module door is up and firewalled off.
const DOOR_SITE = "https://203.0.113.7:8447 {\n\timport ip_cert\n\treverse_proxy 127.0.0.1:3130 {\n\t}\n}\n";
const BOARD_ONLY = "https://203.0.113.7 {\n\timport ip_cert\n}\n";

test("public-fw: a door Caddy still serves is open when the flag is missing or closed (a rollback)", () => {
  assert.deepEqual(open("public", undefined, DOOR_SITE), ["tcp/22", "tcp/443", "tcp/8446", "tcp/8447"]);
  assert.deepEqual(open("public", "closed", DOOR_SITE), ["tcp/22", "tcp/443", "tcp/8446", "tcp/8447"]);
  assert.deepEqual(open("public", undefined, BOARD_ONLY), ["tcp/22", "tcp/443", "tcp/8446"]);
  assert.deepEqual(open("public", "closed", BOARD_ONLY), ["tcp/22", "tcp/443", "tcp/8446"]);
  // The flag still opens it with no Caddyfile read (a tailscale host's firewall has no Caddyfile beside it).
  assert.deepEqual(open("public", "open", BOARD_ONLY), ["tcp/22", "tcp/443", "tcp/8446", "tcp/8447"]);
  assert.deepEqual(open("tailscale", undefined, DOOR_SITE), ["tcp/22", "udp/41641"]);
});
