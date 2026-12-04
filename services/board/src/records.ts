// The kernel's records, read-only (kernel/src/records.ts keeps them; the board keeps no approval store). Cards are decided
// by the kernel (a channel, or a card's Approve or Reject here through /v1/owner/decide); the board lists them with the board's key (gateway_board_key) and shows them.
import { kernelCall } from "./kernel-client.js";
import type { ReviewCode } from "@aidenhq/sdk/reason-codes";
import type { Probe } from "./settings.js";
import { explain, type Explanation, type RecordWhole } from "./explain.js";

/** auto: a Tier 0 run, made at once with no decision (an audit row only); running: claimed, in flight, its wait reason on `wait` until it ends. */
export type State = "pending" | "approved" | "rejected" | "stale" | "expired" | "running" | "used" | "auto";
export type Tier = 0 | 1 | 2;
/** The owner's sign-in a settings change was made in, forwarded for the kernel to check: his board session token, or his MCP client's bearer with the resource it was minted for. */
export type SettingsCredential = { board: string } | { mcp: { token: string; resource: string } };

/** A record as the board shows it (and agents read it: task_approvals), mapped from the kernel's. */
export interface Approval {
  id: string;
  /** The Paperclip task id, and its identifier (the id again when the filer didn't know it). */
  issueId: string;
  identifier: string;
  /** The kind as people read it: push, pr, merge, apply, create_repo, deploy_app, app_run, or a module's kind whole. */
  action: string;
  target: string;
  digest: string;
  args: unknown;
  sentence: string;
  reads: string;
  changes: string;
  cost: string;
  details: string;
  requestedBy: string;
  requesterId: string | null;
  tier: Tier;
  reason: string;
  reasonCode: string | null;
  review: string | null;
  reviewCode: ReviewCode | null;
  state: State;
  decidedBy: string | null;
  decidedAt: string | null;
  usedAt: string | null;
  outcome: "applied" | "failed" | null;
  outcomeText: string | null;
  /** Why the claimed record is still running (its executor's, from the kernel): null once it leaves `claimed`. */
  wait: string | null;
  createdAt: string;
  /** The kernel's `updated_at`: two snapshots of one card are reconciled by which the kernel wrote later, never by state name. */
  updatedAt: string;
  /** The owner's own typed reason when they reject a card (the kernel's `owner_reason`): untrusted words, and what a run needs
   * to change a rejected request. Null when the owner gave none. */
  ownerReason: string | null;
  replaced: boolean;
  /** For a card waiting on the owner (the kernel's card-context.ts): its task's title, what was asked (`from`: the owner's own request a delegated task belongs to) and why it is his. Untrusted text; absent when the kernel sent none. */
  taskTitle?: string;
  asked?: { text: string; from?: string } | null;
  why?: string;
  panel: boolean;
  reviewFirst: "final" | "owner" | null;
  /** Whether its outcome is posted to the task: a decided record (a rejection and a stale close notify too). A Tier 0 record
   * answers its caller inline and wakes nobody; a card still waiting
   * on the reviewer or owner, one expired or replaced (`cancelled`), and one the kernel recovers as `unknown` after a restart
   * are all closed by the code with no notice (kernel/src/writes.ts reconcile, records.ts expire), so none of those is a
   * wake. */
  wakes: boolean;
  /** Still able to act: waiting on the reviewer or owner, approved, or claimed. A Tier 0 record shows `auto` both while it is
   * queued and once it ended, so its state alone can't say; this can. */
  live: boolean;
}

