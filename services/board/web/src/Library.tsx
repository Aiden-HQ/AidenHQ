// The Library (#/fleet/library): every recipe and module an instance can add, from one catalog, with what each reads and
// can do shown before the install. `?entry=<id>` opens that entry's dialog (Aiden's suggestions and aidenhq.ai link there).
// The permission list is the kernel's plan (GET /api/library/plan); the board renders it and decides nothing.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { HttpStatusError, SignInRequired, api } from "./api";
import { useFlows } from "./SetupButton";
import { SkeletonLines } from "./Skeleton";
import { titleOf } from "../../src/library";
import { isRefusal, nextRuns, parseSchedule } from "@aidenhq/sdk/schedule";
import { clockFormat } from "./time-format";
import { runTime } from "./util";
import type { AuthorityLine, BrowseModule, LibraryNeed, LibraryPlan, LibrarySetting, LibraryTier } from "./types";
import { Banner, Dialog, EmptyState, Field, Input, PageHeader, Section, Segmented, Tag, hueClass, safeHref, type TagTone } from "./ui";
import { Monogram } from "./ui/Tile";
import { ChangesScope, usePoll } from "./settings-ui";
import { SOURCES_ID, Sources } from "./Sources";
import "./settings.css";
import "./modules.css";
import "./library.css";

export { titleOf };
type Show = "all" | "recipe" | "module";
type TierFilter = "any" | LibraryTier;
type Install = NonNullable<BrowseModule["install"]>;
const SHOW = [["all", "All"], ["recipe", "Recipes"], ["module", "Modules"]] as const;
const TIERS: readonly (readonly [TierFilter, string])[] = [["any", "Any tier"], ["official", "Official"], ["verified", "Verified"], ["community", "Community"], ["unlisted", "Unlisted"]];
/** The outcome groups a recipe names, in the order the page shows them. */
const GROUPS: Record<NonNullable<BrowseModule["group"]>, string> = {
  "start-your-day": "Start your day",
  code: "Stay on top of code",
  "follow-ups": "Never drop a follow-up",
  meetings: "Prepare for meetings",
  week: "Keep your week on track",
};
const TIER_TONE: Record<LibraryTier, TagTone> = { official: "ok", verified: "accent", community: "needs", unlisted: "failed", local: "neutral" };
const TIER_WORD: Record<LibraryTier, string> = { official: "Official", verified: "Verified", community: "Community", unlisted: "Unlisted", local: "Yours" };
/** Not checked by a person at AidenHQ: the dialog warns first. */
const UNCHECKED: LibraryTier[] = ["community", "unlisted"];

const cap = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
/** What the owner calls a connection: its setup flow's title, else the module's name. */
function useNeedTitle() {
  const flows = useFlows();
  return useCallback((n: LibraryNeed) => n.title ?? flows?.find((f) => f.module === n.module)?.title ?? titleOf(n.module), [flows]);
}
/** The entry a link names: its id, or `name@marketplace`. */
const isEntry = (m: BrowseModule, key: string) => m.id === key || `${m.name}@${m.marketplace}` === key;
const unmet = (m: BrowseModule) => (m.needs ?? []).filter((n) => !n.optional && !n.connected);
/** Where Connect sends the owner, and the way back to this entry's dialog: a need that is off is turned on from its own entry first. */
const connectHref = (n: LibraryNeed, entry: string) => (n.installed === false ? `#/fleet/library?entry=${encodeURIComponent(n.entry ?? n.module)}` : `#/setup/${n.module}?return=library:${encodeURIComponent(entry)}`);
const connectWord = (n: LibraryNeed) => (n.installed === false ? "Install" : "Connect");
/** The recipe's schedule as the owner reads it. */
/** The recipe's schedule as the shared parser reads it (kernel/sdk/src/schedule.ts): its words, runs a day and first run. */
const whenOf = (m: BrowseModule): { words: string; perDay: number; first?: string } | undefined => {
  const p = m.schedule ? parseSchedule(m.schedule, clockFormat()) : undefined;
  if (!p || isRefusal(p)) return undefined;
  // The first run is found in the zone it runs in, and shown in the viewer's own.
  const next = m.timezone ? nextRuns(p.crons, m.timezone, new Date(), 1)[0] : undefined;
  return { words: cap(p.words), perDay: p.perDay, ...(next ? { first: runTime(next.toISOString(), Intl.DateTimeFormat().resolvedOptions().timeZone) } : {}) };
};

