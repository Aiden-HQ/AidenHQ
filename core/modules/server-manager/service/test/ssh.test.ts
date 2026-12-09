// The transport, driven by a stand-in `ssh` that records its argv and answers like a host: one test spawns a real stand-in binary (the argv and key-file path), the rest answer in process. Nothing here leaves the
// machine: the key in these tests is generated text, never a real one, and the assertion that matters is that it never shows up in
// a command line, an error or a returned value.
import { setDefaultTimeout, test } from "bun:test";

setDefaultTimeout(30_000);
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Connection, HostKeyChanged, TIMEOUTS, scrub, withConnection, type ExecResult, type Keys, type SshMachine, type Transport } from "../src/ssh.ts";

// An SSH key's text as a test sees it: the PEM banner is split so the literal never looks like a key to a secret scanner
// (services/board/test/page-secrets.test.ts does the same), and the body is a base64 fragment, not a key.
const PEM_HEAD = ["-----BEGIN", "OPENSSH", "PRIVATE KEY-----"].join(" ");
const PEM_END = ["-----END", "OPENSSH", "PRIVATE KEY-----"].join(" ");
const KEY = `${PEM_HEAD}\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAB\n${PEM_END}\n`;
const PIN = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const OLD_PIN = `SHA256:${"B".repeat(43)}`;

const machine: SshMachine = { name: "vm-one", address: "vm-one", port: 22, user: "user", key: "vm-one-key", expected_fingerprint: "" };
const keys = (): Keys => ({ "vm-one-key": { private_key: KEY } });
const OS_RELEASE = 'PRETTY_NAME="Ubuntu 24.04.3 LTS"\nID=ubuntu\nVERSION_ID="24.04"\nVERSION_CODENAME=noble\n';
const PIN_LINE = "host ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n";

function tmp() {
  const dir = mkdtempSync(join(tmpdir(), "sm-ssh-"));
  mkdirSync(join(dir, "tmp"));
  return dir;
}

/** A stand-in ssh that is a real spawned binary (a shell script: the process boundary is what this proves, not a runtime's start-up). */
function spawnedTransport(dir: string, silent = false): { transport: Transport; calls: () => string[][] } {
  const log = join(dir, "calls.log");
  const bin = join(dir, "ssh");
  // A silent host never answers: the process only sleeps, so the real timer has to kill it.
  writeFileSync(bin, silent ? "#!/bin/sh\nexec sleep 30\n" : `#!/bin/sh\nprintf '%s\\037' "$@" >> '${log}'; printf '\\n' >> '${log}'
for a in "$@"; do case "$a" in UserKnownHostsFile=*) f="\${a#UserKnownHostsFile=}"; [ -e "$f" ] || printf '%s\\n' '${PIN_LINE.trim()}' > "$f";; esac; done
for last; do :; done
case "$last" in *os-release*) printf '%s' '${OS_RELEASE}';; esac
exit 0
`);
  chmodSync(bin, 0o755);
  const keygen = join(dir, "ssh-keygen");
  writeFileSync(keygen, `#!/bin/sh
for last; do :; done
[ -s "$last" ] || exit 1
printf '256 ${PIN} host (ED25519)\\n'
`);
  chmodSync(keygen, 0o755);
  return {
    transport: { config: { stateDir: join(dir, "state"), tmpDir: join(dir, "tmp"), sshBin: bin, keygenBin: keygen, env: {} } },
    calls: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => l.split("\x1f").filter(Boolean)) : []),
  };
}

/** The same stand-in answering in process (the transport's `run` seam), as `mode` says. */
function fakeTransport(dir: string, mode: "ok" | "changed" | "denied" = "ok"): { transport: Transport; calls: string[][] } {
  const calls: string[][] = [];
  const done = (code: number, stdout = "", stderr = ""): ExecResult => ({ code, stdout, stderr });
  const run = async (bin: "ssh" | "ssh-keygen", args: string[]): Promise<ExecResult> => {
    if (bin === "ssh-keygen") {
      let text = "";
      try { text = readFileSync(args[args.length - 1]!, "utf8"); } catch { return done(1); }
      if (!text.trim()) return done(1);
      // A pin file holding OLDKEY stands for a key pinned on an earlier day: its fingerprint differs from what the host presents now.
      return done(0, `256 ${text.includes("OLDKEY") ? OLD_PIN : PIN} host (ED25519)\n`);
    }
    calls.push(args);
    const pinned = args.find((a) => a.startsWith("UserKnownHostsFile="))?.split("=")[1];
    // The host key is exchanged and recorded before authentication, so the scan (and any failing login) leaves it pinned.
    if (pinned && !existsSync(pinned)) writeFileSync(pinned, PIN_LINE);
    if (mode === "changed") return done(255, "", "@@@@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@@@@\n");
    if (mode === "denied") return done(255, "", "user@host: Permission denied (publickey).\n");
    return done(0, args[args.length - 1]!.includes("os-release") ? OS_RELEASE : "");
  };
  return { transport: { config: { stateDir: join(dir, "state"), tmpDir: join(dir, "tmp"), env: {} }, run }, calls };
}