/** What GET /v1/writes returns: the kernel's record, its state already as a person sees it. */
type KernelRecord = {
  id: string; kind: string; args: unknown; digest: string; tier: Tier; panel: boolean; task: string; identifier?: string | null; state: string; review: string | null;
  review_code?: string | null; review_first?: "final" | "owner" | null; rule?: string | null; decided_by: string | null; decided_at?: string | null; replaced?: boolean;
  outcome: { ok: boolean; text: string } | null; wait?: string | null; created_at: string; updated_at: string;
  card: { sentence: string; changes: string; reads: string; cost: string; details: string; reason?: string; target?: string }; requester: { agent: string; key: string; name: string };
  owner_reason?: string | null;
  task_title?: string; asked?: { text: string; from?: string } | null; why?: string;
};
const KIND: Record<string, string> = { "apps-platform.deploy": "deploy_app", "apps-platform.run": "app_run" };
// `claimed` has a state of its own: it is live, and `used` is only ever an end (done/failed/unknown).
const STATE: Record<string, State> = { review: "pending", owner: "pending", approved: "approved", claimed: "running", done: "used", failed: "used", unknown: "used", rejected: "rejected", stale: "stale", cancelled: "expired" };
/** A record that has run: `used` is only ever an end, so only these carry `usedAt` (a claimed one is in flight, not used). */
const RAN = ["done", "failed", "unknown"];
/** A record an executor has taken (claimed): its state is `running` and it is live. */
const CLAIMED = "claimed";
/** A card's wait on the wire: bounded whatever the kernel keeps (its own cap is 200_000), while the record keeps it whole. */
const WAIT_SHOWN = 3000;
export const shownWait = (wait: string | null | undefined): string | null => {
  if (wait == null) return null;
  const t = String(wait);
  return t.length > WAIT_SHOWN ? `${t.slice(0, WAIT_SHOWN - 1).trimEnd()}…` : t;
};
/** A record in flight: claimed by its executor, non-terminal (the fleet's open cards and a settings apply's "applying"). */
export const LIVE = ["approved", "running"];
export const isLive = (state: State) => LIVE.includes(state);

/** What a record acts on when its card doesn't say: a tool call's connection.tool, else the args' name, else its kind. */
function targetOf(r: KernelRecord): string {
  const a = (r.args ?? {}) as { name?: unknown; connection?: unknown; tool?: unknown };
  return r.kind === "conn.tool" && a.connection && a.tool ? `${a.connection}.${a.tool}` : String(a.name ?? r.kind);
}

export function recordApproval(r: KernelRecord): Approval {
  return {
    id: r.id, issueId: r.task, identifier: r.identifier || r.task, action: KIND[r.kind] ?? r.kind.replace(/^(runner|kernel)\./, ""), target: r.card.target ?? targetOf(r),
    digest: r.digest, args: r.args, sentence: r.card.sentence, reads: r.card.reads, changes: r.card.changes, cost: r.card.cost, details: r.card.details, requestedBy: r.requester.name || r.requester.key,
    requesterId: r.requester.agent || null, tier: r.state === "review" ? 1 : r.state === "owner" ? 2 : r.tier, reason: r.card.reason ?? "", reasonCode: r.rule ?? null, review: r.review,
    // A claimed record is `running` whatever its tier: Tier 0 is only the audit word for one that has ended (or is approved
    // and not yet claimed), never for one in flight, whose wait the owner is shown while it holds.
    reviewCode: (r.review_code as ReviewCode | null | undefined) ?? null, state: r.state === CLAIMED ? "running" : r.tier === 0 && ["approved", CLAIMED, ...RAN].includes(r.state) ? "auto" : (STATE[r.state] ?? "expired"), decidedBy: r.decided_by, decidedAt: r.decided_at ?? null,
    ...(r.why ? { why: r.why, taskTitle: r.task_title ?? "", asked: r.asked ?? null } : {}),
    ownerReason: r.owner_reason ?? null, usedAt: RAN.includes(r.state) ? r.updated_at : null, outcome: r.state === "done" ? "applied" : r.state === "failed" || r.state === "unknown" ? "failed" : null, outcomeText: r.outcome?.text ?? null,
    wait: r.state === CLAIMED ? r.wait ?? null : null, createdAt: r.created_at, updatedAt: r.updated_at, replaced: r.replaced === true, panel: r.panel, reviewFirst: r.review_first ?? null, wakes: r.tier > 0 && !["review", "owner", "unknown", "cancelled"].includes(r.state) && r.state !== "expired", live: LIVE.includes(STATE[r.state] ?? "") || ["review", "owner"].includes(r.state),
  };
}

