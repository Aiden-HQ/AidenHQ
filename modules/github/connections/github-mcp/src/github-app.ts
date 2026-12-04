// The instance's optional GitHub App (docs/design/github-identity.md): writes go as it where installed with the needed permissions accepted (client.ts actorFor), else as the owner. Its id and key are read on demand from `<state>/github-app/{app_id,key.pem}` so a new App works without a restart; its identity is read from GitHub, never stored. JWT and installation tokens stay in this process except a session box's narrowed token (ops.ts app_token).
import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const API = "https://api.github.com";
const b64url = (v: unknown) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");

/** RS256 App JWT: issued 60 s in the past (clock drift), valid 9 minutes (GitHub's cap is 10). */
export function appJwt(appId: string, key: string, now = Date.now()): string {
  const iat = Math.floor(now / 1000) - 60;
  const body = `${b64url({ alg: "RS256", typ: "JWT" })}.${b64url({ iat, exp: iat + 540, iss: appId })}`;
  return `${body}.${createSign("RSA-SHA256").update(body).sign(key, "base64url")}`;
}

/** The App is set up but broken: never silently falls back to the owner. `status`: the HTTP status to answer with when GitHub's own
 *  failure was transient (a 5xx or 429 the kernel retries) — only a real error status (>= 400) is kept, never a synthetic 0 or a
 *  success code, which the service would pass straight to `writeHead` — otherwise absent, and the fault is a refusal. */
export class AppError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    // A status `writeHead` would reject (0, a 1xx/2xx/3xx) is not a refusal GitHub gave: it is not carried.
    if (status !== undefined && status >= 400 && status <= 599) this.status = status;
  }
}
/** GitHub's token endpoint answered 404: the installation is definitely gone, not transient. */
export class AppGone extends AppError {}

const LOOKUP_MS = 10 * 60_000;

export type Installation = { id: number; permissions: Record<string, string>; html_url: string; account: string };
export type AppIdentity = { id: number; slug: string; login: string; botId: number };

export type GitHubApp = ReturnType<typeof gitHubApp>;

