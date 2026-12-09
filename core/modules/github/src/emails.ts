import type { FetchResult } from "@aidenhq/core-sdk";
import { RateLimited, type Read } from "./api.ts";
import { dig, list, str } from "./json.ts";
import { EMAILS_BATCH } from "./decl.ts";
import { realEmail } from "./rows.ts";

// A real email for each GitHub person still without one (ported from legacy sources.ts syncEmails): the public profile email,
// else the author address of their latest commits in the org (GitHub gives a non-owner no other address). People are matched
// across sources by the email the source gives (the apps platform's people pass), so this is what lets a GitHub account be linked.
// Scope `emails:<org>`, a token cursor: `after:<user_id>` mid-round, `done:<time>` once a round ended; the next round starts a
// week later. At most BATCH people a pass, within BUDGET_MS; a person with neither address stays null until the next round.
const EVERY_MS = 7 * 24 * 3_600_000;
const BUDGET_MS = 2 * 60_000;
// Commit search rejects a query of qualifiers alone (422), so the message text is an OR of common words.
const COMMIT_TEXT = "(fix OR add OR update OR merge OR docs OR feat)";
// A person GitHub won't show or search (renamed, deleted, blocked, refused to this sign-in, unsearchable login) is skipped; a
// server error ends the pass, which resumes at this place (a rate limit pauses the scope before here).
const skipped = (status: number) => status >= 300 && status < 500;
// A person looked up with nothing found is not looked up again for this long (their profile and commits rarely change): the
// scope's module state holds when, so a round's lookups are the new people, not everyone still without an address every week.
const RECHECK_MS = 30 * 24 * 3_600_000;
// A pass cut short by GitHub's rate limit (commit search allows about 30 reads a minute, fewer when it is busy) keeps the
// people it finished and waits this long when GitHub names no reset.
const LIMITED_WAIT_MS = 60_000;

/** The people of the source still without an email, after `after` (a numeric user id), oldest id first. */
type NoEmail = (after: string) => Promise<{ user_id: string; handle: string }[]>;

export async function emailsFetch(org: string, r: Read, people: NoEmail, deadline = Date.now() + BUDGET_MS): Promise<FetchResult> {
  const cur = "token" in r.from ? r.from.token : "";
  const same = { page: { items: [], next: { kind: "token" as const, token: cur }, done: true } };
  if (r.mode === "history") return same;
  if (cur.startsWith("done:") && r.now - Date.parse(cur.slice(5)) < EVERY_MS) return same;
  const after = cur.startsWith("after:") ? cur.slice(6) : "0";
  const rows = await people(after);
  const at = new Date(r.now).toISOString();
  const items: { at: string; table: string; row: { user_id: string; email: string } }[] = [];
  let done = after;
  let limited: RateLimited | undefined;
  // Background work yields GitHub's budget to the live reads (the change feed) before it is used up: down to the floor it
  // reads on, then the pass ends here and the scope waits for the reset, instead of GitHub refusing every scope of the account.
  let held: number | undefined;
  const looked = lookedUp(r.state["looked"], r.now);
  try {
    for (const { user_id, handle } of rows) {
      // Out of time: the people left stay due for the next pass, from this round's place.
      if (Date.now() >= deadline) break;
      if (looked[user_id]) {
        done = user_id;
        continue;
      }
      const wait = r.gh.pause() ?? r.gh.held(`/users/${handle}`);
      if (wait !== undefined) {
        held = wait;
        break;
      }
      const u = await r.gh.read(`/users/${encodeURIComponent(handle)}`);
      if (u.status >= 500) throw new Error(`GitHub GET /users/${handle}: ${u.status}`);
      if (skipped(u.status) || String(dig(u.body, "id")) !== user_id) {
        // Not shown, or the login now belongs to someone else: asked again next round.
        done = user_id;
        continue;
      }
      let email = realEmail(dig(u.body, "email"));
      let answered = true;
      if (!email) {
        const found = r.gh.held("/search/commits");
        if (found !== undefined) {
          held = found;
          break;
        }
        const s = await r.gh.read(`/search/commits?q=${encodeURIComponent(`${COMMIT_TEXT} author:${handle} user:${org}`)}&sort=author-date&order=desc&per_page=10`);
        if (s.status >= 500) throw new Error(`GitHub commit search for ${handle}: ${s.status}`);
        // GitHub drops an author: it can't resolve and lists everyone's commits, so only this person's own count.
        // A search that timed out (`incomplete_results`) may have missed the person's commit: it is unanswered too, asked again next round.
        answered = !skipped(s.status) && dig(s.body, "incomplete_results") !== true;
        for (const c of skipped(s.status) ? [] : list(dig(s.body, "items")))
          if (str(dig(c, "author", "login")).toLowerCase() === handle.toLowerCase() && (email = realEmail(dig(c, "commit", "author", "email")))) break;
      }
      if (email) items.push({ at, table: "users", row: { user_id, email } });
      else if (answered) looked[user_id] = at;
      done = user_id;
    }
  } catch (err) {
    // The people found so far are kept and the round resumes after them once the limit passes: a pass that threw them all
    // away would hit the same limit at the same place every time, backing off to hourly without ever getting past it.
    if (!(err instanceof RateLimited) || done === after) throw err;
    limited = err;
  }
  // A round that ran out of time or filled a batch resumes at its place; only an exhausted list ends it.
  const token = limited || held !== undefined || Date.now() >= deadline || rows.length === EMAILS_BATCH ? `after:${done}` : `done:${at}`;
  // A limited pass is not done: the runner sleeps the wait and walks on from the saved place, instead of treating the round as
  // finished and starting the next pass at the normal cadence.
  return { page: { items, next: { kind: "token", token }, done: !limited && held === undefined, ...(limited ? { retryAfterMs: limited.retryAfterMs ?? LIMITED_WAIT_MS } : held === undefined ? {} : { yieldMs: held }), state: { set: { looked } } } };
}

// The module state's record of who was looked up and when, without what has aged out.
function lookedUp(stored: unknown, now: number): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof stored === "object" && stored !== null)
    for (const [id, at] of Object.entries(stored)) if (typeof at === "string" && now - Date.parse(at) < RECHECK_MS) out[id] = at;
  return out;
}