/** What the board reads: the kernel's lists by state (owner, pending = owner or reviewer, recent = any, finished), newest first. */
export type Records = {
  /**
   * [] when the kernel is unreachable or not configured (logged once until it answers again): a page never fails on it.
   * `tier0`: Tier 0 runs too (the history's audit rows), else only the records that went to the reviewer or the owner.
   */
  list(state: "owner" | "pending" | "recent" | "finished" | "approved" | "live", opts?: { task?: string; limit?: number; tier0?: boolean; strict?: boolean; after?: string; kinds?: string[] }): Promise<Approval[]>;
  /**
   * Every live record (`approved`, and `claimed` ones an executor holds), whatever its tier: the kernel's page size is its own
   * cap, so this walks the pages (`after`) rather than treating the largest one as the whole set. A Tier 0 merge held on review
   * ages out of no list this way, however many newer writes follow it. A page that fails throws rather than returning the pages
   * read so far: a caller must not mistake a timeout for "no more live records".
   */
  live(): Promise<Approval[]>;
  /** Every page of a state (`live` is every state a record can still act in), for one task and optionally one kind: a card
   * moving between states mid-read is never missed, and it is never behind the page cap, however many records follow it. */
  allOf(state: "owner" | "pending" | "approved" | "live" | "recent", kinds?: string[], task?: string, maxPages?: number): Promise<Approval[]>;
  /** One record by its id, whatever its age (a card's own page): undefined when the kernel has no such record. */
  one(id: string): Promise<Approval | undefined>;
  /** Marketplace advisories open against installed modules (plan unit 4e): Settings > Modules shows them as a banner. [] when unreachable. */
  advisories(): Promise<Advisory[]>;
  /** Every connection's /healthz as the kernel reaches it (the one place connection health is probed). {} when the kernel can't be asked. */
  connectionHealth(): Promise<Record<string, Probe>>;
  /** A sign-in or setup flow finished: the kernel clears that module's down state and wakes the tasks waiting on it (kernel connection-state.ts). */
  connectionOk(module: string): Promise<void>;
  /** The owner's typed settings change on their settings task: the kernel writes it and files its apply (kernel/src/settings-change.ts). `session`: the signed-in board session it was saved in, whose account the kernel checks and decides the record as. Throws the kernel's reason. */
  settingsChange(task: string, changes: unknown[], credential?: SettingsCredential): Promise<{ record: string; tier: number; state: string }>;
  /** A local module's share preview (kernel/src/module-share.ts): what would leave, where, and the tip it binds. Throws the kernel's reason (`refused` on a 4xx). */
  sharePreview(b: { module: string; repo: string; ref: string }): Promise<unknown>;
  /** The owner's board save of a share preview on his settings task, filed and decided as his account. Throws as settingsChange does. */
  share(task: string, change: Record<string, unknown>, credential?: SettingsCredential): Promise<{ record: string; tier: number; state: string }>;
  /** A catalog entry's install plan (kernel settings-change.ts libraryPlan): what it hands out, its tuple and digest. Throws the kernel's reason (`refused` on a 4xx). */
  libraryPlan(entry: string, settings?: Record<string, unknown>): Promise<unknown>;
  /** The owner's install of a plan on his settings task, filed and decided as his account. Throws as settingsChange does; `status` 409 when the plan moved. */
  install(task: string, change: Record<string, unknown>, credential?: SettingsCredential): Promise<{ record: string; tier: number; state: string }>;
  /** The owner's Claude's module proposal on a settings task (kernel/src/settings-change.ts proposeModule): its card, or the kernel's reason thrown (`refused` on a 4xx). `existing`: the same content was proposed before. */
  proposeModule(task: string, body: { name: string; base: string; files: Record<string, string>; plan: string; app_files?: Record<string, string>; app_base?: string }, credential: SettingsCredential): Promise<{ record: string; tier: number; state: string; existing?: boolean; app?: { record: string; tier: number; state: string } }>;
  /** An app's own repository at its default branch through the kernel (code host read ops): its head and file index, or one file's text. */
  /** The app/ folder a build starts from: the repository at its head (`head`) when it exists, else the app starter (`seed`). */
  appStart(repo?: string): Promise<{ base: string; files: { path: string; text: string }[] }>;
  /** The instance repo's main commit now: the `base` a proposed module is written on. */
  moduleBase(): Promise<string>;
  /** A module's own check of settings about to be filed (module.yaml `validate:`, kernel/src/module-validate.ts). Throws the kernel's reason. */
  validate(module: string, settings: Record<string, unknown>): Promise<Validation>;
  /** A card's "Explain" (explain.ts): the record whole and its task's request chain. Throws the kernel's answer (404 for no such record). */
  explain(id: string): Promise<Explanation>;
};
/** What a module's validate hook said: fine (`unchecked`: it couldn't be asked, so it went unchecked), or each field's error. */
export type Validation = { ok: true; unchecked?: string } | { ok: false; errors: { field: string; message: string }[] };
export type Advisory = { id: string; module: string; severity: string; fixed: string; summary: string; url: string };

