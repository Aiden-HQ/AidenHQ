import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { netPolicy, type AppMint } from "../src/modhost/index.ts";
import { localCodeHost } from "../src/sandbox/index.ts";
import type { ToolResult } from "../src/writes/index.ts";
import { fakeHttp } from "./fakes/http-vendor.ts";
import { hostWorld } from "./modhost-world.ts";
import { until } from "./until.ts";

// The real github module (core/modules/github) with GitHub's REST and GraphQL API pointed at one fake vendor: a copy of
// the module whose manifest names the fake as its base, GraphQL host and log host, and whose entry builds the module with
// the fake's address. The module's own code runs unchanged.

const GITHUB = new URL("../modules/github/", import.meta.url).pathname;
export const CONN = "github";

// `stubs`: other official modules beside it (a manifest body and, optionally, a worker entry), such as one declaring a
// `publish_scope`.
// `publish`: the install's publish settings (no computers run here: the launcher is unreachable), so PRs may open; `repos`:
// the folder of the local code host's bare repos (`local/<name>` is `<repos>/<name>.git`), which the kernel's git cache fetches.
// `review`: the AI reviewer, run between a destructive write's intent and its send (default: approve).
// `modules`: other real official modules loaded beside it unchanged (their tests left out), such as ship and code-review.
// `app`, `checker`: the install's GitHub App and the checker App, minted against the fake's address.
export async function githubWorld(o: { modules?: string[]; stubs?: Record<string, { manifest: string; main?: string; agent?: string; files?: Record<string, string> }>; localStubs?: Record<string, { manifest: string; main?: string; agent?: string; files?: Record<string, string> }>; publish?: { instanceRepo?: string; listed?: (repo: string) => boolean; repos?: string }; review?: () => Promise<void>; app?: (api: string) => AppMint; checker?: (api: string) => AppMint } = {}) {
  const vendor = await fakeHttp();
  const host = `127.0.0.1:${vendor.port}`;
  const root = mkdtempSync(join(tmpdir(), "ahq-github-"));
  const dir = join(root, "github");
  cpSync(GITHUB, dir, { recursive: true });
  const manifest = readFileSync(join(dir, "manifest.yaml"), "utf8")
    .replaceAll("base: https://api.github.com", `base: "${vendor.url}"`)
    .replace(/entry: src\/main\.ts/, "entry: src/test-main.ts")
    .replace("host: api.github.com", `host: "${host}"`)
    .replace(/\nhttp:\n {2}hosts:\n(?: {4}- .+\n)+/, `\nhttp:\n  hosts:\n    - "${host}"\n`);
  writeFileSync(join(dir, "manifest.yaml"), manifest);
  for (const name of o.modules ?? []) cpSync(new URL(`../modules/${name}/`, import.meta.url).pathname, join(root, name), { recursive: true, filter: (p) => !p.includes("/test") });
  // `localStubs`: the same, as the install's own (local) modules.
  const local = join(root, ".local");
  for (const [at, stubs] of [[root, o.stubs ?? {}], [local, o.localStubs ?? {}]] as const) {
    for (const [name, stub] of Object.entries(stubs)) {
      mkdirSync(join(at, name, "src"), { recursive: true });
      writeFileSync(join(at, name, "manifest.yaml"), `protocol: 2\nname: ${name}\ntitle: ${name}\ndescription: A stand-in for the ${name} module.\n${stub.manifest}\n`);
      if (stub.main) writeFileSync(join(at, name, "src", "main.ts"), stub.main);
      for (const [file, text] of Object.entries(stub.files ?? {})) {
        mkdirSync(dirname(join(at, name, file)), { recursive: true });
        writeFileSync(join(at, name, file), text);
      }
      if (stub.agent) {
        mkdirSync(join(at, name, "agents", stub.agent), { recursive: true });
        writeFileSync(join(at, name, "agents", stub.agent, "AGENTS.md"), "A stand-in agent.\n");
      }
    }
  }
  writeFileSync(join(dir, "src", "test-main.ts"), `import { github } from "./main.ts";\nexport default github({ rest: ${JSON.stringify(vendor.url)} });\n`);
  const h = await hostWorld({
    dirs: { official: root, ...(o.localStubs ? { local } : {}) },
    livenessMs: 10_000,
    // The AI reviewer approves every destructive write here: what reaches GitHub is under test, not the review.
    review: async () => (await o.review?.(), { decision: "approve", reason: "test" }),
    net: netPolicy({ allow: [host], allowHttp: true }),
    credentials: { [`${CONN}/default`]: { authorization: "Bearer token-gh" } },
    ...(o.app || o.checker ? { mints: { ...(o.app ? { install: o.app(vendor.url) } : {}), ...(o.checker ? { checker: o.checker(vendor.url) } : {}) } } : {}),
    ...(o.publish
      ? {
          code: {
            launcher: { url: "http://127.0.0.1:9", key: () => "k", boxUrl: "http://127.0.0.1:9" },
            codeHost: localCodeHost(o.publish.repos ?? join(root, "repos")),
            dataDir: join(root, "data"),
            scope: { listed: (repo: string) => o.publish?.listed?.(repo) ?? true, agentsOrgs: () => [] },
            publish: { instanceRepo: () => o.publish?.instanceRepo, productRepo: () => undefined, platform: () => false, securityPrs: () => undefined },
            price: () => "unlisted" as const,
            openrouterKey: () => undefined,
            image: () => "img",
          },
        }
      : {}),
  });
  await h.host.credentials.put(CONN, "default", { access_token: "token-gh" });
  await h.host.refresh();
  const loaded = await h.q("select state, why from core.modules where name = 'github'");
  if (loaded[0]?.state !== "loaded") throw new Error(`github did not load: ${String(loaded[0]?.why)}`);
  const agent = await h.agent("assistant");
  await h.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) select workspace_id, $2, connection, tool from core.tools where workspace_id = $1 and connection like 'github%'", [h.ws, agent]);
  const call = async (tool: string, args: unknown, connection = CONN): Promise<ToolResult> => {
    let result: ToolResult | undefined;
    h.bodies.set(agent, async (a) => ((result = await a.tool(tool, { connection, tool, args })), {}));
    await h.task(agent);
    return until(`${tool} to answer`, async () => result, 20_000);
  };
  const setting = async (key: string, value: unknown) => {
    const subject = { kind: "setting" as const, key };
    const rev = (await h.core.settings.read(h.ws, [subject]))[0]?.rev ?? 0;
    const r = await h.core.settings.ownerSave(h.ws, h.ownerId, [{ subject, value, base: rev }], "board");
    if ("kind" in r && r.kind === "refused") throw new Error(`setting ${key}: ${JSON.stringify(r)}`);
  };
  return {
    h,
    vendor,
    agent,
    call,
    setting,
    async close() {
      await h.close();
      await vendor.close();
    },
  };
}
export type GithubWorld = Awaited<ReturnType<typeof githubWorld>>;
