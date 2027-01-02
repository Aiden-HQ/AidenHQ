import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { netPolicy } from "../src/modhost/index.ts";
import type { ToolResult } from "../src/writes/index.ts";
import { fakeHttp } from "./fakes/http-vendor.ts";
import { writing } from "./fixture.ts";
import { hostWorld } from "./modhost-world.ts";
import { until } from "./until.ts";

// The real microsoft module (core/modules/microsoft) with Microsoft Graph pointed at a fake vendor: a copy of the module
// whose manifest names the fake as its base and file host, and whose entry builds the module with the fake's address.

const MICROSOFT = new URL("../modules/microsoft/", import.meta.url).pathname;
export const CONN = "microsoft_365";

export async function microsoftWorld() {
  const vendor = await fakeHttp();
  const host = `127.0.0.1:${vendor.port}`;
  const root = mkdtempSync(join(tmpdir(), "ahq-microsoft-"));
  const dir = join(root, "microsoft");
  cpSync(MICROSOFT, dir, { recursive: true });
  const manifest = readFileSync(join(dir, "manifest.yaml"), "utf8")
    .replace("base: https://graph.microsoft.com/v1.0", `base: "${vendor.url}/v1.0"`)
    .replace(/entry: src\/main\.ts/, "entry: src/test-main.ts")
    .replace(/\nhttp:\n {2}hosts:\n(?: {4}- .+\n)+/, `\nhttp:\n  hosts:\n    - "${host}"\n`);
  writeFileSync(join(dir, "manifest.yaml"), manifest);
  writeFileSync(join(dir, "src", "test-main.ts"), `import { microsoft } from "./main.ts";\nexport default microsoft({ graph: ${JSON.stringify(`${vendor.url}/v1.0`)} });\n`);
  const h = await hostWorld({
    dirs: { official: root },
    livenessMs: 10_000,
    // The AI reviewer approves every destructive write here: what reaches Graph is under test, not the review.
    review: async () => ({ decision: "approve", reason: "test" }),
    net: netPolicy({ allow: [host], allowHttp: true }),
    credentials: { [`${CONN}/default`]: { authorization: "Bearer token-ms" } },
  });
  await h.host.credentials.put(CONN, "default", { access_token: "token-ms" });
  await h.host.refresh();
  const loaded = await h.q("select state, why from core.modules where name = 'microsoft'");
  if (loaded[0]?.state !== "loaded") throw new Error(`microsoft did not load: ${String(loaded[0]?.why)}`);
  const agent = await h.agent("assistant");
  await h.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) select workspace_id, $2, connection, tool from core.tools where workspace_id = $1 and connection = $3", [h.ws, agent, CONN]);
  const call = async (tool: string, args: unknown): Promise<ToolResult> => {
    let result: ToolResult | undefined;
    h.bodies.set(agent, writing(async (a) => ((result = await a.tool(tool, { connection: CONN, tool, args })), {})));
    await h.task(agent);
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
export type MicrosoftWorld = Awaited<ReturnType<typeof microsoftWorld>>;
