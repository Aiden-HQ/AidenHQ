import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const setup = join(dirname(fileURLToPath(import.meta.url)), "../../ops/setup.sh");
const conf = (lines) => {
  const p = join(mkdtempSync(join(tmpdir(), "setup-")), "person.env");
  writeFileSync(p, lines.join("\n") + "\n");
  return p;
};
const dry = (file, ...extra) => execFileSync("bash", [setup, "--dry-run", "--config", file, ...extra], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const person = [
  "AIDENHQ_USER=alice",
  "OWNER_NAME=Alice Doe",
  "OWNER_EMAIL=alice@example.com",
  "TIMEZONE=Europe/London",
  "BOARD_HOST=alice.tail1234.ts.net",
  "OPENROUTER_MANAGEMENT_KEY=mgmt-SECRET-123",
  "GOOGLE_CLIENT_ID=cid.apps.googleusercontent.com",
  "GOOGLE_CLIENT_SECRET=gsecret-456",
];

// A checkout of its own with a chosen origin: the product repo comes from the origin only when it is github.com.
// A mirror or archive install has a local path there, and writing it as product_repo fails warehouse's required setting.
const originPlan = (url: string) => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "../.."), repo = mkdtempSync(join(tmpdir(), "setup-origin-"));
  for (const name of readdirSync(root)) if (![".env", ".git", "config"].includes(name)) symlinkSync(join(root, name), join(repo, name));
  mkdirSync(join(repo, "config"));
  writeFileSync(join(repo, "config", "exposure"), "local\n");
  execFileSync("git", ["init", "--quiet"], { cwd: repo });
  execFileSync("git", ["-c", "user.name=setup", "-c", "user.email=setup@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "checkout"], { cwd: repo });
  execFileSync("git", ["remote", "add", "origin", url], { cwd: repo });
  return dry(conf(person), "--checkout", repo, "--exposure", "local");
};

test("a non-GitHub origin falls back to the product this setup ships from", () => {
  // A host that merely ends in github.com is not GitHub, and neither is an origin with an extra path segment.
  for (const url of ["/srv/mirror/aidenhq-product.git", "file:///srv/mirror/git/repo.git", "https://evilgithub.com/o/n", "https://github.com/o/n/extra"]) {
    const out = originPlan(url);
    assert.ok(out.split("\n").includes("  + .env: AIDENHQ_PRODUCT_REPO=Aiden-HQ/AidenHQ"), `${url}\n${out}`);
  }
});

test("a github.com origin names the product repo, over https and git@", () => {
  const cases: Array<[string, string]> = [
    ["git@github.com:some-org/some-repo.git", "some-org/some-repo"],
    ["https://github.com/some-org/some-repo.git", "some-org/some-repo"],
    ["https://github.com/some-org/some-repo/", "some-org/some-repo"],
    ["ssh://git@github.com/some-org/some-repo.git", "some-org/some-repo"],
    ["https://alice@github.com/some-org/some-repo.git", "some-org/some-repo"], // a fork cloned with credentials
    ["https://x-access-token:abc@github.com/some-org/some-repo.git", "some-org/some-repo"],
    // A port is the scheme's, never part of owner/name: SSH over 443 is the form a network that blocks 22 gives you.
    ["ssh://git@github.com:22/some-org/some-repo.git", "some-org/some-repo"],
    ["ssh://git@ssh.github.com:443/some-org/some-repo.git", "some-org/some-repo"],
    ["git@ssh.github.com:some-org/some-repo.git", "some-org/some-repo"],
    ["https://github.com:443/some-org/some-repo.git", "some-org/some-repo"],
  ];
  for (const [url, want] of cases) {
    const out = originPlan(url);
    assert.ok(out.split("\n").includes(`  + .env: AIDENHQ_PRODUCT_REPO=${want}`), `${url}\n${out}`);
  }
});

test("dry run prints the plan and no secrets", () => {
  const out = dry(conf(person));
  for (const want of [
    "DRY RUN",
    "env AIDENHQ_EXPOSURE=tailscale AIDENHQ_NO_TAILSCALE=0 AIDENHQ_USER=alice AIDENHQ_CHECKOUT=", // the machine, for this user, on the tailnet
    "git init --quiet --bare -b main /home/alice/aidenhq-instance.git", // the local instance repo
    ".env: AIDENHQ_INSTANCE_PUSH_URL=/home/alice/aidenhq-instance.git",
    ".env: BOARD_LAN_URL=https://alice.tail1234.ts.net",
    ".env: APPS_URL_BASE=https://aidenhq-alice-apps.tail1234.ts.net", // apps on their own tailnet node, never the board's name
    "with OPENROUTER_MANAGEMENT_KEY,AIDENHQ_SECRETS_DIR) node", // the key goes in through the environment
    "openrouter-key.ts create aidenhq-alice 100",
    "write /home/alice/.config/aidenhq/modules/google/google_oauth.json",
    "write /home/alice/aidenhq-instance/apps.yaml", // instance.yaml's heredoc ends where it should
    "ops/apply-config.sh",
    "tailscale serve --bg --https=443 http://127.0.0.1:3121",
  ]) assert.ok(out.includes(want), `missing: ${want}\n${out}`);
  for (const secret of ["mgmt-SECRET-123", "gsecret-456"]) assert.ok(!out.includes(secret), `printed a secret: ${secret}`);
});

// The setup link goes to the owner over a channel: on an install with no address of its own it is a loopback URL, so
// the output says so right above it, keeps the AIDENHQ_SETUP_URL line a bare URL, and says nothing when there is one.
const local = ["AIDENHQ_USER=alice", "OWNER_NAME=Alice Doe", "OWNER_EMAIL=alice@example.com"];
const CAVEAT = /^This address is loopback-only: open it on this host or through the SSH tunnel printed above\. For a public address, run: sudo ops\/setup\.sh --unattended --exposure public \(or --exposure tailscale\)\.$/;

// Whether setup starts the CI runner units is the apply's decision, read from the compiled catalog it just wrote
// (config/modules.json, `enabled`); grep on instance.yaml missed `ci` in a block-style `modules:` list and matched it inside
// a comment. The condition is lifted verbatim from ops/setup.sh, so the test tracks the line it guards.
test("CI runners start from the compiled catalog's `ci` state, not from a grep of instance.yaml", () => {
  const src = readFileSync(setup, "utf8");
  const line = src.split("\n").find((l) => l.includes("jq -e 'any(.[]; .name == \"ci\""));
  assert.ok(line, "the CI-runner branch reads config/modules.json's `ci` entry");
  const body = line!.trim().replace(/^elif /, "").replace(/; then$/, "");
  const on = (modules, instance = "  github_fleet_org: acme\n") => {
    const dir = mkdtempSync(join(tmpdir(), "ci-runners-"));
    mkdirSync(join(dir, "config"));
    writeFileSync(join(dir, "config", "modules.json"), JSON.stringify(modules));
    writeFileSync(join(dir, "instance.yaml"), instance);
    return execFileSync("bash", ["-c", `REPO=${JSON.stringify(dir)} INST=${JSON.stringify(dir)}; if ${body}; then echo yes; else echo no; fi`], { encoding: "utf8" }).trim() === "yes";
  };
  assert.equal(on([{ name: "kernel", enabled: true }, { name: "ci", enabled: true }]), true);
  assert.equal(on([{ name: "kernel", enabled: true }, { name: "ci", enabled: false }]), false);
  assert.equal(on([{ name: "kernel", enabled: true }]), false, "no ci entry, no runners");
  // A block-style list, and `ci` named only in a comment: the catalog says off, so off.
  assert.equal(on([{ name: "ci", enabled: false }], "  github_fleet_org: acme\nmodules:\n  - github\n  # add \"ci\" later\n"), false);
  assert.equal(on([{ name: "ci", enabled: true }], "  github_fleet_org: acme\nmodules:\n  - github\n  - ci\n"), true);
  assert.equal(on([{ name: "ci", enabled: true }], "  owner_name: Sam\n"), false, "no fleet org, no runners");
});

test("unattended local: one loopback caveat line immediately before the setup link, which stays a bare URL", () => {
  const out = dry(conf(local), "--unattended", "--exposure", "local").split("\n");
  const lines = out.filter((l) => CAVEAT.test(l));
  assert.equal(lines.length, 1, `expected exactly one caveat line\n${out.join("\n")}`);
  const url = out.findIndex((l) => l.includes("AIDENHQ_SETUP_URL="));
  assert.ok(url > 0, `no setup link\n${out.join("\n")}`);
  assert.equal(out[url - 1], lines[0]);
  assert.match(out[url]!, /AIDENHQ_SETUP_URL=(<url>|https?:\/\/[^\s"]+\/setup\?token=[A-Za-z0-9_-]+)$/);
});

test("unattended cloudflare: one sign-in link, then the tunnel, its DNS and the board on the domain, never an SSH tunnel", () => {
  const out = dry(conf(local), "--unattended", "--exposure", "cloudflare", "--domain", "Example.com");
  for (const want of [
    "env AIDENHQ_EXPOSURE=cloudflare AIDENHQ_NO_TAILSCALE=1", // the firewall: tcp 22 only
    "cloudflared tunnel login (prints Cloudflare's sign-in link: pick example.com, click Authorize)",
    "cloudflared tunnel create aidenhq-alice-<random>; its credentials into /home/alice/.config/aidenhq/cloudflared_credentials.json",
    ...["board", "signin", "apps", "door", "*"].map((n) => `cloudflared tunnel route dns <tunnel> ${n}.example.com`),
    "instance.yaml: exposure cloudflare, domain example.com, board_hostname board.example.com, admin_hostname signin.example.com, app_login password, edge { tunnel_id, my_apps: { host: apps.example.com } }",
    ".env: BOARD_LAN_URL=https://board.example.com",
    ".env: AIDENHQ_ADMIN_URL=https://signin.example.com",
    "wait until https://board.example.com, https://signin.example.com, My apps and the module door answer through the tunnel",
    "AIDENHQ_BOARD_URL=https://board.example.com",
  ]) assert.ok(out.includes(want), `missing: ${want}\n${out}`);
  assert.doesNotMatch(out, /ssh -N|AIDENHQ_SSH_TUNNEL|loopback-only/);
  assert.throws(() => dry(conf(local), "--unattended", "--exposure", "cloudflare"), /needs your domain/);
  assert.throws(() => dry(conf(local), "--unattended", "--exposure", "public", "--domain", "example.com"), /--domain is for --exposure cloudflare/);
});

// Account recovery asks the kernel for a link or a reset and exits; it configures no exposure. An instance upgraded from the
// previous release has board_hostname/admin_hostname but no `domain`, and the owner must still be able to get in.
test("--link and --reset run in cloudflare mode without a domain, on an instance upgraded before `domain`", () => {
  const plan = (extra: string[]) => execFileSync("bash", [setup, "--dry-run", "--config", conf(local), "--exposure", "cloudflare", "--unattended", ...extra], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const link = plan(["--link"]);
  assert.match(link, /kernel: the first-run page's one-time link/);
  const reset = plan(["--reset", "alice@example.com"]);
  assert.match(reset, /kernel: reset alice@example.com/);
  assert.doesNotMatch(reset, /cloudflared tunnel login/); // recovery never provisions the tunnel
});

// A host switching a working public install to cloudflare keeps its public firewall (443, 8446) until provisioning has
// succeeded; the ports close only after the apply compiled cloudflared. A host with no public front door keeps tcp 22 only.
test("switching public to cloudflare keeps the public firewall until provisioning succeeds", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
  const repo = mkdtempSync(join(tmpdir(), "setup-checkout-"));
  for (const name of readdirSync(root)) if (name !== ".env" && name !== "config") symlinkSync(join(root, name), join(repo, name));
  // A config dir of its own: `config/exposure` is what this checkout last compiled, and it must not land in the real one.
  mkdirSync(join(repo, "config"));
  writeFileSync(join(repo, "config", "exposure"), "public\n");
  const out = execFileSync("bash", [setup, "--dry-run", "--config", conf(local), "--checkout", repo, "--unattended", "--exposure", "cloudflare", "--domain", "example.com"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert.ok(out.includes("env AIDENHQ_EXPOSURE=public AIDENHQ_NO_TAILSCALE=1"), `closed the public firewall before the tunnel worked\n${out}`);
  // And a cloudflare switch that fails keeps that front door rather than flipping the instance to local when it can.
  assert.match(readFileSync(setup, "utf8"), /cf_provision \|\| cf_fallback /);
  // Once the apply has compiled cloudflared, the machine step runs again for cloudflare and closes them (a live step: the
  // dry run stops at the plan of the pre-apply one).
  const src = readFileSync(setup, "utf8");
  assert.match(src, /if \[ "\$EXPOSURE" = cloudflare \] && \[ "\$DRY" = 0 \] && ! grep -qx 'EXPOSURE=cloudflare'/);
  // A failure after the apply can't restore Caddy, so the tunnel wait still lands on local (the docs and comments say so).
  const wait = src.slice(src.indexOf('"$SRC/scripts/edge.ts" wait "$CF_BOARD"'));
  assert.match(wait.slice(0, 600), /fall_back_local "[^"]*tunnel within 5 minutes[^"]*"[\s\S]{0,40}back_to_local/, `the post-apply tunnel wait must fall back to local, as documented\n${wait.slice(0, 600)}`);
});

// A --link rerun prints only the link, so where it opens comes from the URL the kernel returned: a loopback one gets the
// caveat and the tunnel command (built from the SSH destination the owner reached the host by), a tailnet one the
// "on the tailnet" note and no caveat.
const here = [...local, "TIMEZONE=Europe/London"];
const linkRun = (file, extra = [], env = {}) => execFileSync("bash", [setup, "--dry-run", "--config", file, ...extra, "--link"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });

test("unattended --link prints the tunnel to the address the owner reached this host by, not a private hostname", () => {
  const out = linkRun(conf(here), ["--unattended", "--exposure", "local"], { SSH_CONNECTION: "10.0.0.9 51234 203.0.113.7 22" });
  assert.ok(out.includes("ssh -N -L 3121:127.0.0.1:3121 -L 3120:127.0.0.1:3120 -L 3130:127.0.0.1:3130 alice@203.0.113.7"), out);
});

// The plan of a setup run in a checkout of its own: the repo's own .env never leaks in, and `lines` (when given) become
// its .env, over .env.example. Without `lines` it is a fresh install, with no .env at all.
const vaultPlan = (lines?: string[]) => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "../.."), repo = mkdtempSync(join(tmpdir(), "setup-checkout-"));
  for (const name of readdirSync(root)) if (name !== ".env") symlinkSync(join(root, name), join(repo, name));  // the checkout
  if (lines) {
    const base = readFileSync(join(root, ".env.example"), "utf8").split("\n").filter((l) => !/^VAULT_(DIR|FOLDERS)=/.test(l));
    writeFileSync(join(repo, ".env"), [...base, ...lines].join("\n"));
  }
  return execFileSync("bash", [setup, "--dry-run", "--config", conf(person), "--checkout", repo], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
};

// The vault folders are seeded, never blanked: an empty VAULT_FOLDERS leaves meetings' ops-mcp without a /vault mount.
// The folders are made at setup as the owner (the module's uid 1000), so they exist before the module's health check runs.
test("the plan keeps the vault folder default and creates the vault folders as the owner", () => {
  const out = vaultPlan();
  assert.ok(!out.split("\n").some((l) => l.trim() === "+ .env: VAULT_FOLDERS="), `blanked VAULT_FOLDERS\n${out}`);
  assert.ok(out.includes("+ .env: VAULT_FOLDERS=Meetings"), out);
  assert.ok(out.includes("(as alice) mkdir -p /home/alice/obsidian/vault /home/alice/obsidian/vault/Meetings"), out);
});

// A rerun after the owner drops the vault: setup clears the folders too, since compile refuses a folder with no VAULT_DIR.
test("a rerun with no vault path clears VAULT_FOLDERS, so compile accepts .env", () => {
  const out = vaultPlan(["VAULT_DIR=", "VAULT_FOLDERS=Meetings"]);
  assert.ok(out.split("\n").some((l) => l.trim() === "+ .env: VAULT_FOLDERS="), `kept folders with no vault path\n${out}`);
  assert.ok(!out.includes("/obsidian/vault"), `still made the folders\n${out}`);
});

// An existing .env is read as the compiler reads it (any indent, quotes stripped) and as the apply's `set -a; . ./.env`
// expands it ($HOME), so setup makes the same directory compile mounts; an indented configured list is never rewritten.
test("a rerun reads .env as the apply does, and keeps a configured list", () => {
  const out = vaultPlan(['VAULT_DIR="$HOME/notes/vault"', '  VAULT_FOLDERS="Meetings, Ark"']);   // as the apply can source it
  assert.ok(out.includes("(as alice) mkdir -p /home/alice/notes/vault /home/alice/notes/vault/Meetings /home/alice/notes/vault/Ark"), out);
  assert.ok(!out.includes("+ .env: VAULT_FOLDERS="), `rewrote a configured list\n${out}`);
});

// The vault settings are read as `set -a; . .env` reads them, not by a parser of setup's own that can disagree: the shell
// decides where quotes end, whether a ' #' is a comment, and what $HOME and ~ expand to. Each form below is one the shell
// accepts, and each must give the directory the apply mounts.
test("vault settings are read as the apply's shell reads them", () => {
  const cases: Array<[string, string]> = [
    ['VAULT_DIR="$HOME/notes/vault" # meeting notes', "/home/alice/notes/vault"],   // quoted, with a comment after it
    ["VAULT_DIR=$HOME/notes/vault", "/home/alice/notes/vault"],                     // unquoted, expands
    ["VAULT_DIR=~/notes/vault # note", "/home/alice/notes/vault"],                  // bare ~ is the shell's tilde
    ["VAULT_DIR='$HOME/notes/vault'", null],                                        // single quotes expand nothing: refused
    [`VAULT_DIR="it's notes"`, null],                                               // an apostrophe inside "…" is literal: not absolute
    ['VAULT_DIR=${VAULT_UNSET_X:-/srv/default}', "/srv/default"],                    // a shell default applies when the name is empty
  ];
  for (const [line, dir] of cases) {
    if (dir === null) { assert.throws(() => vaultPlan([line, 'VAULT_FOLDERS="Meetings"']), /must be an absolute path/); continue; }
    const out = vaultPlan([line, 'VAULT_FOLDERS="Meetings"']);
    assert.ok(out.includes(`(as alice) mkdir -p ${dir} ${dir}/Meetings`), `${line}\n${out}`);
  }
});

// The value is read, never run: a dry run may be a root shell over a checkout a user owns, and the apply's .env is not code
// a preview gets to execute. A command substitution in the value is left as text, so it fails compile's absolute-path test.
test("a dry run reads .env without executing it", () => {
  assert.throws(() => vaultPlan(["VAULT_DIR=$(touch /tmp/pwned-setup-test)", 'VAULT_FOLDERS="Meetings"']), /must be an absolute path/);
});

// Compile reads .env itself (hostEnv): an unquoted list with a space never reaches the shell variable (the apply runs the
// second word as a command), so compile mounts the raw "Meetings, Ark" — a rerun must keep and make both, not rewrite it.
// A later line may use an earlier one, as the apply's shell has it: $NOTES_ROOT is resolved in order, not left literal.
// A .env with the key twice (the old installer's empty line after a real one) is repaired where the apply reads it — the
// last line — so setup makes the folders and does not leave a later empty override for compile.
// $PWD is the checkout, as it is where the apply sources .env, so setup makes the directory compile mounts.
// An upgrade from the old installer: it wrote the default path and emptied the folders, but never made the directory.
// Setup restores Meetings and makes the root, so the apply mounts a directory the owner (uid 1000) can write.
test("an upgrade from the old installer makes the default vault", () => {
  const out = vaultPlan(["VAULT_DIR=/home/alice/obsidian/vault", "VAULT_FOLDERS="]);
  assert.ok(out.includes("+ .env: VAULT_FOLDERS=Meetings"), out);
  assert.ok(out.includes("(as alice) mkdir -p /home/alice/obsidian/vault /home/alice/obsidian/vault/Meetings"), out);
});

// A path compile refuses stops setup here, naming the value: left in place it would fail the apply after the install.
test("a vault path compile refuses stops setup with that message", () => {
  assert.throws(() => vaultPlan(["VAULT_DIR=obsidian/vault", "VAULT_FOLDERS=Meetings"]), /VAULT_DIR must be an absolute path in .*\.env \(it is \"obsidian\/vault\"\)/);
});
// A folder compile refuses is named the same way.
test("a vault folder compile refuses stops setup with that message", () => {
  assert.throws(() => vaultPlan(["VAULT_DIR=/srv/v", 'VAULT_FOLDERS="Meetings, a:b"']), /invalid vault folder: a:b/);
});
// A configured custom path is the owner's to have made: setup creates it and every listed folder, as the owner, so a
// fresh operator with no notes folder still ends up with one the module (uid 1000) can write.
test("a configured custom vault root is created with its folders", () => {
  const vault = join(mkdtempSync(join(tmpdir(), "custom-")), "vault");  // it doesn't exist yet
  const out = vaultPlan([`VAULT_DIR=${vault}`, 'VAULT_FOLDERS="Meetings, Ark"']);   // sourceable by the apply
  assert.ok(out.includes(`(as alice) mkdir -p ${vault} ${vault}/Meetings ${vault}/Ark`), out);
});

// The value the old installer always wrote is empty, so a rerun must repair it, not keep it: that is the 503 this fixes.
test("a rerun repairs the empty VAULT_FOLDERS the old installer wrote", () => {
  const out = vaultPlan(["VAULT_DIR=/srv/v", "VAULT_FOLDERS="]);
  assert.ok(out.includes("+ .env: VAULT_FOLDERS=Meetings"), out);
});
// An unquoted value ends at ' #' as the shell ends it; a quoted one keeps the text. Either way the folder is the apply's.

// Setup must not report a cloudflare switch good while the running kernel still holds the previous exposure's origins. The
// check reads what the kernel reports (the admin_origin operator op) and, for both admin and board, fails on a mismatch; a
// difference in the live kernel also sets KERNEL_RESTART before `phase units`, whether or not this run rewrote .env.
test("check_admin_origin runs for cloudflare and a configured/live mismatch restarts the kernel", () => {
  const src = readFileSync(setup, "utf8");
  const pick = (name: string) => src.slice(src.indexOf("\n" + name + "() {") + 1, src.indexOf("\n}\n", src.indexOf("\n" + name + "() {")) + 2);
  const dir = mkdtempSync(join(tmpdir(), "setup-admin-origin-"));
  const fn = join(dir, "fn.sh");
  writeFileSync(fn, `set -euo pipefail\n${pick("kernel_origins")}\n${pick("check_admin_origin")}\n`);
  const run = (probe: string, cfg: string, expectedBoard = "https://board.example.com") => {
    try {
      return { status: 0, out: execFileSync("bash", ["-c", `
    . ${JSON.stringify(fn)}
    ENVF=${JSON.stringify(join(dir, ".env"))}; REPO=${JSON.stringify(dir)}; LINK_ONLY=0 PUBLIC=0
    CF_ADMIN=signin.example.com ADMIN_URL=https://signin.example.com BOARD_URL=${JSON.stringify(expectedBoard)}
    kernel_origins() { printf '%s\\n' ${JSON.stringify(probe)}; }
    as_user() { printf 'AIDENHQ_ADMIN_URL=%s\\n' ${JSON.stringify(cfg)}; }
    die() { echo "die: $*" >&2; exit 3; }
    check_admin_origin "$1"
  `, "_", "https://signin.example.com"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
    } catch (e) { return { status: (e as { status?: number }).status, out: String((e as { stdout?: string }).stdout ?? "") + String((e as { stderr?: string }).stderr ?? "") }; }
  };
  writeFileSync(join(dir, ".env"), "");
  const good = run('{"admin":"https://signin.example.com","board":"https://board.example.com"}', "https://signin.example.com");
  assert.equal(good.status, 0, good.out);
  // The kernel holds the previous exposure: the check fails on the admin origin, and on a board-only difference too.
  const stale = run('{"admin":"https://203.0.113.7:8446","board":"https://203.0.113.7"}', "https://signin.example.com");
  assert.equal(stale.status, 3);
  assert.match(stale.out, /the kernel says https:\/\/203\.0\.113\.7:8446/);
  assert.match(stale.out, /the kernel's board origin is https:\/\/203\.0\.113\.7, not https:\/\/board\.example\.com/);
  // The board container is compared as before.
  const boardStale = run('{"admin":"https://signin.example.com","board":"https://board.example.com"}', "https://203.0.113.7");
  assert.match(boardStale.out, /the board container says https:\/\/203\.0\.113\.7/);
  // A cloudflare --link run (an upgraded instance has no CF_ADMIN in this run) derives its expectation from .env.
  writeFileSync(join(dir, ".env"), "AIDENHQ_EXPOSURE=cloudflare\nAIDENHQ_ADMIN_URL=https://signin.example.com\nBOARD_LAN_URL=https://board.example.com\n");
  const link = (probe: string) => {
    try {
      return { status: 0, out: execFileSync("bash", ["-c", `
      . ${JSON.stringify(fn)}
      ENVF=${JSON.stringify(join(dir, ".env"))}; REPO=${JSON.stringify(dir)}; LINK_ONLY=1 PUBLIC=0
      CF_ADMIN= ADMIN_URL=https://signin.example.com BOARD_URL=https://board.example.com
      kernel_origins() { printf '%s\\n' ${JSON.stringify(probe)}; }
      as_user() { printf 'AIDENHQ_ADMIN_URL=https://signin.example.com\\n'; }
      die() { echo "die: $*" >&2; exit 3; }
      check_admin_origin "$1"
    `, "_", "https://signin.example.com"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
    } catch (e) { return { status: (e as { status?: number }).status, out: String((e as { stdout?: string }).stdout ?? "") + String((e as { stderr?: string }).stderr ?? "") }; }
  };
  assert.equal(link('{"admin":"https://signin.example.com","board":"https://board.example.com"}').status, 0);
  const staleLink = link('{"admin":"https://203.0.113.7:8446","board":"https://board.example.com"}');
  assert.equal(staleLink.status, 3, staleLink.out);
  assert.match(staleLink.out, /the kernel says https:\/\/203\.0\.113\.7:8446/);
  // `phase host` compares the kernel it finds with the addresses this run wrote, before the restart at `phase units`.
  assert.match(src, /kernel_restart_for_origins\(\) \{[\s\S]{0,900}?KERNEL_RESTART=1[\s\S]{0,80}?\n\}/, "the live-origins comparison sets KERNEL_RESTART");
  assert.match(src, /\nkernel_restart_for_origins\n/, "the comparison runs in the host phase");
  // It is the cloudflare path's: public's own check is untouched (it compares the origin the setup link returned).
  assert.match(src.slice(src.indexOf("kernel_restart_for_origins() {")), /^[\s\S]{0,240}?\[ -z "\$CF_ADMIN" \][\s\S]{0,40}?&& return 0/);
  assert.match(src.slice(src.indexOf("check_admin_origin() { # KERNEL_ORIGIN")), /elif \[ "\$PUBLIC" = 1 \]; then expected="https:\/\/\$PUBLIC_IP:8446"; fi/);
  assert.match(src, /\[ "\$\{KERNEL_RESTART:-0\}" = 0 \] \|\| as_user systemctl --user restart aidenhq-kernel/);
  // A restart is not proof by itself: the switch rechecks the live kernel afterwards and stops if it still differs.
  assert.match(src, /restart aidenhq-kernel[\s\S]{0,1200}?check_admin_origin "\$ADMIN_URL"/);
  // The 409 path (an admin exists) still runs the check, so `--link` on an existing install diagnoses a stale origin.
  const setupLink = src.slice(src.indexOf("setup_link() {"), src.indexOf("\n}\n", src.indexOf("setup_link() {")));
  assert.match(setupLink.slice(setupLink.indexOf('elif [ "$code" = 409 ]')), /^[\s\S]{0,400}check_admin_origin "\$ADMIN_URL"/, "the existing-admin path checks the live origins");
});

// A switch moves the sign-in host. With settings.login oidc, a direct oidc_redirect_uri on the old sign-in host would send
// the provider's return (and its cookie) to a host this run leaves: setup stops before the apply, naming the new address. A
// shared relay callback is on the relay's host and forwards to the instance, so it is left alone.
test("a cloudflare switch from an OIDC install refuses a direct callback on the sign-in host it replaces", () => {
  const src = readFileSync(setup, "utf8");
  const fn = mkdtempSync(join(tmpdir(), "setup-oidc-"));
  const body = src.slice(src.indexOf("\noidc_callback_check() {") + 1, src.indexOf("\n}\n", src.indexOf("\noidc_callback_check() {")) + 2);
  writeFileSync(join(fn, "fn.sh"), `set -euo pipefail\n${body}\n`);
  const run = (uri: string, old: string, nu: string) => {
    try {
      execFileSync("bash", ["-c", `. ${JSON.stringify(join(fn, "fn.sh"))}; die() { echo "die: $*" >&2; exit 3; }; oidc_callback_check "$1" "$2" "$3"`, "_", uri, old, nu], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      return { status: 0, out: "" };
    } catch (e) { return { status: (e as { status?: number }).status, out: String((e as { stderr?: string }).stderr ?? "") }; }
  };
  const direct = run("https://alice.tail1234.ts.net:8446/auth/oidc/callback", "alice.tail1234.ts.net", "signin.example.com");
  assert.equal(direct.status, 3);
  assert.match(direct.out, /register https:\/\/signin\.example\.com\/auth\/oidc\/callback/);
  // settings files quote by hand: a single- or double-quoted URL is the same URL, not one the check can't read.
  assert.equal(run("'https://alice.tail1234.ts.net:8446/auth/oidc/callback'", "alice.tail1234.ts.net", "signin.example.com").status, 3);
  assert.equal(run('"https://alice.tail1234.ts.net:8446/auth/oidc/callback"', "alice.tail1234.ts.net", "signin.example.com").status, 3);
  // Same host (a rerun of a cloudflare install, or a switch that keeps the sign-in host): nothing to move.
  assert.equal(run("https://signin.example.com/auth/oidc/callback", "signin.example.com", "signin.example.com").status, 0);
  // A shared relay's callback is on the relay's own host: the change never touches it.
  assert.equal(run("https://relay.aidenhq.ai/oidc/callback", "alice.tail1234.ts.net", "signin.example.com").status, 0);
  assert.equal(run("", "alice.tail1234.ts.net", "signin.example.com").status, 0, "no oidc setting: nothing to check");
});

// A .env AIDENHQ_BOARD_ORIGINS replaces the kernel's defaults, so setup keeps it in step with the address it writes: this
// board origin first (the sign-in page's form-action names it), the loopback origins next (the SSH tunnel's sign-in), the
// owner's other origins after. A fallback to local then still lets the owner sign in over the tunnel setup prints.
test("AIDENHQ_BOARD_ORIGINS is kept in step with the board address setup writes", () => {
  const src = readFileSync(setup, "utf8");
  const fn = mkdtempSync(join(tmpdir(), "setup-board-origins-"));
  const body = src.slice(src.indexOf("\nboard_origins_keep() {") + 1, src.indexOf("\n}\n", src.indexOf("\nboard_origins_keep() {")) + 2);
  writeFileSync(join(fn, "fn.sh"), `set -euo pipefail\n${body}\n`);
  const envf = join(fn, ".env");
  // The real setter: it decides which .env line the apply reads (the last assignment). as_user takes the K/V/F it passes
  // into the environment of the command, as setup's own does, so no root is needed for a temp file the test user owns.
  const setter = src.slice(src.indexOf("\nset_env_effective() {") + 1, src.indexOf("\n}\n", src.indexOf("\nset_env_effective() {")) + 2);
  writeFileSync(join(fn, "stub.sh"), `set -euo pipefail\nas_user() { while [[ "$1" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]]; do export "$1"; shift; done; "$@"; }\n${setter}\n`);
  const run = (lines: string[], board: string) => {
    writeFileSync(envf, lines.join("\n") + "\n");
    execFileSync("bash", ["-c", `. ${JSON.stringify(join(fn, "fn.sh"))}; . ${JSON.stringify(join(fn, "stub.sh"))}; DRY=0; ENVF=${JSON.stringify(envf)}; BOARD_URL=${JSON.stringify(board)}; board_origins_keep`], { encoding: "utf8" });
    return readFileSync(envf, "utf8");
  };
  // An instance that pinned its old board origin without loopback: the switch moves it first and adds the tunnel back.
  const switched = run(["BOARD_LAN_URL=https://old.example.com", "AIDENHQ_BOARD_ORIGINS=https://old.example.com"], "https://board.example.com");
  assert.match(switched, /^AIDENHQ_BOARD_ORIGINS=https:\/\/board\.example\.com,http:\/\/localhost:3121,http:\/\/127\.0\.0\.1:3121,https:\/\/old\.example\.com$/m);
  // Back to local over the SSH tunnel: loopback first, the tunnel works, an origin the owner added stays.
  const local = run(switched.split("\n").filter(Boolean), "http://localhost:3121");
  assert.match(local, /^AIDENHQ_BOARD_ORIGINS=http:\/\/localhost:3121,http:\/\/127\.0\.0\.1:3121,https:\/\/board\.example\.com,https:\/\/old\.example\.com$/m);
  // No override in .env: the kernel's own default already covers it, so setup writes nothing new.
  assert.equal(run(["BOARD_LAN_URL=https://old.example.com"], "https://board.example.com"), "BOARD_LAN_URL=https://old.example.com\n");
  // A quoted override (a value with a comma in it, as an owner may write it): its quotes are not part of the first origin.
  const quoted = run(['AIDENHQ_BOARD_ORIGINS="https://alias1.example.com,https://alias2.example.com"'], "https://board.example.com");
  assert.match(quoted, /^AIDENHQ_BOARD_ORIGINS=https:\/\/board\.example\.com,http:\/\/localhost:3121,http:\/\/127\.0\.0\.1:3121,https:\/\/alias1\.example\.com,https:\/\/alias2\.example\.com$/m);
  // A commented example above an active line: the apply reads the last assignment, so the rewritten value replaces it there.
  const commented = run(["# AIDENHQ_BOARD_ORIGINS=https://example.com", "AIDENHQ_BOARD_ORIGINS=https://old.example.com"], "https://board.example.com");
  assert.match(commented, /^# AIDENHQ_BOARD_ORIGINS=https:\/\/example\.com$/m, "the example stays a comment");
  assert.match(commented, /^AIDENHQ_BOARD_ORIGINS=https:\/\/board\.example\.com,http:\/\/localhost:3121,http:\/\/127\.0\.0\.1:3121,https:\/\/old\.example\.com$/m);
  assert.doesNotMatch(commented, /^AIDENHQ_BOARD_ORIGINS=https:\/\/old\.example\.com$/m, "the old assignment is gone");
});

// A cloudflare switch whose apply fails must not strand the host on the half-switched mode. restore_after_failed_switch
// goes back to the mode the checkout last compiled: public through public's own path (settings, .env, the apply, then the
// firewall), anything else through fall_back_local + back_to_local, which write .env, settings.exposure and the stack.
test("a cloudflare switch whose apply fails goes back to the previous mode, not the half-switched one", () => {
  const src = readFileSync(setup, "utf8");
  // The apply's failure branch calls it; every other apply failure still stops setup with the error.
  const apply = src.slice(src.indexOf('bash "$REPO/ops/apply-config.sh" --force; then'));
  assert.match(apply.slice(0, 1400), /if \[ "\$EXPOSURE" = cloudflare \] && \[ "\$DRY" = 0 \] && \[ "\$\{FW_PREV:-\}" != cloudflare \]; then\s+restore_after_failed_switch /,
    "a rerun on a host already on cloudflare is not a switch: it must not tear its working tunnel down to local");
  assert.match(apply.slice(0, 1600), /else\s+die "the apply failed/);
  // The function exists once, with both modes routed through the existing fallback paths.
  const start = src.indexOf("restore_after_failed_switch() {");
  assert.ok(start > 0, "restore_after_failed_switch is defined");
  const body = src.slice(start, src.indexOf("\n}\n", start) + 3);
  // A detached instance checkout (the failed apply's own local revert) is put back on main before the restore commits, or
  // its settings.exposure commit would never reach the instance's main and the re-apply would compile the failed mode.
  assert.match(body, /instance_on_main/);
  assert.match(src, /instance_on_main\(\) \{[\s\S]{0,400}?symbolic-ref -q HEAD[\s\S]{0,200}?checkout --quiet main/);
  assert.match(body, /fall_back_local "\$1"/);
  assert.match(body, /if ! back_to_local; then/, "local's re-apply failing stops the restore");
  assert.match(body, /set_instance_exposure public/);
  assert.match(body, /set_env AIDENHQ_EXPOSURE public/);
  assert.match(body, /AIDENHQ_EXPOSURE=public AIDENHQ_NO_TAILSCALE=1/);
  // First-install finalization (the company id into .env and the board recreated on it) runs on the restored mode before
  // setup reports it usable: a fresh install whose cloudflare apply failed otherwise says "available" over a board still
  // on WORK_COMPANY_ID=pending and no recreated board. The units the normal path enables (the stack after a reboot) go with
  // it in the same step. A fault in either fails the setup, as on the normal path.
  assert.match(body, /if ! finish_apply; then/, "the restore finishes the first install before announcing the mode");
  assert.match(body, /if ! enable_units; then/, "and enables the units a reboot needs");
  // Each helper returns 1 on its own failed step: errexit is off in a command whose status is tested (`if !`), even across
  // a function boundary, so `set -e` inside the helper alone would let a later successful step mask a failed one.
  assert.ok(/docker compose up -d --remove-orphans" \|\| return 1/.test(src), "finish_apply fails on its own step, not only at the end");
  assert.ok(/apply-config\.sh" --force \|\| return 1/.test(src), "back_to_local too");
  assert.match(src, /enable_units\(\) \{[\s\S]{0,400}?aidenhq-apply-recover/, "the units the normal path enables are a helper the restore can call");
  // Run it: local (no previous mode), tailscale, and public each end where the brief says, with the loud line naming the mode.
  const dir = mkdtempSync(join(tmpdir(), "setup-fallback-"));
  const fn = join(dir, "fn.sh");
  writeFileSync(fn, `set -eu\n${body}\n`);
  // It ends the run (exit 1: the switch failed), so capture the output whatever the status.
  const run = (fwPrev: string) => {
    try { return execFileSync("bash", ["-c", `
    . ${JSON.stringify(fn)}
    ENVF=${JSON.stringify(join(dir, ".env"))}
    OWNER_EMAIL=alice@example.com OWNER_NAME=Alice PW= U=alice REPO=${JSON.stringify(dir)} SRC=${JSON.stringify(dir)} DRY=0 NO_FALLBACK=0 UNATTENDED=1
    CF_DOMAIN=example.com CF_BOARD=board.example.com CF_ADMIN=signin.example.com
    FW_PREV=${JSON.stringify(fwPrev)}
    setup_link() { echo "AIDENHQ_SETUP_URL=http://localhost:3120/setup?token=t" >> ${JSON.stringify(join(dir, "calls"))}; }
    owner_link() { echo "owner_link:$BOARD_URL" >> ${JSON.stringify(join(dir, "calls"))}; }
    phase() { :; }
    instance_on_main() { echo "instance_on_main" >> ${JSON.stringify(join(dir, "calls"))}; }
    fall_back_local() { echo "fall_back_local:$1" >> ${JSON.stringify(join(dir, "calls"))}; EXPOSURE=local; PUBLIC=0; BOARD_URL=http://localhost:3121; ADMIN_URL=http://localhost:3120; }
    back_to_local() { echo "back_to_local" >> ${JSON.stringify(join(dir, "calls"))}; }
    board_origins_keep() { echo "board_origins_keep" >> ${JSON.stringify(join(dir, "calls"))}; }
    set_instance_exposure() { echo "setting:$1" >> ${JSON.stringify(join(dir, "calls"))}; }
    set_env() { echo "env:$1=$2" >> ${JSON.stringify(join(dir, "calls"))}; }
    as_user() ( echo "as_user:\${*: -1}" >> ${JSON.stringify(join(dir, "calls"))}; )
    finish_apply() { echo "finish_apply" >> ${JSON.stringify(join(dir, "calls"))}; }
    enable_units() { echo "enable_units" >> ${JSON.stringify(join(dir, "calls"))}; }
    systemctl() { :; }
    run() { echo "run:$*" >> ${JSON.stringify(join(dir, "calls"))}; }
    restore_after_failed_switch "the apply failed (above)"
  `], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); } catch (e) { assert.equal((e as { status?: number }).status, 1, "the run ends: the switch failed"); return String((e as { stdout?: string }).stdout ?? ""); }
  };
  writeFileSync(join(dir, ".env"), "");
  const local = run("");
  assert.match(local, /SETUP ENDED ON LOCAL MODE/);
  assert.match(local, /--exposure cloudflare --domain example\.com/);
  const localCalls = readFileSync(join(dir, "calls"), "utf8");
  assert.match(localCalls, /instance_on_main\nfall_back_local:.*\nback_to_local\nfinish_apply\nenable_units\nAIDENHQ_SETUP_URL=/,
    "local's restore finishes the first install, units included, before it mints the first-run link");
  writeFileSync(join(dir, "calls"), "");
  writeFileSync(join(dir, ".env"), "");
  const ts = run("tailscale");
  assert.match(ts, /SETUP ENDED ON LOCAL MODE/, "a tailscale host goes local too");
  assert.match(readFileSync(join(dir, "calls"), "utf8"), /fall_back_local:.*\nback_to_local/);
  assert.match(readFileSync(join(dir, "calls"), "utf8"), /^AIDENHQ_SETUP_URL=/m, "a host that ended on local gets local's first-run link");
  writeFileSync(join(dir, "calls"), "");
  writeFileSync(join(dir, ".env"), "AIDENHQ_PUBLIC_IP=203.0.113.7\n");
  const pub = run("public");
  assert.match(pub, /SETUP ENDED ON PUBLIC MODE/);
  assert.match(pub, /https:\/\/203\.0\.113\.7/);
  const calls = readFileSync(join(dir, "calls"), "utf8");
  assert.match(calls, /setting:public/);
  assert.match(calls, /env:AIDENHQ_EXPOSURE=public/);
  assert.match(calls, /as_user:--force/, "public re-applies through the apply");
  assert.match(calls, /run:env AIDENHQ_EXPOSURE=public AIDENHQ_NO_TAILSCALE=1/, "its firewall opens after the apply");
  assert.match(calls, /env:AIDENHQ_ADMIN_URL=https:\/\/203\.0\.113\.7:8446\nboard_origins_keep\n/, "the restored board origin is kept for sign-in (AIDENHQ_BOARD_ORIGINS)");
  assert.match(calls, /as_user:--force[\s\S]*finish_apply[\s\S]*enable_units/, "the first install, units included, is finished after the restoring apply");
  assert.doesNotMatch(calls, /fall_back_local|back_to_local/, "public is restored through its own path, not local's");
  // The restore ends the run, so the normal ending's owner call is never reached: a first install that ended on public is
  // in the same shape as one that ended on local (no account yet), so it gets the link too.
  assert.match(calls, /enable_units\nAIDENHQ_SETUP_URL=/, "a fresh install is given its way in on the restored address");
  assert.doesNotMatch(calls, /owner_link:/, "unattended prints the bare URL, as the installer's handover reads");
  // It ends the run: setup does not fall through into compose and the normal end-of-run setup link as if the switch had
  // worked. A local ending is different: a fresh install has no owner account, so the board behind its SSH tunnel has no way
  // in without a first-run link -- setup mints one for it (setup_link), and only for local.
  assert.match(localCalls, /enable_units\nAIDENHQ_SETUP_URL=http:\/\/localhost:3120\/setup/, "the link is minted for local after the install is finished");
  assert.equal((localCalls.match(/^AIDENHQ_SETUP_URL=/gm) ?? []).length, 1, "one first-run link");
  assert.match(localCalls, /^AIDENHQ_SETUP_URL=/m);
  // A failing step in the restore must stop it, not be masked by the next success. errexit is off inside a subshell that is
  // A failing step in the restore must stop it, not be masked by the next success. errexit is off inside a subshell that is
  // the left of `||` (bash keeps it off there), so the restore runs the subshell under `if ! ( … )`: a failed first-install
  // finalization must die with its own message, never announce a mode over an install that did not finish. Die by exiting
  // with a distinct status (rather than the harness `exit`), so a masked failure would fall through to "SETUP ENDED".
  const failRun = (fwPrev: string) => {
    // The real finish_apply, with its first `docker compose up` failing and the later ones succeeding: a masked failure would
    // let the restore announce local mode over an install that never finished. It is spliced into the script before bash
    // parses it (a heredoc here would dry-run a template that does not exist yet).
    const finish = src.slice(src.indexOf("finish_apply() {"), src.indexOf("\n}\n", src.indexOf("finish_apply() {")) + 2);
    // So the first step that fails is the compose up in the middle, not the company-id lookup before it.
    mkdirSync(join(dir, "config"), { recursive: true });
    writeFileSync(join(dir, "config", "system.yaml"), "paperclip:\n  company_id: 11111111-1111-1111-1111-111111111111\n");
    const script = `
    . ${JSON.stringify(fn)}
    ENVF=${JSON.stringify(join(dir, ".env"))}
    OWNER_EMAIL=alice@example.com OWNER_NAME=Alice PW= U=alice REPO=${JSON.stringify(dir)} SRC=${JSON.stringify(dir)} DRY=0 NO_FALLBACK=0
    CF_DOMAIN=example.com CF_BOARD=board.example.com CF_ADMIN=signin.example.com
    FW_PREV=${JSON.stringify(fwPrev)}
    instance_on_main() { :; }
    fall_back_local() { EXPOSURE=local; PUBLIC=0; BOARD_URL=http://localhost:3121; ADMIN_URL=http://localhost:3120; }
    back_to_local() { :; }
    set_instance_exposure() { :; }
    as_user() ( echo "as_user:$*" >&2; case "$*" in *"compose up -d --remove-orphans"*) return 9 ;; esac; )
    set_env() { :; }
    die() { echo "$*" >&2; exit 3; }
    run() { :; }
    systemctl() { :; }
    ${finish}
    enable_units() { echo "reached-after-failed-step" >&2; }
    restore_after_failed_switch "the apply failed (above)"
    `;
    try { execFileSync("bash", ["-c", script], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); } catch (e) {
      return { status: (e as { status?: number }).status, out: String((e as { stdout?: string }).stdout ?? "") + String((e as { stderr?: string }).stderr ?? "") };
    }
    return { status: 0, out: "" };
  };
  writeFileSync(join(dir, ".env"), "");
  const failedFinish = failRun("");
  assert.equal(failedFinish.status, 3, `a failed finish must die, not be masked by enable_units\n${failedFinish.out}`);
  assert.match(failedFinish.out, /could not be finished/);
  assert.doesNotMatch(failedFinish.out, /SETUP ENDED ON LOCAL MODE/, "a failed restore never reports a usable mode");
  assert.doesNotMatch(failedFinish.out, /reached-after-failed-step/, "the step after the failure never runs");
});

// A cloudflare switch writes app_login password (doors sign in on the admin listener). When its apply fails the fallback
// runs set_instance_exposure for the previous mode in the same setup process, which restores what the instance had (unset,
// the Access default, included) in the same commit as settings.exposure. A switch *to* cloudflare keeps password.
test("a failed switch back from cloudflare restores the previous app_login, unset included", () => {
  const src = readFileSync(setup, "utf8");
  // Anchored at a line start: "set_instance_setting() {" also contains "inst_setting() {".
  const pick = (name: string) => src.slice(src.indexOf("\n" + name + "() {") + 1, src.indexOf("\n}\n", src.indexOf("\n" + name + "() {")) + 2);
  const dir = mkdtempSync(join(tmpdir(), "setup-applogin-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } }).trim();
  g("init", "-q", "--bare", "-b", "main", "i.git");
  g("clone", "-q", "i.git", "w");
  const w = join(dir, "w");
  const wg = (...a: string[]) => execFileSync("git", a, { cwd: w, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } }).trim();
  const fn = join(dir, "fn.sh");
  writeFileSync(fn, `set -eo pipefail\n${pick("inst_setting")}\n${pick("set_instance_setting")}\n${pick("set_instance_exposure")}\n`);
  // The same process, as setup runs it: a switch to cloudflare, then the failed apply's fallback to `back` (public or local).
  const run = (from: string, back: string) => {
    writeFileSync(join(w, "instance.yaml"), from);
    wg("add", "-A"); wg("commit", "-qm", `from ${back}`); wg("push", "-q", "origin", "HEAD:main");
    execFileSync("bash", ["-c", `INST=${JSON.stringify(w)}; DRY=0; CF_DOMAIN=example.com; CF_BOARD=board.example.com; CF_ADMIN=signin.example.com; CF_APPS=apps.example.com; CF_TUNNEL=11111111-1111-1111-1111-111111111111; DOMAIN_ARG=; EXPOSURE=; SETTING_CHANGED=0; export INST DRY CF_DOMAIN CF_BOARD CF_ADMIN CF_APPS CF_TUNNEL
      as_user() { "$@"; }
      . ${JSON.stringify(fn)}
      set_instance_exposure cloudflare "switch"
      set_instance_exposure ${back} "cloudflare mode isn't working"`], { cwd: w, stdio: ["ignore", "pipe", "pipe"] });
    return readFileSync(join(w, "instance.yaml"), "utf8");
  };
  // Cloudflare Access (the default: no app_login line) -> back to public: no app_login is left behind.
  const back = run("settings:\n  exposure: public\n", "public");
  assert.match(back, /^  exposure: public$/m);
  assert.doesNotMatch(back, /^  app_login:/m, "the Access default is restored by leaving the line out");
  // A front door (header-jwt) -> back to public: exactly that value, not password.
  assert.match(run("settings:\n  exposure: public\n  app_login: header-jwt\n", "public"), /^  app_login: header-jwt$/m);
  // The local fallback restores it too.
  assert.doesNotMatch(run("settings:\n  exposure: public\n", "local"), /^  app_login:/m);
  // And the switch itself still writes password for cloudflare (no fallback after it).
  writeFileSync(join(w, "instance.yaml"), "settings:\n  exposure: public\n");
  wg("add", "-A"); wg("commit", "-qm", "cf"); wg("push", "-q", "origin", "HEAD:main");
  execFileSync("bash", ["-c", `INST=${JSON.stringify(w)}; DRY=0; CF_DOMAIN=example.com; CF_BOARD=board.example.com; CF_ADMIN=signin.example.com; CF_APPS=apps.example.com; CF_TUNNEL=11111111-1111-1111-1111-111111111111; DOMAIN_ARG=; EXPOSURE=; SETTING_CHANGED=0; export INST DRY CF_DOMAIN CF_BOARD CF_ADMIN CF_APPS CF_TUNNEL
    as_user() { "$@"; }
    . ${JSON.stringify(fn)}
    set_instance_exposure cloudflare "switch"`], { cwd: w, stdio: ["ignore", "pipe", "pipe"] });
  assert.match(readFileSync(join(w, "instance.yaml"), "utf8"), /^  app_login: password$/m);
});

// A fresh cloudflare install has no settings.edge; the switch makes one (no Access audience), and a failed switch's return to
// public restores the previous app_login. Left together, the default Access login would refuse that edge block for its missing
// audience (scripts/edge.ts) and the restore would not compile: the switch's own edge block goes back with the app_login it made.
test("a failed switch away from a fresh cloudflare install removes the edge block it created", () => {
  const src = readFileSync(setup, "utf8");
  const pick = (name: string) => src.slice(src.indexOf("\n" + name + "() {") + 1, src.indexOf("\n}\n", src.indexOf("\n" + name + "() {")) + 2);
  const dir = mkdtempSync(join(tmpdir(), "setup-edge-"));
  const opt = { cwd: dir, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } };
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", "i.git"], opt);
  execFileSync("git", ["clone", "-q", "i.git", "w"], opt);
  const w = join(dir, "w"), g = (...a: string[]) => execFileSync("git", a, { ...opt, cwd: w, encoding: "utf8" }).trim();
  writeFileSync(join(w, "instance.yaml"), "settings:\n  exposure: public\n");
  g("add", "-A"); g("commit", "-qm", "public"); g("push", "-q", "origin", "HEAD:main");
  const fn = join(dir, "fn.sh");
  writeFileSync(fn, `set -eo pipefail\n${pick("inst_setting")}\n${pick("set_instance_setting")}\n${pick("set_instance_exposure")}\n`);
  // One process, as setup runs it: the switch, then the failed apply's fallback to public.
  execFileSync("bash", ["-c", `INST=${JSON.stringify(w)}; DRY=0; CF_DOMAIN=example.com; CF_BOARD=board.example.com; CF_ADMIN=signin.example.com; CF_APPS=apps.example.com; CF_TUNNEL=11111111-1111-1111-1111-111111111111; DOMAIN_ARG=; EXPOSURE=; SETTING_CHANGED=0; export INST DRY CF_DOMAIN CF_BOARD CF_ADMIN CF_APPS CF_TUNNEL
    as_user() { "$@"; }
    . ${JSON.stringify(fn)}
    set_instance_exposure cloudflare "switch"
    set_instance_exposure public "cloudflare mode isn't working"`], { cwd: w, stdio: ["ignore", "pipe", "pipe"] });
  const back = readFileSync(join(w, "instance.yaml"), "utf8");
  assert.doesNotMatch(back, /^  edge:/m, "the block the switch made goes back with app_login");
  assert.doesNotMatch(back, /^  app_login:/m);
});

// The failed switch's apply can leave the instance checkout detached at its own local revert. instance_on_main must put it
// back on main at origin's tip first: settings.exposure committed on a detached HEAD never reaches main, and the re-apply
// then compiles the failed mode over a .env that says the previous one.
test("a detached instance checkout is put back on main before a failed switch is restored", () => {
  const src = readFileSync(setup, "utf8");
  const start = src.indexOf("instance_on_main() {");
  assert.ok(start > 0, "instance_on_main is defined");
  const body = src.slice(start, src.indexOf("\n}\n", start) + 3);
  const dir = mkdtempSync(join(tmpdir(), "setup-onmain-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } }).trim();
  g("init", "-q", "--bare", "-b", "main", join(dir, "i.git"));
  g("clone", "-q", join(dir, "i.git"), join(dir, "w"));
  const w = join(dir, "w");
  const wg = (...a: string[]) => execFileSync("git", a, { cwd: w, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } }).trim();
  writeFileSync(join(w, "instance.yaml"), "settings:\n  exposure: public\n");
  wg("add", "-A"); wg("commit", "-q", "-m", "public"); wg("push", "-q", "origin", "HEAD:main");
  // Main moves on (another commit) while this checkout is detached at its own revert of the switch.
  const i1 = wg("rev-parse", "HEAD");
  wg("checkout", "-q", "--detach", i1);
  writeFileSync(join(w, "instance.yaml"), "settings:\n  exposure: cloudflare\n");
  wg("commit", "-qam", "revert: cloudflare");
  g("clone", "-q", join(dir, "i.git"), join(dir, "other"));
  const o = join(dir, "other");
  execFileSync("bash", ["-c", "printf 'settings:\\n  exposure: public\\n  company_name: acme\\n' > instance.yaml && git add -A && git -c user.name=t -c user.email=t@example.com commit -qm main-moved && git push -q origin HEAD:main"], { cwd: o });
  const mainTip = execFileSync("git", ["rev-parse", "origin/main"], { cwd: o, encoding: "utf8" }).trim();
  const fn = join(dir, "fn.sh");
  writeFileSync(fn, `set -eu\n${body}\n`);
  execFileSync("bash", ["-c", `. ${JSON.stringify(fn)}; INST=${JSON.stringify(w)}; as_user() { "$@"; }; die() { echo "die: $*" >&2; exit 1; }; instance_on_main`], { cwd: w, stdio: ["ignore", "pipe", "pipe"] });
  assert.equal(wg("rev-parse", "HEAD"), mainTip, "the checkout is on main at origin's tip");
  assert.equal(wg("symbolic-ref", "--short", "HEAD"), "main", "on a branch, not detached");
  assert.match(readFileSync(join(w, "instance.yaml"), "utf8"), /company_name: acme/, "origin's commit came in");
});