const STAGE_WORD: Record<Install["state"], string> = { review: "In review", applying: "Applying", active: "Active", failed: "Install failed" };
const STAGE_TONE: Record<Install["state"], "working" | "failed" | "done"> = { review: "working", applying: "working", active: "done", failed: "failed" };
/** An install under way or stopped: Active only once the entry reads as installed (the routines are on). */
const stageOf = (m: BrowseModule, local?: Install): Install | undefined => {
  const i = m.install ?? local;
  return i && (i.state !== "active" || m.installed) ? i : i && { ...i, state: "applying" };
};

export function LibraryView({ onSignIn, entry }: { onSignIn: () => void; entry?: string }) {
  const [rows, setRows] = useState<BrowseModule[] | null>(null);
  const [error, setError] = useState("");
  const [show, setShow] = useState<Show>("all");
  const [tier, setTier] = useState<TierFilter>("any");
  const [q, setQ] = useState("");
  const [open, setOpen] = useState<string | null>(entry ?? null);
  const [local, setLocal] = useState<Record<string, Install>>({});
  // Entries whose install is being filed right now: the press is past, the POST has not answered. The card reads as
  // installing from that press, not only once `onFiled` has an identifier (a dialog closed mid-POST would otherwise
  // leave an enabled Install behind for the whole request).
  const [filing, setFiling] = useState<Record<string, boolean>>({});
  // Why the last filing failed, kept here so a dialog reopened after the request settles still says it. `settings` are the
  // values that were sent: a moved plan (409) is read again with them, not bare.
  const [filingNote, setFilingNote] = useState<Record<string, FilingNote | undefined>>({});
  // A moved plan (409) asks that entry's open dialog to read it again, including one reopened while the request was out.
  // Per entry: another entry's acknowledgment must not be refreshed, or a changed plan could slip past a ticked box.
  const [planEpoch, setPlanEpoch] = useState<Record<string, number>>({});
  const fail = useCallback((e: unknown) => (e instanceof SignInRequired ? onSignIn() : setError((e as Error).message)), [onSignIn]);
  const load = useCallback(() => void api.browse("", "").then((r) => (setRows(r.modules), setError("")), fail), [fail]);
  useEffect(load, [load]);
  // A link's entry opens its dialog, and again when the link changes.
  // Coming back from Connect (the link's entry changes) reads the catalog again: the connection is up now.
  useEffect(() => (setOpen(entry ?? null), load()), [entry, load]);
  // Setup opens over this page: the dialog steps aside so the setup's controls work.
  useEffect(() => {
    const away = () => {
      if (location.hash.startsWith("#/setup/")) return setOpen(null);
      // Back from setup, even to the same entry: read the connections again and reopen its dialog.
      if (location.hash.startsWith("#/fleet/library")) (load(), setOpen(new URLSearchParams(location.hash.split("?")[1] ?? "").get("entry")));
    };
    window.addEventListener("hashchange", away);
    return () => window.removeEventListener("hashchange", away);
  }, [load]);
  // A link to the Sources (`?at=sources`, the Modules page's update banner) scrolls to them once the page is there.
  useEffect(() => {
    if (rows && location.hash.includes("at=sources")) document.getElementById(SOURCES_ID)?.scrollIntoView({ block: "start" });
  }, [rows]);
  const stages = useMemo(() => new Map((rows ?? []).map((m) => [m.id, stageOf(m, local[m.id])] as const)), [rows, local]);
  // While an install is under way the page follows it.
  const busy = [...stages.values()].some((s) => s && STAGE_TONE[s.state] === "working");
  usePoll(() => busy && load(), 4_000);

  const needle = q.trim().toLowerCase();
  const match = (m: BrowseModule) =>
    (show === "all" || m.kind === show) &&
    (tier === "any" || m.tier === tier) &&
    (!needle || `${m.name} ${titleOf(m.name)} ${m.description} ${m.sample ?? ""} ${m.author ?? ""} ${m.group ? GROUPS[m.group] ?? "" : ""}`.toLowerCase().includes(needle));
  const shown = (rows ?? []).filter(match);
  // Installed modules live under Modules; an installed recipe stays here, with its state.
  const recipes = shown.filter((m) => m.kind === "recipe");
  const ready = recipes.filter((m) => !m.installed && !stages.get(m.id) && unmet(m).length === 0);
  const rest = recipes.filter((m) => !ready.includes(m));
  const modules = shown.filter((m) => m.kind === "module" && !m.installed);
  const order = Object.keys(GROUPS) as (keyof typeof GROUPS)[];
  const grouped = [...order.map((g) => [GROUPS[g], rest.filter((m) => m.group === g)] as const), ["More recipes", rest.filter((m) => !m.group || !(m.group in GROUPS))] as const].filter(([, l]) => l.length);
  const target = open ? (rows ?? []).find((m) => isEntry(m, open)) : undefined;

  const card = (m: BrowseModule) => <LibraryCard key={m.id} m={m} stage={stages.get(m.id)} filing={Boolean(filing[m.id])} onOpen={() => setOpen(m.id)} />;
  const header = <PageHeader title="Library" sub="Recipes and modules you can add in one click. Each one lists what it reads and what it can do before you install it." />;
  if (!rows)
    return (
      <main className="mods page wide lib">
        {header}
        {error ? (
          <EmptyState action={<button className="btn" onClick={load}>Try again</button>}>
            <strong>Couldn't load the library.</strong> {error}
          </EmptyState>
        ) : (
          <div className="ui-tiles">{[0, 1, 2, 3, 4, 5].map((i) => <div key={i} className="ui-tile mods-skeleton"><SkeletonLines lines={4} /></div>)}</div>
        )}
      </main>
    );
  return (
    <main className="mods page wide lib">
      {header}
      <div className="mods-bar">
        <Segmented<Show> label="Show" value={show} onChange={setShow} options={SHOW} />
        <select className="ui-select lib-tier" aria-label="Tier" value={tier} onChange={(e) => setTier(e.target.value as TierFilter)}>
          {TIERS.map(([v, name]) => <option key={v} value={v}>{name}</option>)}
        </select>
        <input className="mods-search" type="search" placeholder="Search the library" aria-label="Search the library" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      {open && !target && <Banner tone="warn" action={<button className="btn" onClick={() => setOpen(null)}>Dismiss</button>}>The library has no entry called <b>{open}</b>. It may have been removed from the index.</Banner>}
      {ready.length > 0 && (
        <Section title="Ready to use" count={ready.length} hint="Everything these need is already connected.">
          <div className="ui-tiles">{ready.map(card)}</div>
        </Section>
      )}
      {grouped.map(([g, list]) => (
        <Section key={g} title={g} count={list.length}>
          <div className="ui-tiles">{list.map(card)}</div>
        </Section>
      ))}
      {modules.length > 0 && (
        <Section title="Modules" count={modules.length} hint="Agents, connections and apps. Installed ones are under Team, Modules.">
          <div className="ui-tiles">{modules.map(card)}</div>
        </Section>
      )}
      {recipes.length + modules.length === 0 && (
        <EmptyState action={needle || tier !== "any" || show !== "all" ? <button className="btn" onClick={() => (setQ(""), setTier("any"), setShow("all"))}>Clear filters</button> : undefined}>
          {needle || tier !== "any" || show !== "all" ? <><strong>Nothing matches.</strong> Try another word, or clear the filters.</> : <><strong>The library is empty.</strong> It fills from the index your instance reads; it may not have been fetched yet.</>}
        </EmptyState>
      )}
      <ChangesScope onSignIn={onSignIn}>
        <Sources onSignIn={onSignIn} />
      </ChangesScope>
      {target && (
        <InstallDialog
          m={target}
          stage={stages.get(target.id)}
          onClose={() => (setOpen(null), location.hash.includes("entry=") && history.replaceState(null, "", "#/fleet/library"))}
          filing={Boolean(filing[target.id])}
          note={filingNote[target.id]}
          epoch={planEpoch[target.id] ?? 0}
          onFiled={(identifier) => (setLocal((l) => ({ ...l, [target.id]: { state: "review", identifier } })), load())}
          onFiling={(on, note) => (setFiling((f) => ({ ...f, [target.id]: on })), setFilingNote((n) => ({ ...n, [target.id]: note })), note?.moved && setPlanEpoch((e) => ({ ...e, [target.id]: (e[target.id] ?? 0) + 1 })))}
          onSignIn={onSignIn}
        />
      )}
    </main>
  );
}

