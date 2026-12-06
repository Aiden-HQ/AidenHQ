import type { HostApi } from "@aidenhq/core-sdk";

// Deploy, restart and rollback (ported from apps-mcp deploy.ts): each is a new generation on the kernel's deploy port.
// A generation that never answers healthy within the app's grace is rolled back to the last healthy one, and an
// incident is raised; the kernel assembles every spec from the app's declaration, so this code names only an image.

type Status = { gen: number; state: string; healthy: boolean; restarts: number; exitCode: number | null; oom: boolean; address: string | null; startedAt: string | null };
type Deploy = { gen: number; image: string; sha: string | null; kind: string; state: string; detail: string | null; at: string };
type Kind = "deploy" | "restart" | "rollback";

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const POLL_MS = 2_000;
const DEFAULT_GRACE_S = 60;

function nameOf(input: unknown): string {
  const name = isMap(input) ? input.name : undefined;
  if (typeof name !== "string" || !name) throw new Error("pass { name }: the app's name, as app_list shows it");
  return name;
}
const num = (v: unknown): number => (typeof v === "number" ? v : Number(v));
const strOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null);
function statusOf(v: unknown): Status | null {
  if (!isMap(v)) return null;
  return { gen: num(v.gen), state: String(v.state), healthy: v.healthy === true, restarts: num(v.restarts ?? 0), exitCode: typeof v.exitCode === "number" ? v.exitCode : null, oom: v.oom === true, address: strOrNull(v.address), startedAt: strOrNull(v.startedAt) };
}
const status = async (ctx: HostApi, name: string) => statusOf(await ctx.host("apps.status", { name }));

async function history(ctx: HostApi, name: string, limit = 10): Promise<Deploy[]> {
  const { rows } = await ctx.db.query("select gen, image, sha, kind, state, detail, at::text as at from deploys where app = $1 order by gen desc limit $2", [name, limit]);
  return rows.map((r) => ({ gen: num(r.gen), image: String(r.image), sha: strOrNull(r.sha), kind: String(r.kind), state: String(r.state), detail: strOrNull(r.detail), at: String(r.at) }));
}

export async function list(ctx: HostApi): Promise<unknown> {
  const apps = await ctx.host("apps.list", {});
  if (!Array.isArray(apps)) throw new Error("apps.list answered no list");
  return Promise.all(apps.filter(isMap).map(async (a) => {
    const name = String(a.name);
    return { ...a, status: await status(ctx, name), last: (await history(ctx, name, 1))[0] ?? null };
  }));
}

export async function show(input: unknown, ctx: HostApi): Promise<unknown> {
  const name = nameOf(input);
  return { name, status: await status(ctx, name), deploys: await history(ctx, name) };
}

export async function logs(input: unknown, ctx: HostApi): Promise<unknown> {
  return ctx.host("apps.logs", { name: nameOf(input) });
}

// Starts `image` as the app's next generation and waits for its health; recorded either way.
async function run(ctx: HostApi, name: string, image: string, sha: string | null, kind: Kind, graceS: number): Promise<{ gen: number; healthy: boolean; detail?: string }> {
  const { rows } = await ctx.db.query("select coalesce(max(gen), 0) + 1 as gen from deploys where app = $1", [name]);
  const gen = Number(rows[0]?.gen ?? 1);
  // The running generation may be ahead of this table (a start whose record was lost): never reuse a generation.
  const now = await status(ctx, name);
  const next = Math.max(gen, (now?.gen ?? 0) + 1);
  await ctx.db.query("insert into deploys (app, gen, image, sha, kind, state) values ($1, $2, $3, $4, $5, 'starting')", [name, next, image, sha, kind]);
  try {
    await ctx.host("apps.start", { name, gen: next, image });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    await ctx.db.query("update deploys set state = 'failed', detail = $3 where app = $1 and gen = $2", [name, next, detail.slice(0, 2000)]);
    return { gen: next, healthy: false, detail };
  }
  const until = Date.now() + graceS * 1000;
  let s = await status(ctx, name);
  while (!(s?.gen === next && s.healthy) && Date.now() < until && !(s?.gen === next && s.state === "exited" && s.restarts > 3)) {
    await Bun.sleep(POLL_MS);
    s = await status(ctx, name);
  }
  const healthy = s?.gen === next && s.healthy;
  const detail = healthy ? undefined : `not healthy after ${graceS}s (${s ? `${s.state}, restarts ${s.restarts}${s.oom ? ", out of memory" : ""}${s.exitCode !== null ? `, exit ${s.exitCode}` : ""}` : "no container"})`;
  await ctx.db.query("update deploys set state = $3, detail = $4 where app = $1 and gen = $2", [name, next, healthy ? "healthy" : "failed", detail ?? null]);
  return { gen: next, healthy, ...(detail ? { detail } : {}) };
}

