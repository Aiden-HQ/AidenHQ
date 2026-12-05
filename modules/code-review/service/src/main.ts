// The code-review state service: its sqlite state (CODE_REVIEW_DB), the engine's tick (the change feed's events, then the kernel's answers), flow facts
// and the HTTP API on :8098. Idle until settings.code_review lists a repo or someone asks for a one-off: nothing is read or spent.
// Its module token (code_review_token) is asked for fresh, so the token the kernel writes after start is picked up.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { factEmitter, kernelClient } from "@aidenhq/sdk/kernel-client";
import { githubReview, githubSource, kernelCodeHost, kernelPoster, kernelRunner, reviewExecutor } from "./adapters.ts";
import { loadCatalog } from "./catalog.ts";
import { primerPublisher } from "./primer-client.ts";
import { serveExecutor } from "@aidenhq/sdk/executor";
import { handler } from "./api.ts";
import { readConfig } from "./config.ts";
import { createEngine } from "./engine.ts";
import { deepsecStore } from "./deepsec-store.ts";
import { configTools } from "./config-tool.ts";
import { createMcp, pageHtml, serveMcp } from "@aidenhq/sdk/module-mcp";
import { isModule } from "./module-caller.ts";
import { kernelJwks, verifyCaller } from "@aidenhq/sdk/caller";

const env = process.env;
const file = (p: string | undefined) => { try { return p ? readFileSync(p, "utf8").trim() : ""; } catch { return ""; } };
const token = () => file(env.CODE_REVIEW_TOKEN_FILE);
const log = (msg: string, f?: Record<string, unknown>) => console.log(new Date().toISOString(), msg, JSON.stringify(f ?? {}));
const kernelUrl = env.AIDENHQ_KERNEL_URL ?? "http://10.231.0.1:3130";
// One client per call, so a token written after start is used at once.
const kernel = new Proxy({} as ReturnType<typeof kernelClient>, { get: (_, k) => (kernelClient(kernelUrl, token()) as Record<string | symbol, unknown>)[k] });