function NeedChips({ m }: { m: BrowseModule }) {
  const title = useNeedTitle();
  const needs = m.needs ?? [];
  if (!needs.length) return <span className="lib-needs-none">Needs nothing connected</span>;
  return (
    <span className="lib-needs">
      {needs.map((n) => (
        <Tag key={n.module} tone={n.connected ? "ok" : n.optional ? "neutral" : "needs"} title={n.connected ? `${title(n)} is connected` : n.optional ? `${title(n)} is optional and not connected` : `${title(n)} is not connected yet`}>
          <span aria-hidden>{n.connected ? "✓" : n.optional ? "+" : "!"}</span> {title(n)}{n.optional ? " (optional)" : ""}
        </Tag>
      ))}
    </span>
  );
}

function LibraryCard({ m, stage, filing, onOpen }: { m: BrowseModule; stage?: Install; filing: boolean; onOpen: () => void }) {
  const title = useNeedTitle();
  const missing = unmet(m);
  // Filing wins over an earlier attempt's failed stage: a retry under way must not read as an enabled "Install failed".
  const action = filing ? (
    <button className="btn lib-stage working" disabled>Installing…</button>
  ) : stage ? (
    <button className={`btn lib-stage ${STAGE_TONE[stage.state]}`} onClick={onOpen}>{STAGE_WORD[stage.state]}</button>
  ) : m.installed ? (
    <a className="btn" href={m.kind === "recipe" ? "#/tasks/scheduled" : `#/team/modules/${m.id}`}>{m.kind === "recipe" ? "Scheduled" : "Open"}</a>
  ) : missing.length ? (
    <a className="btn" href={connectHref(missing[0]!, m.id)}>{connectWord(missing[0]!)} {title(missing[0]!)} first</a>
  ) : (
    <button className="btn primary" onClick={onOpen}>Install</button>
  );
  return (
    <article className={`ui-tile lib-card ${hueClass(m.name)}`}>
      <div className="ui-tile-head">
        <Monogram name={m.name} />
        <h3 className="ui-tile-title"><button type="button" onClick={onOpen}>{titleOf(m.name)}</button></h3>
        <Tag tone={TIER_TONE[m.tier]}>{TIER_WORD[m.tier]}</Tag>
      </div>
      <p className="ui-tile-desc">{m.description}</p>
      {m.sample && <blockquote className="lib-sample" aria-label="A sample of what you would receive">{m.sample}</blockquote>}
      {m.kind === "recipe" && <NeedChips m={m} />}
      {m.kind === "recipe" && whenOf(m) && <span className="lib-card-when">{whenOf(m)!.words}</span>}
      <div className="ui-tile-foot">
        <span className="ui-tile-foot-text">{m.author ? `by ${m.author}` : m.tier === "official" ? "by AidenHQ" : m.marketplace}</span>
        <span className="ui-tile-action">
          {action}
        </span>
      </div>
    </article>
  );
}

