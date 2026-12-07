import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { netPolicy } from "../../src/modhost/index.ts";
import { fakeHttp } from "../fakes/http-vendor.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";

// GitHub's write line: a 2xx answer proves the write only when it holds no GraphQL `errors` list; an empty body (a 204) does.
// The real github module runs unchanged, its API pointed at a fake.

let h: HostWorld | undefined;
let vendor: Awaited<ReturnType<typeof fakeHttp>> | undefined;
afterEach(async () => {
  await h?.close();
  await vendor?.close();
  h = undefined;
  vendor = undefined;
}, 30_000);

test("a github write is delivered only when GitHub's answer holds no errors list", async () => {
  vendor = await fakeHttp();
  const host = `127.0.0.1:${vendor.port}`;
  const root = mkdtempSync(join(tmpdir(), "ahq-gh-"));
  cpSync(new URL("../../modules/github", import.meta.url).pathname, join(root, "github"), { recursive: true });
  const file = join(root, "github", "manifest.yaml");
  writeFileSync(file, readFileSync(file, "utf8").replace(/\nrequires:\n(?: {2}- [a-z-]+\n)+/, "\n").replaceAll("base: https://api.github.com", `base: "${vendor.url}"`).replace("    - api.github.com\n", `    - "${host}"\n`));
  const x = await hostWorld({ dirs: { official: root }, net: netPolicy({ allow: [host], allowHttp: true }), credentials: { "github/default": { authorization: "Bearer gho_test" } } });
  h = x;
  await x.q("update core.connections set status = 'connected' where workspace_id = $1 and name = 'github'", [x.ws]);
  let n = 0;
  const status = (): Promise<{ kind: string }> =>
    x.core.writes.ownerWrite(x.ws, { user: x.ownerId, key: `gh-${++n}`, connection: "github", tool: "github_commit_status", args: { repo: "acme/app", sha: "a".repeat(40), context: "aidenhq/review", state: "success", description: "ok" } });
  vendor.state.answer = () => ({ status: 201, body: { id: 1, state: "success" } });
  expect((await status()).kind).toBe("ok");
  vendor.state.answer = () => ({ status: 204, body: "" });
  expect((await status()).kind).toBe("ok");
  // A body that merely quotes the word is a string, not a key.
  vendor.state.answer = () => ({ status: 201, body: { description: 'saw "errors": [ in the log' } });
  expect((await status()).kind).toBe("ok");
  vendor.state.answer = () => ({ status: 200, body: { data: null, errors: [{ message: "Could not resolve to a node" }] } });
  expect((await status()).kind).toBe("unknown");
}, 60_000);
