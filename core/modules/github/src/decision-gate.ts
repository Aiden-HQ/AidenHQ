import { z, type HostApi } from "@aidenhq/core-sdk";
import { MEMBERS, Refused, type GitHub } from "./client.ts";
import { RateLimitedRead } from "./rate.ts";

// The one gate every needs-decision escalation passes (the label tool and the decision verdict), so the owner is asked only
// for what is theirs: authority that is real (money, a credential, a security trade-off), a change that reverses a decision
// they recorded (user_visible, cited), or a fix that changes a default every agent or install uses (large_impact, evidence
// only). Everything else is the fleet's call, or the repo's own maintainers'.

const NAME = "[A-Za-z0-9_.-]{1,100}";
const ISSUE_URL = new RegExp(`^https://github\\.com/(${NAME})/(${NAME})/(?:issues|pull)/(\\d{1,10})(?:[#?/].*)?$`);
const ISSUE_REF = new RegExp(`^(${NAME})/(${NAME})#(\\d{1,10})$`);
const DOC = /\bDECISIONS[\w.-]*\b.*\b[A-Z]{1,3}-\d+\b/;
const MEMORY = /^memory:\s*\S.{5,}$/i;

const CITE = "decision_ref: where the owner recorded the decision this change reverses: an entry of a DECISIONS* doc (its path and id, e.g. docs/DECISIONS-ours.md O-14), a memory fact (memory: <fact>), or the issue or pull request link where the owner decided";
export const CITE_HELP = `user_visible only: ${CITE}`;

type Event = { label: string; action: "labeled" | "unlabeled"; actor: string | null; app_id: number | null; trusted: boolean; created_at: string };
type Target = { repo: string; owner: string; name: string };

/**
 * The signed-in account, when the connection has one: an installation that writes only through its App has no user to
 * read, and every other owner it names makes the gate work without it. A rate limit is a failure to retry, not one to read
 * as "no account".
 */
async function signedIn(gh: GitHub): Promise<string | undefined> {
  try {
    const me = z.object({ login: z.string() }).safeParse(await gh.get("/user"));
    return me.success ? me.data.login : undefined;
  } catch (err) {
    if (err instanceof RateLimitedRead) throw err;
    return undefined;
  }
}

/** The orgs and accounts that are this install's own: its fleet org, the product repo's owner and the signed-in account. Nothing else is, whatever the install syncs or watches. */
async function ownOwners(gh: GitHub, ctx: HostApi): Promise<Set<string>> {
  const got = z.record(z.string(), z.object({ value: z.unknown() }).optional()).parse(await ctx.host("settings.read", { keys: ["github_fleet_org", "github_product_repo"] }));
  const fleet = z.string().safeParse(got.github_fleet_org?.value);
  const product = z.string().safeParse(got.github_product_repo?.value);
  const me = await signedIn(gh);
  return new Set([fleet.success ? fleet.data : "", product.success ? (product.data.split("/")[0] ?? "") : "", me ?? ""].filter(Boolean).map((s) => s.toLowerCase()));
}

/** Where a citation points, in the shapes the tool accepts; undefined when it is none of them. */
function cited(ref: string): { kind: "thread"; repo: string; number: number } | { kind: "text" } | undefined {
  const t = ref.trim();
  const m = ISSUE_URL.exec(t) ?? ISSUE_REF.exec(t);
  if (m) return { kind: "thread", repo: `${m[1]}/${m[2]}`, number: Number(m[3]) };
  return DOC.test(t) || MEMORY.test(t) ? { kind: "text" } : undefined;
}

const THREAD_PAGES = 10;

/** Whether any record `path` lists (a page of 100 at a time, at most THREAD_PAGES) carries a member's word. */
async function memberWord(gh: GitHub, path: string): Promise<boolean> {
  for (let page = 1; page <= THREAD_PAGES; page++) {
    const batch = z.array(z.object({ author_association: z.string().optional(), state: z.string().optional() })).parse(await gh.get(path, { per_page: 100, page }));
    // A pending review is its author's draft, not yet anyone's word.
    if (batch.some((c) => c.state !== "PENDING" && MEMBERS.has(String(c.author_association ?? "")))) return true;
    if (batch.length < 100) return false;
  }
  return false;
}

