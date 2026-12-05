// Organisations that run internal apps (modules/marketplace.json `organisations`, compiled into the board's points with each
// client resolved to its module's secret). Choosing one writes those public client values through the admin secret write, and
// the connections then sign in as usual: one client path, nothing looked up at sign-in.
import { existsSync, readFileSync } from "node:fs";
import { AccountError, type AccountSession, type KernelAuth } from "./kernel-auth.js";
import { checkSlackClientId } from "./slack-client.js";
import type { SetupRoute } from "./setup-flows.js";
import type { Store } from "./store.js";

export interface OrganisationPoint {
  id: string;
  name: string;
  domains: string[];
  clients: { module: string; secret: string; value: string }[];
  /** Modules whose app here grants reads only: their Connect offers no write scopes. */
  read_only?: string[];
}

export function organisationPoints(file: string): OrganisationPoint[] {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")).organisations ?? []) : [];
}

/** The organisation whose email domain the address is at (a subdomain counts), if any. */
export function suggested(orgs: OrganisationPoint[], email: string): string | null {
  const domain = email.split("@")[1]?.toLowerCase() ?? "";
  return orgs.find((o) => o.domains.some((d) => domain === d || domain.endsWith(`.${d}`)))?.id ?? null;
}

const CHOSEN = "organisation";
/** The organisation whose app a module's client is, until the owner pastes another (setup-flows.ts clears it). */
export const appliedKey = (module: string) => `organisation_client:${module}`;

/** Every Slack client save (an organisation apply or the owner's own paste) runs one at a time, so a check and its write can't
 * be split by the other path. */
let slackSaves: Promise<unknown> = Promise.resolve();
export function withSlackSaveLock<T>(run: () => Promise<T>): Promise<T> {
  const p = slackSaves.then(run, run);
  // ignore: the queue's tail ignores a failed step; its own caller gets the error
  slackSaves = p.catch(() => {});
  return p;
}

const SLACK_BACKFILLED = "organisation_client_slack_backfilled";
const SLACK_CHECKED = "organisation_client_slack_checked";
/** How long a failed or slow Slack status read is left before another one is tried. */
const SLACK_RETRY_MS = 60_000;
/** A Slack status read that hasn't answered by then is no answer, so a page read isn't held behind a restarting proxy. */
const SLACK_WAIT_MS = 3_000;

/**
 * An instance from before per-module markers has only the organisation it chose: its modules' clients are that organisation's
 * (the only way they were set then), so each gets its marker once at start.
 */
function backfillApplied(store: Store, orgs: OrganisationPoint[]) {
  const org = orgs.find((o) => o.id === store.meta(CHOSEN));
  if (!org || store.meta("organisation_client_backfilled")) return;
  for (const mod of new Set(org.clients.map((c) => c.module))) {
    if (mod !== "slack" && !store.meta(appliedKey(mod))) store.setMeta(appliedKey(mod), org.id);
  }
  store.setMeta("organisation_client_backfilled", "1");
}

/**
 * Slack's client may be the owner's own (pasted, or made by "Make my app"), so an older upgrade is relabelled only when the
 * saved client is the catalogue's Client ID. Two things are required: the secret is saved (an install of that age saved the
 * catalogue's value; a grant alone is the workspace's, not what the owner chose), and the app the Slack sign-in reports for
 * that saved client (the configured app, never a workspace's grant) is the catalogue's. Slack is the only one who can say
 * the second; until both answer, the client stays the owner's, which is the safe side: no apply replaces it without an
 * explicit choice.
 */
async function backfillSlack(d: { store: Store; orgs: OrganisationPoint[]; accounts: KernelAuth; who: AccountSession }, savedClientId?: (module: string) => Promise<string | undefined>) {
  const { store, orgs, who } = d;
  const org = orgs.find((o) => o.id === store.meta(CHOSEN));
  if (!org || store.meta(SLACK_BACKFILLED)) return;
  if (store.meta(appliedKey("slack"))) return store.setMeta(SLACK_BACKFILLED, "1");
  const catalog = org.clients.find((c) => c.module === "slack" && c.secret === "slack_client_id")?.value;
  if (!catalog) return store.setMeta(SLACK_BACKFILLED, "1");
  if (!savedClientId) return;
  const checked = Number(store.meta(SLACK_CHECKED) ?? 0);
  if (Date.now() - checked < SLACK_RETRY_MS) return;
  store.setMeta(SLACK_CHECKED, String(Date.now()));
  // Both reads are bounded and fail closed. A saved secret is required: with none, the organisation owns no saved client, and
  // reading a workspace's grant instead would relabel whatever app some workspace happens to sign in with. Settled, not left
  // open: a later save is the owner's own paste.
  const answer = await new Promise<{ saved: boolean; live?: string } | undefined>((resolve) => {
    const timer = setTimeout(() => resolve(undefined), SLACK_WAIT_MS);
    d.accounts
      .call<{ secrets: Record<string, boolean> }>("setup_status", who, { module: "slack" })
      .then((r) => (r.secrets?.slack_client_id === true ? savedClientId("slack").then((live) => ({ saved: true, live })) : { saved: false }))
      .then(
        (a) => (clearTimeout(timer), resolve(a)),
        () => (clearTimeout(timer), resolve(undefined)),
      );
  });
  // No answer: the question stays open, and the next read after the retry window asks again.
  if (!answer) return;
  if (!answer.saved) return store.setMeta(SLACK_BACKFILLED, "1");
  if (!answer.live) return;
  if (answer.live === catalog) store.setMeta(appliedKey("slack"), org.id);
  store.setMeta(SLACK_BACKFILLED, "1");
}