const graceOf = (input: unknown) => {
  const g = isMap(input) ? input.grace_sec : undefined;
  return typeof g === "number" && g > 0 && g <= 150 ? g : DEFAULT_GRACE_S;
};

// A generation that failed: back to the last healthy image, and an incident when even that does not answer.
async function recover(ctx: HostApi, name: string, failed: { gen: number; detail?: string }, graceS: number): Promise<unknown> {
  const good = (await history(ctx, name, 50)).find((d) => d.state === "healthy" && d.gen < failed.gen);
  const back = good ? await run(ctx, name, good.image, good.sha, "rollback", graceS) : undefined;
  if (!back?.healthy) {
    await ctx.events.append({ kind: "app.incident", sourceId: `incident:${name}:${failed.gen}`, body: { app: name, kind: back ? "rollback_failed" : "deploy_failed", detail: failed.detail ?? "" } });
  }
  return { ok: false, app: name, gen: failed.gen, detail: failed.detail, rolled_back: back ? { gen: back.gen, to: good?.gen, healthy: back.healthy } : null };
}

export async function deploy(input: unknown, ctx: HostApi): Promise<unknown> {
  const name = nameOf(input);
  const given = isMap(input) ? input.image : undefined;
  const sha = isMap(input) && typeof input.sha === "string" ? input.sha : undefined;
  if (given !== undefined && typeof given !== "string") throw new Error("image is a digest-pinned image reference");
  let answer: unknown;
  try {
    answer = given === undefined ? await ctx.host("apps.image", { name, ...(sha ? { sha } : {}) }) : undefined;
  } catch (err) {
    // Nothing started: an answer, never an unknown write.
    return { ok: false, app: name, detail: err instanceof Error ? err.message : String(err) };
  }
  const built = isMap(answer) && typeof answer.image === "string" ? { image: answer.image, sha: strOrNull(answer.sha) } : undefined;
  if (given === undefined && !built) throw new Error("apps.image answered no image");
  const image = given ?? built?.image ?? "";
  const r = await run(ctx, name, image, built?.sha ?? sha ?? null, "deploy", graceOf(input));
  if (!r.healthy) return recover(ctx, name, r, graceOf(input));
  await ctx.events.append({ kind: "app.deployed", sourceId: `deployed:${name}:${r.gen}`, body: { app: name, gen: r.gen, image, sha: built?.sha ?? sha ?? null } });
  return { ok: true, app: name, gen: r.gen, image };
}

export async function restart(input: unknown, ctx: HostApi): Promise<unknown> {
  const name = nameOf(input);
  const current = (await history(ctx, name, 50)).find((d) => d.state === "healthy");
  if (!current) return { ok: false, app: name, detail: `app ${name} has no healthy generation to restart: deploy it` };
  const r = await run(ctx, name, current.image, current.sha, "restart", graceOf(input));
  return r.healthy ? { ok: true, app: name, gen: r.gen } : recover(ctx, name, r, graceOf(input));
}

export async function rollback(input: unknown, ctx: HostApi): Promise<unknown> {
  const name = nameOf(input);
  const healthy = (await history(ctx, name, 50)).filter((d) => d.state === "healthy");
  const current = healthy[0];
  const before = healthy.find((d) => current && d.image !== current.image);
  if (!before) return { ok: false, app: name, detail: `app ${name} has no earlier healthy image to roll back to` };
  const r = await run(ctx, name, before.image, before.sha, "rollback", graceOf(input));
  if (r.healthy) return { ok: true, app: name, gen: r.gen, image: before.image };
  await ctx.events.append({ kind: "app.incident", sourceId: `incident:${name}:${r.gen}`, body: { app: name, kind: "rollback_failed", detail: r.detail ?? "" } });
  return { ok: false, app: name, gen: r.gen, detail: r.detail };
}
