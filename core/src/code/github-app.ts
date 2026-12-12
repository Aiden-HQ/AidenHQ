import { HostFns } from "@aidenhq/core-sdk";
import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";
import { HostRefused, moduleSecretName, reportNeed, type ModuleHost, type Vault } from "../modhost/index.ts";
import { APP_GAP, APP_SETUP, AppGap, githubCodeHost, type AppGapKind } from "../sandbox/index.ts";
import type { Store } from "../store/index.ts";
import { provides } from "./codehost.ts";
import { log } from "../kinds/index.ts";

// The install's own GitHub App (docs/design/github-identity.md), made from the board with GitHub's manifest flow: the github module's
// setup steps build the manifest and send the owner's browser to GitHub, and these host functions turn GitHub's one-time code into
// the App's id and key in the vault names the code host reads (`github-app/app_id`, `github-app/key.pem`). The key goes from GitHub
// to the vault and nowhere else: never a module, a log or an answer. What a box's `gh` found missing is a need on the github
// connection (`appNeed`), cleared by a later mint for the same repository or by the setup's Test.

const ID = "github-app/app_id";
const KEY = "github-app/key.pem";
const CONNECTION = "github";
/** A need's key: `app` for the App itself, `app:<repo>` for one repository's installation. */
const NEED = "app";
/** The repository-list setting's own need, one key per repository. */
const SCOPE = "repos";
const needKey = (gap: AppGapKind, repo: string) => (gap === "not_set_up" || gap === "broken" ? NEED : `${NEED}:${repo.toLowerCase()}`);
const NEED_LABEL: Record<AppGapKind, (repo: string) => string> = {
  not_set_up: () => "GitHub App",
  broken: () => "GitHub App",
  not_installed: (repo) => `GitHub App on ${repo}`,
  lacks: (repo) => `GitHub App on ${repo}`,
};
const BOX_NEEDS = ["contents", "pull_requests"];
const Lines = z.array(z.object({ key: z.string().optional() }).loose()).nullable();
const Made = z.looseObject({ id: z.number().int(), slug: z.string().min(1), pem: z.string().includes("PRIVATE KEY"), owner: z.looseObject({ login: z.string() }).nullable().optional() });
/** What the Connections door says when the App is missing: the line's words, and its hint as the tile's action. */
const APP_LINE = { label: "Set up the App", value: "Agents' computers need the GitHub App to check out code", hint: APP_SETUP };
/** A box's own "not set up" line, which both vault entries existing makes stale. A broken key reads differently and stays. */
const NOT_SET_UP = `Agents can't use gh in their computers: ${APP_GAP.not_set_up("")}`;

async function keysUnder(store: Store, ws: WorkspaceId, prefix: string): Promise<string[]> {
  const { rows } = await store.pool.query("select lines from core.connections where workspace_id = $1 and name = $2", [ws, CONNECTION]);
  return (Lines.parse(rows[0]?.lines ?? null) ?? []).flatMap((l) => (l.key === prefix || l.key?.startsWith(`${prefix}:`) ? [l.key] : []));
}
const needKeys = (store: Store, ws: WorkspaceId) => keysUnder(store, ws, NEED);
async function clear(store: Store, ws: WorkspaceId, keys: string[]): Promise<void> {
  for (const key of keys) await store.tx((tx) => reportNeed(tx, ws, CONNECTION, key, null));
}

/**
 * The Connections door's own reading of the App: a signed-in github connection with no App in the vault gets the line that says
 * so, without waiting for a box to be refused. It goes once both vault entries are there (the setup's own save clears it too),
 * and a broken key's line stays until a mint or Test replaces or clears it.
 */
export async function appState(store: Store, ws: WorkspaceId, vault?: Pick<Vault, "get">): Promise<void> {
  if (!vault) return;
  const { rows } = await store.pool.query("select status, lines from core.connections where workspace_id = $1 and name = $2", [ws, CONNECTION]);
  if (!rows[0]) return;
  const lines = Lines.parse(rows[0].lines ?? null) ?? [];
  const held = lines.find((l) => l.key === NEED);
  if (vault.get(ID)?.trim() && vault.get(KEY)?.trim()) {
    if (held && (held.value === APP_LINE.value || held.value === NOT_SET_UP)) await clear(store, ws, [NEED]);
    return;
  }
  if (rows[0].status !== "connected") return;
  const r = await store.tx((tx) => reportNeed(tx, ws, CONNECTION, NEED, APP_LINE));
  if ("kind" in r && r.code !== "unknown_connection") throw new Error(r.why);
}

/**
 * A box's token ask refused because its repository is not on the agents' list (`needed`), or one that worked (`false`: the line
 * for that repository, if any, goes). The box's own refusal says the same thing in its words; this is the connection's copy.
 */
