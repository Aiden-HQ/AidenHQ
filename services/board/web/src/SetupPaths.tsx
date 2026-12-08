// A setup flow with a default path and an advanced one (a basic flow and its `mode: advanced` one, e.g. Slack: read as you, or
// that plus the bot). The page is the default path; the advanced path opens only when asked (`initial: "advanced"`, from the
// connection's "Advanced" link in Settings, Connections). The vendor app is made or updated from a pasted
// short-lived token (the flow's `app`); an option can be added to later, and an app that predates today's manifest is
// offered its update. Nothing here knows which module it is.
import { useState, type ReactNode } from "react";
import { api, type SetupAppView, type SetupFlowView } from "./api";
import { OrganisationPicker } from "./Organisation";
import { ConnectButton } from "./Connect";
import { Pairing, SecretFields, Step, Steps } from "./SetupFlow";
import { Button } from "./ui";

type Path = "basic" | "advanced";
type Board = { url: string };
type Stage = { key: string; title: string; state: "open" | "done" | "wait"; body: ReactNode };

/**
 * The organisation's app offered beside the owner's own, as a press that names it ("Use Acme's app"): never a default, so an
 * owner's saved client is replaced only when they choose it. `reload` re-reads the flow and the applied organisation.
 */
function OrgChoice({ module, ownSaved, reload, onApplied }: { module: string; /** The flow has the owner's own client saved: the picker starts on none. */ ownSaved?: boolean; reload: () => Promise<void>; /** The organisation's app was applied: the owner's own-app choice is over. */ onApplied?: () => void }) {
  return (
    <details className="paths-more">
      <summary>Use my organisation's app instead</summary>
      <OrganisationPicker bare module={module} ownSaved={ownSaved} onApplied={() => (onApplied?.(), void reload())} />
    </details>
  );
}

