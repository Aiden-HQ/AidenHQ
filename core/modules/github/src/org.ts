import { z, isoZ, DAY_MS, NeedsAuthorization, type Cursor, type Item, type Json, type Page } from "@aidenhq/core-sdk";
import { forbiddenNeed, OVERLAP_MS, sec, type Read, type Tuning } from "./api.ts";
import { dig, isRec, list, str, type Row } from "./json.ts";
import { isContentRefusal, issuePeople, issueRow, itemRow, projectKey } from "./rows.ts";

// `org:<org>`: the org's issues and pull requests changed since the cursor (org-scoped search, so cost doesn't grow with
// repos), then every Projects (v2) board of the org, read in full (items gone are marked removed).
//
// A fetch reads one page. Its position is the page string:
//   s|<window start>|<n>   search page n of the window starting there
//   b|<after>              the boards listing (after that cursor)
//   i|<number>|<after>     the items of board <number>
// The window start moves up when a window fills the 1000 results search gives.
const PER_PAGE = 100;
const SEARCH_PAGES = 10;
const BOARD_EVERY = 3_600_000;
const CLOSED_EVERY = 7 * DAY_MS;
const INCOMPLETE_RETRY_MS = 30_000;

const Boards = z.record(z.string(), z.object({ at: z.string(), ids: z.array(z.string()) }));
const Account = z.enum(["org", "user"]);
const State = z.object({ acct: Account.optional(), boards: Boards.default({}), queue: z.array(z.number()).default([]), seen: z.array(z.string()).default([]), top: z.string().optional() });
type State = z.infer<typeof State>;

type Result = { page: Page };
const when = (v: unknown, orElse: string) => (typeof v === "string" && v ? v : orElse);