export function scopeNeed(store: Store, ws: WorkspaceId): (repo: string, needed: boolean) => Promise<void> {
  return async (repo, needed) => {
    const key = `${SCOPE}:${repo.toLowerCase()}`;
    if (!needed) {
      const had = await keysUnder(store, ws, SCOPE);
      await clear(store, ws, had.filter((k) => k === key));
      return;
    }
    const r = await store.tx((tx) => reportNeed(tx, ws, CONNECTION, key, { label: "Add the repository", value: `${repo} is not one of the repositories agents work on: add it in the GitHub module's settings`, hint: "#/agents/modules/github" }));
    if ("kind" in r && r.code !== "unknown_connection") throw new Error(r.why);
  };
}

/**
 * A box's token ask the App could not serve, as a warning line on the github connection (told to the owner once, when it appears),
 * or, with `null`, a mint that worked: that repository's line and the App's own go. An install without the github module has no
 * such connection and says nothing. The success path reads the lines unlocked first: most mints have nothing to clear.
 */
export function appNeed(store: Store, ws: WorkspaceId): (repo: string, gap: AppGapKind | null) => Promise<void> {
  return async (repo, gap) => {
    if (gap === null) {
      const had = await needKeys(store, ws);
      await clear(store, ws, had.filter((k) => k === NEED || k === `${NEED}:${repo.toLowerCase()}`));
      return;
    }
    const r = await store.tx((tx) => reportNeed(tx, ws, CONNECTION, needKey(gap, repo), { label: NEED_LABEL[gap](repo), value: `Agents can't use gh in their computers: ${APP_GAP[gap](repo)}`, hint: APP_SETUP }));
    if ("kind" in r && r.code !== "unknown_connection") throw new Error(r.why);
  };
}

/**
 * `codehost.app_create` (GitHub's one-time code: the App is saved, its slug and owner answered), `codehost.app_remove` (its id and key
 * forgotten; the App itself stays on GitHub) and `codehost.app_test` (whether the App works, where it is installed, and the repositories
 * a box was refused on that it now serves). The code host's alone, and only from its setup steps (an owner's press on the board).
 */