export function organisationRoutes(d: { orgs: OrganisationPoint[]; accounts: KernelAuth; store: Store; onApplied?: () => void; fetchImpl?: typeof fetch; checkClientId?: typeof checkSlackClientId; savedClientId?: (module: string) => Promise<string | undefined> }): SetupRoute[] {
  const doFetch = d.fetchImpl ?? fetch;
  const checkClient = d.checkClientId ?? checkSlackClientId;
  backfillApplied(d.store, d.orgs);
  const routes: SetupRoute[] = [
    {
      method: "GET",
      path: /^\/api\/organisations$/,
      handle: async (_m, _b, who) => {
        await backfillSlack({ store: d.store, orgs: d.orgs, accounts: d.accounts, who }, d.savedClientId);
        return {
          organisations: d.orgs.map((o) => ({ id: o.id, name: o.name, domains: o.domains, connections: [...new Set(o.clients.map((c) => c.module))] })),
          suggested: suggested(d.orgs, who.account.email),
          chosen: d.store.meta(CHOSEN) ?? null,
          applied: Object.fromEntries([...new Set(d.orgs.flatMap((o) => o.clients.map((c) => c.module)))].flatMap((mod) => (d.store.meta(appliedKey(mod)) ? [[mod, d.store.meta(appliedKey(mod))]] : []))),
        };
      },
    },
    {
      // Only the compiled catalog's values, by the organisation's id: nothing from the request reaches the vault. One at a time,
      // since each save restarts that connection's service.
      method: "POST",
      path: /^\/api\/organisations\/([a-z][a-z0-9-]{1,40})\/apply$/,
      handle: async (m, b, who) => {
        const org = d.orgs.find((o) => o.id === m[1]);
        if (!org) throw new AccountError(404, "no such organisation");
        // A setup page applies only its own module's client; onboarding and Settings apply the organisation's whole entry.
        const only = typeof (b as { module?: unknown } | null)?.module === "string" ? (b as { module: string }).module : undefined;
        // The owner pressed a button that names the organisation's app. A whole-organisation apply (onboarding, Settings) does
        // not: it keeps an owner's own Slack app in place rather than replacing it by itself.
        const explicit = (b as { explicit?: unknown } | null)?.explicit === true;
        const clients = org.clients.filter((x) => !only || x.module === only);
        if (!clients.length) throw new AccountError(404, `${org.name} has no app for ${only}`);
        const slackClient = clients.find((x) => x.module === "slack" && x.secret === "slack_client_id");
        const results: { module: string; secret: string; ok: boolean; error?: string }[] = [];
        const write = async (c: (typeof clients)[number]) => {
          try {
            await d.accounts.call("save_secret", who, { module: c.module, secret: c.secret, value: c.value });
            results.push({ module: c.module, secret: c.secret, ok: true });
          } catch (e) {
            results.push({ module: c.module, secret: c.secret, ok: false, error: String((e as Error).message).slice(0, 200) });
          }
        };
        // Slack first, under the lock: the owner may have pasted their own app while Slack checked the catalogue's ID. With the
        // saved state unknown, a write could replace an own app, so the apply refuses instead of guessing; and a refusal here
        // leaves every other module untouched.
        if (slackClient) {
          await withSlackSaveLock(async () => {
            const check = await checkClient(slackClient.value, doFetch);
            if (!check.ok) {
              results.push({ module: slackClient.module, secret: slackClient.secret, ok: false, error: check.error });
              return;
            }
            const status = await d.accounts.call<{ secrets: Record<string, boolean> }>("setup_status", who, { module: slackClient.module }).catch(() => {
              throw new AccountError(503, "The board couldn't read whether a Slack app is saved, so nothing was written. Try again.");
            });
            const present = status?.secrets?.[slackClient.secret] === true;
            const applied = d.store.meta(appliedKey(slackClient.module)) === org.id;
            if (present && !applied && !explicit) {
              // Only a press that names the organisation's app may replace an own one.
              throw new AccountError(409, `Your own Slack app is saved. Use the Slack setup page and press "Use ${org.name}'s app" to replace it.`);
            }
            await write(slackClient);
            // The marker moves with the write, inside the lock: writing it after the lock would let the owner's paste land first
            // and the catalogue's marker settle over the owner's app.
            if (results.find((r) => r.module === slackClient.module)?.ok) d.store.setMeta(appliedKey(slackClient.module), org.id);
            else d.store.delMeta(appliedKey(slackClient.module));
          });
          const slackResult = results.find((r) => r.module === slackClient.module);
          if (!slackResult?.ok) {
            // Slack's own refusal: nothing else was written.
            return { ok: false, results: [slackResult ?? { module: slackClient.module, secret: slackClient.secret, ok: false }] };
          }
        }
        for (const c of clients.filter((x) => x !== slackClient)) await write(c);
        // A module's client is the organisation's only when all its values were written; a partial write leaves a mixed one.
        // Slack's marker was already settled with its own write, inside the lock.
        for (const mod of new Set(clients.map((c) => c.module))) {
          if (mod === slackClient?.module) continue;
          const mine = results.filter((r) => r.module === mod);
          if (mine.every((r) => r.ok)) d.store.setMeta(appliedKey(mod), org.id);
          else d.store.delMeta(appliedKey(mod));
        }
        const ok = results.every((r) => r.ok);
        if (ok && !only) d.store.setMeta(CHOSEN, org.id);
        d.onApplied?.();
        return { ok, results };
      },
    },
  ];
  // A ready admin (password and authenticator); the kernel then lets only the owner write a secret.
  return routes.map((r) => ({
    ...r,
    handle: async (m, b, who, host) => {
      if (!who.ready || who.account.role !== "admin") throw new AccountError(403, "totp");
      return r.handle(m, b, who, host);
    },
  }));
}