test("a real ssh process gets batch mode, the run's frozen pin copy and the key by path only; the key file is 0600 and gone after", async () => {
  const dir = tmp();
  const { transport: t, calls } = spawnedTransport(dir);
  let keyPath = "";
  const out = await withConnection(t, machine, keys(), async (c, pin) => {
    assert.equal(pin.firstPinned, true);
    assert.equal(pin.fingerprint, PIN);
    // A Debian name=version with ~ and : reaches the host intact, each as one shell word (`~` cannot become a home directory).
    await c.exec(["apt-get", "install", "--only-upgrade", "openssl=3.0.11-1~deb12u2", "libssl3=1:3.0.11-1~deb12u2"]);
    const stdout = (await c.exec(["cat", "/etc/os-release"])).stdout;
    const open = calls()[1]!;
    keyPath = open.find((a, i, all) => all[i - 1] === "-i")!;
    assert.equal(statSync(keyPath).mode & 0o777, 0o600);
    assert.ok(keyPath.startsWith(join(dir, "tmp")), "the key is written in the tmpfs");
    return stdout;
  });
  assert.match(out, /Ubuntu 24.04.3 LTS/);
  assert.equal(existsSync(keyPath), false, "the key file is unlinked in a finally");
  // The host key is read without authenticating first, then the connection itself, then each command on it.
  const [scan, open, install, os] = calls();
  assert.equal(calls().length, 4);
  const args = [...scan!, ...open!, ...os!];
  for (const o of ["BatchMode=yes", "ForwardAgent=no", "ForwardX11=no", "ClearAllForwardings=yes", "RequestTTY=no", `ConnectTimeout=${TIMEOUTS.connect}`, "IdentitiesOnly=yes"]) assert.ok(args.includes(o), `ssh runs with -o ${o}`);
  assert.ok(scan!.includes("PreferredAuthentications=none") && !scan!.includes("-i"), "the host key is read without offering the private key");
  assert.ok(scan!.includes("StrictHostKeyChecking=accept-new"), "the scan records what the host presents, in a throwaway file");
  assert.ok(!scan!.some((a) => /UserKnownHostsFile=.*known_hosts\/vm-one$/.test(a)), "the scan never writes the machine's pin before it is checked");
  for (const a of [open!, install!, os!]) {
    assert.ok(a.includes("StrictHostKeyChecking=yes"), "every connection refuses a changed key");
    assert.ok(a.some((x) => /UserKnownHostsFile=.*sm-[^/]+\/known_hosts$/.test(x)), "and checks the run's frozen copy, never the live file a re-pin could rewrite");
  }
  assert.ok(os!.slice(-3).join(" ").includes("user@vm-one"), "the command and target are the last words");
  assert.ok(!JSON.stringify(calls()).includes("BEGIN OPENSSH PRIVATE KEY") && !JSON.stringify(calls()).includes("b3BlbnNzaC1rZXk"), "not even the key's body is on a command line");
  const sent = install!.join(" ");
  assert.ok(sent.includes("openssl=3.0.11-1~deb12u2") || sent.includes("'openssl=3.0.11-1~deb12u2'"));
  assert.ok(` ${sent} `.includes(" 'openssl=3.0.11-1~deb12u2' ") && ` ${sent} `.includes(" 'libssl3=1:3.0.11-1~deb12u2' "), "a word with a shell-special character is quoted");
});