export function bindAppSetup(host: ModuleHost, store: Store, vault: Vault, o: { api?: string; fetchImpl?: typeof fetch } = {}): void {
  const api = o.api ?? "https://api.github.com";
  const fetchImpl = o.fetchImpl ?? fetch;
  const ws = host.registry.ws;
  const publisher = provides("publish_facts");
  const codeHost = (m: { tier: string; manifest: { provides?: string[] | undefined } }) => m.tier === "official" && publisher(m);
  // Create and Remove change the id and key as one pair: one at a time (two tabs' Creates can't interleave), and a half-written pair is removed.
  let changing: Promise<unknown> = Promise.resolve();
  const serial = <T>(f: () => Promise<T>): Promise<T> => {
    const run = changing.then(f, f);
    changing = run.catch(() => undefined);
    return run;
  };
  const saveAppPair = (id: string, key: string) =>
    serial(async () => {
      // Never over another App (one made in another tab meanwhile): the owner stops using it first.
      if (vault.get(ID)?.trim()) throw new HostRefused("AidenHQ already has a GitHub App (set up meanwhile, in another tab?): use Stop using the GitHub App first, then paste this one, or delete it on GitHub");
      try {
        // The key first: a key with no id reads as no App.
        await vault.put(KEY, key);
        await vault.put(ID, id);
      } catch (e) {
        await vault.remove(ID).catch(() => undefined);
        await vault.remove(KEY).catch(() => undefined);
        throw e;
      }
    });
  const setupOnly = (op: string) => {
    if (!op.startsWith("setup:")) throw new HostRefused("the install's GitHub App is changed only from its setup steps");
  };
  host.registerHostFn(
    "codehost.app_create",
    HostFns["codehost.app_create"].args,
    async (call, args) => {
      setupOnly(call.op);
      const { code } = z.object({ code: z.string() }).parse(args);
      const r = await fetchImpl(`${api}/app-manifests/${encodeURIComponent(code)}/conversions`, { method: "POST", headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "aidenhq" }, signal: AbortSignal.timeout(15_000) });
      const body: unknown = await r.json().catch(() => ({}));
      if (r.status !== 201) throw new HostRefused(`GitHub did not make the App (it said ${r.status}): the link may have expired; start again`);
      const app = Made.safeParse(body);
      if (!app.success) throw new HostRefused("GitHub's answer had no App key: start again");
      await saveAppPair(String(app.data.id), app.data.pem);
      await clear(store, ws, (await needKeys(store, ws)).filter((k) => k === NEED));
      log("info", "github app created", `${app.data.slug} (${app.data.id})`);
      return { slug: app.data.slug, owner: app.data.owner?.login ?? "" };
    },
    codeHost,
  );
  // An App the owner already has (made by an organization's owner or App manager): its id and key, pasted on the setup page as the
  // github module's own secrets (the kernel's alone, as any paste), are checked against GitHub and only then become the install's App.
  host.registerHostFn(
    "codehost.app_adopt",
    HostFns["codehost.app_adopt"].args,
    async (call) => {
      setupOnly(call.op);
      const pasted = { id: moduleSecretName(call.module.name, "github_app_id"), key: moduleSecretName(call.module.name, "github_app_key") };
      const id = vault.get(pasted.id)?.trim() ?? "";
      const key = vault.get(pasted.key) ?? "";
      if (!id || !key) throw new HostRefused("paste the App's ID and its private key first");
      const gh = githubCodeHost((name) => (name === ID ? id : name === KEY ? key : undefined), { api, fetchImpl });
      const got = await gh.app.identity().then((who) => ({ who }), (e: unknown) => ({ err: e instanceof Error ? e.message.slice(0, 160) : "it failed" }));
      const who = "who" in got ? got.who : undefined;
      if (!who) {
        // Both pastes open again with GitHub's answer (the setup page's `unsaved`): nothing became the install's App.
        const why = `GitHub doesn't accept that App ID and key (${"err" in got ? got.err : "no App"}): check the App ID on the App's page, and paste a private key made there`;
        return { unsaved: [{ secret: "github_app_id", why }, { secret: "github_app_key", why }] };
      }
      await saveAppPair(id, key);
      // The pasted copies are spent: the install's App is the one place the key lives.
      await vault.put(pasted.id, "");
      await vault.put(pasted.key, "");
      await clear(store, ws, (await needKeys(store, ws)).filter((k) => k === NEED));
      log("info", "github app adopted", `${who.id}`);
      const slug = who.login.replace(/\[bot\]$/, "");
      return { slug, said: `Saved the App ${slug}. Next: install and test it under "GitHub App for agents".` };
    },
    codeHost,
  );
  // Whether the install already has an App (one carried over from legacy has no remembered name): Create never replaces it.
  host.registerHostFn(
    "codehost.app_exists",
    HostFns["codehost.app_exists"].args,
    async (call) => {
      setupOnly(call.op);
      return { exists: Boolean(vault.get(ID)?.trim() || vault.get(KEY)?.trim()) };
    },
    codeHost,
  );
  host.registerHostFn(
    "codehost.app_remove",
    HostFns["codehost.app_remove"].args,
    async (call) => {
      setupOnly(call.op);
      await serial(async () => {
        // The id first: what is left meanwhile reads as no App.
        await vault.remove(ID);
        await vault.remove(KEY);
      });
      // Nothing asks the App any more, so what it was missing is moot; a box's next refusal says so again.
      await clear(store, ws, await needKeys(store, ws));
      log("info", "code", "github app removed");
      // `slug` empty: the setup's remembered App name is cleared, so the page opens at Create again.
      return { slug: "" };
    },
    codeHost,
  );
  host.registerHostFn(
    "codehost.app_test",
    HostFns["codehost.app_test"].args,
    async (call) => {
      setupOnly(call.op);
      const gh = githubCodeHost((name) => vault.get(name), { api, fetchImpl });
      const failed = (e: unknown) => new HostRefused(`GitHub refused the App: ${e instanceof Error ? e.message.slice(0, 200) : "it failed"}. Remove it and create it again`);
      const who = await gh.app.identity().catch((e: unknown) => Promise.reject(failed(e)));
      if (!who) throw new HostRefused("there is no GitHub App yet: create it first");
      const slug = who.login.replace(/\[bot\]$/, "");
      const installs = await gh.installations().catch((e: unknown) => Promise.reject(failed(e)));
      const installed = installs.map((i) => i.login);
      // What a box's `gh` token needs (contents and pull requests, to read): an App made by hand may not ask for them.
      const short = installs.filter((i) => !BOX_NEEDS.every((p) => i.permissions[p] === "read" || i.permissions[p] === "write")).map((i) => i.login);
      const had = await needKeys(store, ws);
      const fixed: string[] = had.filter((k) => k === NEED);
      const still: string[] = [];
      const unchecked: string[] = [];
      for (const key of had.filter((k) => k.startsWith(`${NEED}:`))) {
        const repo = key.slice(NEED.length + 1);
        const got = await gh.token(repo, "pulls").then(() => "ok" as const, (e: unknown) => (e instanceof AppGap ? "gap" : "failed"));
        if (got === "ok") fixed.push(key);
        else (got === "gap" ? still : unchecked).push(repo);
      }
      await clear(store, ws, fixed);
      if (!installed.length) throw new HostRefused(`the App ${slug} works but is installed nowhere yet: install it on the repositories your agents work on`);
      if (short.length) throw new HostRefused(`the App ${slug}'s installation on ${short.join(", ")} has no read access to contents and pull requests: give the App those permissions on GitHub (its settings, Permissions), then accept them on the installation`);
      if (still.length) throw new HostRefused(`the App ${slug} is installed on ${installed.join(", ")}, but not on ${still.join(", ")} (or hasn't accepted its permissions there): add them to its installation`);
      if (unchecked.length) throw new HostRefused(`GitHub didn't answer for ${unchecked.join(", ")} just now: press Test again shortly`);
      return { slug, said: `The App ${slug} works and is installed on ${installed.join(", ")}.` };
    },
    codeHost,
  );
}