export async function orgFetch(scopeOrg: string, read: Read, tuning: Tuning = {}): Promise<Result> {
  // GitHub org logins are case-insensitive: one canonical identity whatever casing the scope was declared with.
  const org = scopeOrg.toLowerCase();
  const { gh, from, mode, now } = read;
  if (!("since" in from)) throw new Error("an org scope reads time cursors");
  const st = State.parse(read.state);
  const set: Record<string, Json> = {};
  const patch = (k: keyof State, v: Json) => void (set[k] = v);
  const page = "page" in from ? from.page : undefined;
  const [kind = "s", a = "", b = ""] = (page ?? "").split("|");
  const windowEnd = "until" in from ? sec(from.until) : undefined;
  const perPage = tuning.searchPage ?? PER_PAGE;
  const pages = tuning.searchPages ?? SEARCH_PAGES;
  // A live walk's cursor holds where the read started (its high, `since` plus the overlap) until the walk ends; the walk's
  // newest item then becomes the high, so the next read starts two hours behind it.
  const high = mode === "live" ? isoZ(Date.parse(from.since) + OVERLAP_MS) : (windowEnd ?? sec(from.since));
  const cursor = (p?: string, top?: string): Cursor => ({ kind: "time", high: p === undefined && top !== undefined && mode === "live" && top > high ? top : high, ...(p ? { page: p } : {}) });
  const out = (items: Item[], next: Cursor | undefined, done: boolean, wait?: number): Result => {
    const pause = wait ?? gh.pause();
    return { page: { items, ...(next ? { next } : {}), done, ...(Object.keys(set).length ? { state: { set } } : {}), ...(pause === undefined ? {} : { yieldMs: pause }) } };
  };
  const stamp = isoZ(now);

  let acct = st.acct;
  if (!acct) {
    const u = await gh.get(`/users/${org}`);
    acct = dig(u.body, "type") === "User" ? "user" : "org";
    patch("acct", acct);
  }

  if (kind === "s" || page === undefined) {
    const since = a || sec(from.since);
    const n = Number(b) || 1;
    const q = `${acct}:${org} updated:${windowEnd ? `${since}..${windowEnd}` : `>=${since}`}`;
    const r = await gh.get(`/search/issues?q=${encodeURIComponent(q)}&sort=updated&order=asc&per_page=${perPage}&page=${n}`);
    // GitHub answers 200 with `incomplete_results` when a search timed out: the same page is read again, never passed.
    if (dig(r.body, "incomplete_results") === true) return out([], cursor(`s|${since}|${n}`), false, Math.max(INCOMPLETE_RETRY_MS, gh.pause() ?? 0));
    const found = list(dig(r.body, "items"));
    const items: Item[] = [];
    let newest = since;
    for (const i of found) {
      const changed = when(dig(i, "updated_at"), stamp);
      if (changed > newest) newest = changed;
      items.push({ at: changed, table: "issue", row: issueRow(i) });
      for (const u of issuePeople(i)) items.push({ at: changed, table: "users", row: u });
    }
    const top = [st.top ?? "", newest].sort().at(-1) ?? "";
    if (found.length >= perPage && n < pages) return out(items, cursor(`s|${since}|${n + 1}`), false);
    if (found.length >= perPage) {
      // The window is full (search lists 1000): the next one starts where this page began, so an item updated meanwhile, which
      // moves up the order, is read again. A window that cannot move (everything changed in one second) fails loudly.
      const first = when(dig(found[0], "updated_at"), "");
      const last = when(dig(found[found.length - 1], "updated_at"), "");
      const start = first > since ? first : last;
      if (!(start > since)) throw new Error(`GitHub search lists ${pages * perPage} items all updated at ${since}: the window cannot move`);
      return out(items, cursor(`s|${start}|1`), false);
    }
    if (mode === "history" || acct === "user") return out(items, cursor(undefined, top), true);
    patch("top", top);
    return boardsPage(items, undefined);
  }

  async function boardsPage(items: Item[], after: string | undefined): Promise<Result> {
    const r = await gh.graphql("boards", { org, after: after ?? null });
    const conn = dig(r.data, "organization", "projectsV2");
    // A listing starts a fresh queue: boards an interrupted read left in it are found again.
    const queue = after === undefined ? [] : [...st.queue];
    for (const board of list(dig(conn, "nodes"))) {
      const number = Number(dig(board, "number"));
      const project = projectKey(org, number);
      const closed = dig(board, "closed") === true;
      items.push({ at: when(dig(board, "updatedAt"), stamp), table: "project", row: { project, org, number, title: str(dig(board, "title")), url: str(dig(board, "url")), closed, source_updated_at: when(dig(board, "updatedAt"), stamp) } });
      // Open boards are read hourly; a closed one weekly (it rarely changes).
      const read = st.boards[project];
      if (read && now - Date.parse(read.at) < (closed ? CLOSED_EVERY : BOARD_EVERY)) continue;
      queue.push(number);
    }
    patch("queue", queue);
    if (dig(conn, "pageInfo", "hasNextPage") === true) return out(items, cursor(`b|${str(dig(conn, "pageInfo", "endCursor"))}`), false);
    return nextBoard(items, queue);
  }

  function nextBoard(items: Item[], queue: number[]): Result {
    const n = queue[0];
    if (n === undefined) return out(items, cursor(undefined, st.top), true);
    return out(items, cursor(`i|${n}|`), false);
  }

  if (kind === "b") return boardsPage([], a || undefined);

  if (kind === "i") {
    const number = Number(a);
    const project = projectKey(org, number);
    const r = await gh.graphql("board_items", { org, number, after: b || null }, { partial: true });
    const conn = dig(r.data, "organization", "projectV2", "items");
    // A board the account can no longer read answers 200 with a null project: that is no empty board, so nothing is removed.
    // A FORBIDDEN (the org's SSO, its OAuth-app policy or IP allow-list, or the signed-in account's access withdrawn) is the
    // owner's to fix, not another pass's, so it is an authorization need the scheduler backs off, keeping GitHub's own
    // reason and page. A NOT_FOUND on the project is a board that is gone: it leaves the queue. Only the per-item content refusals are
    // tolerated.
    // The board itself gone (GitHub answers NOT_FOUND on the project): it leaves the queue, its items unread and nothing removed. Any
    // other refusal of the whole board (no answer, partial, indeterminate) is read again.
    if (!isRec(conn) && r.errors.length > 0 && r.errors.every((e) => dig(e, "type") === "NOT_FOUND" && JSON.stringify(dig(e, "path")) === JSON.stringify(["organization", "projectV2"]))) {
      const queue = st.queue.filter((x) => x !== number);
      patch("queue", queue);
      patch("seen", []);
      return nextBoard([], queue);
    }
    if (!isRec(conn) || r.errors.some((e) => !isContentRefusal(e))) {
      const detail = JSON.stringify(r.errors).slice(0, 200);
      const forbidden = r.errors.find((e) => dig(e, "type") === "FORBIDDEN");
      if (forbidden) throw new NeedsAuthorization(forbiddenNeed(forbidden, `the credential cannot read board ${project}: ${detail}`, org));
      throw new Error(`GitHub answered no items for board ${project}: ${detail}`);
    }
    const refused = new Set(r.errors.filter(isContentRefusal).map((e) => Number(dig(e, "path", list(dig(e, "path")).length - 2))));
    const items: Item[] = [];
    // A board's first page starts its list of items: ids an interrupted read of another board left are dropped.
    const seen = b ? [...st.seen] : [];
    for (const [i, node] of list(dig(conn, "nodes")).entries()) {
      seen.push(str(dig(node, "id")));
      const row: Row = itemRow(project, node, refused.has(i));
      items.push({ at: when(dig(node, "updatedAt"), stamp), table: "project_item", row });
    }
    if (dig(conn, "pageInfo", "hasNextPage") === true) {
      patch("seen", seen);
      return out(items, cursor(`i|${number}|${str(dig(conn, "pageInfo", "endCursor"))}`), false);
    }
    // The board was read whole: items it held before and no longer lists are removed.
    const now_ = new Set(seen);
    for (const id of st.boards[project]?.ids ?? []) if (!now_.has(id)) items.push({ at: stamp, table: "project_item", row: { project, item_id: id, removed: true } });
    patch("boards", { ...st.boards, [project]: { at: stamp, ids: seen } });
    patch("seen", []);
    const queue = st.queue.filter((x) => x !== number);
    patch("queue", queue);
    return nextBoard(items, queue);
  }
  throw new Error(`org scope: no page ${page}`);
}