test("the host key decides before anything runs: a changed key, an unexpected first key and a re-pin are each judged against the right pin", async () => {
  // A pinned key that is no longer the one presented refuses the run and names both fingerprints.
  const changed = tmp();
  mkdirSync(join(changed, "state", "known_hosts"), { recursive: true });
  writeFileSync(join(changed, "state", "known_hosts", "vm-one"), "host ssh-ed25519 OLDKEY\n");
  await assert.rejects(() => withConnection(fakeTransport(changed, "changed").transport, machine, keys(), async () => "ran"), (e: Error) => {
    assert.ok(e instanceof HostKeyChanged);
    assert.match(e.message, /changed since it was pinned/);
    assert.ok(e.message.includes(OLD_PIN), "the pinned fingerprint is named");
    assert.ok(e.message.includes(PIN), "the presented fingerprint is named");
    assert.equal((e as HostKeyChanged).seen, PIN);
    return true;
  });

  // A first connection whose key is not the expected fingerprint refuses, tried once, with nothing run on it.
  const first = fakeTransport(tmp());
  await assert.rejects(() => withConnection(first.transport, { ...machine, expected_fingerprint: `SHA256:${"b".repeat(43)}` }, keys(), async () => "ran"), HostKeyChanged);
  assert.equal(first.calls.length, 1);

  // A re-pinned key connects even where a stale expected_fingerprint is still set: the pin is the authority.
  const repinned = tmp();
  mkdirSync(join(repinned, "state", "known_hosts"), { recursive: true });
  writeFileSync(join(repinned, "state", "known_hosts", "vm-one"), `host ssh-ed25519 ${PIN}\n`);
  assert.equal(await withConnection(fakeTransport(repinned).transport, { ...machine, expected_fingerprint: OLD_PIN }, keys(), async () => "ran"), "ran");

  // A re-pin during a run does not move the key that run's later commands are checked against.
  const dir = tmp();
  const { transport: t, calls } = fakeTransport(dir);
  const live = join(dir, "state", "known_hosts", "vm-one");
  await withConnection(t, machine, keys(), async (c) => {
    await c.exec(["cat", "/etc/os-release"]);
    writeFileSync(live, "replacement ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIReplaceReplaceReplaceReplaceReplaceRE\n");
    await c.exec(["apt-get", "--version"]);
    // Asserted while the run is open: the run's directory is unlinked when it closes.
    for (const a of calls.slice(-2)) {
      const kh = a.find((x) => x.startsWith("UserKnownHostsFile="))!;
      assert.ok(!kh.endsWith("known_hosts/vm-one"), "no command reads the live file a re-pin rewrites");
      const copy = kh.split("=")[1]!;
      assert.ok(readFileSync(copy, "utf8").includes("ssh-ed25519") && !readFileSync(copy, "utf8").includes("Replace"), "the frozen copy holds the key the run verified, not the one pinned mid-run");
    }
  });
});

test("a refusal says so in plain words and never echoes the key: a denied login, a missing key, a bad command word, a silent host, the closing even when the work throws", async () => {
  await assert.rejects(() => withConnection(fakeTransport(tmp(), "denied").transport, machine, keys(), async () => "ran"), (e: Error) => {
    assert.match(e.message, /login refused/);
    assert.ok(!e.message.includes("PRIVATE KEY"));
    return true;
  });

  const none = fakeTransport(tmp());
  await assert.rejects(() => withConnection(none.transport, machine, {}, async () => "ran"), /has no private key/);
  assert.equal(none.calls.length, 0);

  // The scan and the opening connection ran; the refused command did not.
  const bad = fakeTransport(tmp());
  await assert.rejects(() => withConnection(bad.transport, machine, keys(), async (c) => c.exec(["apt-get", "install", "a;reboot"])), /outside the allowed characters/);
  assert.equal(bad.calls.length, 2);

  // A connection that never answers is cut at the connect timeout, on the real process path, and the stalled child is killed.
  const connect = TIMEOUTS.connect;
  TIMEOUTS.connect = 0.02;
  try {
    await assert.rejects(() => withConnection(spawnedTransport(tmp(), true).transport, machine, keys(), async () => "ran"), /timed out/);
  } finally {
    TIMEOUTS.connect = connect;
  }

  // The key file is gone even when the work throws; a connection never opened writes none.
  const dir = tmp();
  const { transport: t, calls } = fakeTransport(dir);
  let keyPath = "";
  await assert.rejects(() => withConnection(t, machine, keys(), async () => {
    keyPath = calls[1]!.find((a, i, all) => all[i - 1] === "-i")!;
    throw new Error("boom");
  }), /boom/);
  assert.equal(existsSync(keyPath), false);
  const bare = mkdtempSync(join(tmpdir(), "sm-ssh-"));
  new Connection(machine, fakeTransport(bare).transport, keys()).close();
  assert.equal(existsSync(join(bare, "tmp")), false);

  // Every error string is scrubbed of the key, whole and line by line.
  assert.equal(scrub(`oops ${KEY} end`, KEY).includes("PRIVATE KEY"), false);
  assert.equal(scrub("line: b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAB", KEY).includes("b3BlbnNzaC1rZXktdjE"), false);
  assert.equal(scrub("nothing secret here", KEY), "nothing secret here");
});

test("an IPv6 address is passed bare, with the port on its own flag: never user@[addr] which ssh cannot resolve", async () => {
  const { transport: t, calls } = fakeTransport(tmp());
  await withConnection(t, { ...machine, address: "[2001:db8::1]", port: 2222 }, keys(), async (c) => c.exec(["true"]));
  const args = calls.at(-1)!;
  assert.ok(args.includes("user@2001:db8::1"), "the literal is passed without brackets");
  assert.deepEqual(args.slice(args.indexOf("-p"), args.indexOf("-p") + 2), ["-p", "2222"]);
  assert.ok(!calls.flat().some((a) => a.includes("[2001")), "the bracketed form is never passed");
});
