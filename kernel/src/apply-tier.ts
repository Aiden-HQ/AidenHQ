// kernel.apply's planner: what an instance change is, read from git by the code host. The kernel
// plans every kernel.apply with it (writes.ts `planners`), whoever files it: the release train, the updater, an agent's job.
// The plan is the record's args (the commit, its files and the module changes it brings) and its card (the diff whole, bound by
// its hash in the targets). Its tier is the kind's floor (1: the AI reviewer reads every apply) and computeTier's; this file adds
// only code's hard refusals (a file that doesn't parse, a pin off product main, module changes it can't read, a routing commit
// that moves more than routing) and the authority lines the card and the reviewer read. Pure, except createApplyPlanner.
import { execFile } from "node:child_process";
import { sha256 } from "./http.ts";
import YAML from "yaml";
import { readDigest, productPin, bumpTitle, type Generation, type Read, type Source } from "./apply.ts";
import { strayFiles } from "../sdk/src/instance-paths.ts";
import { applyCard, repoKey } from "./kinds.ts";
import { authorityLines, diffAll, forkChanges, grantOverrides, inputChanges, marketplaceChanges, moduleInputs, skillLines, withGrantOverrides, type ModuleDiff, type ModuleInput } from "../../scripts/compiler/authority.ts";
import { effective } from "../../scripts/compiler/release.ts";
import { hostFetch, libraryAt, officialSides, remoteCodeText, withLibrary, withRemote } from "../../scripts/compiler/sources.ts";
import { UPDATER, canonical, type Requester } from "./records.ts";
import { DEFAULT_WEIGHTS, teamProblems } from "./team-routing.ts";
import type { Raise } from "./tier.ts";

/**
 * The change's own content key: a sha256 over the planned files' sorted `path\0newText` (null for a delete), never the commit.
 * The record's `content` column binds the owner's veto and the owner notice across a refile on a new branch or commit.
 */
export function changeContent(files: Iterable<[string, string | null]>): string {
  const sorted = [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return sha256(sorted.map(([p, t]) => `${p}\0${t === null ? "\0" : t}`).join("\n"));
}

export const parse = (text: any) => {
  try {
    return text == null ? undefined : (YAML.parse(String(text)) ?? {});
  } catch {
    return null; // unparseable: unrecognised
  }
};
export const eq = (a: any, b: any) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const changedKeys = (a: any = {}, b: any = {}) => [...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])].filter((k) => !eq(a?.[k], b?.[k]));

/**
 * Code's hard refusals on an apply (each a reason; any refuses it at filing) and the authority lines its card carries (the
 * module authority diff, authorityArgs). `s`: the commit's files and both sides' texts, the product pin's move, the module
 * state (moduleTierState), whether it is the routing loop's commit and whether the updater verified its release move.
 */
export function applyParts(s: any): { refusals: string[]; authority: string[]; ownerOnly: boolean; official: boolean } {
  const refusals: string[] = [];
  for (const f of s.files ?? []) {
    let m: any;
    if (f === "instance.yaml") for (const r of instanceRefusals(s)) refusals.push(r);
    // apps.yaml only goes (the move into modules, compiler/apps-move.ts): an app is part of a module now.
    else if (f === "apps.yaml" && s.head?.[f] !== undefined) refusals.push("apps.yaml is gone: an app is part of a module (modules/<name>/module.yaml `apps:`), with the owner's share and panel in instance.yaml `apps.<name>`");
    else if (/^modules\/[a-z0-9][a-z0-9-]*\/module\.yaml$/.test(f) && (parse(s.base?.[f]) === null || parse(s.head?.[f]) === null)) refusals.push(`${f} doesn't parse`);
    // agents/<key>/AGENTS.md is a module agent's handbook fork only: a new one comes with its fork in instance.yaml.
    else if ((m = /^agents\/([a-z0-9][a-z0-9-]*)\/AGENTS\.md$/.exec(f)) && s.base?.[f] === undefined && s.head?.[f] !== undefined && !forked(s, m[1])) refusals.push(`${f} is a module agent's handbook fork, without overrides.agents.${m[1]}.handbook_fork in instance.yaml`);
  }
  // A release move runs the release's prebuilt images, so it is official only as the updater's verified move.
  const [bi, hi] = [parse(s.base?.["instance.yaml"]), parse(s.head?.["instance.yaml"])];
  const along = Boolean(s.pin?.forward) && hi?.product_fork == null && (eq(bi?.release, hi?.release) || s.releaseVerified === true);
  const a = authorityArgs(s, along, s.local ?? []);
  return { refusals, authority: a.authority ?? [], ownerOnly: a.ownerOnly === true, official: a.official === true };
}

/** Whether instance.yaml on either side forks this module agent's handbook (overrides.agents.<key>.handbook_fork). */
const forked = (s: any, key: any) => ["base", "head"].some((side) => parse(s[side]?.["instance.yaml"])?.overrides?.agents?.[key]?.handbook_fork != null);

/** instance.yaml's refusals: either side unparseable, module changes that can't be read, a pin off product main, a routing commit that moves more. */
function instanceRefusals(s: any): string[] {
  const base = parse(s.base?.["instance.yaml"]);
  const head = parse(s.head?.["instance.yaml"]);
  if (!base || !head) return ["instance.yaml doesn't parse"];
  const out: string[] = [];
  const keys = changedKeys(base, head);
  if (["product", "modules", "marketplaces", "release", "product_fork"].some((k) => keys.includes(k)) || !eq(grantOverrides(base), grantOverrides(head))) {
    if (s.pinError) out.push(s.pinError);
    else if (s.modulesError || !s.modules) out.push(`couldn't read the module changes${s.modulesError ? ` (${s.modulesError})` : ""}; try again`);
    try { marketplaceChanges(s.effective?.base ?? base, s.effective?.head ?? head); } catch (err: any) { out.push(`instance.yaml marketplaces: ${String(err.message ?? err).slice(0, 200)}`); }
    try { forkChanges(base, head); } catch (err: any) { out.push(`instance.yaml forks: ${String(err.message ?? err).slice(0, 200)}`); }
  }
  if (keys.includes("product") && !s.pin?.forward && !s.pin?.back) out.push("the product pin moves, and not along product main");
  // The routing learning loop's own commit (the kernel wrote it: `s.routingTune`) moves only members' repos and routing weights.
  if (keys.includes("teams") && s.routingTune) {
    const routing = routingDiff(s.base?.["instance.yaml"], s.head?.["instance.yaml"]);
    if ("problem" in routing) out.push(`a routing change moves only members' repos and routing weights: ${routing.problem}`);
  }
  return out;
}