const CLASS_WORD: Record<AuthorityLine["class"], string> = { serious: "Serious", notable: "Reads private data", plain: "Plain" };
const ICON: Record<AuthorityLine["class"], string> = {
  serious: "M8 2 14.5 13.5h-13zM8 6.5v3.2M8 11.6v.1",
  notable: "M1.8 8s2.3-4.2 6.2-4.2S14.2 8 14.2 8s-2.3 4.2-6.2 4.2S1.8 8 1.8 8zM8 9.7a1.7 1.7 0 1 0 0-3.4 1.7 1.7 0 0 0 0 3.4z",
  plain: "m3.5 8.5 3 3 6-7",
};
const PlanIcon = ({ c }: { c: AuthorityLine["class"] }) => (
  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={ICON[c]} /></svg>
);
/** The source at the pinned commit (a GitHub repository), for a person to read before they trust it; none for AidenHQ's own. */
export function sourceLink(t: Ready["tuple"]): string | undefined {
  const repo = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(t.url)?.[1];
  return repo && /^[0-9a-f]{40}$/.test(t.sha) ? `https://github.com/${repo}/tree/${t.sha}/${t.path}`.replace(/\/$/, "") : undefined;
}

type Ready = Exclude<LibraryPlan, { needsSettings: true }>;
/** A failed filing's note, kept in LibraryView: its error, or that the plan moved and with which settings it was read again. */
type FilingNote = { problem?: string; moved?: boolean; settings?: Record<string, string>; kinds?: Record<string, LibrarySetting["type"]> };
/** `asked`: the kernel needs the entry's settings before it can plan; `sent`: the settings the shown plan was read with. */
type PlanState = { kind: "loading" } | { kind: "error"; message: string } | { kind: "asked"; settings: LibraryPlan["settingsNeeded"] } | { kind: "ready"; plan: Ready; sent: string };

