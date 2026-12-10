import pg from "pg";
import { z } from "zod";
import { loadConfig } from "../../src/config/index.ts";
import { pingParent } from "../../src/proc/index.ts";
import { WorkspaceId } from "../../src/kinds/index.ts";
import { startCore } from "../../src/runtime/index.ts";
import { fakeVendor } from "../fixtures/fake-source.ts";
import { memVault, testDecl } from "../sources-fixture.ts";
import { inStep } from "./latch.ts";

// A worker process for the sources restart test: the real runner over a fixed vendor (forty messages at a fixed time,
// five to a page), with the clock set just before them. Every fetch bumps a counter and waits at its latch, so the test
// can kill the process before a page commits. Fetches of a direct live poll also wait at their own latch.
const env = z.object({ DATABASE_URL: z.string(), WS: z.string(), BASE: z.coerce.number(), HISTORY: z.string().optional() }).parse(process.env);
const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 2 });
// The clock is set before the messages (a first sync reads them live) or, for HISTORY, after them (a history walk reads them).
const offsetMs = env.BASE + (env.HISTORY ? 120_000 : -60_000) - Date.now();
const now = () => new Date(Date.now() + offsetMs);
const vendor = fakeVendor({ cursor: "time", overlapMs: 3_600_000, pageSize: 5, now });
for (let i = 0; i < 40; i++) vendor.add("c1", `m${String(i).padStart(2, "0")}`, env.BASE + i * 1000);
const fetch = vendor.calls.fetch;
vendor.calls.fetch = async (...a) => {
  const n = z.number().parse((await pool.query("insert into public.test_counts values ('fetch', 1) on conflict (name) do update set n = test_counts.n + 1 returning n")).rows[0]?.n);
  await inStep(pool, `fetch:${n}`);
  // A live poll is a direct claim, not an engine run: its fetches count apart (`live:1`, `live:2`, ...), so a test can stop one mid-page.
  const direct = (await pool.query("select 1 from core.source_scopes where live_run like 'direct:%'")).rowCount;
  if (direct) await inStep(pool, `live:${++liveFetches}`);
  return fetch(...a);
};
let liveFetches = 0;

const ws = WorkspaceId.parse(env.WS);
const stopPing = pingParent();
const core = await startCore(loadConfig({ DATABASE_URL: env.DATABASE_URL }), {
  parts: {},
  body: async () => ({}),
  secret: () => "test-secret-0123456789-0123456789-0123456789",
  now,
  leaseSeconds: 2,
  retry: { attempts: 20, baseSeconds: 0 },
  sources: {
    ws,
    // A run the orphan release cancelled waits one poll interval (the scope's `lost` backoff): one second keeps a
    // restarted worker's retry inside the test's waits, instead of racing the clock it offsets from BASE.
    loaded: [{ module: "test", connection: "test", decl: testDecl({ historyDays: env.HISTORY ? 1 : 0, everyMs: 1000 }) }],
    calls: vendor.calls,
    vault: memVault(),
  },
  sourceNeeds: { bulkIngest: async () => true, enabled: async () => ({ features: [], appSources: [] }) },
});
// Connected once: a restarted worker keeps the account (and its `live_since`) as it is.
const connected = await pool.query("select 1 from core.source_accounts where workspace_id = $1", [ws]);
if (!connected.rowCount) await core.sources?.connect(ws, "test", "acct");
process.on("SIGTERM", () => {
  stopPing();
  void core.close().then(() => pool.end()).then(() => process.exit(0));
});
await pool.query("insert into public.test_markers (name) values ($1)", [`ready:${process.pid}`]);