/**
 * The release the owner's standing authority asks for: the kernel's updater moving the pin along the same source, forward,
 * while auto-updates are on (both sides; unset is on), to exactly the instance.yaml it verified itself for this base
 * (`verified`: the planner checked it, never the requester's say-so). Its name, else undefined. The record carries it
 * (args.release), so the reviewer reads the owner's request for that release, its official modules' authority included.
 */
export function standingRelease(base: any, head: any, verified: boolean, back: boolean): string | undefined {
  const auto = (i: any) => i?.settings?.auto_update !== "off";
  const ok = verified && base?.release != null && head?.release != null && eq(base.release?.source, head.release?.source) && auto(base) && auto(head) && !back;
  return ok && typeof head.release.name === "string" ? head.release.name : undefined;
}

// ---- Team routing (the learning loop, routing-tune.ts): the one routing gate ----
/** One changed value: its path in instance.yaml and its value before and after (undefined: absent). */
export type Leaf = { path: string[]; before?: unknown; after?: unknown };
const isDict = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const sameValue = (a: unknown, b: unknown) => canonical(a ?? null) === canonical(b ?? null);

/** A team without the leaves the loop may change (members' repos, routing weights): everything else must stay equal. */
function fixedPart(t: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { ...t, members: Object.fromEntries(Object.entries(isDict(t.members) ? t.members : {}).map(([k, m]) => [k, isDict(m) ? { ...m, repos: undefined } : m])) };
  if (isDict(t.routing)) { const { weights: _w, ...rest } = t.routing; out.routing = Object.keys(rest).length ? rest : undefined; }
  return out;
}

/** Whether a YAML node holds an alias or a merge key: a value shared with another place, which a leaf-wise check can't see. */
function shares(node: unknown): boolean {
  let found = false;
  if (node) YAML.visit(node as YAML.Node, { Alias: () => ((found = true), YAML.visit.BREAK), Pair: (_k, p) => { if (YAML.isScalar(p.key) && (p.key.value === "<<" || typeof p.key.value === "symbol")) return ((found = true), YAML.visit.BREAK); } });
  return found;
}

/**
 * The routing diff between two instance.yaml texts, or why it isn't one: only members' `repos` and `routing.weights` move, on
 * teams and members both sides have, every value valid by the one team schema (team-routing.ts), and no alias, merge key or
 * duplicate key anywhere under `teams`. Other top-level keys aren't looked at (apply-tier judges each key on its own; the
 * writer checks them equal). The single routing gate: apply-tier.ts and the writer both call it.
 */
export function routingDiff(baseText: string | undefined, headText: string | undefined): { leaves: Leaf[] } | { problem: string } {
  const docs = [baseText, headText].map((t) => YAML.parseDocument(String(t ?? "")));
  if (docs.some((d) => d.errors.length)) return { problem: "instance.yaml doesn't parse (or repeats a key)" };
  if ([baseText, headText].some((t) => /^%YAML/m.test(String(t ?? "")))) return { problem: "instance.yaml carries a %YAML directive" };
  if (docs.some((d) => shares(d.get("teams", true)))) return { problem: "teams: uses an alias or a merge key" };
  const [b, h] = docs.map((d) => (d.toJS() ?? {}).teams);
  if (!isDict(b) || !isDict(h)) return { problem: "teams: must be a map on both sides" };
  if (!sameValue(Object.keys(b).sort(), Object.keys(h).sort())) return { problem: "a team is added or removed" };
  const leaves: Leaf[] = [];
  for (const t of Object.keys(h)) {
    if (sameValue(b[t], h[t])) continue;
    if (!isDict(b[t]) || !isDict(h[t])) return { problem: `teams.${t}: not a map` };
    if (!sameValue(fixedPart(b[t]), fixedPart(h[t]))) return { problem: `teams.${t}: changes more than members' repos and routing weights` };
    const problems = teamProblems(t, h[t]);
    if (problems.length) return { problem: problems[0]! };
    for (const m of Object.keys(h[t].members)) {
      const [x, y] = [b[t].members[m]?.repos, h[t].members[m]?.repos];
      if (!sameValue(x, y)) leaves.push({ path: ["teams", t, "members", m, "repos"], before: x, after: y });
    }
    const [bw, hw] = [b[t].routing?.weights ?? {}, h[t].routing?.weights ?? {}];
    for (const w of Object.keys(DEFAULT_WEIGHTS)) if (!sameValue(bw[w], hw[w])) leaves.push({ path: ["teams", t, "routing", "weights", w], before: bw[w], after: hw[w] });
  }
  return leaves.length ? { leaves } : { problem: "teams: nothing changes" };
}

/**
 * The module side of an apply (its authority lines): when the product pin, the `modules:` list, a marketplace, a
 * release, a fork or an agent's grants override moves, each module's manifest on both sides (the loader reads them at the
 * product commits, which `product` must hold) and whether its code changed. { modulesError } when anything can't be read or resolved
 * (with `unread` when a git or tar process failed: the planner answers 503, to be filed again); { pinError } when a pin isn't a full commit (refused).
 */