function InstallDialog({ m, stage: shown, filing, note, epoch, onClose, onFiled, onFiling, onSignIn }: { m: BrowseModule; stage?: Install; filing: boolean; note?: FilingNote; epoch: number; onClose: () => void; onFiled: (identifier: string) => void; onFiling: (filing: boolean, note?: FilingNote) => void; onSignIn: () => void }) {
  const title = useNeedTitle();
  // After a failed install the owner can try again: a fresh plan, read and confirmed again.
  const [retrying, setRetrying] = useState(false);
  // An installed marketplace module whose services build from its source is planned again: an update to the source its
  // marketplace lists now. Its finished install is over; an update under way shows where it stands.
  const resave = m.installed && Boolean(m.builds?.length);
  // A filing under way wins over an earlier attempt's failed stage: the dialog says it is installing, not that an
  // attempt failed, and cannot press Install again (a second press would only be deduped by the server).
  const stage = filing ? undefined : retrying || (resave && shown?.state === "active") ? undefined : shown;
  const installing = filing;
  const [state, setState] = useState<PlanState>({ kind: "loading" });
  const [ticked, setTicked] = useState(false);
  // A dialog reopened after a moved plan starts from the settings that plan was sent, and their types, so the refresh
  // keeps them and sends a number as a number. `note` arrives after mount when the request was still out at reopen.
  const [values, setValues] = useState<Record<string, string>>(note?.settings ?? {});
  const reseed = useRef(note?.settings ?? {});
  const seenNote = useRef(note);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [moved, setMoved] = useState(false);
  // A failed filing's note outlives this dialog (LibraryView keeps it), so reopening after the request answers still shows it.
  const shownProblem = problem || note?.problem || "";
  const shownMoved = moved || Boolean(note?.moved);
  const plan = useRef(0);
  // Each value as its setting declares it: a list from comma-separated text, a number, or the text.
  const kinds = useRef<Record<string, LibrarySetting["type"]>>(note?.kinds ?? {});
  const typed = (v: Record<string, string>): Record<string, string | number | string[]> =>
    Object.fromEntries(Object.entries(v).map(([k, x]) => [k, x.trim()] as const).filter(([, x]) => x).map(([k, x]) => [k, kinds.current[k] === "list" ? x.split(",").map((s) => s.trim()).filter(Boolean) : kinds.current[k] === "number" && Number.isFinite(Number(x)) ? Number(x) : x]));
  // The plan is read with the settings typed so far; the install sends exactly those (the kernel plans again with them).
  const read = useCallback((v: Record<string, string> = {}) => {
    const mine = ++plan.current;
    const sent = typed(v);
    setState({ kind: "loading" });
    api.libraryPlan(m.id, Object.keys(sent).length ? sent : undefined).then(
      (p) => {
        if (mine !== plan.current) return;
        for (const s of p.settingsNeeded) kinds.current[s.key] = s.type;
        setState(p.needsSettings ? { kind: "asked", settings: p.settingsNeeded } : { kind: "ready", plan: p, sent: JSON.stringify(sent) });
      },
      (e) => (e instanceof SignInRequired ? onSignIn() : mine === plan.current && setState({ kind: "error", message: (e as Error).message })),
    );
  }, [m.id, onSignIn]);
  // An install under way or done needs no plan: the dialog shows where it stands.
  // The moved plan's note reaching a dialog already open: adopt its settings and types before the epoch's read.
  useEffect(() => {
    if (note === seenNote.current) return;
    seenNote.current = note;
    if (!note?.moved) return;
    Object.assign(kinds.current, note.kinds ?? {});
    reseed.current = note.settings ?? {};
    setValues(note.settings ?? {});
  }, [note]);
  useEffect(() => (stage || (m.installed && !resave) ? void 0 : read(reseed.current)), [read, stage, m.installed, resave, epoch]);

  const lines = state.kind === "ready" ? state.plan.authority.lines : [];
  const firstSerious = lines.find((l) => l.class === "serious");
  const unchecked = UNCHECKED.includes(m.tier);
  const needsBox = unchecked && Boolean(firstSerious);
  const missing = unmet(m);
  const settings = state.kind === "ready" ? state.plan.settingsNeeded : state.kind === "asked" ? state.settings : [];
  const filled = settings.every((s) => !s.required || [typed({ [s.key]: values[s.key] ?? "" })[s.key] ?? []].flat().length > 0);
  // Settings typed or changed since the plan was read: plan again before installing.
  const stale = state.kind === "asked" || (state.kind === "ready" && JSON.stringify(typed(values)) !== state.sent);
  const ready = (state.kind === "ready" || state.kind === "asked") && missing.length === 0 && filled && (stale || !needsBox || ticked) && !busy;
  const source = state.kind === "ready" ? sourceLink(state.plan.tuple) : undefined;
  const install = async () => {
    if (filing) return;
    if (stale) return (setTicked(false), read(values));
    if (state.kind !== "ready") return;
    setBusy(true);
    setProblem("");
    setMoved(false);
    // The card behind the dialog reads as installing from this press: closing the dialog must not leave an enabled Install
    // for the whole request.
    onFiling(true, undefined);
    let failed = false;
    try {
      const sent = JSON.parse(state.sent) as Record<string, unknown>;
      const { change } = await api.libraryInstall(m.id, state.plan.digest, Object.keys(sent).length ? sent : undefined);
      (onFiled(change.identifier), setRetrying(false));
    } catch (e) {
      failed = true;
      if (e instanceof SignInRequired) (onSignIn(), onFiling(false, undefined));
      // 409: the plan or the pinned commit moved after the owner looked, so what they approved is no longer what installs.
      // 409: the plan or the pinned commit moved. Keep the settings the owner sent for the read-again plan (the epoch).
      else if (e instanceof HttpStatusError && e.status === 409) (setMoved(true), setTicked(false), (reseed.current = values), onFiling(false, { moved: true, settings: values, kinds: { ...kinds.current } }));
      else (setProblem((e as Error).message), onFiling(false, { problem: (e as Error).message }));
    } finally {
      setBusy(false);
      // Settled: a filed change is the entry's stage now (the card prefers it); a failure handed Install back with its note.
      if (!failed) onFiling(false, undefined);
    }
  };
  const when = whenOf(m);
  return (
    <Dialog open onClose={onClose} title={`${resave && !stage ? "Update " : m.installed || stage ? "" : "Install "}${titleOf(m.name)}`} wide actions={<Footer m={m} stage={stage} installing={installing} resave={resave} onRetry={shown?.state === "failed" && !retrying ? () => setRetrying(true) : undefined} busy={busy} ready={ready} stale={stale} missing={missing[0]} title={title} onClose={onClose} install={install} />}>
      <div className="lib-dialog">
        <div className="lib-dialog-meta">
          <Tag tone={TIER_TONE[m.tier]}>{TIER_WORD[m.tier]}</Tag>
          <span>{m.author ? `by ${m.author}` : m.tier === "official" ? "by AidenHQ" : m.marketplace}</span>
          {m.kind === "recipe" && <Tag>Recipe</Tag>}
        </div>
        {unchecked && (
          <Banner tone={m.tier === "unlisted" ? "danger" : "warn"} action={source ? <a className="btn" href={safeHref(source)} target="_blank" rel="noreferrer noopener">See the code</a> : undefined}>
            <b>Not checked by a person at AidenHQ{m.tier === "community" ? " (Community: AI-audited)" : ""}.</b> It can do everything listed below with your accounts. Install only if you trust {m.author ?? "its author"}.
          </Banner>
        )}
        {shownMoved && <Banner tone="warn">This changed while you were reading. The plan below is the new one; read it again before you install.</Banner>}
        <p className="lib-dialog-desc">{m.description}</p>
        {m.sample && <blockquote className="lib-sample">{m.sample}</blockquote>}
        {m.kind === "recipe" && <div className="lib-dialog-needs"><b>Needs</b><NeedChips m={m} /></div>}
        {/* A filing that failed since this dialog opened, shown ahead of an older stage so a retry's reason is not hidden by it. */}
        {!filing && note?.problem && stage && <p className="st-error" role="alert">{note.problem}</p>}
        {stage ? (
          <Progress stage={stage} />
        ) : installing ? (
          <div className="st-progress" role="status">
            <p className="st-progress-line">Installing… The install keeps going if you close this.</p>
          </div>
        ) : m.installed && !resave ? (
          <p className="lib-installed">Installed. {m.kind === "recipe" ? <>It is on your <a href="#/tasks/scheduled">Scheduled</a> page.</> : <>Manage it under <a href={`#/team/modules/${m.id}`}>Team, Modules</a>.</>}</p>
        ) : state.kind === "loading" ? (
          <div className="lib-plan-loading"><SkeletonLines lines={4} /></div>
        ) : state.kind === "error" ? (
          <Banner tone="danger" action={<button className="btn" onClick={() => read(values)}>Try again</button>}>Couldn't read what this would change: {state.message}</Banner>
        ) : (
          <>
            {state.kind === "ready" && <section aria-label="What it can do">
              <h3 className="lib-h">What it can do</h3>
              <ul className="lib-plan">
                {lines.map((l, i) => (
                  <li key={i} className={`lib-line ${l.class}`}>
                    <PlanIcon c={l.class} />
                    <span className="lib-line-text">{l.text}</span>
                    <span className="lib-line-class">{CLASS_WORD[l.class]}</span>
                  </li>
                ))}
                {!lines.length && <li className="lib-line plain"><PlanIcon c="plain" /><span className="lib-line-text">Nothing beyond its own settings.</span></li>}
              </ul>
            </section>}
            {m.kind === "recipe" && (
              <section aria-label="When it runs">
                <h3 className="lib-h">When it runs</h3>
                <p className="lib-when">{when ? <>{when.words}: {when.perDay === 1 ? "1 run" : `${when.perDay} runs`} on each day it runs{when.first ? `, the first ${when.first}` : ""}. Each run counts against your AI spend limit. </> : null}Results arrive as a message from Aiden.</p>
              </section>
            )}
            {settings.length > 0 && (
              <section aria-label="Settings" className="lib-settings">
                {settings.map((s) => (
                  <Field key={s.key} label={s.title} help={s.help}>
                    {(id, by) => <Input id={id} aria-describedby={by} required={s.required} value={values[s.key] ?? ""} onChange={(e) => setValues({ ...values, [s.key]: e.target.value })} />}
                  </Field>
                ))}
              </section>
            )}
            {missing.length > 0 && <Banner tone="warn">{connectWord(missing[0]!)} {missing.map(title).join(" and ")} first: this reads from {missing.length > 1 ? "them" : "it"}.</Banner>}
            {needsBox && firstSerious && (
              <label className="lib-understand">
                <input type="checkbox" checked={ticked} onChange={(e) => setTicked(e.target.checked)} />
                <span>I understand this {m.kind} {firstSerious.text.charAt(0).toLowerCase()}{firstSerious.text.slice(1).replace(/\.$/, "")}.</span>
              </label>
            )}
            {shownProblem && <p className="st-error" role="alert">{shownProblem}</p>}
          </>
        )}
      </div>
    </Dialog>
  );
}

