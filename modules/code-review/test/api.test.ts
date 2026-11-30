// The service's HTTP API: POST /reviews is the ship module's ask on a fork it adopted (its own token, the kernel says whose);
// any other token is refused. The summary lands on the adoption's task.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { handler } from "../service/src/api.ts";
import { configTools } from "../service/src/config-tool.ts";
import { readConfig } from "../service/src/config.ts";

test("POST /reviews with the ship module's own token: a one-off of that PR, its summary on the adoption's task; any other token is refused", async () => {
  const run = async (auth) => {
    const asked = [];
    let status = 0;
    const engine = { oneoff: async (b, a) => (asked.push([b, a]), [{ id: "cr-1" }]) };
    const res = { writeHead: (s) => ((status = s), res), end: () => res };
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ pr_url: "https://github.com/acme/payments/pull/7", task: "t-9", combos: [{ engine: "x" }] }))]), { method: "POST", url: "/reviews", headers: { authorization: auth } });
    await handler(engine, async (a, module) => a === "Bearer ship-token" && module === "ship")(req, res);
    return { status, asked };
  };
  assert.deepEqual((await run("Bearer ship-token")).asked, [[{ pr_url: "https://github.com/acme/payments/pull/7" }, { requester: "Ship", task: "t-9" }]]);
  assert.deepEqual(await run("Bearer other"), { status: 401, asked: [] });
});

test("code_review_combos: the tier's mandatory combos for the change's files (a repo nobody watches gets the default entry's)", async () => {
  const tool = configTools({ entry: (repo) => readConfig(JSON.stringify({ repos: [{ repo }] })).repos[0]! } as never).find((t) => t.name === "code_review_combos")!;
  const ask = (files) => tool.run({ repo: "Acme/App", base: "main", files }, { agent: "engineer", roles: [] }) as Promise<{ tier: string; on_open: { model: string }[]; on_push: unknown[] }>;
  const small = await ask([{ path: "src/a.ts", additions: 3, deletions: 1 }]);
  assert.equal(small.tier, "trivial");
  assert.equal(small.on_open.length, 1);
  assert.equal((await ask([{ path: "src/a.ts", additions: 100, deletions: 0 }])).tier, "standard");
  assert.equal((await ask([{ path: ".github/ci.yml", additions: 1, deletions: 0 }])).tier, "sensitive");
});