function moduleTierState(baseText: string | undefined, headText: string | undefined, product: string) {
  if (baseText === undefined || headText === undefined) return {};
  try {
    const [bi, hi] = [YAML.parse(baseText) ?? {}, YAML.parse(headText) ?? {}];
    if (["product", "modules", "marketplaces", "release", "product_fork"].every((k) => eq(bi[k], hi[k])) && eq(grantOverrides(bi), grantOverrides(hi))) return {};
    const [from, to] = [String(bi.product ?? ""), String(hi.product ?? "")];
    if (![from, to].every((x) => /^[0-9a-f]{40}$/.test(x))) return { pinError: "the product pin isn't a full commit on both sides" };
    // The official modules by folder tree id; third-party modules (marketplaces:) at their pinned shas. A release supplies
    // the official marketplace, read at its distro sha on both sides; a fork sits on top of what it resolves to.
    const fetch = { ...hostFetch(product), parse: (t: string) => YAML.parse(t) };
    const [eb, eh] = [effective(bi, fetch), effective(hi, fetch)];
    // Each side's modules as that side's compile reads them: with the default library its product pins (modules/library.json).
    const [lb, lh] = [withLibrary(eb, libraryAt(product, from)), withLibrary(eh, libraryAt(product, to))];
    const read = withRemote({ baseInstance: lb, headInstance: lh, ...officialSides(eb, eh, from, to, product, fetch) }, fetch);
    // Each side's agent grants overrides folded into its module defs: the authority diff judges them like module grants.
    const sides = { ...read, baseDefs: withGrantOverrides(read.baseDefs, bi), headDefs: withGrantOverrides(read.headDefs, hi) };
    return { modules: moduleInputs({ ...sides, always: [] }), marketplaces: [...marketplaceChanges(eb, eh), ...forkChanges(bi, hi), ...inputChanges(bi, hi)], effective: { base: eb, head: eh }, remote: remoteCodeText(lb, lh, fetch, product) };
  } catch (err) {
    // A git or tar process that failed or timed out (a fetch that didn't reach the host) is a read to try again; an Error the
    // compiler throws itself (a bad marketplace entry, a name conflict) is the change's own problem.
    const e = err as { status?: unknown; signal?: unknown; code?: unknown };
    const unread = typeof e.status === "number" || Boolean(e.signal) || typeof e.code === "string";
    return { modulesError: String((err as Error).message ?? err).split("\n")[0]!.slice(0, 200), ...(unread ? { unread: true } : {}) };
  }
}

/** Code's fact for an official update (authorityArgs `official`): the product's own merged code, nothing from elsewhere. */
const OFFICIAL_UPDATE = "Official update (computed by code): the product pin moves forward along the product's own main, with no kernel fork, and every module change below is an official module's, read from the product's modules/ at that commit: code already merged through the product's CI and code review.";

/**
 * What code found, after the diff, for the reviewer (policy 01-what-malice-is.md): the release the owner's auto-updates ask
 * for, whether the apply is an official update, and every module authority line. The reviewer judges each line.
 */
function reviewerFacts(a: { authority?: string[]; release?: string }, official = false): string {
  return [
    a.release && `Release update (computed by code): the kernel's updater moves this instance to release ${a.release}, which it verified, while the owner's auto-updates are on: the owner's standing request for this release.`,
    official && OFFICIAL_UPDATE,
    a.authority?.length && `Module changes (the authority diff, computed by code from the module manifests; owner = new authority):\n${a.authority.join("\n")}`,
  ].filter(Boolean).join("\n\n");
}

/**
 * The authority lines an apply's args carry (so its card lists them, the reviewer reads every one and its digest covers them),
 * owner changes first, each whole: never cut (a change too large to review is refused by the details cap instead). Each
 * module's `code changes` line folds into one. `along`: the product pin moves forward along the product's main with no kernel
 * fork (and a release move is the updater's verified one). `official`: that move, with every change an official module's: an official update, the product's own reviewed code
 * (owner, 2026-12-03: official releases are trusted), so no line is the owner's. `ownerOnly`: a line brings new authority from
 * foreign code (a marketplace's module, a fork), which the owner decides after the reviewer. `local`: the local modules the
 * commit itself changes, read from both instance trees (settings-change.ts applySides).
 */
function authorityArgs(st: { modules?: Record<string, ModuleInput>; marketplaces?: ReturnType<typeof marketplaceChanges> }, along = false, local: ModuleDiff[] = []): { authority?: string[]; ownerOnly?: true; official?: true } {
  const raw = [...(st.modules ? [...(st.marketplaces ?? []), ...diffAll(st.modules)] : []), ...local];
  const official = along && raw.every((d) => d.official || !d.changes.length);
  const diffs = official ? raw.map((d) => ({ ...d, changes: d.changes.map((c) => ({ ...c, owner: false })) })) : raw;
  const ownerOnly = diffs.some((d) => d.changes.some((c) => c.ownerOnly));
  const code = diffs.filter((d) => d.changes.some((c) => c.what === "code changes" && !c.owner)).map((d) => d.module);
  const all = authorityLines(diffs.map((d) => ({ ...d, changes: d.changes.filter((c) => !(c.what === "code changes" && !c.owner)) })));
  const isOwner = (l: string) => l.endsWith("(owner)");
  const lines = [...all.filter(isOwner), ...all.filter((l) => !isOwner(l)), ...(code.length ? [`code changes in ${code.join(", ")} (review)`] : [])];
  return { ...(lines.length ? { authority: lines } : {}), ...(ownerOnly ? { ownerOnly: true as const } : {}), ...(official ? { official: true as const } : {}) };
}

/** The test user as one comparable value: the email trimmed and lower-cased, the apps sorted (compile's own normalisation). */
const identityKey = (t: any) => t === undefined ? undefined : JSON.stringify({
  email: typeof t?.email === "string" ? t.email.trim().toLowerCase() : null,
  apps: (Array.isArray(t?.apps) ? t.apps : []).filter((x: unknown): x is string => typeof x === "string").map((x: string) => x.trim().toLowerCase()).sort(),
});

/**
 * The apply that names or changes the instance's test-user sign-in identity (settings.edge.test_user): it lets an agent sign
 * in as a named account (docs/design/access.md, "Test-user sign-in"), so the plan carries a Tier 2 raise (merit 2; tier.ts
 * decides who sees it, as for every raise) and the lines its card reads: the identity it adds, and the host setup an apply
 * does not do (the canary network's unit, installed once on an upgraded host). Nothing for an apply that leaves the setting
 * alone, or removes it.
 */