/** `initial`: the path to open when the flow hasn't started one (a host that knows which it needs, e.g. onboarding's Slack DM). */
export function SetupPaths({ flow, waiting, board, org, reload, fail, restartFor, onSaved, initial, orgListed }: { flow: SetupFlowView; waiting?: boolean; board: Board; org: string | null; reload: () => Promise<void>; fail: (e: unknown) => void; restartFor?: number; onSaved: (ms: number) => void; initial?: Path; /** The catalog lists an organisation with an app for this module: offered beside the owner's own. */ orgListed?: boolean }) {
  const a = flow.advanced!;
  const app = flow.app;
  const status = app?.status ?? null;
  const fields = flow.fields ?? [];
  const advFields = a.fields ?? [];
  // The organisation's app is the sign-in: its client is never the person's to make.
  // "Use my own app instead": the owner's own app replaces the organisation's sign-in client once made or pasted.
  const [own, setOwn] = useState(false);
  const orgSigns = !own && org !== null && fields.length > 0 && fields.every((f) => app?.org_secrets.includes(f.secret));
  const clientReady = orgSigns || fields.every((f) => flow.present[f.secret]);
  const botSaved = advFields.length > 0 && advFields.every((f) => flow.present[f.secret]);
  // The bot app step ran (the manifest made here or added to the sign-in app), or its tokens were saved. A lone bot secret on its
  // own is not enough: with no bot scopes Slack's Reinstall returns no xoxb and no error, so the install step would open on a
  // bot that can't be made.
  const botAppRan = status?.part === "advanced";
  const botStarted = botSaved || botAppRan;
  // The owner's own Slack client is saved (never the organisation's): the organisation's app stays an explicit choice, never
  // the picker's default over it.
  const ownSaved = Boolean(flow.module === "slack" && flow.present.slack_client_id === true && !orgSigns);
  // An app updated here takes its new events only once reinstalled in Slack: the install step stays open until the owner says so
  // (remembered in this browser across reloads; a convenience, so a browser without storage just forgets it).
  const key = `setup-reinstall:${flow.module}`;
  const [reinstall, setReinstall] = useState(() => {
    try {
      return localStorage.getItem(key) === "1";
    } catch {
      return false;
    }
  });
  const markReinstall = (on: boolean) => {
    setReinstall(on);
    try {
      if (on) localStorage.setItem(key, "1");
      else localStorage.removeItem(key);
    } catch {
      /* ignore: no storage: this page only */
    }
  };
  const path: Path = initial ?? "basic";
  const appUrl = status?.url ?? app?.console_url ?? "";
  // {app_url}/<page> is that page of the app made here; for an app made elsewhere (id unknown), the vendor's list of apps.
  const fill = (text: string) => text.split("{board_url}").join(board.url).split("{redirect_url}").join(flow.redirect_url ?? "").replace(/\{app_url\}(\/[\w-]+)?/g, (_, page: string | undefined) => (status?.url ? `${status.url}${page ?? ""}` : appUrl));

  const connect: Stage = {
    key: "connect",
    title: "Connect",
    state: flow.signedIn ? "done" : waiting ? "wait" : clientReady ? "open" : "wait",
    body: (
      <>
      {flow.signedIn ? (
        <div className="setup-actions setup-paired">
          <p className="setup-ok-line">Connected{org && orgSigns ? ` with ${org}'s app` : ""}.</p>
          {flow.signin && <ConnectButton c={{ id: flow.signin, label: flow.title, signIn: { state: "ok", offer: flow.scopes, mode: flow.signin_mode } }} />}
        </div>
      ) : waiting ? (
        <p className="setup-hint" role="status">Finishing connection…</p>
      ) : clientReady && flow.signin ? (
        <ConnectButton c={{ id: flow.signin, label: flow.title, signIn: { state: "missing", offer: flow.scopes, firstPick: flow.firstPick, mode: flow.signin_mode } }} variant="primary" />
      ) : (
        <>
          <p className="setup-hint">Make the app first; then connect here and allow access.</p>
          {/* An app made already (its Client ID didn't save, or it was made in Slack): its Client ID goes here, no second app. */}
          <details className="paths-more">
            <summary>Already have the app? Paste its Client ID</summary>
            <SecretFields module={flow.module} fields={fields} present={flow.present} done={clientReady} reload={reload} fail={fail} onSaved={onSaved} />
          </details>
        </>
      )}
      {flow.signedIn && (
        <details className="paths-more">
          <summary>Change what agents may do</summary>
          <Steps text={fill(flow.steps)} />
        </details>
      )}
      </>
    ),
  };

  const basicSteps: Stage[] = [
    { key: "app", title: orgSigns ? `${org}'s app` : "Your Slack app", state: clientReady ? "done" : "open", body: orgSigns ? (
        <>
          <p className="setup-hint">{org} runs the sign-in app for you, so there is nothing to make. Connect with your {org} account.</p>
          <button className="link-btn setup-own-app" onClick={() => setOwn(true)}>
            Use my own app instead
          </button>
        </>
      ) : clientReady && !own ? (
        <>
          <p className="setup-hint">Your app is ready{status?.app_id ? <> (<a href={status.url ?? appUrl} target="_blank" rel="noreferrer">open it in Slack ↗</a>)</> : null}.</p>
        </>
      ) : app ? (
        <>
          <MakeApp module={flow.module} app={app} part="basic" action="Make my app" own={own} reload={reload} fail={fail} onSaved={onSaved} />
          {own && (
            <details className="paths-more">
              <summary>Made one already? Paste its Client ID</summary>
              <SecretFields module={flow.module} fields={fields} present={{}} done={false} reload={reload} fail={fail} onSaved={onSaved} />
            </details>
          )}
        </>
      ) : (
        <SecretFields module={flow.module} fields={fields} present={flow.present} done={clientReady} reload={reload} fail={fail} onSaved={onSaved} />
      ) },
    ...(flow.signin ? [connect] : []),
  ];

  // The bot's app: made here, or one made before that predates today's manifest (its update), or the sign-in app made here
  // (the bot is added to it), or a new one beside the organisation's sign-in.
  // current, or current but for its redirect URLs (`redirectStale`): both are updated from here, but a redirect-only change adds no
  // event or scope, so only it leaves the install step done (no reinstall). The update is offered for either.
  const upToDate = status?.part === "advanced" && Boolean(status.current || status.redirectStale);
  // Offered whenever the saved bot's app isn't today's: a redirect-only difference, a changed manifest, and an app made outside
  // the board (its tokens pasted here: the module answers with no record, `part: null`, and its form takes the App ID).
  // No status at all is a failed read, never a stale app: the saved bot is shown as it is.
  const update = botSaved && status !== null && !status.current;
  // A reinstall changes what Slack applies: events, scopes and the redirect list together. A redirect-only change needs no reinstall.
  const botEventsChange = update && !status?.redirectStale;
  const addTo = !orgSigns && status?.part === "basic" && status.app_id ? status.app_id : undefined;
  // A sign-in app made elsewhere (its client saved, its id unknown here): the bot is added to it by its App ID, so the sign-in stays.
  const ownUnknown = !orgSigns && !addTo && clientReady;
  const botApp: Stage = {
    key: "bot",
    title: update ? "Update your bot app" : orgSigns ? "Your bot app" : "Your Slack app",
    state: update ? "open" : botStarted ? "done" : "open",
    body: update ? (
        <>
          <p className="setup-hint">
            {status?.redirectStale
              ? "The board's sign-in address changed since this app was made. Update it to today's manifest and keep its bot and tokens: Slack applies the new redirect at once, with nothing to reinstall."
              : "An app made before this page lacks events Slack triage needs (📌 tasks). Update it to today's manifest, then reinstall it from the next step. Your tokens stay."}
          </p>
          {/* An app made outside the board (its tokens saved here) has no manifest record: the form takes its App ID and updates it. */}
          {app && <MakeApp module={flow.module} app={app} part="advanced" action="Update my app" askAppId={status?.part === "advanced" ? status.app_id ?? undefined : ""} reload={reload} fail={fail} onSaved={onSaved} onDone={() => (status?.redirectStale ? undefined : markReinstall(true))} />}
        </>
      ) : botStarted ? (
        <p className="setup-ok-line">{upToDate || status?.part === "advanced" ? "Your app is made" : "Your app is set up"}.</p>
      ) : app ? (
        <>
          <p className="setup-hint">
            {orgSigns
              ? `Your own app, for the bot; ${org}'s app stays your sign-in. A bot is never shared.`
              : addTo || ownUnknown
                ? "The bot is added to the app you sign in with."
                : "One app for both: the sign-in and the bot."}
          </p>
          <MakeApp module={flow.module} app={app} part="advanced" action={orgSigns ? "Make my bot app" : addTo || ownUnknown ? "Add the bot" : "Make my app"} appId={addTo} {...(ownUnknown ? { askAppId: "" } : {})} own={own} reload={reload} fail={fail} onSaved={onSaved} />
        </>
      ) : null,
  };
  const advancedSteps: Stage[] = [
    botApp,
    {
      key: "install",
      title: "Install it and copy two tokens",
      state: botSaved && !botEventsChange && !reinstall ? "done" : botStarted ? "open" : "wait",
      body: (
        <>
          {!botStarted && (
            <p className="setup-hint" role="status">
              Make the bot app first, above: with no bot scopes, Slack's Reinstall returns no bot token (it starts xoxb-) and no error, so there is nothing to copy and paste below.
            </p>
          )}
          {reinstall && (
            <div className="setup-actions setup-paired">
              <p className="setup-hint">Updated. Reinstall it in Slack (the Install page below), then come back.</p>
              <Button size="sm" onClick={() => markReinstall(false)}>I reinstalled it</Button>
            </div>
          )}
          <Steps text={fill(a.steps)} />
          <SecretFields module={flow.module} fields={advFields} present={flow.present} done={botSaved} reload={reload} fail={fail} onSaved={onSaved} />
        </>
      ),
    },
    ...(a.pair_url
      ? [
          {
            key: "pair",
            title: "Pair your DM",
            state: flow.paired ? "done" : botSaved ? "open" : "wait",
            body: botSaved ? <Pairing flow={flow} reload={reload} fail={fail} restartFor={restartFor} /> : <p className="setup-hint">Save the tokens first. Then DM the bot a code, so it knows your Slack account and your DM is your chat with Aiden.</p>,
          } satisfies Stage,
        ]
      : []),
    // After pairing, and optional: the bot's DM works without agents reading Slack as the owner.
    ...(flow.signin ? [{ ...connect, title: flow.paired || !a.pair_url ? "Let agents read Slack as you" : "Later: let agents read Slack as you" }] : []),
  ];
  const steps = path === "advanced" ? advancedSteps : basicSteps;

  return (
    <>
      {path === "advanced" && (
        <>
          <p className="setup-hint">{a.why}</p>
          <ul className="paths-gives">
            {a.capabilities.map((g) => (
              <li key={g}>{g}</li>
            ))}
          </ul>
          <p className="setup-hint">
            <a href={`#/setup/${flow.module}`}>Back to {flow.title}</a>
          </p>
        </>
      )}
      {orgListed && !orgSigns && <OrgChoice module={flow.module} ownSaved={ownSaved} reload={reload} onApplied={() => setOwn(false)} />}
      <div className="paths-steps">
        {steps.map((s, i) => (
          <Step key={s.key} n={i + 1} title={s.title} state={s.state}>
            {s.body}
          </Step>
        ))}
      </div>
    </>
  );
}