export function gitHubApp({ dir, fetchImpl = fetch, now = Date.now }: { dir: string; fetchImpl?: typeof fetch; now?: () => number }) {
  /** undefined only on ENOENT; any other read failure is a broken App. */
  const read = (name: string): string | undefined => {
    try { return readFileSync(join(dir, name), "utf8").trim(); } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return undefined;
      throw new AppError(`the GitHub App's saved files can't be read (${code})`);
    }
  };
  /** undefined when neither file exists (no App); a set that is there but broken throws. */
  const creds = () => {
    const id = read("app_id"), key = read("key.pem");
    if (id === undefined && key === undefined) return undefined;
    if (!/^[0-9]{1,12}$/.test(id ?? "") || !key?.includes("PRIVATE KEY")) throw new AppError("the GitHub App's saved id or key is missing or unreadable: create it again on its setup page");
    return { id: id!, key };
  };
  const lookups = new Map<string, { found: Installation | null; at: number }>();
  const tokens = new Map<number, { token: string; expires: number }>();
  // Accepted permissions per installation as last read: a change drops its cached token.
  const seen = new Map<number, string>();
  let who: { for: string; identity: AppIdentity; at: number } | undefined;
  /** Last failure, kept for that App id until a call as it works again. */
  let failed: { for: string; why: string } | undefined;
  const fail = (why: string) => { let id: string | undefined; try { id = creds()?.id; } catch { /* ignore: the files' own failure is reported by failure() */ } failed = id ? { for: id, why: why.slice(0, 200) } : undefined; };
  const track = async <T>(go: () => Promise<T>): Promise<T> => {
    try { return await go(); } catch (e) { fail((e as Error).message); throw e; }
  };
  /** Epoch ms before which no App (JWT) request goes after a rate limit. Anonymous requests count against this host's shared IP (60/h, spent by agent curls), so their refusal holds back only the anonymous bot lookup (`anonBlockedUntil`). */
  let blockedUntil = 0, anonBlockedUntil = 0;
  let botAs: { for: string; id: number } | undefined;

  async function api(method: string, path: string, auth: string, body?: unknown): Promise<{ status: number; body: any }> {
    const held = auth ? blockedUntil : anonBlockedUntil;
    // A limit still in effect is transient: 429, so the kernel waits out the reset instead of holding the write.
    if (held > now()) throw new AppError(`${auth ? "the GitHub App is" : "the GitHub App: this server's anonymous GitHub requests are"} rate limited until ${new Date(held).toISOString()}`, 429);
    const r = await fetchImpl(`${API}${path}`, { method, headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "aidenhq", ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(20_000) })
      // No answer at all (a reset, a dropped socket, a fetch timeout): transient, so the wrapping app_broken need keeps its 503.
      .catch((e: Error) => { throw new AppError(`the GitHub App: GitHub didn't answer (${String(e.message).slice(0, 120)})`, 503); });
    const retry = Number(r.headers.get("retry-after"));
    // A rate limit is transient whatever status carries it (429, or a 403 while the quota is out): read as a 429 by every caller, so
    // the kernel waits out the reset rather than treating a quota as a refusal.
    if (r.status === 429 || (r.status === 403 && ((Number.isFinite(retry) && retry > 0) || r.headers.get("x-ratelimit-remaining") === "0"))) {
      const until = Number.isFinite(retry) && retry > 0 ? now() + retry * 1000 : Number(r.headers.get("x-ratelimit-reset")) * 1000 || now() + 60_000;
      if (auth) blockedUntil = until; else anonBlockedUntil = until;
    }
    // The body read is inside the attempt: a reset after the headers (a truncated body) is the same "no answer" as a refused fetch,
    // never an empty installation that reads as a refusal.
    let parsed: any;
    try { parsed = await r.json(); } catch {
      if (!r.ok) parsed = {};
      else throw new AppError(`the GitHub App: GitHub's answer to ${path.split("?")[0]} was cut off`, 503);
    }
    const limited = r.status === 429 || (r.status === 403 && ((Number.isFinite(retry) && retry > 0) || r.headers.get("x-ratelimit-remaining") === "0"));
    return { status: limited ? 429 : r.status, body: parsed };
  }
  const jwt = (c: { id: string; key: string }) => appJwt(c.id, c.key, now());
  const installationToken = async (installation: number, fresh = false): Promise<string> => {
    const c = creds();
    if (!c) throw new AppError("the GitHub App isn't set up");
    const hit = tokens.get(installation);
    if (!fresh && hit && hit.expires - now() > 5 * 60_000) return hit.token;
    const r = await api("POST", `/app/installations/${installation}/access_tokens`, jwt(c));
    if (r.status === 404) throw new AppGone(`the GitHub App's installation ${installation} is gone (GitHub said 404)`);
    if (r.status !== 201 || typeof r.body?.token !== "string") throw refused("couldn't get an installation token", r);
    tokens.set(installation, { token: r.body.token, expires: Date.parse(r.body.expires_at) || now() + 3_600_000 });
    return r.body.token;
  };
  // GitHub's own status rides along: a 5xx or 429 is transient to the kernel (it retries), any other refusal is a real one.
  const refused = (what: string, r: { status: number; body: any }): AppError => new AppError(`the GitHub App: ${what} (GitHub said ${r.status} ${String(r.body?.message ?? "").slice(0, 150)})`.trim(), r.status);
  const perms = (p: unknown) => (p && typeof p === "object" ? Object.fromEntries(Object.entries(p).map(([k, v]) => [k, String(v)])) : {});

  const installationsList = async (): Promise<any[]> => {
    const c = creds();
    if (!c) return [];
    const out: any[] = [];
    for (let page = 1; page <= 10; page++) {
      const r = await api("GET", `/app/installations?per_page=100&page=${page}`, jwt(c));
      if (r.status !== 200 || !Array.isArray(r.body)) throw refused("couldn't list its installations", r);
      out.push(...r.body);
      if (r.body.length < 100) break;
    }
    return out;
  };
  const lookup = (key: string, paths: string[]): Promise<Installation | null> => track(async () => {
    const c = creds();
    if (!c) return null;
    const k = `${c.id}:${key}`;
    const hit = lookups.get(k);
    if (hit && now() - hit.at < LOOKUP_MS) return hit.found;
    let found: Installation | null = null;
    for (const path of paths) {
      const r = await api("GET", path, jwt(c));
      if (r.status === 404) continue;
      if (r.status !== 200 || !Number.isInteger(r.body?.id)) throw refused(`couldn't look up its installation (${path})`, r);
      found = { id: Number(r.body.id), permissions: perms(r.body.permissions), html_url: String(r.body.html_url ?? ""), account: String(r.body.account?.login ?? "") };
      const sig = JSON.stringify(Object.entries(found.permissions).sort());
      if (seen.get(found.id) !== sig) { tokens.delete(found.id); seen.set(found.id, sig); }
      break;
    }
    lookups.set(k, { found, at: now() });
    return found;
  });
  const NAME = /^[\w.-]{1,100}$/;

  return {
    /** True when either file exists; a broken App is still set up. */
    configured: (): boolean => { try { return creds() !== undefined; } catch { return true; } },
    installed: (repo: string): Promise<Installation | null> => {
      const [o, n, ...rest] = repo.split("/");
      if (rest.length || !o || !n || !NAME.test(o) || !NAME.test(n) || [o, n].some((p) => /^\.+$/.test(p))) return Promise.reject(new AppError(`not a repository: ${repo.slice(0, 200)}`));
      return lookup(`repo:${repo.toLowerCase()}`, [`/repos/${o}/${n}/installation`]);
    },
    installedOn: (org: string): Promise<Installation | null> => {
      if (!NAME.test(org) || /^\.+$/.test(org)) return Promise.reject(new AppError(`not an account: ${org.slice(0, 100)}`));
      return lookup(`org:${org.toLowerCase()}`, [`/orgs/${org}/installation`, `/users/${org}/installation`]);
    },
    /** Drops a repo's or account's cached installation and its tokens: a refusal may come from a token minted before a permission was accepted. */
    evict: (target: string): void => {
      const t = target.toLowerCase();
      for (const [k, v] of lookups) if ((k.endsWith(`:repo:${t}`) || k.endsWith(`:org:${t}`)) && v.found) tokens.delete(v.found.id);
      for (const k of lookups.keys()) if (k.endsWith(`:repo:${t}`) || k.endsWith(`:org:${t}`) || (!t.includes("/") && k.includes(`:repo:${t}/`))) lookups.delete(k);
    },
    token: (installation: number, fresh = false): Promise<string> => track(() => installationToken(installation, fresh)),
    /** Never cached: a fresh token narrowed to `repositories` and `permissions` for a session box's git credential helper (ops.ts app_token); GitHub caps its life at one hour. */
    mint: (installation: number, narrow: { repositories: string[]; permissions: Record<string, string> }): Promise<{ token: string; expires_at: string }> => track(async () => {
      const c = creds();
      if (!c) throw new AppError("the GitHub App isn't set up");
      const r = await api("POST", `/app/installations/${installation}/access_tokens`, jwt(c), narrow);
      if (r.status !== 201 || typeof r.body?.token !== "string") throw refused("couldn't get a narrowed installation token", r);
      return { token: r.body.token, expires_at: String(r.body.expires_at ?? "") };
    }),
    identity: (): Promise<AppIdentity | undefined> => track(async () => {
      const c = creds();
      if (!c) return undefined;
      if (who?.for === c.id && now() - who.at < LOOKUP_MS) return who.identity;
      const app = await api("GET", "/app", jwt(c));
      if (app.status !== 200 || typeof app.body?.slug !== "string") throw refused("couldn't read the App", app);
      const login = `${app.body.slug}[bot]`;
      // The bot user is public and read without credentials, but that spends this host's shared anonymous budget (60/h): while spent, read it through an installation (the App's own budget) so it never stops App writes.
      const read = (auth: string) => api("GET", `/users/${encodeURIComponent(login)}`, auth);
      let bot = anonBlockedUntil > now() ? undefined : await read("");
      if (bot?.status !== 200 || !Number.isInteger(bot.body?.id)) {
        // Any installation will do (the bot is the App's own user); a replaced App or a removed/suspended installation is skipped.
        const readAs = async (ids: number[]): Promise<{ status: number; body: any } | undefined> => {
          for (const id of ids) {
            try {
              const r = await read(await installationToken(id));
              botAs = { for: c.id, id };
              return r;
            } catch (e) {
              // No longer mints a token (gone, suspended, refused): try the next.
              if (!(e instanceof AppError)) throw e;
              botAs = undefined;
            }
          }
          return undefined;
        };
        bot = botAs?.for === c.id ? await readAs([botAs.id]) : undefined;
        if (bot?.status !== 200) {
          const list = await installationsList();
          const ids = list.map((i: any) => Number(i?.id));
          if (!ids.length || ids.some((id: number) => !Number.isInteger(id))) throw refused(`couldn't read its bot ${login}`, { status: 200, body: list });
          bot = (await readAs(ids)) ?? bot;
        }
      }
      if (bot === undefined || bot.status !== 200 || !Number.isInteger(bot.body?.id)) throw refused(`couldn't read its bot ${login}`, bot ?? { status: 0, body: {} });
      const identity = { id: Number(app.body.id), slug: String(app.body.slug), login, botId: Number(bot.body.id) };
      who = { for: c.id, identity, at: now() };
      return identity;
    }),
    /** Per installation, the permissions the App asks for but hasn't accepted (`GET /app` vs `GET /app/installations`); empty while no App. */
    installations: (): Promise<{ account: string; html_url: string; repos: "all" | "selected"; lagging: string[] }[]> => track(async () => {
      const c = creds();
      if (!c) return [];
      const app = await api("GET", "/app", jwt(c));
      if (app.status !== 200) throw refused("couldn't read the App", app);
      const wanted = perms(app.body?.permissions);
      const out: { account: string; html_url: string; repos: "all" | "selected"; lagging: string[] }[] = [];
      for (const i of await installationsList()) {
        const has = perms(i?.permissions);
        out.push({ account: String(i?.account?.login ?? ""), html_url: String(i?.html_url ?? ""), repos: i?.repository_selection === "all" ? "all" : "selected", lagging: Object.entries(wanted).filter(([p, level]) => !covers(has[p], level)).map(([p]) => p).sort() });
      }
      return out;
    }),
    failure: (): string | undefined => {
      let c;
      try { c = creds(); } catch (e) { return (e as Error).message; }
      return c && failed?.for === c.id ? failed.why : undefined;
    },
    wrote: (refusal?: string): void => (refusal ? fail(refusal) : void (failed = undefined)),
  };
}

export const covers = (have: string | undefined, want: string) => have === want || have === "admin" || (have === "write" && want === "read");