function testUserIdentity(baseText: string | undefined, headText: string | undefined): { raise?: Raise; line?: string } {
  const after = parse(headText)?.settings?.edge?.test_user;
  // No test_user in the head is a removal: no raise and no line. (Compile refuses a null one, scripts/edge.ts, so key
  // removal is the only way to drop it.)
  if (after === undefined) return {};
  const email = typeof after?.email === "string" && after.email.trim() ? after.email.trim() : undefined;
  const apps = (Array.isArray(after?.apps) ? after.apps : []).filter((x: unknown): x is string => typeof x === "string" && x.length > 0);
  // The effective identity, by value: a rewrite that only reorders the keys or the apps changes no access, so no raise.
  if (eq(identityKey(parse(baseText)?.settings?.edge?.test_user), identityKey(after))) return {};
  const identity = `Adds a test sign-in identity${email ? `: ${email}` : ""}${apps.length ? ` as a member of ${apps.join(", ")}` : ""}, for agents holding app-tester; read-only sessions of up to 60 minutes (app_page_canary's one 15-minute submission writes); every mint and revoke audited.`;
  const host = "An apply doesn't install the canary network or re-run the computers' rule: on an upgraded host, install ops/vm/canary-net.sh and its aidenhq-canary-net.service once, re-run ops/vm/computer-net.sh (it opens the listener to the computers' bridge), and open the listener with ops/vm/ufw-rules.sh where ufw is active (docs/design/access.md, \"Test-user sign-in\"), or app_page_canary can't start a browser and a box can't reach the listener.";
  return { raise: { tier: 2, rule: "test-user-identity", reason: "adds or changes the instance's agent sign-in identity (settings.edge.test_user)" }, line: `${identity}\n${host}` };
}

/**
 * The product commits a pin move brings, as its own labelled block: code's account of commits already merged on the product's
 * main, never the change under review. It rides in the card's details (the owner reads it) and is handed to the reviewer in
 * the same words as its own field (ReviewContext.productCommits), so the reviewer shows it as PRODUCT_COMMITS, never as the
 * DIFF. The reviewer removes exactly this text from the diff it was sent, so a line of the change can never pass for it.
 */
const PRODUCT_COMMITS_OPEN = "<<<PRODUCT_COMMITS";
const PRODUCT_COMMITS_CLOSE = "PRODUCT_COMMITS>>>";
/** How many commit subjects the roll-up lists before it summarises the rest: a pin move of hundreds of commits stays small. */
const PRODUCT_COMMITS_SHOWN = 60;
/**
 * The most characters of commit subjects the roll-up lists, whatever the row count: a few long subjects must not push the card's
 * details past DETAILS_MAX (the diff takes up to DIFF_MAX of it, and the other facts and the notice below share the rest).
 */
export const PRODUCT_COMMITS_CHARS = 8_000;
/** One subject is cut here, and room is kept under PRODUCT_COMMITS_CHARS for the "...and N more" notice and its compare link. */
const SUBJECT_MAX = 300;
const NOTICE_ROOM = 400;
const SHA = /^[0-9a-f]{40}$/;
const PRODUCT_SLUG = /^[\w.-]+\/[\w.-]+$/;
/**
 * The roll-up for a pin move, capped so its size never depends on the commit count: the first PRODUCT_COMMITS_SHOWN subjects
 * (fewer when they reach PRODUCT_COMMITS_CHARS first),
 * then `...and <M> more` with the true total, and a compare link only when both pins are full shas and the product repo is a
 * plain `owner/name` (nothing from the instance config reaches the card unescaped). `product` is the product repository.
 */
export function productCommits(bump: Bump, product?: string): string {
  // The same characters the card's render() drops (a commit subject may carry them): the reviewer removes exactly this text
  // from the details, so both copies must be identical or the roll-up would stay in the quotable diff.
  const clean = (t: string) => t.replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === "\n" || c === "\t" ? c : " "));
  const lines = bump.log.split("\n").filter((l) => l.length > 0).map((l) => (l.length > SUBJECT_MAX ? `${l.slice(0, SUBJECT_MAX - 1)}…` : l));
  const total = lines.length;
  // Everything fits when both limits hold; otherwise the rows that fit under the characters left after the notice's room.
  const whole = total <= PRODUCT_COMMITS_SHOWN && lines.join("\n").length <= PRODUCT_COMMITS_CHARS;
  const shown = whole ? lines : [];
  for (let used = 0; !whole; ) {
    const l = lines[shown.length];
    if (l === undefined || shown.length >= PRODUCT_COMMITS_SHOWN || used + l.length + 1 > PRODUCT_COMMITS_CHARS - NOTICE_ROOM) break;
    shown.push(l);
    used += l.length + 1;
  }
  const more = total - shown.length;
  // A rollback's log is `to..from` (the commits it removes), so its compare points the same way the log reads.
  const [a, b] = bump.back ? [bump.to, bump.from] : [bump.from, bump.to];
  const link = product && PRODUCT_SLUG.test(product) && a && b && SHA.test(a) && SHA.test(b)
    ? `https://github.com/${product}/compare/${a}...${b}`
    : undefined;
  // A short move reads whole, as it always has. A long one is capped, and then says how many it left out and how many it has.
  const body = [...shown, ...(more > 0 ? [`...and ${more} more (${total} commits in all${link ? `; compare ${link}` : ""})`] : [])].join("\n");
  return clean(`${PRODUCT_COMMITS_OPEN}\nProduct commits the pin move brings, already on the product's main (code's account, not the change under review):\n${bump.title.replaceAll("`", "")}:\n${body}\n${PRODUCT_COMMITS_CLOSE}`);
}
/** The product pin's move, as the product's git reads it on its main: the commits it adds or removes. */
export type Bump = { from?: string; to: string; title: string; forward: boolean; back: boolean; log: string };
type ProductGit = {
  /** Fetches the product's main and says whether `sha` is on it. */
  onMain(sha: string): Promise<boolean>;
  isAncestor(a: string, b: string): Promise<boolean>;
  /** `git log --oneline` of a range. */
  log(range: string): Promise<string>;
};
/** The move a change's `product:` pin makes, null when it doesn't move it, { error } when it can't be applied. */
async function productBump(from: string | undefined, to: string | undefined, g: ProductGit): Promise<Bump | null | { error: string }> {
  if (!to || from === to) return null;
  if (!(await g.onMain(to))) return { error: `product \`${to.slice(0, 9)}\` is not on the product's main` };
  const forward = !from || (await g.isAncestor(from, to));
  const back = !forward && (await g.isAncestor(to, from!));
  const title = bumpTitle({ from, to, forward, back });
  if (!title) return { error: `product pins \`${from!.slice(0, 9)}\` and \`${to.slice(0, 9)}\` have diverged (neither contains the other)` };
  const log = !from ? "" : await g.log(forward ? `${from}..${to}` : `${to}..${from}`);
  return { from, to, title, forward, back, log: log || "(no commits)" };
}

