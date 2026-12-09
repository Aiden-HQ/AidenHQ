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

/** The people of the source still without an email, after `after` (a numeric user id), oldest id first. */
type NoEmail = (after: string) => Promise<{ user_id: string; handle: string }[]>;
// GitHub's search API allows 30 reads a minute, and one pass may spend up to a batch of 40 back to back: past this many
// commit searches a pass stops at its place, so the next one (15 minutes on) spends the rest instead of tripping the
// secondary limit that the pass would then hit on every retry.
const SEARCH_PER_MINUTE = 30;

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
  let searches = 0;
  try {
    for (const { user_id, handle } of rows) {
      // Out of time, or the search budget spent: the people left stay due for the next pass, from this round's place.
      if (Date.now() >= deadline || searches >= SEARCH_PER_MINUTE) break;
      const u = await r.gh.read(`/users/${encodeURIComponent(handle)}`);
      if (u.status >= 500) throw new Error(`GitHub GET /users/${handle}: ${u.status}`);
      if (skipped(u.status) || String(dig(u.body, "id")) !== user_id) {
        // Not shown, or the login now belongs to someone else.
        done = user_id;
        continue;
      }
      let email = realEmail(dig(u.body, "email"));
      if (!email) {
        searches += 1;
        const s = await r.gh.read(`/search/commits?q=${encodeURIComponent(`${COMMIT_TEXT} author:${handle} user:${org}`)}&sort=author-date&order=desc&per_page=10`);
        if (s.status >= 500) throw new Error(`GitHub commit search for ${handle}: ${s.status}`);
        // GitHub drops an author: it can't resolve and lists everyone's commits, so only this person's own count.
        for (const c of skipped(s.status) ? [] : list(dig(s.body, "items")))
          if (str(dig(c, "author", "login")).toLowerCase() === handle.toLowerCase() && (email = realEmail(dig(c, "commit", "author", "email")))) break;
      }
      if (email) items.push({ at, table: "users", row: { user_id, email } });
      done = user_id;
    }
  } catch (err) {
    // The shared search budget ran out mid-round (another scope spent it): keep the people already read, at this
    // place, and wait the vendor's own deadline (a floor on the next pass), so it resumes instead of re-reading them.
    if (!(err instanceof RateLimited)) throw err;
    return { page: { items, next: { kind: "token", token: `after:${done}` }, done: true, retryAfterMs: Math.max(1, err.retryAfterMs ?? 60_000) } };
  }
  // A round that ran out of time, filled a batch or spent its searches resumes at its place; only an exhausted list ends it.
  const token = Date.now() >= deadline || rows.length === EMAILS_BATCH || searches >= SEARCH_PER_MINUTE ? `after:${done}` : `done:${at}`;
  return { page: { items, next: { kind: "token", token }, done: true } };
}