/** A cited thread must exist, be another one than the issue itself, and hold a member's word (the author's, a comment, or a submitted review of a pull request). */
async function threadProblem(gh: GitHub, t: { repo: string; number: number }, self: Target, number: number): Promise<string | undefined> {
  if (t.repo.toLowerCase() === self.repo.toLowerCase() && t.number === number) return "decision_ref is this issue itself: cite the earlier decision it reverses";
  const base = `/repos/${t.repo}/issues/${t.number}`;
  let member: boolean;
  try {
    const issue = z.object({ author_association: z.string().optional(), pull_request: z.unknown().optional() }).parse(await gh.get(base));
    member = MEMBERS.has(String(issue.author_association ?? "")) || (await memberWord(gh, `${base}/comments`)) || (issue.pull_request !== undefined && (await memberWord(gh, `/repos/${t.repo}/pulls/${t.number}/reviews`)));
  } catch (err) {
    return `decision_ref ${t.repo}#${t.number} can't be read (${err instanceof Error ? err.message.slice(0, 120) : String(err)}): cite a thread this install can read`;
  }
  return member ? undefined : `decision_ref ${t.repo}#${t.number} holds no word of a member of ${t.repo}: cite where the owner decided`;
}

/** Where a trusted collaborator (a person, never an App's cleanup) already took needs-decision off this issue: the answer is on it, so it is never asked again. */
async function answerLink(gh: GitHub, r: Target, number: number, e: Event): Promise<string> {
  const issue = `https://github.com/${r.repo}/issues/${number}`;
  try {
    const since = new Date(Date.parse(e.created_at) - 86_400_000).toISOString();
    const comments = await gh.get<{ user?: { login?: string }; created_at?: string; html_url?: string }[]>(`/repos/${r.owner}/${r.name}/issues/${number}/comments`, { per_page: 100, since });
    const mine = comments.filter((c) => (c.user?.login ?? "").toLowerCase() === (e.actor ?? "").toLowerCase() && Date.parse(String(c.created_at)) <= Date.parse(e.created_at) + 600_000).at(-1);
    return mine?.html_url ?? issue;
  } catch {
    return issue;
  }
}

/**
 * Refuses an escalation the owner is not the one to answer, each refusal saying what to do instead:
 * another org's repo (ask its maintainers there), a question already answered on the issue (the answer is linked), and a
 * user_visible change that cites no recorded owner decision it reverses.
 */
export async function decisionGate(gh: GitHub, ctx: HostApi, r: Target, number: number, a: { authority?: string | undefined; decision_ref?: string | undefined }, decisionEvents: Event[]): Promise<void> {
  if (!(await ownOwners(gh, ctx)).has(r.owner.toLowerCase())) {
    throw new Refused(`${r.repo} is not one of this install's own repos, so what its issue changes is its maintainers' call, never the owner's. Ask them on the issue itself: post github_issue_verdict ask, mentioning the CODEOWNERS of the paths it touches (or the repo's maintainers) with the decision, your recommended option and the options, and wait there with the issue's normal wait.`);
  }
  const answered = decisionEvents.filter((e) => e.action === "unlabeled" && e.trusted && e.app_id === null && !(e.actor ?? "").toLowerCase().endsWith("[bot]")).at(-1);
  if (answered) {
    throw new Refused(`#${number} was already decided: ${answered.actor ?? "a trusted collaborator"} took needs-decision off on ${answered.created_at.slice(0, 10)}, see ${await answerLink(gh, r, number, answered)}. Carry that answer out (brief the fix with it) instead of asking again.`);
  }
  if (a.authority !== "user_visible") return;
  const ref = a.decision_ref?.trim();
  const found = ref ? cited(ref) : undefined;
  if (!found) {
    throw new Refused(ref
      ? `decision_ref is not a citation this tool reads. ${CITE}.`
      : `A change to what users see is the owner's call only when it reverses a decision they recorded: pass ${CITE}. Without one, make the builder's call under the design floors: take the better option, brief the build (verdict real) and say on the issue what you chose and why.`);
  }
  if (found.kind === "thread") {
    const bad = await threadProblem(gh, found, r, number);
    if (bad) throw new Refused(bad);
  }
}