/**
 * The token paste that makes (or updates) the app: the token goes to the module once and is never kept, here or there.
 * `appId` updates that app; `askAppId` asks which app to update (prefilled when known).
 */
function MakeApp({ module, app, part, action, appId, askAppId, own, reload, fail, onSaved, onDone }: { module: string; app: SetupAppView; part: Path; action: string; appId?: string; askAppId?: string; own?: boolean; reload: () => Promise<void>; fail: (e: unknown) => void; onSaved: (ms: number) => void; onDone?: () => void }) {
  const [token, setToken] = useState("");
  const [id, setId] = useState(askAppId ?? "");
  const [busy, setBusy] = useState(false);
  const ok = (() => {
    try {
      return new RegExp(app.pattern).test(token.trim());
    } catch {
      return true;
    }
  })();
  const idOk = askAppId === undefined || /^A[A-Z0-9]{6,20}$/.test(id.trim());
  const go = async () => {
    setBusy(true);
    try {
      const r = await api.setupApp(module, token.trim(), part, askAppId !== undefined ? id.trim() : appId, own);
      setToken("");
      if (r.saved.length) onSaved(60_000);
      onDone?.();
      await reload();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="paths-make">
      <Steps text={app.help} />
      <label className="setup-field">
        <span>{app.label}</span>
        <input type="password" autoComplete="off" spellCheck={false} placeholder="xoxe.xoxp-…" aria-invalid={Boolean(token.trim()) && !ok} value={token} onChange={(e) => setToken(e.target.value)} />
        {token.trim() && !ok && <small className="setup-bad">That doesn't look like an {app.label}.</small>}
      </label>
      {askAppId !== undefined && (
        <label className="setup-field">
          <span>App ID</span>
          <input type="text" autoComplete="off" spellCheck={false} placeholder="A0…" aria-invalid={Boolean(id.trim()) && !idOk} value={id} onChange={(e) => setId(e.target.value)} />
          <small className="setup-help">At the top of your app's Basic Information page in Slack.</small>
        </label>
      )}
      <div className="setup-actions">
        <Button variant="primary" disabled={busy || !ok || !idOk} onClick={() => void go()}>
          {busy ? "Working…" : action}
        </Button>
      </div>
    </div>
  );
}
