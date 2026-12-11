import pg from "pg";
import { z } from "zod";
import { pingParent } from "../../src/proc/index.ts";
import { WorkspaceId } from "../../src/kinds/index.ts";
import { startCore } from "../../src/runtime/index.ts";
import { fakeVendor } from "../fixtures/fake-source.ts";
import { memVault, testDecl } from "../fixtures/source-world.ts";
import { inStep } from "./latch.ts";

// A worker process for the sources restart test: the real runner over a fixed vendor (forty messages at a fixed time,
// five to a page), with the clock set just before them. Every start and fetch bumps a counter and waits at its latch, so the
// test can kill the process before a cursor or a page commits. With AUTH, that history fetch is refused for authorization
// once; with RECONNECT, a restarted worker connects the account again (the owner's fix).
const env = z.object({ DATABASE_URL: z.string(), WS: z.string(), BASE: z.coerce.number(), HISTORY: z.string().optional(), AUTH: z.coerce.number().optional(), RECONNECT: z.string().optional() }).parse(process.env);
const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 2 });
// The clock is set before the messages (a first sync reads them live) or, for HISTORY, after them (a history walk reads them).
const offsetMs = env.BASE + (env.HISTORY ? 120_000 : -60_000) - Date.now();
const now = () => new Date(Date.now() + offsetMs);
const vendor = fakeVendor({ cursor: "time", overlapMs: 3_600_000, pageSize: 5, now });
for (let i = 0; i < 40; i++) vendor.add("c1", `m${String(i).padStart(2, "0")}`, env.BASE + i * 1000);
const count = async (name: string) => z.number().parse((await pool.query("insert into public.test_counts values ($1, 1) on conflict (name) do update set n = test_counts.n + 1 returning n", [name])).rows[0]?.n);
const start = vendor.calls.start;
vendor.calls.start = async (...a) => {
  await inStep(pool, `start:${await count("start")}`);
  return start(...a);
};
const fetch = vendor.calls.fetch;
vendor.calls.fetch = async (...a) => {
  await inStep(pool, `fetch:${await count("fetch")}`);
  // Live and history reads also count apart (`live:1`, `history:2`, ...), so a test can stop one walk mid-page.
  const walk = await count(a[4]);
  await inStep(pool, `${a[4]}:${walk}`);
  if (a[4] === "history" && walk === env.AUTH) return { needsAuthorization: { cause: "expired", message: "the token expired", url: "https://vendor.test/reauthorize" } };
  return fetch(...a);
};

const ws = WorkspaceId.parse(env.WS);
const stopPing = pingParent();
const core = await startCore(env.DATABASE_URL, {
  parts: {},
  body: async () => ({}),
  secret: () => "test-secret-0123456789-0123456789-0123456789",
  now,
  leaseSeconds: 2,
  retry: { attempts: 20, baseSeconds: 0 },
  sources: {
    ws,
    // A pass whose claim expired waits one poll interval (the scope's `lost` backoff): one second keeps a restarted
    // worker's retry inside the test's waits, instead of racing the clock it offsets from BASE.
    loaded: [{ module: "test", connection: "test", decl: testDecl({ historyDays: env.HISTORY ? 1 : 0, everyMs: 1000 }) }],
    calls: vendor.calls,
    vault: memVault(),
  },
  sourceNeeds: { bulkIngest: async () => true, enabled: async () => ({ features: [], appSources: [] }) },
});
// Connected once: a restarted worker keeps the account (and its `live_since`) as it is.
const connected = await pool.query("select 1 from core.source_accounts where workspace_id = $1", [ws]);
if (!connected.rowCount || env.RECONNECT) await core.sources?.connect(ws, "test", "acct");
process.on("SIGTERM", () => {
  stopPing();
  void core.close().then(() => pool.end()).then(() => process.exit(0));
});
await pool.query("insert into public.test_markers (name) values ($1)", [`ready:${process.pid}`]);
