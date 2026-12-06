// A module's guided setup at #/setup/<module>, rendered from its board.setup_flows declaration: why and effort, the steps (with
// the board's address and the sign-in's exact redirect, each copyable) and the vendor's console link, one paste field per
// secret, then the sign-in's Connect button or a pairing code, as numbered stages. Nothing here knows which module it is.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { HttpStatusError, SignInRequired, api, type SetupChoice, type SetupFlowView, type SetupWay } from "./api";
import { OrganisationPicker } from "./Organisation";
import { ConnectButton, GoogleButton, QrCode, loopbackBrowser } from "./Connect";
import { forgetFlows } from "./SetupButton";
import { SetupPaths } from "./SetupPaths";
import { subscribe, useEvents } from "./events";
import { Markdown } from "./markdown";
import { ChangeProgress, Page } from "./settings-ui";
import type { FiledChange } from "./types";
import { PageHeader } from "./ui/PageHeader";
import { Banner } from "./ui";
import "./settings.css";
import "./setup-flow.css";

type Board = { url: string };

/** How long a just-landed sign-in may show as pending before the page falls back to its Connect prompt: an expired or failed
 * sign-in must still be retryable. */
const PENDING_MS = 10_000;

/**
 * `inline`: inside a host page (onboarding, hiring) that shows its own title: no overlay and no page header, and a module
 * with no flow calls onDone. `path`: the path a two-path flow opens on (onboarding's Slack DM needs the bot's).
 */
export function SetupFlow({ module, change, inline, path, onDone, onSignIn }: { module: string; change?: boolean; inline?: boolean; path?: "basic" | "advanced"; onDone: () => void; onSignIn: () => void }) {
  const [flow, setFlow] = useState<SetupFlowView | null | undefined>(undefined);
  const [board, setBoard] = useState<Board>({ url: location.origin });
  const [error, setError] = useState("");
  // A sign-in just landed (its `connections` event): keep the Connect prompt away until a read shows it, or a bounded wait ends.
  const [waiting, setWaiting] = useState(false);
  // A read older than one already shown is dropped: it would put back a step already done.
  const started = useRef(0);
  const shown = useRef(0);
  // `fresh`: the read that follows a `connections` event naming this flow asks the board to read its sign-in live, rather than
  // answer from the minute's cache. Every other read (a mount, a save, another flow's event) keeps the cache.
  const load = useCallback(
    (fresh?: boolean) => {
      const mine = ++started.current;
      return api.setupFlows(fresh ? module : undefined).then(
        (r) => {
          if (mine < shown.current) return;
          shown.current = mine;
          setBoard({ url: r.board_url });
          setFlow(r.flows.find((f) => f.module === module) ?? null);
        },
        (e) => (e instanceof SignInRequired ? onSignIn() : setError((e as Error).message)),
      );
    },
    [module, onSignIn],
  );
  // A no-argument reload for the steps' own saves, with one identity so the effects below don't re-run each render.
  const reload = useCallback(() => load(), [load]);
  useEffect(() => void reload(), [reload]);
  // The read that shows the sign-in landed (or the flow was already connected): nothing left to wait for.
  useEffect(() => {
    if (flow?.signedIn) setWaiting(false);
  }, [flow?.signedIn]);
  // An expired or failed sign-in must still be retryable: the wait ends on its own and today's Connect prompt is back. It looks
  // once more before ending, in case the read right after the landing caught the proxy while it was restarting.
  useEffect(() => {
    if (!waiting) return;
    // Still settling a just-finished sign-in: the look again is live too.
    const again = setTimeout(() => void load(true), PENDING_MS - 3_000);
    const t = setTimeout(() => setWaiting(false), PENDING_MS);
    return () => (clearTimeout(t), clearTimeout(again));
  }, [waiting, load]);
  // A connection landed (its sign-in finished in the tab Connect opened): a flow that still has to sign in shows it is finishing
  // rather than the Connect prompt it may have outgrown; the next read settles it, or the wait's end does. Its own listener, so
  // the page can tell this event from a `setup` one (a save or a pairing, which never starts the wait).
  const live = useRef({ load, flow });
  live.current = { load, flow };
  useEffect(
    () =>
      subscribe(["connections"], (issue) => {
        // Only an event naming this flow starts the wait: an unnamed one (a test elsewhere, a listed connection's save, a device
        // code that ended) may still change the state, so it refreshes, but it must not put an open Connect dialog away.
        if (issue === module) {
          const f = live.current.flow;
          if (f && !f.signedIn && (f.signin || f.connect_url)) setWaiting(true);
        }
        // Its own event: this flow's sign-in is what changed, so only its read goes live (another flow stays on the cache).
        void live.current.load(issue === module);
      }),
    [module],
  );
  // Its pairing finished in another tab, or a secret was saved: re-read either way.
  useEvents(["setup"], () => void load());
  // No flow: a module whose sign-in is one Connect (an old #/setup link), on Settings > Connections.
  const done = useRef(onDone);
  done.current = onDone;
  useEffect(() => {
    if (flow !== null) return;
    if (inline) done.current();
    else location.replace("#/settings/connections");
  }, [flow, inline]);

  if (inline)
    return flow ? (
      <FlowBody flow={flow} change={change} waiting={waiting} board={board} reload={reload} onDone={onDone} onSignIn={onSignIn} inline path={path} />
    ) : (
      <p className="setup-hint" role="status">{error ? `Couldn't load setup: ${error}` : "Loading…"}</p>
    );
  return (
    <div className="setup-overlay">
      {flow === undefined || flow === null ? (
        <Page title="Setup" sub={error ? `Couldn't load setup: ${error}` : flow === null ? "This module has no setup." : "Loading…"}>
          {flow === null && <button className="btn" onClick={onDone}>Back</button>}
        </Page>
      ) : (
        <FlowBody flow={flow} change={change} waiting={waiting} board={board} reload={reload} onDone={onDone} onSignIn={onSignIn} path={path} />
      )}
    </div>
  );
}

