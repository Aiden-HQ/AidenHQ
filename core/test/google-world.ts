import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentId } from "../src/kinds/index.ts";
import { netPolicy } from "../src/modhost/index.ts";
import type { ToolResult } from "../src/writes/index.ts";
import { fakeHttp } from "./fakes/http-vendor.ts";
import { writing } from "./fixture.ts";
import { hostWorld } from "./modhost-world.ts";
import { until } from "./until.ts";

// The real google module (core/modules/google) with every Google API pointed at one fake vendor: a copy of the module
// whose manifest names the fake as its base and whose entry builds the module with the fake's address. The module's own
// code runs unchanged.

const GOOGLE = new URL("../modules/google/", import.meta.url).pathname;
export const CONN = "google_workspace";

export async function googleWorld(o: { accounts?: string[]; scopes?: string[]; board?: string } = {}) {
  const vendor = await fakeHttp();
  const host = `127.0.0.1:${vendor.port}`;
  const root = mkdtempSync(join(tmpdir(), "ahq-google-"));
  const dir = join(root, "google");
  cpSync(GOOGLE, dir, { recursive: true });
  const manifest = readFileSync(join(dir, "manifest.yaml"), "utf8")
    .replace("base: https://www.googleapis.com", `base: "${vendor.url}"`)
    .replace(/entry: src\/main\.ts/, "entry: src/test-main.ts")
    // The API address moves to the fake; the scope URLs stay Google's (they name grants, not endpoints).
    .replace(/www\.googleapis\.com(?!\/auth\/)/g, host)
    .replace(/\n {4}hosts:\n(?: {6}- [a-z.]+\n)+/, "\n");
  writeFileSync(join(dir, "manifest.yaml"), manifest);
  const url = JSON.stringify(vendor.url);
  writeFileSync(join(dir, "src", "test-main.ts"), `import { google } from "./module.ts";\nexport default google({ www: ${url}, gmail: ${url}, docs: ${url}, sheets: ${url}, slides: ${url} });\n`);
  const accounts = o.accounts ?? ["work"];
  const h = await hostWorld({
    dirs: { official: root },
    livenessMs: 10_000,
    ...(o.board ? { board: o.board } : {}),
    // The AI reviewer approves every destructive write here: what reaches Google is under test, not the review.
    review: async () => ({ decision: "approve", reason: "test" }),
    net: netPolicy({ allow: [host], allowHttp: true }),
    credentials: Object.fromEntries(accounts.map((a) => [`${CONN}/${a}`, { authorization: `Bearer token-${a}` }])),
  });
  // The grant's scopes as the sign-in saved them: the executor's optional-scope check reads them without a refresh.
  for (const a of accounts) await h.host.credentials.put(CONN, a, { access_token: `token-${a}`, ...(o.scopes ? { scope: o.scopes.join(" ") } : {}) });
  await h.host.refresh();
  const loaded = await h.q("select state, why from core.modules where name = 'google'");
  if (loaded[0]?.state !== "loaded") throw new Error(`google did not load: ${String(loaded[0]?.why)}`);
  const agent = await h.agent("assistant");
  await h.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) select workspace_id, $2, connection, tool from core.tools where workspace_id = $1 and connection = $3", [h.ws, agent, CONN]);
  const call = async (tool: string, args: unknown, as: AgentId = agent): Promise<ToolResult> => {
    let result: ToolResult | undefined;
    h.bodies.set(as, writing(async (a) => ((result = await a.tool(tool, { connection: CONN, tool, args })), {})));
    await h.task(as);
    return until(`${tool} to answer`, async () => result, 20_000);
  };
  return {
    h,
    vendor,
    agent,
    call,
    async close() {
      await h.close();
      await vendor.close();
    },
  };
}
export type GoogleWorld = Awaited<ReturnType<typeof googleWorld>>;