type Cause = { code?: string; errors?: Cause[] };
/** A connect failure on every address tried: the request never reached the kernel. */
const neverConnected = (c?: Cause): boolean => !!c && (c.errors?.length ? c.errors.every(neverConnected) : c.code === "ECONNREFUSED" || c.code === "ENOTFOUND");

export function kernelRecords(k: { url: string; token: string } | undefined, log?: { warn(o: object, m: string): void }): Records {
  let down = false;
  const list: Records["list"] = async (state, { task, limit, tier0, strict, after, kinds } = {}) => {
    // No kernel is not the same as no cards, for a read whose answer decides a write (the approvals check a run makes before it
    // waits or files a merge): `strict` throws, so an unreadable history is never reported as "there is no merge card".
    if (!k) {
      if (strict) throw new Error("the kernel's records are not configured on this board, so a task's cards can't be read");
      return [];
    }
    try {
      const res = await kernelCall(k, `/v1/writes?state=${state}${task ? `&task=${encodeURIComponent(task)}` : ""}${limit ? `&limit=${limit}` : ""}${tier0 ? "&tier0=1" : ""}${kinds?.length ? `&kinds=${encodeURIComponent(kinds.join(","))}` : ""}${after ? `&after=${encodeURIComponent(after)}` : ""}`);
      if (!res.ok) throw new Error(`the kernel answered ${res.status}`);
      const { records } = (await res.json()) as { records: KernelRecord[] };
      down = false;
      return records.map(recordApproval);
    } catch (err) {
      if (!down) log?.warn({ err: String(err) }, "kernel records unavailable");
      down = true;
      if (strict) throw err;
      return [];
    }
  };
  /** The page size the kernel honours: its own cap (backplane.ts GET /v1/writes). */
  const PAGE = 1000;
  /** Hard bound on pages walked in one read: 1,000 pages is a million live records, past any real queue. */
  const PAGES_MAX = 1000;
  /**
   * Every page of a state, walked with `after`: a bounded read that must not lose a record behind the page cap. `live` is the
   * kernel's own read of every approved and claimed record, one query, so a card moving between the states mid-read is not missed.
   */
  const allOf = async (state: "owner" | "pending" | "approved" | "live" | "recent", kinds?: string[], task?: string, maxPages = PAGES_MAX): Promise<Approval[]> => {
    const out: Approval[] = [];
    const seen = new Set<string>();
    let after = "";
    for (let i = 0; i < maxPages; i++) {
      // The kernel's live list is one read of both states; the page params still apply (its default page is 100).
      const page = await list(state, { limit: PAGE, tier0: true, strict: true, ...(task ? { task } : {}), ...(kinds?.length ? { kinds } : {}), ...(after ? { after } : {}) });
      const fresh = page.filter((a) => !seen.has(a.id));
      for (const a of fresh) seen.add(a.id);
      out.push(...fresh);
      if (page.length < PAGE || !fresh.length) break;
      after = page[page.length - 1]!.id;
    }
    return out;
  };
  const live: Records["live"] = async () => {
    const all: Approval[] = [];
    const seen = new Set<string>();
    let after = "";
    for (let i = 0; i < PAGES_MAX; i++) {
      // A page that failed must not look like the last one: the non-strict read answers [] for a timeout or an HTTP error, and
      // stopping there would silently return a partial live list (an old claimed merge gone from Approvals). `strict` makes the
      // failure throw, so the caller can keep its previous list rather than publish a short one.
      const page = await list("approved", { limit: PAGE, tier0: true, strict: true, ...(after ? { after } : {}) });
      const fresh = page.filter((a) => !seen.has(a.id));
      for (const a of fresh) seen.add(a.id);
      all.push(...fresh);
      // A short page is the last one; a full page that adds nothing new means the kernel ignored the cursor, so stop rather than
      // read the same page again.
      if (page.length < PAGE || !fresh.length) break;
      after = page[page.length - 1]!.id;
    }
    return all;
  };
  const advisories = async (): Promise<Advisory[]> => {
    if (!k) return [];
    // ignore: unreadable advisories read as none
    const res = await kernelCall(k, "/v1/advisories").catch(() => undefined);
    return res?.ok ? (((await res.json()) as { advisories: Advisory[] }).advisories ?? []) : [];
  };
  const connectionHealth = async (): Promise<Record<string, Probe>> => {
    if (!k) return {};
    // ignore: unreadable health reads as none
    const res = await kernelCall(k, "/v1/connections/health").catch(() => undefined);
    return res?.ok ? (((await res.json()) as { probes: Record<string, Probe> }).probes ?? {}) : {};
  };
  const connectionOk = async (module: string): Promise<void> => {
    if (!k) return;
    const res = await kernelCall(k, `/v1/connections/${encodeURIComponent(module)}/ok`, { body: {} });
    if (!res.ok) throw new Error(`POST /v1/connections/${module}/ok -> ${res.status}`);
  };
  const settingsChange: Records["settingsChange"] = async (task, changes, credential) => {
    if (!k) throw Object.assign(new Error("the board has no kernel to write the change"), { refused: true });
    // The kernel's own 4xx says nothing was written, and so does a retryable 503 (an apply mid-flight, `retry_after_s`); a refused
    // connection never reached it, but a lost response, a timeout or any other 5xx may follow a write.
    const res = await kernelCall(k, "/v1/settings/change", { body: { task, changes, ...(credential ? { credential } : {}) }, ms: 180_000 }).catch((e: Error & { cause?: Cause }) => { throw Object.assign(e, { refused: neverConnected(e.cause) }); });
    const j = (await res.json().catch(() => ({}))) as { record?: string; tier?: number; state?: string; message?: string; error?: string; retry_after_s?: number };
    // The backplane's refusal is { error: { code, type, message } }; a retryable one (an apply moved the product checkout) also
    // says when to try again, and nothing was written, so it is not an "unknown outcome".
    const err = j.error as { message?: unknown } | string | undefined;
    if (!res.ok) throw Object.assign(new Error(String((typeof err === "object" ? err?.message : err) ?? j.message ?? `the kernel answered ${res.status}`)), { refused: res.status < 500, status: res.status, ...(j.retry_after_s !== undefined ? { retry_after_s: j.retry_after_s } : {}) });
    return { record: String(j.record), tier: Number(j.tier), state: String(j.state) };
  };
  /** POST to the kernel: its answer, or its reason thrown (`refused`: the kernel's own 4xx or never reached, so nothing was filed). */
  const post = async (path: string, body: unknown, ms: number) => {
    if (!k) throw Object.assign(new Error("the board has no kernel to ask"), { refused: true });
    const res = await kernelCall(k, path, { body, ms }).catch((e: Error & { cause?: Cause }) => { throw Object.assign(e, { refused: neverConnected(e.cause) }); });
    const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    // The backplane's refusal is { error: { code, type, message } }; a retryable one (an apply between its detach and the restart)
    // also says when to try again, and nothing was written, so it is not an unknown outcome either.
    const err = j.error as { message?: unknown } | string | undefined;
    if (!res.ok) throw Object.assign(new Error(String((typeof err === "object" ? err?.message : err) ?? j.message ?? `the kernel answered ${res.status}`)), { refused: res.status < 500, status: res.status, ...(typeof j.retry_after_s === "number" ? { retry_after_s: j.retry_after_s } : {}) });
    return j;
  };
  const libraryPlan: Records["libraryPlan"] = (entry, settings) => post("/v1/library/plan", { entry, ...(settings ? { settings } : {}) }, 180_000);
  const install: Records["install"] = async (task, change, credential) => {
    const { kind: _kind, ...rest } = change;
    const j = await post("/v1/library/install", { task, ...rest, ...(credential ? { credential } : {}) }, 240_000);
    return { record: String(j.record), tier: Number(j.tier), state: String(j.state) };
  };
  const proposeModule: Records["proposeModule"] = async (task, body, credential) => {
    const j = await post("/v1/modules/propose", { task, ...body, credential }, 240_000);
    return { record: String(j.record), tier: Number(j.tier), state: String(j.state), ...(j.existing ? { existing: true } : {}), ...(j.app ? { app: j.app as { record: string; tier: number; state: string } } : {}) };
  };
  const appStart: Records["appStart"] = async (repo) => (await post("/v1/modules/app-start", repo ? { repo } : {}, 120_000)) as never;
  const moduleBase: Records["moduleBase"] = async () => {
    if (!k) throw new Error("the board has no kernel to ask");
    const res = await kernelCall(k, "/v1/modules/base", { ms: 60_000 });
    const j = (await res.json().catch(() => ({}))) as { base?: string };
    if (!res.ok || !j.base) throw new Error(`the kernel answered ${res.status}`);
    return j.base;
  };
  const sharePreview: Records["sharePreview"] = (b) => post("/v1/modules/share/preview", b, 120_000);
  const share: Records["share"] = async (task, change, credential) => {
    const { kind: _kind, ...rest } = change;
    const j = await post("/v1/modules/share", { task, ...rest, ...(credential ? { credential } : {}) }, 180_000);
    return { record: String(j.record), tier: Number(j.tier), state: String(j.state) };
  };
  const validate: Records["validate"] = async (module, settings) => {
    if (!k) return { ok: true };
    const res = await kernelCall(k, "/v1/validate", { body: { module, settings }, ms: 20_000 });
    const j = (await res.json().catch(() => ({}))) as Validation & { message?: string; error?: string };
    if (!res.ok) throw new Error(String(j.message ?? j.error ?? `the kernel answered ${res.status}`));
    return j;
  };
  const explainOf: Records["explain"] = async (id) => {
    if (!k) throw new Error("the board has no kernel to read the record from");
    const get = (path: string) => kernelCall(k, path);
    // ignore: an unreadable chain shows no chain
    const [rec, chain] = await Promise.all([get(`/v1/writes/${encodeURIComponent(id)}`), get(`/v1/writes/${encodeURIComponent(id)}/chain`).catch(() => undefined)]);
    if (!rec.ok) throw Object.assign(new Error(rec.status === 404 ? "no such record" : `the kernel answered ${rec.status}`), { status: rec.status === 404 ? 404 : 502 });
    // The chain is the task as it reads now: a task that is gone (or a kernel without the read) explains without it.
    const asked = chain?.ok ? String(((await chain.json()) as { chain?: unknown }).chain ?? "") : null;
    return explain((await rec.json()) as RecordWhole, asked);
  };
  const one: Records["one"] = async (id) => {
    if (!k) return undefined;
    // The list route's one-record form: the card as every list shows it (the whole diff under review, the shown state).
    const res = await kernelCall(k, `/v1/writes?id=${encodeURIComponent(id)}`);
    if (!res.ok) throw new Error(`the kernel answered ${res.status}`);
    const [r] = ((await res.json()) as { records: KernelRecord[] }).records;
    return r ? recordApproval(r) : undefined;
  };
  return { list, live, allOf, one, connectionHealth, connectionOk, explain: explainOf, advisories, settingsChange, proposeModule, appStart, moduleBase, sharePreview, share, libraryPlan, install, validate };
}