function Footer({ m, stage, installing, resave, onRetry, busy, ready, stale, missing, title, onClose, install }: { m: BrowseModule; stage?: Install; installing: boolean; resave: boolean; onRetry?: () => void; busy: boolean; ready: boolean; stale: boolean; missing?: LibraryNeed; title: (n: LibraryNeed) => string; onClose: () => void; install: () => void }) {
  if (stage || installing || (m.installed && !resave)) return <>{onRetry && <button className="btn" onClick={onRetry}>Try again</button>}<button className="btn primary" autoFocus onClick={onClose}>{installing || (stage && STAGE_TONE[stage.state] === "working") ? "Close: it keeps going" : "Done"}</button></>;
  return (
    <>
      <button className="btn" onClick={onClose} disabled={busy}>Cancel</button>
      {missing ? <a className="btn primary" href={connectHref(missing, m.id)}>{connectWord(missing)} {title(missing)} first</a> : <button className="btn primary" disabled={!ready} onClick={() => void install()}>{busy ? (resave ? "Updating…" : "Installing…") : stale ? "Continue" : resave ? "Update" : "Install"}</button>}
    </>
  );
}

const STEPS = ["In review", "Applying", "Active"] as const;
function Progress({ stage }: { stage: Install }) {
  const at = stage.state === "active" ? 2 : stage.state === "applying" ? 1 : 0;
  const stopped = stage.state === "failed";
  return (
    <div className={`st-progress${stopped ? " stopped" : ""}`} role="status">
      {!stopped && (
        <ol className="st-steps" aria-label="Progress">
          {STEPS.map((s, i) => (
            <li key={s} className={i < at || (i === at && at === 2) ? "done" : i === at ? "now" : ""}>
              <span className="st-step-dot" aria-hidden />
              {s}
            </li>
          ))}
        </ol>
      )}
      <p className="st-progress-line">
        {stage.state === "review" ? "The AI reviewer is checking the exact change. You'll be asked only if it adds something new." : stage.state === "applying" ? "Approved: the host is applying it." : stage.state === "active" ? "Installed and running." : "The install failed: nothing changed."}{" "}
        <a href={`#/t/${stage.identifier}`} className="st-link muted">{stage.identifier}</a>
      </p>
      {stage.error && <pre className="st-progress-detail">{stage.error}</pre>}
    </div>
  );
}