// The recipes as the active model provider runs them (a combo it can't run is swapped for its default, config.ts): re-read from the
// kernel each tick, so a switch from Settings takes effect without restarting this service.
let provider = "openrouter";
let configured = readConfig(env.CODE_REVIEW_SETTINGS, provider);
for (const e of configured.errors) log("WARNING: settings.code_review", { error: e });
async function refreshProvider() {
  try {
    const p = ((await kernel.call("GET", "/v1/provider")) as { provider?: string }).provider;
    if (p && p !== provider) { provider = p; configured = readConfig(env.CODE_REVIEW_SETTINGS, p); log("model provider changed: recipes re-fitted", { provider: p, swaps: configured.swaps.length }); }
  } catch (e) { log("WARNING: couldn't read the model provider; recipes stay as they were", { err: String((e as Error).message).slice(0, 200) }); }
}
// The fleet's scope (the agents org) is reviewed with no entry of its own: the default entry (config.ts) for each fleet repo a feed
// event names, and for every one the code host lists at the feed's start and after a gap. A listed entry in settings.code_review
// overrides the default for its repo. Kept in memory: the start lists them again.
const fleetOrg = (env.CODE_REVIEW_FLEET_ORG ?? "").toLowerCase();
const fleetRepos = new Set<string>();
let merged: { from: unknown; size: number; config: ReturnType<typeof readConfig> } | undefined;
const config = (): ReturnType<typeof readConfig> => {
  if (merged?.from === configured && merged.size === fleetRepos.size) return merged.config;
  const listed = new Set(configured.repos.map((r) => r.repo));
  const extra = [...fleetRepos].filter((r) => !listed.has(r));
  const defaults = readConfig(JSON.stringify({ repos: extra.map((repo) => ({ repo })) }), provider);
  const config = { ...configured, repos: [...configured.repos, ...defaults.repos], swaps: [...configured.swaps, ...defaults.swaps] };
  merged = { from: configured, size: fleetRepos.size, config };
  return config;
};
const inFleet = (repo: string) => !!fleetOrg && repo.startsWith(`${fleetOrg}/`);
const fleetUrl = (env.CODE_REVIEW_FLEET_URL ?? "http://github:8100").replace(/\/+$/, "");
const fleet = {
  admit: (repo: string) => { if (!inFleet(repo) || fleetRepos.has(repo)) return false; fleetRepos.add(repo); log("reviewing a new fleet repo", { repo }); return true; },
  // Throws when the list can't be read: the engine's feed start (or its gap handling) is then tried again on the next tick, never taken as done.
  discover: async () => {
    if (!fleetOrg) return;
    const r = await fetch(`${fleetUrl}/internal/fleet`, { headers: { authorization: `Bearer ${token()}` }, signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new Error(`github /internal/fleet: ${r.status}`);
    for (const x of (await r.json() as { repos: string[] }).repos) fleet.admit(x.toLowerCase());
  },
};
const facts = factEmitter(kernel, log);
const dbFile = env.CODE_REVIEW_DB ?? "/data/code-review.sqlite";
const engine = createEngine({
  db: new DatabaseSync(dbFile),
  // deepsec's records per repo, beside the database (never in the repo).
  deepsec: deepsecStore(join(dirname(dbFile), "deepsec")),
  config,
  fleet,
  source: githubSource(env.CODE_REVIEW_GITHUB_URL ?? "http://github:8086", token),
  runner: kernelRunner(kernel),
  poster: kernelPoster(kernel, log),
  codehost: kernelCodeHost(kernelUrl, token, kernel),
  // The option catalog (catalog.json beside this file), read when a repo review asks for it.
  catalog: () => loadCatalog(readFileSync(new URL("./catalog.json", import.meta.url), "utf8")),
  // The active provider, as refreshProvider read it: a repo review's options and models are fitted to it.
  provider: () => provider,
  // Primer: the report as a primer.publish write record, a new private document per review.
  publisher: primerPublisher(kernel),
  // The github change feed's events on the watched repos (module.yaml subscribes:), with this module's token.
  feed: (after) => kernel.call("GET", `/v1/events/log?connection=github&limit=200${after === undefined ? "" : `&after=${after}`}`),
  emit: (f) => facts.emit(f),
  log,
});

// The change feed's events (the kernel's log) on their own timer: one pass at a time, and never behind a tick's reconcile or bootstrap,
// so a slow code host delays reviews but not the acknowledgement. The detector's lag window is minutes; a pass is usually one call.
const FEED_SECONDS = 2;
setInterval(async () => {
  if (!token()) return;
  try { await engine.feedTick(); } catch (e) { log("WARNING: feed pass failed", { err: String((e as Error).message).slice(0, 300) }); }
}, FEED_SECONDS * 1000);

// One tick every TICK_SECONDS, one at a time: what the kernel answers (finished checks, filed posts, due runs), the bootstraps the feed
// handed over and the status mirror, so a review posts seconds after its check ends. No GitHub timer.
const TICK_SECONDS = 2; // a due run starts and a finished check posts on a tick, so this is on every review's way (a tick asks only the kernel)
let busy = false;
setInterval(async () => {
  if (busy || !token()) return;
  busy = true;
  try { await refreshProvider(); await engine.tick(); } catch (e) { log("WARNING: tick failed", { err: String((e as Error).message).slice(0, 300) }); } finally { busy = false; }
}, TICK_SECONDS * 1000);

// executor@1 for code-review.post, .notice and .status: the kernel calls it with this module's service key, read fresh per request.
const github = env.CODE_REVIEW_GITHUB_URL ?? "http://github:8086";
const executor = reviewExecutor(githubReview(github, token), (id) => engine.binding(id));
const api = handler(engine, (auth, module) => isModule(kernelUrl, auth, module));
// The Reviewer Manager's tools on the module's connection (code_review): its setting as instance.yaml holds it, and its changes
// filed as the calling job (its assertion goes along).
const raw = () => { try { const v = JSON.parse(env.CODE_REVIEW_SETTINGS || "{}"); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; } catch { return {}; } };
const mcp = serveMcp(createMcp("code-review", configTools({
  raw, repos: () => engine.repos(), needs: () => engine.needs(), stats: () => engine.stats(), runs: (q) => engine.runs(q), oneoff: (b, asker) => engine.oneoff(b, asker), resolve: (b) => engine.resolve(b), findings: (r, n) => engine.openFindings(r, n), repoReview: (b) => engine.repoReview(b),
  batches: (q) => engine.batches(q), detail: (id) => engine.run(id) ?? (() => { throw new Error(`no review ${id}`); })(), report: (b) => engine.report(b), catalog: (q) => engine.catalogFor(q), available: (q) => engine.available(q), dismiss: (b) => engine.dismiss(b), provider: () => provider,
  entry: (repo) => config().repos.find((r) => r.repo === repo) ?? readConfig(JSON.stringify({ repos: [{ repo }] }), provider).repos[0]!,
  file: async (changes, assertion) => {
    const r = await kernel.raw("POST", "/v1/settings/agent", { changes }, { "x-aidenhq-caller": assertion });
    if (r.status >= 300) throw new Error(`Refused: ${String(r.json?.error?.message ?? r.json?.error ?? r.status).slice(0, 1000)}`);
    return r.json;
  },
}), [{ uri: "ui://code-review/page", html: pageHtml(new URL("./", import.meta.url)) }]), () => file(env.CODE_REVIEW_SERVICE_KEY_FILE), async (req) => ({ ...(await verifyCaller(req, jwks, "code-review")), assertion: String(req.headers["x-aidenhq-caller"] ?? "") }));
const jwks = kernelJwks(`${kernelUrl}/v1/jwks`);
// One executor handler (its once-per-id map must live across requests), made anew only when the service key changes.
let serving: { key: string; handle: ReturnType<typeof serveExecutor> } | undefined;
createServer(async (req, res) => {
  const key = file(env.CODE_REVIEW_SERVICE_KEY_FILE);
  if (serving?.key !== key) serving = { key, handle: serveExecutor(executor, { key, kernelUrl, log }) };
  if (await serving.handle(req, res)) return;
  if (await mcp(req, res)) return;
  await api(req, res);
}).listen(8098, "0.0.0.0", () => log("code-review listening", { port: 8098, repos: config().repos.length }));
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => void facts.flush().finally(() => process.exit(0)));