/** A field's value against its declared pattern (the kernel checks again on save); a pattern the browser can't read passes. */
function valid(pattern: string, value: string): boolean {
  try {
    return new RegExp(pattern).test(value);
  } catch {
    return true;
  }
}

function FlowBody({ flow, change, waiting, board, reload, onDone, onSignIn, inline, path }: { flow: SetupFlowView; change?: boolean; waiting?: boolean; board: Board; reload: () => Promise<void>; onDone: () => void; onSignIn: () => void; inline?: boolean; path?: "basic" | "advanced" }) {
  const [error, setError] = useState("");
  // A save that restarted the service, and the reloaded flow's own window: the longer of them is the wait.
  const [savedRestart, setSavedRestart] = useState(0);
  const restartFor = Math.max(savedRestart, flow.restarting_for ?? 0) || undefined;
  const fields = flow.fields ?? [];
  // A module with modes: its Connect waits for the pick to be live (the setting holds it).
  const picked = !flow.choose || flow.done || (flow.choose.chosen != null && flow.choose.chosen === flow.choose.value);
  const secretsDone = (flow.done || fields.every((f) => flow.present[f.secret])) && picked;
  const fail = (e: unknown) => (e instanceof SignInRequired ? onSignIn() : setError((e as Error).message));
  // The organisation the owner chose fills this module's client: its app-making steps are done, unless the owner wants their own.
  const [org, setOrg] = useState<string | null>(null);
  const [ownApp, setOwnApp] = useState(false);
  // The owner's own Slack client is saved (this flow's own read): the organisation's app is never a default over it.
  const ownClientSaved = Boolean(flow.module === "slack" && flow.present.slack_client_id === true && org === null);
  // A flow with ways: the organisation way is offered only where the catalog lists an organisation for this module, and the way
  // the owner's email suggests (their organisation, or an address domain a way names) is open from the start.
  const [orgListed, setOrgListed] = useState(false);
  const [suggested, setSuggested] = useState<string | null>(null);
  const [wayId, setWayId] = useState<string | null>(null);
  // The organisation whose app matches the person's email, and whether they asked for the other ways: the page opens on one
  // primary Connect (that app applied, the sign-in started) and keeps the other ways behind "Other ways to connect".
  const [orgMatch, setOrgMatch] = useState<{ id: string; name: string } | null>(null);
  const [more, setMore] = useState(false);
  // The Connect that applied the organisation's app: its sign-in dialog (with the paste step) belongs to that button, which
  // stays mounted through the reload that follows the save.
  const [launched, setLaunched] = useState(false);
  const allWays = flow.ways;
  useEffect(() => {
    // ignore: each list loads without it and reads as none
    void Promise.all([api.organisations().catch(() => null), allWays ? api.session().catch(() => null) : null]).then(([o, s]) => {
      const mine = o?.organisations.filter((x) => x.connections.includes(flow.module)) ?? [];
      // Whose app this module's client is now: the organisation applied to it, not the global pick (a pasted client clears it).
      setOrg(mine.find((x) => x.id === o?.applied[flow.module])?.name ?? null);
      setOrgListed(mine.length > 0);
      const domain = s?.account?.email.split("@")[1]?.toLowerCase();
      const pick = (mine.some((x) => x.id === o?.suggested) ? allWays?.find((w) => w.organisation)?.id : undefined) ?? allWays?.find((w) => domain && w.domains?.includes(domain))?.id ?? allWays?.find((w) => w.fallback)?.id ?? null;
      setSuggested(pick);
      const m = mine.find((x) => x.id === o?.suggested);
      setOrgMatch(m ? { id: m.id, name: m.name } : null);
      setWayId((cur) => cur ?? pick);
    });
    // A reload after an organisation's app is applied re-reads whose app this client is; `flow.done`/`present` change with it.
  }, [flow.module, allWays, flow.done, flow.present]);
  // The step a repair link asks for (`?step=<id>`): shown by switching to the way whose instructions have it.
  const [want, setWant] = useState(requestedStep);
  const [pending, setPending] = useState(requestedStep); // the request not yet shown: handled once, so a later pick of another way stands
  useEffect(() => {
    const on = () => (setWant(requestedStep()), setPending(requestedStep()), focusStep());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  // The current (or email-suggested) way keeps the request when it has the step; only a way without it is switched away from.
  useEffect(() => {
    const cur = wayId ?? suggested;
    if (!pending || !allWays || !cur) return;
    const hasStep = (w: SetupWay) => w.steps?.includes(`{#${pending}}`) && (!w.organisation || orgListed);
    const to = allWays.find((w) => w.id === cur && hasStep(w)) ?? allWays.find(hasStep);
    if (to) setWayId(to.id);
    setPending(null);
  }, [pending, allWays, orgListed, wayId, suggested]);
  const ways = allWays?.filter((w) => !w.organisation || orgListed);
  const way = ways?.find((w) => w.id === wayId);
  // One primary Connect when the organisation's app matches the email: nothing to choose, nothing to paste.
  const quick = Boolean(ways && orgMatch && flow.connect_url === "/google/connect" && !flow.signin && !flow.signedIn && !more && !requestedStep() && !ownClientSaved && (launched || !fields.every((f) => flow.present[f.secret])));
  const viaOrg = org !== null && !ownApp && fields.length > 0 && secretsDone;
  // Whether the sign-in returns to the board and finishes by itself: a Web client's callback (the flow's own `redirect_via` says
  // so), or when this browser is the board's loopback, where even the loopback redirect lands on the board. The organisation's app
  // (the one-press path, or its applied app) is a Desktop client, so away from loopback it is pasted back whatever the flow says.
  const orgDesktop = quick || viaOrg;
  const returnsHere = loopbackBrowser() || (!orgDesktop && flow.redirect_via === "callback");
  const fill = (text: string) =>
    text
      .split("{board_url}").join(board.url)
      .split("{redirect_url}").join(flow.redirect_url ?? "")
      .split("{callback_note}").join(returnsHere ? SIGNIN_RETURNS_TO_BOARD : SIGNIN_LOOPBACK_PAGE)
      .split("{scopes}").join((flow.console_scopes ?? []).map((s) => `\`${s}\``).join("\n   "));
  // What happens after Allow, in the open before Connect: its first paragraph; error repairs stay under "Having trouble?".
  const before = flow.before_connect ? beforeConnect(flow.before_connect) : null;
  const later = (
    <button className="btn" onClick={() => api.setupDismiss(flow.module).then(onDone, fail)}>
      Skip this step
    </button>
  );
  const head = inline ? null : flow.advanced && path === "advanced" ? (
    <PageHeader title={flow.advanced.title} sub={flow.advanced.effort} />
  ) : (
    <PageHeader title={flow.title} sub={flow.why} status={viaOrg ? <Effort effort="about a minute" /> : <Effort effort={way?.effort ?? flow.effort} admin={flow.admin} />} />
  );

  const connect = flow.signin ? `/${flow.signin}/connect` : flow.connect_url;
  let n = 1;
  const Root = inline ? "div" : "main";
  return (
    <Root className={inline ? "setup-page setup-inline" : "st-page setup-page"}>
      {head}
      {flow.done && change && <Banner>Changing setup: your current choices are shown. A new pick files a settings change for approval; pasting a secret replaces the saved one (its value is never shown).</Banner>}
      {flow.advanced ? (
        <>
          <SetupPaths flow={flow} waiting={waiting} board={board} org={org} orgListed={orgListed} reload={reload} fail={fail} restartFor={restartFor} onSaved={setSavedRestart} initial={path} />
          {error && (
            <p className="setup-error" role="alert">
              {error}
            </p>
          )}
        </>
      ) : quick ? (
        <div className="setup-grid">
          <Step n={1} title={`Connect ${flow.title}`} state="open">
            <p className="setup-hint">Uses {orgMatch!.name}'s app (it matches your email).</p>
            {before?.next && <Steps text={fill(before.next)} />}
            <div className="setup-actions">
              {waiting ? (
                <p className="setup-hint" role="status">Finishing connection…</p>
              ) : (
              <GoogleButton word={`Connect ${flow.title}`} web={flow.redirect_via === "callback"} variant="primary" before={async () => {
                setError("");
                const r = await api.organisationApply(orgMatch!.id, flow.module).catch((e: unknown) => (fail(e), null));
                const failed = r?.results.find((x) => !x.ok);
                if (!r || !r.ok || failed) {
                  if (r) setError(failed?.error ?? "Couldn't use the organisation's app.");
                  throw new Error("organisation app not applied");
                }
                setLaunched(true);
                await reload();
              }} />
              )}
            </div>
            {before?.trouble && (
              <details className="paths-more">
                <summary>Having trouble?</summary>
                <Steps text={fill(before.trouble)} />
              </details>
            )}
            <button className="link-btn setup-own-app" onClick={() => setMore(true)}>Other ways to connect</button>
            {error && <p className="setup-error" role="alert">{error}</p>}
          </Step>
        </div>
      ) : (
      <div className="setup-grid">
        {viaOrg ? (
          <Step n={n++} title={`Using ${org}'s app`} state="done">
            <p className="setup-hint">{org} runs this app for you, so there is nothing to make. Connect with your {org} account.</p>
            {want && <p className="setup-hint">Google reported a problem with {org}'s app: ask your admin to redo its "{want}" step.</p>}
            <button className="link-btn setup-own-app" onClick={() => setOwnApp(true)}>
              Use my own app instead
            </button>
          </Step>
        ) : ways ? (
          <Step n={n++} title={way ? way.title : "Choose one"} state="open">
            {way ? (
              <div className="setup-way" key={way.id}>
                {way.organisation && <OrganisationPicker bare module={flow.module} ownSaved={ownClientSaved} onApplied={() => void reload()} />}
                {way.steps && <Steps text={fill(way.steps)} />}
              </div>
            ) : (
              <Steps text={fill(flow.steps)} />
            )}
            <details className="paths-more" open={!way || more}>
              <summary>Other ways to connect</summary>
            <div className="setup-options" role="radiogroup" aria-label="How to get it">
              {ways.map((w) => (
                <label key={w.id} className={`setup-option${w.id === wayId ? " on" : ""}`}>
                  <input type="radio" name={`${flow.module}-way`} checked={w.id === wayId} onChange={() => setWayId(w.id)} />
                  <span>
                    <strong>
                      {w.title}
                      {w.id === suggested && <em className="org-match">Matches your email</em>}
                    </strong>
                    <small>{w.detail}</small>
                  </span>
                </label>
              ))}
            </div>
            </details>
          </Step>
        ) : (
          <Step n={n++} title="Instructions" state="open">
            <Steps text={fill(flow.steps)} />
            {flow.console_url && (
              <a className="btn" href={flow.console_url} target="_blank" rel="noreferrer">
                Open {flow.title} ↗
              </a>
            )}
          </Step>
        )}
        <div className="setup-side">
          {flow.choose && (
            <Step n={n++} title="Choose" state={picked ? "done" : "open"}>
              <Choose flow={flow} choose={flow.choose} picked={picked} reload={reload} fail={fail} />
            </Step>
          )}
          {fields.length > 0 && !viaOrg && (ways ? way?.paste : true) && (
            <Step n={n++} title="Paste the details" state={secretsDone ? "done" : "open"}>
              <SecretFields module={flow.module} fields={fields} present={flow.present} done={secretsDone} elsewhere={flow.done} reload={reload} fail={fail} onSaved={setSavedRestart} />
            </Step>
          )}
          {connect && (
            <Step n={n++} title="Connect" state={flow.signedIn ? "done" : waiting && !flow.signedIn ? "wait" : secretsDone ? "open" : "wait"}>
              {before?.next && !flow.signedIn && <Steps text={fill(before.next)} />}
              {flow.signedIn ? (
                <div className="setup-actions setup-paired">
                  <p className="setup-ok-line">Connected.</p>
                  {flow.signin && <ConnectButton c={{ id: flow.signin, label: flow.title, signIn: { state: "ok", offer: flow.scopes, mode: flow.signin_mode } }} />}
                </div>
              ) : waiting ? (
                <p className="setup-hint" role="status">Finishing connection…</p>
              ) : secretsDone ? (
                flow.signin ? (
                  <ConnectButton c={{ id: flow.signin, label: flow.title, signIn: { state: "missing", offer: flow.scopes, mode: flow.signin_mode } }} variant="primary" />
                ) : connect === "/google/connect" ? (
                  <GoogleButton word={`Connect ${flow.title}`} web={flow.redirect_via === "callback"} variant="primary" />
                ) : (
                  <a className="btn primary" href={connect}>Connect {flow.title}</a>
                )
              ) : (
                <p className="setup-hint">{!picked ? "Choose above first; then connect here and allow access." : ways && !way?.paste ? (way ? "Finish the step on the left first; then connect here and allow access." : "Choose one of the options first; then connect here and allow access.") : "Save the details above first; then connect here and allow access."}</p>
              )}
              {before?.trouble && !flow.signedIn && (
                <details className="paths-more">
                  <summary>Having trouble?</summary>
                  <Steps text={fill(before.trouble)} />
                </details>
              )}
            </Step>
          )}
          {flow.pair_url && (
            <Step n={n++} title={flow.pair === "status" ? "Turn on a device" : "Pair"} state={flow.paired ? "done" : secretsDone ? "open" : "wait"}>
              {secretsDone ? (flow.pair === "status" ? <div className="setup-actions"><p className={flow.paired ? "setup-ok-line" : "setup-hint"}>{flow.paired ? "A device is set up." : "No device yet."}</p><a className="btn primary" href="#/settings/notifications">{flow.paired ? "Phone app settings" : "Open Phone app settings"}</a></div> : <Pairing flow={flow} reload={reload} fail={fail} restartFor={restartFor} />) : <p className="setup-hint">Save the details above first.</p>}
            </Step>
          )}
          {error && (
            <p className="setup-error" role="alert">
              {error}
            </p>
          )}
        </div>
      </div>
      )}
      <footer className="setup-foot">
        <span className={flow.done ? "setup-ok-line" : "setup-hint"}>{flow.done ? `${flow.title} is set up.` : <>You can finish this later in <a href="#/settings/modules">Settings → Modules</a>.</>}</span>
        {flow.done ? (
          <button className="btn primary" onClick={onDone}>
            Done
          </button>
        ) : (
          later
        )}
      </footer>
    </Root>
  );
}

/**
 * A module's mode choice (board.setup_flows `choose`): the options, with the inputs the picked one needs. Picking files a
 * settings change when it differs from what is live; this follows it (waiting for the owner's apply card, then the apply)
 * and goes quiet once the setting holds the pick, when Connect opens.
 */
function Choose({ flow, choose, picked, reload, fail }: { flow: SetupFlowView; choose: SetupChoice; picked: boolean; reload: () => Promise<void>; fail: (e: unknown) => void }) {
  const [value, setValue] = useState(choose.chosen ?? choose.value ?? choose.options[0]!.value);
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [filed, setFiled] = useState<FiledChange | undefined>();
  const waiting = choose.chosen != null && choose.chosen !== choose.value;
  const option = choose.options.find((o) => o.value === value) ?? choose.options[0]!;
  // While the picked mode is not live, follow its change (the newest one that touches the setting) and the live config.
  useEffect(() => {
    if (!waiting) return;
    const look = () => {
      void api.settingsChanges().then((r) => setFiled(r.changes.find((c) => c.items.some((i) => i.kind === "setting" && i.key === choose.setting))), () => {});
      void reload();
    };
    look();
    const t = setInterval(() => document.visibilityState === "visible" && look(), 4000);
    return () => clearInterval(t);
  }, [waiting, choose.setting, reload]);
  const ready = (option.inputs ?? []).every((i) => !i.pattern || valid(i.pattern, (inputs[i.setting] ?? i.value).trim()));
  const go = async () => {
    setBusy(true);
    try {
      await api.setupChoose(flow.module, value, Object.fromEntries((option.inputs ?? []).map((i) => [i.setting, (inputs[i.setting] ?? i.value).trim()])));
      setEditing(false);
      await reload();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  if (picked && !waiting && !editing) {
    const was = choose.options.find((o) => o.value === choose.value);
    return (
      <div className="setup-actions setup-paired">
        <p className="setup-ok-line">{was?.label ?? choose.value}</p>
        <button className="btn" onClick={() => setEditing(true)}>Change</button>
      </div>
    );
  }
  if (waiting && !editing) {
    const stopped = filed && (filed.stage === "failed" || filed.stage === "rejected" || filed.stage === "closed");
    return (
      <>
        <p className="setup-hint">{choose.options.find((o) => o.value === choose.chosen)?.label}: this takes one apply. Approve it in Approvals, the host then starts what it needs, and this page continues when it is up.</p>
        {filed && <ChangeProgress f={filed} />}
        {stopped && <button className="btn" onClick={() => setEditing(true)}>Choose again</button>}
      </>
    );
  }
  return (
    <>
      <div className="setup-options" role="radiogroup">
        {choose.options.map((o) => (
          <label key={o.value} className={`setup-option${o.value === value ? " on" : ""}${o.unavailable ? " off" : ""}`}>
            <input type="radio" name={`${flow.module}-choice`} checked={o.value === value} disabled={Boolean(o.unavailable)} onChange={() => setValue(o.value)} />
            <span>
              <strong>{o.label}</strong>
              <small>{o.unavailable ?? o.detail}</small>
            </span>
          </label>
        ))}
      </div>
      {(option.inputs ?? []).map((i) => (
        <label key={i.setting} className="setup-field">
          <span>{i.label}</span>
          <input type="text" autoComplete="off" spellCheck={false} aria-invalid={!valid(i.pattern, (inputs[i.setting] ?? i.value).trim())} value={inputs[i.setting] ?? i.value} onChange={(e) => setInputs({ ...inputs, [i.setting]: e.target.value })} />
          {i.help && <small className="setup-help">{i.help}</small>}
        </label>
      ))}
      <div className="setup-actions">
        <button className="btn primary" disabled={busy || !ready || Boolean(option.unavailable)} onClick={() => void go()}>
          {busy ? "Saving…" : "Continue"}
        </button>
        {editing && (
          <button className="btn" onClick={() => setEditing(false)}>
            Cancel
          </button>
        )}
      </div>
    </>
  );
}

/** One numbered stage of the flow: open (its turn), done (a check), or waiting on an earlier one. */
export function Step({ n, title, state, children }: { n: number; title: string; state: "open" | "done" | "wait"; children: ReactNode }) {
  return (
    <section className={`setup-card setup-step ${state}`}>
      <h2>
        <span className="setup-num" aria-hidden>
          {state === "done" ? "✓" : n}
        </span>
        {title}
      </h2>
      {children}
    </section>
  );
}

/** Copy `text`; on a plain-http address (no clipboard API) select it so the person can copy it themselves. */
function copy(el: HTMLElement, text: string, button: HTMLButtonElement) {
  const done = () => {
    button.textContent = "Copied";
    setTimeout(() => (button.textContent = "Copy"), 1500);
  };
  const select = () => {
    const range = document.createRange();
    range.selectNodeContents(el);
    getSelection()?.removeAllRanges();
    getSelection()?.addRange(range);
    if (document.execCommand?.("copy")) done();
  };
  if (navigator.clipboard) navigator.clipboard.writeText(text).then(done, select);
  else select();
}

const requestedStep = () => new URLSearchParams(location.hash.split("?")[1] ?? "").get("step");

/** A sign-in's loopback tab, after Allow: what the person sees and does next, on this board. */
const SIGNIN_LOOPBACK_PAGE = "the tab ends on a page that can't load (`127.0.0.1` or `localhost` refused to connect). That is expected: copy that page's full address, come back here and paste it into the box that opens.";
const SIGNIN_RETURNS_TO_BOARD = "the tab comes back to this board and connects by itself: there is nothing to copy or paste.";

/** A flow's `before_connect` split into its "what happens next" paragraph (shown open) and the rest (error repairs, collapsed). */
function beforeConnect(text: string): { next: string; trouble: string } {
  const at = text.search(/\n\s*\n/);
  return at < 0 ? { next: text.trim(), trouble: "" } : { next: text.slice(0, at).trim(), trouble: text.slice(at).trim() };
}

/** Scrolls to the step a link or an error named (`#/setup/<module>?step=<id>`) and marks it until the next one. */
function focusStep() {
  const id = requestedStep();
  document.querySelector(".setup-hit")?.classList.remove("setup-hit");
  const li = id ? document.getElementById(`step-${id}`) : null;
  li?.classList.add("setup-hit");
  li?.scrollIntoView({ block: "center", behavior: "smooth" });
}

/** The placeholder an inline code span may hold instead of a value (`@handle` in Slack's steps): never copy the word. */
const COPY_PLACEHOLDER = /^@?handle$/i;

/**
 * The flow's steps, with a copy button after each inline code span (an address or value to paste elsewhere). A list item that
 * starts with `{#id}` is a named step (links and errors point at it; the id isn't shown) and its first link is a button.
 * A placeholder (`@handle`) is not a value: it gets no Copy, which would put the word itself on the clipboard.
 */
export function Steps({ text }: { text: string }) {
  const el = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = el.current;
    if (!root) return;
    for (const li of root.querySelectorAll<HTMLElement>("li")) {
      const first = document.createTreeWalker(li, NodeFilter.SHOW_TEXT).nextNode();
      const m = first ? /^\{#([a-z][a-z0-9_]*)\}\s*/.exec(first.textContent ?? "") : null;
      if (!m) continue;
      first!.textContent = (first!.textContent ?? "").slice(m[0].length);
      li.id = `step-${m[1]}`;
      const link = li.querySelector<HTMLAnchorElement>("a");
      if (link?.href.startsWith("https://")) link.className = "btn setup-link-btn";
    }
    focusStep();
    for (const code of root.querySelectorAll<HTMLElement>(":not(pre) > code")) {
      if (code.parentElement?.classList.contains("setup-chip")) continue;
      // A placeholder isn't a value: Copy would put the word itself on the clipboard, and the person would paste `@handle`.
      if (COPY_PLACEHOLDER.test((code.textContent ?? "").trim())) continue;
      const b = document.createElement("button");
      b.type = "button";
      b.className = "setup-copy";
      b.textContent = "Copy";
      b.onclick = () => copy(code, code.textContent ?? "", b);
      // The value and its Copy wrap as one unit; only a value with path slashes may break, after a `/`.
      const chip = document.createElement("span");
      chip.className = "setup-chip";
      code.before(chip);
      chip.append(code, b);
      const value = code.textContent ?? "";
      if (value.includes("/") && value.length > 24) {
        chip.classList.add("long");
        code.replaceChildren(...value.split(/(?<=\/)/).flatMap((part, i) => (i ? [document.createElement("wbr"), part] : [part])));
      }
    }
  }, [text]);
  return (
    <div ref={el}>
      <Markdown text={text} prefix="SETUP" className="setup-steps" />
    </div>
  );
}

/** A pairing time (the service's ISO string, or ms) as ms. */
const ms = (t: string | number | undefined) => (typeof t === "number" ? (t < 1e12 ? t * 1000 : t) : t ? Date.parse(t) : NaN);

/** The code's life when the response omits it: what every pairing module keeps (the board sends the channel's own value). */
const PAIR_TTL_S = 15 * 60;

export function Pairing({ flow, reload, fail, restartFor }: { flow: SetupFlowView; reload: () => Promise<void>; fail: (e: unknown) => void; restartFor?: number }) {
  // The board says how long a reported restart has left; this page counts it down on its own clock, so a board whose clock
  // runs ahead doesn't end the wait early and one behind doesn't stretch it.
  const [restartUntil, setRestartUntil] = useState(() => (restartFor ? Date.now() + restartFor : undefined));
  useEffect(() => {
    if (!restartFor) return;
    setRestartUntil(Date.now() + restartFor);
  }, [restartFor]);
  /** End the wait: the module answered, so its old token-less process is gone and a later 409 is a real conflict. */
  const restartOver = () => {
    setRestartUntil(undefined);
    setRestarting(false);
  };
  // `was`: paired already when minted. Then only a pairing time after the mint shows the re-pair; with no time, keep waiting.
  // `ends`: when this code dies by this browser's clock, from the lifetime the channel gave; `minted_at` stays the board's
  // clock, to compare with the service's `paired_at`.
  const [pair, setPair] = useState<{ code: string; link?: string; link_label?: string; minted_at: number; ends: number; was: boolean } | null>(null);
  const [expired, setExpired] = useState(false);
  const [stalled, setStalled] = useState<{ observed: string[]; check: string[] } | null>(null);
  // Bumped on each mint: a check that answers after a newer code was minted is about the old one, so it changes nothing.
  const minted = useRef(0);
  // `restartUntil` is the board's report that a saved secret's service is being recreated, on this page's clock: only then is
  // the module's 409 a wait, not an error. A genuine conflict, with no restart reported, shows at once.
  const [restarting, setRestarting] = useState(false);
  // Not paired yet: the code is minted as the step opens, so there is nothing to press first.
  const [busy, setBusy] = useState(!flow.paired);
  const minting = useRef(false);
  const mounted = useRef(true);
  // The pending retry's delay, so unmounting (leaving setup, folding the advanced steps) stops it instead of minting unseen.
  const waiting = useRef<(() => void) | null>(null);
  const live = pair !== null && !expired;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      waiting.current?.();
    };
  }, []);
  useEffect(() => {
    if (!live) return;
    // A pairing the service now reports is this code's if it happened after the mint, or, from unpaired, when it gives no time.
    const no = minted.current;
    const check = (): Promise<boolean> =>
      api.setupPaired(flow.module).then(
        (r) => {
          if (minted.current !== no) return false; // a newer code replaced this one while the check was out
          setStalled(r.stalled ?? null);
          if (!(r.paired && (r.paired_at != null ? ms(r.paired_at) >= pair.minted_at : !pair.was))) return false;
          setPair(null);
          setExpired(false);
          // The modules and setup buttons read their flows once per page: a pairing changes "needs setup", so drop it now.
          forgetFlows();
          void reload();
          return true;
        },
        () => false,
      );
    // The code is dead at its end whether or not the service answers: stop showing it, and let a last check that does answer
    // show a pairing made at the end of its life as paired.
    const last = setTimeout(() => {
      setExpired(true);
      void check();
    }, Math.max(0, pair.ends - Date.now()));
    const t = setInterval(() => void check(), 2000);
    return () => (clearInterval(t), clearTimeout(last));
  }, [live, pair, flow.module, reload]);
  /** Wait a retry's backoff; unmounting resolves it now, so the loop ends without another request. */
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(t);
        waiting.current = null;
        resolve();
      };
      const t = setTimeout(done, ms);
      waiting.current = done;
    });
  const mint = async () => {
    if (minting.current) return;
    minting.current = true;
    setBusy(true);
    try {
      for (;;) {
        try {
          if (!mounted.current) return;
          const r = await api.setupPair(flow.module);
          if (!mounted.current) return;
          restartOver();
          setExpired(false);
          minted.current++;
          setStalled(null);
          setPair({ ...r, ends: Date.now() + (r.expires_in ?? PAIR_TTL_S) * 1000, was: flow.paired });
          return;
        } catch (e) {
          // The module answered 409 while a reported restart has time left: its old process still lacks the token. Anything
          // else (a refusal, a timeout that may have minted, no answer at all) is the error it is, shown at once.
          if (!(e instanceof HttpStatusError && e.status === 409 && restartUntil !== undefined && Date.now() < restartUntil)) throw e;
          setRestarting(true);
          await pause(2500);
        }
      }
    } catch (e) {
      if (mounted.current) (setRestarting(false), fail(e));
    } finally {
      minting.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const first = useRef(false);
  useEffect(() => {
    if (flow.paired || first.current) return;
    first.current = true;
    void mint();
    // Once, as the step opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  if (restarting) {
    return (
      <>
        <button className="btn primary" disabled={busy}>
          Restarting the bot…
        </button>
        <p className="setup-hint">The bot is restarting with the token you saved. This can take a minute.</p>
      </>
    );
  }
  if (pair && expired) {
    return (
      <div className="setup-actions">
        <p className="setup-hint">That code expired. Get a new one.</p>
        <button className="btn primary" disabled={busy} onClick={() => void mint()}>Get a new pairing code</button>
      </div>
    );
  }
  if (!pair) {
    return (
      <>
        {flow.paired ? (
          <div className="setup-actions setup-paired">
            <p className="setup-ok-line">Paired.</p>
            <button className="btn" disabled={busy} onClick={() => void mint()}>Pair again</button>
          </div>
        ) : busy ? (
          <p className="setup-hint" role="status">Getting your pairing code…</p>
        ) : (
          <button className="btn primary" onClick={() => void mint()}>Try again</button>
        )}
      </>
    );
  }
  return (
    <>
      <div className="setup-code">{pair.code}</div>
      {pair.link && (
        <div className="setup-pair-link">
          <QrCode text={pair.link} label="Scan to open the pairing link on your phone" />
          <div>
            <p className="setup-hint">{pair.link_label ? "Open it here, or scan it with your phone. Then send the code above as your message." : "Scan it with your phone's camera, or open it here."}</p>
            <a className="btn primary" href={pair.link} target="_blank" rel="noreferrer">{pair.link_label ?? "Open"}</a>
          </div>
        </div>
      )}
      <p className="setup-hint">Waiting for you to send the code. It works once, for 15 minutes.</p>
      {stalled && (
        <div className="setup-stalled" role="status">
          <p className="setup-hint">Nothing has paired yet. What we see:</p>
          <ul>{stalled.observed.map((l) => <li key={l}>{l}</li>)}</ul>
          <p className="setup-hint">What to check in Slack (we can't see these):</p>
          <ul>{stalled.check.map((l) => <li key={l}>{l}</li>)}</ul>
        </div>
      )}
    </>
  );
}

/** The flow's honest labels: how long it takes, and who else may need to approve. */
export function Effort({ effort, admin }: { effort: string; admin?: string }) {
  return (
    <span className="setup-labels">
      <span className="setup-effort">{effort}</span>
      {admin && <span className="setup-admin">{admin}</span>}
    </span>
  );
}

/** Paste fields for a flow's secrets (each checked against its pattern here; the kernel checks again on save). */
export function SecretFields({ module, fields, present, done, elsewhere, reload, fail, onSaved }: { module: string; fields: NonNullable<SetupFlowView["fields"]>; present: Record<string, boolean>; done: boolean; elsewhere?: boolean; reload: () => Promise<void>; fail: (e: unknown) => void; onSaved?: (restartFor: number) => void }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const filled = fields.filter((f) => values[f.secret]?.trim());
  const bad = new Set(filled.filter((f) => !valid(f.pattern, values[f.secret]!.trim())).map((f) => f.secret));
  const save = async () => {
    setSaving(true);
    try {
      // All at once, so one slow or failed save never keeps the others from being sent.
      const results = await Promise.allSettled(filled.map((f) => api.setupSecret(module, f.secret, values[f.secret]!.trim())));
      const failed = results.find((r) => r.status === "rejected");
      // Saves go out together: a later save that restarted nothing must not hide one that did, so only a reported restart
      // (with its window) is passed up, at the latest deadline.
      const left = Math.max(0, ...results.map((r) => (r.status === "fulfilled" && r.value.restarted?.length ? (r.value.restarting_for ?? 0) : 0)));
      if (left) onSaved?.(left);
      // Only what was sent and saved clears: a failed field keeps its value, and so does one edited while the save was on its way.
      const sent = new Map(filled.map((f, i) => [f.secret, { value: values[f.secret]!, ok: results[i]!.status === "fulfilled" }]));
      setValues((cur) => Object.fromEntries(Object.entries(cur).filter(([k, v]) => !sent.get(k)?.ok || sent.get(k)!.value !== v)));
      await reload();
      if (failed) fail((failed as PromiseRejectedResult).reason);
    } catch (e) {
      fail(e);
    } finally {
      setSaving(false);
    }
  };
  return (
    <>
      {fields.map((f) => (
        <label key={f.secret} className="setup-field">
          <span>
            {f.label}
            {present[f.secret] && <em className="setup-ok">saved</em>}
          </span>
          <input
            type="password"
            autoComplete="off"
            spellCheck={false}
            aria-invalid={bad.has(f.secret)}
            placeholder={present[f.secret] ? "Paste to replace" : elsewhere ? "Set elsewhere; paste to change" : "Paste here"}
            value={values[f.secret] ?? ""}
            onChange={(e) => setValues({ ...values, [f.secret]: e.target.value })}
          />
          {bad.has(f.secret) ? <small className="setup-bad">That doesn't look right.{f.help ? ` ${f.help}` : ""}</small> : f.help && <small className="setup-help">{f.help}</small>}
        </label>
      ))}
      <div className="setup-actions">
        <button className={`btn${done ? "" : " primary"}`} disabled={saving || !filled.length || bad.size > 0} onClick={save}>
          {saving ? "Saving…" : "Save"}
        </button>
      </div>
    </>
  );
}
