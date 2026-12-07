// Image build check: the pinned tdl and prebuilt-tdlib load libtdjson in this image and TDLib opens a database and reports its first
// authorization state. It fails the build when the native library does not load (a wrong architecture, a missing glibc symbol), which
// a release would otherwise only find when an owner's session failed to open. Nothing is sent: the credentials are placeholders.
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const tdl = require("tdl");
const { getTdjson } = require("prebuilt-tdlib");

const dir = mkdtempSync(join(tmpdir(), "tdlib-smoke-"));
tdl.configure({ tdjson: getTdjson() });
const client = tdl.createClient({ apiId: 1, apiHash: "0".repeat(32), databaseDirectory: dir, filesDirectory: join(dir, "files"), databaseEncryptionKey: Buffer.alloc(32).toString("base64"), tdlibParameters: { use_message_database: false, use_file_database: false } });
let finished = false;
const done = (code, msg) => {
  if (finished) return;
  finished = true;
  console.log(msg);
  void client.close().catch(() => undefined).finally(() => {
    rmSync(dir, { recursive: true, force: true });
    process.exit(code);
  });
};
const timer = setTimeout(() => done(1, "tdlib did not report an authorization state within 30 s"), 30_000);
client.on("error", (e) => {
  clearTimeout(timer);
  done(1, `tdlib failed: ${String(e)}`);
});
client.on("update", (u) => {
  if (u._ !== "updateAuthorizationState") return;
  clearTimeout(timer);
  done(0, `tdlib loaded: ${u.authorization_state._}`);
});