/** What an apply plan returns to writes.ts (its executor@1 plan's shape, planned by the kernel itself). */
type ApplyPlan = {
  args: { repo: string; branch: string; sha: string; files: string[]; authority?: string[]; release?: string; reapply?: boolean };
  /** A raise above the kind's floor (writes.ts): the owner's own card for the identity an agent signs in as. */
  raise?: Raise;
  targets: { diff: string; content: string }; card: Record<string, string>;
  /** The change's own content key (changeContent over the planned files): the record's `content`, never the commit. */
  content: string;
  /**
   * The reviewer's own input (executor.ts ReviewContext): a pin move's product-commit roll-up, and `diff` when the card
   * summarises a lockfile: the reviewer reads every lockfile change whole (a swapped package or resolved URL is what it catches).
   */
  review?: { productCommits?: string; diff?: string };
};
export class Refused extends Error {
  status = 422;
  type = "refused";
}
/** The module names an instance.yaml's `modules:` lists, each `name@marketplace` by its bare name. */
const listedModules = (doc: any): Set<string> =>
  new Set<string>((Array.isArray(doc.modules) ? doc.modules : []).map((m: any) => String(m?.id ?? m).split("@")[0]!));

/**
 * Why this instance.yaml change stops enabling `activeModule` (the module providing the active model provider) and so may not
 * land: after the restart the gateway keeps that provider selected but has no adapter for it, so every model call answers 503
 * no_provider. The same rule read at two moments: settings-change.ts on the change being written, and apply.ts right before a
 * commit lands (the owner may switch providers between the two).
 *
 * What turns the module off is the change itself: a `modules_removed` entry for it, or its listing dropped from `modules:`.
 * Absence from `modules:` alone says nothing — a default-bundle member is enabled in memory and never written to
 * `instance.yaml` (scripts/modules.ts), and `requires` can enable one too — so a head that never listed it and a base that
 * never listed it are the same, not a removal. Returns the refusal text, or undefined when the change keeps it on.
 */
export function providerRemovalRefusal(headText: string | undefined, baseText: string | undefined, active: string | undefined, activeModule: string | undefined): string | undefined {
  if (!active || !activeModule || headText === undefined) return undefined;
  const head = parse(headText);
  if (!head) return undefined;
  const removed = new Set<string>((Array.isArray(head.modules_removed) ? head.modules_removed : []).map((m: any) => String(m?.id ?? m).split("@")[0]!));
  // A `modules_removed` entry names it off outright; otherwise only a listing the change dropped counts as turning it off.
  const base = baseText === undefined ? undefined : parse(baseText);
  const dropped = base !== undefined && listedModules(base).has(activeModule) && !listedModules(head).has(activeModule);
  if (!removed.has(activeModule) && !dropped) return undefined;
  return `${activeModule} provides the active model provider (${active}): switch providers first (Settings, Model), then turn it off`;
}

/** A plan that couldn't be made now (the module side unreadable, or an apply mid-flight): a 503, so a caller tries again rather than taking it as a no. `retry_after_s`: the wait when the cause is known (an apply), so the caller can say when. */
export class Unread extends Error {
  status = 503;
  type = "unavailable";
  retry_after_s?: number;
  constructor(message: string, retry_after_s?: number) { super(message); this.retry_after_s = retry_after_s; }
}
/**
 * The diff as the card and the reviewer read it: each package manager's lockfile section (LOCKFILES, by exact file name: a
 * broad `*.lock` could be a script a skill runs) becomes one line naming its size,
 * every other section kept byte for byte, so the code a change brings is always shown whole. The lockfile's bytes are still
 * bound to the approval (readDigest covers the full read).
 */
