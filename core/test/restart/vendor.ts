import pg from "pg";

// A fake vendor in its own process: every call is recorded raw (no deduplication), then answered after DELAY_MS.
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const delay = Number(process.env.DELAY_MS ?? 0);
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const body = await req.text();
    await pool.query("insert into public.vendor_calls (effect_key, args) values ($1, $2)", [req.headers.get("x-effect-key"), body]);
    await Bun.sleep(delay);
    return Response.json({ ok: true, result: { id: "v1" } });
  },
});
process.stdout.write(`port ${server.port}\n`);