export const LOCKFILES = new Set(["bun.lock", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "go.sum", "Cargo.lock", "poetry.lock", "uv.lock", "Gemfile.lock", "composer.lock"]);
export function cardDiff(diff: string): { diff: string; locks: { path: string; added: number; removed: number }[] } {
  const locks: { path: string; added: number; removed: number }[] = [];
  const sections = diff.split(/(?=^diff --git )/m);
  const out = sections.map((sec) => {
    const path = /^diff --git a\/\S+ b\/(\S+)$/m.exec(sec)?.[1];
    // Never in a skill or an agent folder: a file there is what an agent reads or runs, whatever its name.
    if (!path || !LOCKFILES.has(path.split("/").at(-1)!) || /\/(skills|agents)\//.test(path)) return sec;
    const lines = sec.split("\n"), at = lines.findIndex((l) => l.startsWith("@@"));
    const body = at < 0 ? [] : lines.slice(at);
    const added = body.filter((l) => l.startsWith("+")).length, removed = body.filter((l) => l.startsWith("-")).length;
    locks.push({ path, added, removed });
    return `${path}: lockfile, +${added} −${removed} lines (not shown; its bytes are bound to this approval)\n`;
  });
  return { diff: out.join(""), locks };
}
/** The largest diff a card shows: a bigger change is split, never shown in part. */
export const DIFF_MAX = 60_000;
/** The largest card details (the diff, the product commits, third-party code): the reviewer reads them whole. */
export const DETAILS_MAX = 80_000;
/** The largest reviewer input when the card summarises a lockfile (its details with each lockfile whole): what one review can page through. */
const REVIEW_MAX = 500_000;

/**
 * kernel.apply's planner. The requester names the commit (repo, branch, sha); the code host reads it from git (its own copy,
 * or a job's task workspace) and everything else comes from that read, the product's git and the compiled config, never from
 * the requester's words.
 */
export function createApplyPlanner(h: {
  /** The instance repo (owner/name, AIDENHQ_INSTANCE_REPO): the only repository an apply lands on. */
  instanceRepo(): string | undefined;
  read(s: Source): Promise<Read>;
  product: ProductGit;
  /** The product repository (`owner/name`): the compare link on a capped pin move's roll-up, when both pins are full shas. */
  productRepo?: string;
  /** The module side of an instance.yaml change (moduleTierState over the product checkout). */
  modules(baseText: string | undefined, headText: string | undefined): ReturnType<typeof moduleTierState>;
  /**
   * The instance.yaml the release updater would write for release `name` at distro commit `sha` on this base, after every
   * check it makes (updates.ts verify); null when the release fails one or can't be checked.
   */
  verifyRelease(baseText: string, name: string, sha: string): Promise<string | null>;
  /** What the kernel itself says of this commit, shown and reviewed with its diff: a routing experiment's code-made evidence (routing-tune.ts). */
  notes?(sha: string, requester: Requester | undefined, task: string | undefined): string | undefined;
  /**
   * The compile preflight (compile-check.ts) for a product pin move: does the instance at the commit's base with the commit's
   * own instance.yaml compile against the pin it moves to? Throws when the check couldn't run (a 503 to file again).
   */
  preflight?(o: { product: string; pin: string; instance: string; instanceYaml: string }): Promise<{ ok: boolean; error?: string }>;
  /** Both sides of the commit (settings-change.ts applySides): the compiled skill and tool lists, its files with each touched skill folder's, and the local modules' authority diffs. */
  sides?(c: Read): Promise<Sides>;
  /** The settings only the owner grants (a setting declaring `writers: [owner]`, from the module catalog). */
  ownerSettings?(): string[];
  /** The host's apply generations (apply.ts `Generation`): a commit already on main whose newest generation was `refused` is applied again. */
  generations?(): Generation[];
}) {
  /**
   * Whether this is the updater's own release move, to exactly the instance.yaml its verification of that release writes.
   * `verifyRelease` resolves null when the release refuses (a retry refuses it again), the verified text when it passes, and
   * rejects when verification is temporarily unavailable (the network, git or a timeout): that is no answer yet, never a
   * refusal, so it throws `Unread` (503) and the updater files the release again on its next pass.
   */
  async function updaterMove(requester: Requester | undefined, baseText: string | undefined, headText: string | undefined): Promise<boolean> {
    if (requester?.kind !== UPDATER.kind || requester.name !== UPDATER.name || baseText === undefined || headText === undefined) return false;
    const r = parse(headText)?.release;
    if (typeof r?.name !== "string" || typeof r?.sha !== "string") return false;
    const verified = await h.verifyRelease(baseText, r.name, r.sha).catch((e: Error) => { throw new Unread(`couldn't verify the release ${r.name} (${String((e as Error)?.message ?? e).slice(0, 200)}); try again`); });
    return verified === headText;
  }
  return async function plan({ args, requester, task, workspace }: { args: unknown; requester?: Requester; task?: string; workspace?: string }): Promise<ApplyPlan> {
    const a = (args ?? {}) as { repo?: unknown; branch?: unknown; sha?: unknown; reapply?: unknown; retry?: unknown }; // as: the kernel parses a write's args against its kind's schema before the planner sees them
    const reapply = a.reapply === true;
    if (reapply && (requester?.kind !== UPDATER.kind || requester.name !== UPDATER.name)) throw new Refused("reapply is only the updater's same-pin move");
    // The retry of a refused generation is code's own fact, set only by the planner below: a requester's `retry` never makes an empty commit applyable.
    if (a.retry === true) throw new Refused("retry is set by the planner when a commit already on main was last applied by a refused generation");
    if (typeof a.repo !== "string" || typeof a.branch !== "string" || typeof a.sha !== "string") throw new Refused("name the commit to apply: {repo, branch, sha}");
    // The configured instance repo, never the requester's spelling of it: what is read and landed.
    const repo = h.instanceRepo();
    if (!repo || !repoKey(repo)) throw new Refused("the instance repo isn't set here (AIDENHQ_INSTANCE_REPO), so nothing can be applied");
    if (repoKey(a.repo) !== repoKey(repo)) throw new Refused(`an apply lands only on the instance repo (${repo}), not ${a.repo.slice(0, 100)}`);
    // A job's commit is read from its task's workspace (the job's own, never the requester's words); a module's from the code host's copy.
    const src: Source = { repo, branch: a.branch, sha: a.sha, ...(workspace ? { workspace } : {}) };
    const c = await h.read(src);
    // The updater's same-pin re-apply is an empty commit on the instance's main by design; so is a retry of a commit already on main
    // when the host's newest generation is that commit's, refused (nothing was switched, so it is applied again). Any other empty
    // commit is refused, and a failed generation stays held until main moves, as ops/apply-config-work.sh holds it.
    const newest = h.generations?.().filter((g) => !g.revert_of).at(-1);
    // A retry applies exactly this commit: it must be main's tip now, so a main that moved since is never applied under the card.
    const retry = !c.files.length && !reapply && c.base === a.sha && c.main === a.sha && newest?.instance === a.sha && newest.health === "refused";
    if (!c.files.length && !reapply && !retry) throw new Refused("the commit changes nothing against the instance's main");
    const stray = strayFiles(c.files);
    if (stray.length) throw new Refused(`it changes files outside the instance config and its modules (${stray.join(", ")}). Only instance.yaml, owner/profile.md, agents/<key>.md, agents/<key>/AGENTS.md (a handbook fork) and a local module's files modules/<name>/… (no hidden files but .dockerignore, no node_modules or dist) can be applied; product code and official module handbooks change only upstream, as a product issue`);
    // The owner's profile is the owner's own save or Aiden's (fleet-admin): never another agent's apply, however filed.
    if (c.files.includes("owner/profile.md") && requester && !(requester.roles ?? []).includes("kernel.fleet-admin")) throw new Refused("owner/profile.md changes only through Aiden (kernel.fleet-admin) or the owner's own save: ask Aiden");
    const shown = cardDiff(c.diff).diff;
    if (shown.length > DIFF_MAX) throw new Refused(`the diff is too large to review (${c.files.length} files, ${shown.length} characters): split the change into smaller ones`);
    const [baseI, headI] = [c.texts.base["instance.yaml"], c.texts.head["instance.yaml"]];
    const bump = await productBump(productPin(baseI), productPin(headI), h.product);
    if (bump && "error" in bump) throw new Refused(bump.error);
    // The updater's own release move, to exactly the instance.yaml its verification writes (which may drop the obsolete
    // `aidenhq` marketplace entry: its only other change).
    const releaseVerified = !eq(parse(baseI)?.release, parse(headI)?.release) && (await updaterMove(requester, baseI, headI));
    // A product pin move lands alone: the compile preflight below checks exactly that tree, and nothing else rides with it.
    const alone = ["product", "release", ...(releaseVerified ? ["marketplaces"] : [])];
    if (bump && (c.files.length !== 1 || changedKeys(parse(baseI), parse(headI)).some((k) => !alone.includes(k)))) throw new Refused("a product pin move lands alone: file the other changes in their own commit");
    // A pin move lands alone, so the base tree with the commit's instance.yaml is exactly what the apply compiles: compiled now
    // with the target's own compiler, before it is filed (a release move changes `release:` with the pin, so the file goes whole).
    if (bump && h.preflight) {
      if (!c.base || headI === undefined) throw new Unread("the commit's base isn't known; try again");
      const v = await h.preflight({ product: bump.to, pin: bump.to, instance: c.base, instanceYaml: headI }).catch((e: Error) => { throw new Unread(`couldn't compile the instance against ${bump.to.slice(0, 12)} (${String(e?.message ?? e).slice(0, 200)}); try again`); });
      if (!v.ok) throw new Refused(`the instance doesn't compile against ${bump.to.slice(0, 12)}: ${v.error ?? "the staged compile failed"}`);
    }
    // The module sides and the skill lines: whenever the change touches instance.yaml or any module folder. Skill lines come from
    // both sides compiled with the running product, so a product pin move (judged by the module authority diff) has none.
    const config = c.files.some((f) => f === "instance.yaml" || f === "apps.yaml" || f.startsWith("modules/") || f.startsWith("agents/"));
    // Any file checkoutTree reads (owner/ too) can grow the tree past what the next apply can load: the size check below runs
    // for those, while the module state and skill lines stay with a change to the compiled config.
    const tree = config || c.files.some((f) => f.startsWith("owner/"));
    const st = { ...(config ? h.modules(baseI, headI) : {}) } as ReturnType<typeof moduleTierState> & { remote?: string };
    // The module side couldn't be read (a fetch or git read that failed): no answer yet, never a refusal, so the caller files again.
    if ("unread" in st && st.unread) throw new Unread(`couldn't read the module changes (${st.modulesError}); try again`);
    // Both sides compiled: a head that doesn't compile is refused here, before it could land on main.
    // A checkout that moved off the kernel's compiler mid-apply is retryable, never the instance's refusal (settings-change.ts Applying).
    const sides = tree && !bump && h.sides ? await h.sides(c).catch((e: Error & { status?: number; retry_after_s?: number }) => {
      if (e.status === 503) {
        // A retryable no-write (an apply moved the checkout) keeps its hint: the caller must read it as "not filed, retry", never
        // as an unknown outcome that may have filed something.
        throw new Unread(`${e.message}; try again`, e.retry_after_s);
      }
      throw new Refused(`it doesn't compile: ${String(e.message).split("\n")[0]!.slice(0, 300)}`);
    }) : undefined;
    const skills = sides ? skillLines(sides) : [];
    // A local skill an agent starts using: its whole text, for the reviewer (the diff carries it only when the skill itself
    // changed); the details' size limit refuses one too large to review.
    const enabledText = Object.entries(sides?.enabledTexts ?? {}).map(([id, t]) => `Skill ${id}, newly enabled (its SKILL.md and references, data):\n${t}`).join("\n\n");
    const notes = h.notes?.(a.sha, requester, task);
    // The routing learning loop's commit: only instance.yaml's teams may move (the rules refuse anything else).
    if (notes && (c.files.length !== 1 || c.files[0] !== "instance.yaml" || changedKeys(parse(baseI), parse(headI)).some((k) => k !== "teams"))) throw new Refused("a routing change moves only instance.yaml's teams");
    const { refusals, authority: modules, ownerOnly, official } = applyParts({ files: c.files, base: c.texts.base, head: c.texts.head, pin: bump ? { forward: bump.forward, back: bump.back } : null, routingTune: Boolean(notes), releaseVerified, ...st, local: sides?.local ?? [] });
    if (refusals.length) throw new Refused(refusals.join("; "));
    // What only the owner grants, whoever files it (his own save is decided at filing): a pin move lands alone and is judged as a release.
    const held = bump ? [] : ownerHeld(baseI, headI, h.ownerSettings?.() ?? [], sides);
    const authority = [...modules, ...skills, ...held];
    const release = standingRelease(parse(baseI), parse(headI), releaseVerified, Boolean(bump && bump.back));
    const full = { repo, branch: a.branch, sha: a.sha, files: c.files, ...(authority.length ? { authority } : {}), ...(release ? { release } : {}), ...(reapply ? { reapply: true } : {}), ...(retry ? { retry: true } : {}) };
    const commits = bump ? productCommits(bump, h.productRepo) : "";
    const details = [notes, shown, commits, reviewerFacts(full, official), st.remote, enabledText].filter(Boolean).join("\n\n");
    // The card shows a lockfile as one line; the reviewer reads the same details with the whole diff, last, so code's facts
    // never page out behind a long lockfile.
    const reviewed = shown === c.diff ? undefined : [notes, commits, reviewerFacts(full, official), st.remote, enabledText, c.diff].filter(Boolean).join("\n\n");
    if (reviewed && reviewed.length > REVIEW_MAX) throw new Refused(`the change is too large to review (${reviewed.length} characters with its lockfiles whole): split it into smaller ones`);
    if (details.length > DETAILS_MAX) throw new Refused(`the change is too large to review (${details.length} characters with the commits and code it brings): split it into smaller ones`);
    const identity = testUserIdentity(baseI, headI);
    // New authority from foreign code is the owner's after the reviewer (computeTier's owner raise); it joins the identity raise.
    const raises: Raise[] = [
      ...(ownerOnly ? [{ tier: 2 as const, owner: true as const, rule: "foreign-authority", reason: "brings new authority from a marketplace's module or a fork" }] : []),
      ...(held.length ? [{ tier: 2 as const, owner: true as const, rule: "owner-authority", reason: "changes what only the owner grants (an owner-held setting, an agent's wider grant, or a check or reviewer that gates writes)" }] : []),
      ...(identity.raise ? [identity.raise] : []),
    ];
    const raise = raises.length ? { ...raises[0]!, reason: raises.map((r) => r.reason).join("; ") } : undefined;
    const card = applyCard(full, details, identity.line);
    return {
      // `targets.base`: the main this plan read, so an in-flight guard can tell a card that can still land from one whose main
      // moved on; `targets.content` stays the exact `readDigest` the land compares, and is never touched by the content key.
      args: full, targets: { diff: sha256(details), content: readDigest(c), ...(c.base ? { base: c.base } : {}) }, content: changeContent(c.files.map((f) => [f, c.texts.head[f] ?? null])), card: card as unknown as Record<string, string>,
      ...(raise ? { raise } : {}),
      // The reviewer reads the roll-up as its own field, never as part of the change.
      ...(commits || reviewed ? { review: { ...(commits ? { productCommits: commits } : {}), ...(reviewed ? { diff: reviewed } : {}) } } : {}),
    };
  };
}
type ApplyPlanner = ReturnType<typeof createApplyPlanner>;
/** What applySides reads of a commit's two sides: each agent's skills (`before`, `after`) and granted tools. */
type Sides = { before: Record<string, string[]>; after: Record<string, string[]>; tools?: { before: Record<string, string[]>; after: Record<string, string[]> }; enforcement?: { before: string[]; after: string[] }; files: string[]; enabledTexts?: Record<string, string>; local?: ModuleDiff[] };

/**
 * The owner-held authority a change moves, as card lines: a setting only the owner grants (`keys`), an agent whose grants
 * override changes and that, compiled, gets a tool it lacked, and a write check or the reviewer that no longer runs (both
 * sides compiled: a local module turned off or changed counts as an official one does).
 */
function ownerHeld(baseText: string | undefined, headText: string | undefined, keys: string[], sides?: Sides): string[] {
  const tools = sides?.tools;
  const [b, h] = [parse(baseText) || {}, parse(headText) || {}];
  const lines = keys.filter((k) => !eq(b.settings?.[k], h.settings?.[k])).map((k) => `settings: changes ${k} (owner)`);
  const conns = (i: any, k: string) => i.overrides?.agents?.[k]?.connections;
  for (const k of new Set([...Object.keys(b.overrides?.agents ?? {}), ...Object.keys(h.overrides?.agents ?? {})])) {
    if (eq(conns(b, k), conns(h, k))) continue;
    const more = (tools?.after[k] ?? []).filter((t) => !(tools?.before[k] ?? []).includes(t));
    if (more.length) lines.push(`agent ${k}: its grants override adds ${more.join(", ")} (owner)`);
  }
  for (const e of sides?.enforcement?.before.filter((x) => !sides.enforcement!.after.includes(x)) ?? []) lines.push(`${e} stops running (owner)`);
  return lines;
}

const git = (repo: string, args: string[]) =>
  new Promise<string>((resolve, reject) => execFile("git", ["-C", repo, ...args], { maxBuffer: 16 * 1024 * 1024, timeout: 120_000 }, (err, out, errOut) => (err ? reject(new Error(`git ${args[0]}: ${String(errOut || err.message).trim().slice(0, 300)}`)) : resolve(String(out).trim()))));
/** The product checkout's git (the host's, with its own credential helper, as the loader fetches): its main fetched first. */
const hostProduct = (repo: string): ProductGit => ({
  onMain: async (sha) => {
    await git(repo, ["fetch", "--quiet", "origin", "main"]);
    return git(repo, ["merge-base", "--is-ancestor", sha, "refs/remotes/origin/main"]).then(() => true, () => false);
  },
  isAncestor: (a, b) => git(repo, ["merge-base", "--is-ancestor", a, b]).then(() => true, () => false),
  log: (range) => git(repo, ["log", "--oneline", "--no-decorate", range]),
});

/** The planner on this host: the code host's read and the product checkout. */
export function hostPlanner({ repo, productRepo, instanceRepo, read, verifyRelease, notes, sides, preflight, ownerSettings, generations }: {
  repo: string; productRepo?: string; instanceRepo: () => string | undefined; read: (s: Source) => Promise<Read>;
  verifyRelease: (baseText: string, name: string, sha: string) => Promise<string | null>;
  notes?: (sha: string, requester: Requester | undefined, task: string | undefined) => string | undefined;
  sides?: (c: Read) => Promise<Sides>;
  preflight?: (o: { product: string; pin: string; instance: string; instanceYaml: string }) => Promise<{ ok: boolean; error?: string }>;
  ownerSettings?: () => string[];
  /** The host's generations (apply.ts `generations`): the newest one of the commit decides whether an empty re-apply is a retry. */
  generations?: () => Generation[];
}): ApplyPlanner {
  return createApplyPlanner({ instanceRepo, read, notes, sides, preflight, ownerSettings, productRepo, product: hostProduct(repo), modules: (b, h) => moduleTierState(b, h, repo), verifyRelease, ...(generations ? { generations } : {}) });
}
