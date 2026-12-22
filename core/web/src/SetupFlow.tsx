// A connection's setup flow (`#/connections/setup/<module>`): the module's declared ways, each a list of steps the kernel runs
// (`GET/POST /api/connections/setup/:module`). A step is a value to paste (saved as the module's secret), a choice, an action,
// or a wait for the sign-in to land: the `connections` event for this module's connection finishes it.
import { useCallback, useEffect, useRef, useState } from "react";
import { hashQuery, useHash } from "./route";
import { HttpStatusError } from "./kernel";
import { connectionsApi, type SetupFlows } from "./kernel-connections";
import { uuid } from "./kernel-chat";
import { subscribe } from "./events";
import { ConnectButton, type Connectable } from "./Connect";
import { QrCode } from "./qr";
import { ClientFileDrop } from "./ClientFileDrop";
import { Markdown } from "./markdown";
import { QUERIES } from "./queries";
import { useQuery } from "./cache";
import { Banner, Button, Field, Input, PageHeader, Segmented } from "./ui";
import "./settings.css";
import "./setup-flow.css";
import { errText } from "./util";

type Flow = SetupFlows["flows"][number];
type StepDecl = Flow["steps"][number];

const requestedStep = () => hashQuery(location.hash).get("step");
/** A link that names the way (`?flow=slack-app-update`, from Aiden's chat walk-through) opens that way. */
const requestedFlow = () => hashQuery(location.hash).get("flow");
/** A redirect step's return (`?done=create_app`, or `?error=` when the vendor's answer was refused). */
const returned = () => hashQuery(location.hash);
/** Whether a step's instructions hold the list item a link or an error named (`{#id}`): it stays readable once the step is done. */
const names = (step: StepDecl, id: string | null) => id !== null && step.text?.includes(`{#${id}}`) === true;
const words = (id: string) => id.replace(/[_-]+/g, " ").replace(/^./, (c) => c.toUpperCase());
const message = (e: unknown) => (e instanceof HttpStatusError ? e.body.why : errText(e));

/**
 * `inline`: inside a host page (onboarding, hiring) that shows its own title: no overlay and no page header.
 * `onDone`: where Done returns.
 */
export function SetupFlow({ module, inline, onDone }: { module: string; inline?: boolean; onDone: () => void }) {
  const [flows, setFlows] = useState<Flow[] | null | undefined>(undefined);
  const [error, setError] = useState("");
  // The address this board's sign-in returns to: a dropped client file must list it.
  const [redirect, setRedirect] = useState<string>();
  // A press may save a later step's secret (Slack's Create saves the client id): each finished press reads the steps again.
  const [pressed, setPressed] = useState(0);
  const tiles = useQuery(QUERIES.connections);
  const tile = tiles.data;
  const mine = [...(tile?.tiles ?? []), ...(tile?.added ?? [])].find((t) => t.module === module);
  // The module's one sign-in: a step that waits for it offers its Connect right there, so the setup page stays open meanwhile
  // (a module with several sign-ins keeps the link to Connections).
  const signins = tile?.tiles.filter((t) => t.module === module && t.signin && t.signin.mode !== "none") ?? [];
  const signin = signins.length === 1 ? signins[0] : undefined;
  useEffect(() => {
    let live = true;
    const load = () =>
      connectionsApi.flows(module).then(
        (r) => live && (setFlows(r.flows), setRedirect(r.redirect?.url)),
        (e) => live && (e instanceof HttpStatusError && e.code === "unknown_module" ? setFlows(null) : setError(message(e))),
      );
    void load();
    // A sign-in may save a step's secret too (Slack's Allow saves the bot token): read the steps again when a connection changes.
    const off = subscribe(["connections"], () => void load());
    return () => ((live = false), off());
  }, [module, pressed]);
  const body = !flows || !tile ? (
    <p className="setup-hint" role="status">{error || tiles.error ? `Couldn't load setup: ${error || tiles.error}` : flows === null ? "This add-on has no setup." : "Loading…"}</p>
  ) : (
    <Ways module={module} flows={flows} redirect={redirect} connect={signin ? { id: signin.name, label: signin.title, signin: signin.signin } : undefined} onPressed={() => setPressed((n) => n + 1)} onDone={onDone} done={mine?.setup?.done === true} pairings={[...tile.tiles, ...tile.added].flatMap((t) => (t.module === module && t.pairing ? [t.pairing] : []))} inline={inline} />
  );
  if (inline) return body;
  return (
    <div className="setup-overlay">
      <main className="st-page setup-page">
        <PageHeader title={`Set up ${mine?.title ?? words(module)}`} sub={mine?.view.why} />
        {body}
        {flows === null && <Button onClick={onDone}>Back</Button>}
      </main>
    </div>
  );
}

function Ways({ module, flows, redirect, connect, onPressed, done, pairings, inline, onDone }: { module: string; flows: Flow[]; redirect?: string; connect?: Connectable; onPressed: () => void; done: boolean; pairings: { paired: boolean; connection: string }[]; inline?: boolean; onDone: () => void }) {
  // `?pair=<connection>` ("Pair again", "Finish pairing") names the pairing to open; the module's only unpaired one stands in for it.
  const hash = useHash();
  const asked = hashQuery(hash).get("pair");
  const pairing = pairings.find((p) => p.connection === asked) ?? (asked === null ? pairings.find((p) => !p.paired) : undefined) ?? pairings[0];
  const wantsPair = asked !== null || pairing?.paired === false;
  // A link or an error that names a step (`?step=audience`) opens the way whose instructions hold it; a pairing link opens a way that pairs
  // that connection: of several, the one whose secrets are all saved (the way this owner set up), else the first.
  const pairingWays = flows.filter((f) => f.steps.some((s) => s.pairs !== undefined && s.pairs === pairing?.connection));
  const [way, setWay] = useState((flows.find((f) => f.id === requestedFlow()) ?? flows.find((f) => f.steps.some((s) => names(s, requestedStep()))) ?? (wantsPair ? (pairingWays.find((f) => f.steps.every((s) => s.kind !== "paste" || s.saved)) ?? pairingWays[0]) : undefined) ?? flows[0])?.id ?? "");
  const flow = flows.find((f) => f.id === way) ?? flows[0];
  // A recovery link inside the page (`?step=audience`) keeps this page mounted: it switches to the way holding the step and shows it.
  const shown = useRef(hash);
  useEffect(() => {
    if (shown.current === hash) return;
    shown.current = hash;
    const id = requestedStep();
    // A link that names the way opens it; one that names a step opens the way holding it.
    const to = flows.find((f) => f.id === requestedFlow()) ?? flows.find((f) => f.id === way && f.steps.some((s) => names(s, id))) ?? flows.find((f) => f.steps.some((s) => names(s, id)));
    if (to) setWay(to.id);
  }, [hash, flows, way]);
  // The connection works, so the page opens at its pairing step (to finish pairing, or to pair again), or at the first secret still
  // to be saved after the last one saved before it: an earlier one-off left unsaved (Slack's 12-hour setup token) is behind the owner.
  const resume = (f: Flow) => {
    const at = f.steps.findIndex((s) => s.pairs !== undefined && s.pairs === pairing?.connection);
    const last = f.steps.findLastIndex((s, i) => i < at && s.kind === "paste" && s.saved);
    // A paste still unsaved after the last saved one, or a confirmation (no saved value proves it, wherever it sits), comes before the pairing: reopening keeps it.
    const pending = f.steps.findIndex((s, i) => i < at && (s.kind === "paste" ? i > last && !s.saved : s.confirm !== undefined));
    return at < 0 ? 0 : pending >= 0 && pending < at ? pending : at;
  };
  // Back from a redirect step's vendor: that step is done and the flow opens at the one after it.
  const backFrom = returned().get("done");
  const [finished, setFinished] = useState<Record<string, number>>(() => {
    const after = flow && backFrom ? flow.steps.findIndex((s) => s.id === backFrom) + 1 : 0;
    return after > 0 && flow ? { [flow.id]: after } : pairing ? Object.fromEntries(flows.map((f) => [f.id, resume(f)])) : {};
  });
  const vendorError = returned().get("error");
  // Step ids a press could not save a credential for (or a confirm still to press): they stay open even when their secret is saved.
  const [unfinished, setUnfinished] = useState<string[]>([]);
  const [saveWarning, setSaveWarning] = useState("");
  const warn = (items: { secret: string; why: string }[]) => {
    setUnfinished((u) => [...new Set([...u, ...items.flatMap((x) => flow?.steps.filter((s) => s.secret === x.secret).map((s) => s.id) ?? [])])]);
    setSaveWarning(items.map((x) => `${words(x.secret)} could not be saved: ${x.why}. Paste it again.`).join(" "));
  };
  const pass = (id: string, i: number) => {
    if (unfinished.includes(id)) setSaveWarning("");
    setUnfinished((u) => u.filter((x) => x !== id));
    setFinished((f) => ({ ...f, [way]: Math.max(f[way] ?? 0, i + 1) }));
  };
  // A paste needed only while its secret is unsaved is done once an earlier step saved it (an https Allow saved Slack's bot token).
  // A redirect step already done (what it remembered is saved: GitHub's App) is behind the owner, read from the steps as they are now.
  let n = Math.max(finished[way] ?? 0, flow ? flow.steps.findLastIndex((s) => s.kind === "redirect" && s.saved) + 1 : 0);
  const forced = flow ? flow.steps.findIndex((s) => unfinished.includes(s.id)) : -1;
  if (forced >= 0 && forced < n) n = forced;
  while (!unfinished.includes(flow?.steps[n]?.id ?? "") && flow?.steps[n]?.if_unsaved && flow.steps[n]?.saved) n++;
  // Skipping is kept (the connection's tile reads "Skipped"), so the setup is the owner's to return to; it is not a failure.
  const [skipping, setSkipping] = useState(false);
  const [skipError, setSkipError] = useState("");
  const skip = async () => {
    setSkipping(true);
    setSkipError("");
    try {
      await connectionsApi.skipSetup(module);
      onDone();
    } catch (e) {
      setSkipError(message(e));
    } finally {
      setSkipping(false);
    }
  };
  // Done steps fold to one line, so only the current one asks for anything.
  const [showDone, setShownDone] = useState(false);
  if (!flow) return <p className="setup-hint">This add-on has no setup.</p>;
  const complete = done || n >= flow.steps.length;
  return (
    <div className="setup-ways">
      {done && returned().get("change") === "1" && <Banner>Changing setup: your current choices are shown. Pasting a secret replaces the saved one (its value is never shown).</Banner>}
      {saveWarning && <Banner tone="danger">{saveWarning}</Banner>}
      {vendorError && <Banner tone="danger">{vendorError}</Banner>}
      {flows.length > 1 && <Segmented label="Way to set up" options={flows.map((f) => [f.id, f.label] as const)} value={way} onChange={setWay} />}
      {n > 1 && !complete && (
        <p className="setup-card setup-done-fold"><span>{n} steps done</span> <Button size="sm" variant="quiet" onClick={() => setShownDone((v) => !v)}>{showDone ? "Hide" : "Show"}</Button></p>
      )}
      {flow.steps.map((s, i) => (i < n && n > 1 && !complete && !showDone && !names(s, requestedStep()) ? null :
        <StepCard key={`${flow.id}:${s.id}`} module={module} flow={flow.id} step={s} connect={connect} onPressed={onPressed} onUnsaved={warn} n={i + 1} state={complete || i < n ? "done" : i === n ? "open" : "wait"} onDone={() => pass(s.id, i)} redirect={redirect} secretStep={flow.steps.find((x) => x.secret !== undefined && x.secret === s.client_file)} onFile={() => {
          const at = flow.steps.findIndex((x) => x.secret === s.client_file);
          pass(flow.steps[at]?.id ?? s.id, Math.max(at, i));
        }} />
      ))}
      {complete && !inline && (
        <footer className="setup-foot">
          <span className="setup-ok-line">Set up.</span>
          <Button variant="primary" onClick={onDone}>Done</Button>
        </footer>
      )}
      {complete && inline && <p className="setup-ok-line">Set up.</p>}
      {!complete && !inline && (
        <footer className="setup-foot">
          <span className="setup-hint">Not now? Skip it and finish later from <a href="#/agents/add?view=installed">Add › Installed</a>.</span>
          <Button disabled={skipping} onClick={() => void skip()}>Skip this step</Button>
          {skipError && <span className="setup-error" role="alert">{skipError}</span>}
        </footer>
      )}
    </div>
  );
}

/** One numbered stage of the flow: open (its turn), done (a check), or waiting on an earlier one. */
function Step({ n, title, state, children }: { n: number; title: string; state: "open" | "done" | "wait"; children: React.ReactNode }) {
  return (
    <section className={`setup-card setup-step ${state}`}>
      <h2>
        <span className="setup-num" aria-hidden>{state === "done" ? "✓" : n}</span>
        {title}
      </h2>
      {children}
    </section>
  );
}

function StepCard({ module, flow, step, connect, onPressed, onUnsaved, n, state, onDone, redirect, secretStep, onFile }: { redirect?: string; secretStep?: StepDecl; onFile: () => void; module: string; flow: string; step: StepDecl; connect?: Connectable; onPressed: () => void; onUnsaved: (unsaved: { secret: string; why: string }[]) => void; n: number; state: "open" | "done" | "wait"; onDone: () => void }) {
  const [value, setValue] = useState("");
  const [asked, setAsked] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // What a press found, when its answer says it in words (`said`: GitHub App's Test).
  const [said, setSaid] = useState("");
  // This action press's own id: the kernel runs a press once however often it is sent.
  const press = useRef<string | undefined>(undefined);
  const run = useCallback(
    async (input: Record<string, unknown> = {}) => {
      setBusy(true);
      setError("");
      try {
        // A paste step's value goes to the step itself: the kernel checks and stores it as the step's secret.
        const done = await connectionsApi.step(module, flow, step.id, input, step.kind === "action" ? (press.current ??= uuid()) : undefined);
        // A redirect step leaves for the vendor's page; the vendor sends the browser back to this flow.
        const go = step.kind === "redirect" && typeof done.result === "object" && done.result !== null && "go" in done.result && typeof done.result.go === "string" ? done.result.go : undefined;
        if (go?.startsWith("/api/")) return location.assign(go);
        if (typeof done.result === "object" && done.result !== null && "said" in done.result && typeof done.result.said === "string") setSaid(done.result.said);
        if (done.unsaved?.length) onUnsaved(done.unsaved);
        press.current = undefined;
        setValue("");
        onPressed();
        onDone();
      } catch (e) {
        // A refusal is a definite answer, so the next press is a new one; a lost, proxied, failed-server or unknown answer keeps the id, and a retry runs once.
        if (e instanceof HttpStatusError && e.status >= 400 && e.status < 500 && e.code !== "unknown" && e.code !== "in_flight" && e.code !== "http_error") press.current = undefined;
        setError(message(e));
      } finally {
        setBusy(false);
      }
    },
    [module, flow, step, onDone, onPressed, onUnsaved],
  );
  // The wait is over once this module's own sign-in reads connected after a `connections` event naming that connection
  // (a burst keeps only its last one; a problem, a pasted key or another connection's change must not end it). The parent makes
  // a new `onDone` each render: the subscription must not start over for it, or a re-render drops the event it was settling.
  const finish = useRef(onDone);
  finish.current = onDone;
  useEffect(() => {
    // A pairing step ends when its own pairing lands: a connection event (the token just saved) must not end it.
    if (step.kind !== "wait" || step.pairs || step.confirm || state !== "open") return;
    const connection = connect?.id;
    return subscribe(["connections"], (_task, info) => {
      if (connection !== undefined && info?.connection !== connection) return;
      void connectionsApi.list().then((c) => c.tiles.some((t) => (connection !== undefined ? t.name === connection : t.module === module && t.signin) && t.view.state === "connected") && finish.current(), () => {});
    });
  }, [step.kind, step.pairs, step.confirm, state, module, connect?.id]);
  // The file's two values go to their own steps: the id to this one, the secret to the step that takes it. A half that fails says
  // which was saved; adding the file again saves both.
  const saveFile = async (id: string, secret: string) => {
    if (!secretStep) return;
    // Held like a press, so the typed fields can't save over half of the pair meanwhile.
    setBusy(true);
    try {
      await connectionsApi.step(module, flow, step.id, { value: id }).catch((e) => Promise.reject(new Error(message(e))));
      await connectionsApi.step(module, flow, secretStep.id, { value: secret }).catch((e) => Promise.reject(new Error(`The client ID was saved, but the secret was not: ${message(e)}. Add the file again.`)));
      onPressed();
      onFile();
    } finally {
      setBusy(false);
    }
  };
  const typed = (
    <>
      <Field label={words(step.secret ?? step.id)} error={error}>
        {(id, d) => <Input id={id} aria-describedby={d} type="password" autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} />}
      </Field>
      <Button variant="primary" disabled={!value || busy} onClick={() => void run({ value })}>Save</Button>
    </>
  );
  return (
    <Step n={n} title={step.title ?? words(step.id)} state={state}>
      {step.text && (state === "open" || names(step, requestedStep())) && <Steps text={step.text} />}
      {state === "open" && step.kind === "paste" && secretStep && (
        <>
          <ClientFileDrop redirect={redirect} save={saveFile} />
          <details className="setup-typed">
            <summary>Type the client ID and secret instead</summary>
            <p className="muted">Paste the client ID here. The secret is the next step.</p>
            {typed}
          </details>
        </>
      )}
      {state === "open" && step.kind === "paste" && !secretStep && typed}
      {state === "open" && step.kind === "choose" && (
        <div className="setup-actions">
          {(step.values ?? []).map((v) => (
            <Button key={v} disabled={busy} onClick={() => void run({ value: v })}>{words(v)}</Button>
          ))}
        </div>
      )}
      {state === "open" && (step.kind === "action" || step.kind === "redirect") && (
        <>
          {(step.ask ?? []).map((name) => (
            <Field key={name} label={words(name)}>
              {(id, d) => <Input id={id} aria-describedby={d} autoComplete="off" value={asked[name] ?? ""} onChange={(e) => setAsked((a) => ({ ...a, [name]: e.target.value }))} />}
            </Field>
          ))}
          <Button variant="primary" disabled={busy || (step.kind === "action" && (step.ask ?? []).some((name) => !asked[name]?.trim()))} onClick={() => void run(Object.fromEntries((step.ask ?? []).map((name) => [name, asked[name]?.trim() ?? ""])))}>{words(step.id)}</Button>
        </>
      )}
      {(state === "open" || state === "done") && step.kind === "wait" && step.pairs && <OwnerPairing connection={step.pairs} check={step.check} onDone={onDone} />}
      {state === "open" && step.kind === "wait" && (step.link || step.confirm) && (
        <div className="setup-actions">
          {step.link && <a className="btn primary" href={step.link.href}>{step.link.label}</a>}
          {step.confirm && <Button variant="primary" onClick={onDone}>{step.confirm}</Button>}
        </div>
      )}
      {state === "open" && step.kind === "wait" && !step.pairs && !step.confirm && !step.link && (connect ? (
        <div className="setup-actions">
          <ConnectButton c={connect} variant="primary" />
          <p className="devsign-wait" role="status"><span className="devsign-pulse" aria-hidden /> Waiting for the sign-in.</p>
        </div>
      ) : <p className="devsign-wait" role="status"><span className="devsign-pulse" aria-hidden /> Waiting for the sign-in. <a href="#/connections">Connect it in Connections</a> if it hasn't started.</p>)}
      {state === "open" && step.kind !== "paste" && error && <Banner tone="danger">{error}</Banner>}
      {said && <p className="setup-ok-line" role="status">{said}</p>}
    </Step>
  );
}

/**
 * A wait step that pairs the owner's own account (`pairs`). Not paired yet: a code is minted as the step opens, shown with the link that
 * opens the chat (and its QR code, for a phone), and the step ends once the pairing lands. Already paired: "Paired." and "Pair again",
 * for a pairing that was lost or made on the wrong chat. The code works once and for 15 minutes; an expired one is replaced by a
 * button. A pairing that was there before a code only counts when it changed. After a minute without a pairing the kernel says so
 * (`stalled`), and the page shows what the connection saw and what the step says to check.
 */
function OwnerPairing({ connection, check, onDone }: { connection: string; check?: string[]; onDone: () => void }) {
  const [pair, setPair] = useState<{ code: string; link?: string; label?: string; ends: number; command?: string; before?: string } | null>(null);
  // `undefined` until read; then when the owner last paired, or `null` for never.
  const [pairedAt, setPairedAt] = useState<string | null | undefined>(undefined);
  const [stalled, setStalled] = useState<string[] | null>(null);
  const [expired, setExpired] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // Each mint retires the one before it: only the newest answer may show its code.
  const latest = useRef(0);
  // The parent makes a new `onDone` each render; the effects below must not start over for it.
  const finish = useRef(onDone);
  finish.current = onDone;
  const mint = useCallback(async () => {
    const mine = ++latest.current;
    setBusy(true);
    setError("");
    try {
      const before = (await connectionsApi.ownerPaired(connection)).paired_at;
      const r = await connectionsApi.ownerPairMint(connection);
      if (mine !== latest.current) return;
      setExpired(false);
      setStalled(null);
      setPair({ code: r.code, ...(r.link ? { link: r.link } : {}), ...(r.link_label ? { label: r.link_label } : {}), ...(r.command ? { command: r.command } : {}), ends: Date.parse(r.expires_at), ...(before ? { before } : {}) });
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }, [connection]);
  // As the step opens: paired already, it stays so until "Pair again"; otherwise the code is minted.
  useEffect(() => {
    let live = true;
    connectionsApi.ownerPaired(connection).then(
      (r) => {
        if (!live) return;
        setPairedAt(r.paired ? (r.paired_at ?? "") : null);
        if (r.paired) finish.current();
        else void mint();
      },
      (e) => live && setError(message(e)),
    );
    return () => void (live = false);
  }, [connection, mint]);
  useEffect(() => {
    if (!pair || expired) return;
    const look = () => {
      // A poll that was out when a newer code was minted is about the old one, so it changes nothing.
      const mine = latest.current;
      void connectionsApi.ownerPaired(connection).then(
        (r) => {
          if (mine !== latest.current) return;
          if (r.paired && r.paired_at !== pair.before) {
            latest.current++;
            setPair(null);
            setStalled(null);
            setPairedAt(r.paired_at ?? "");
            finish.current();
          } else setStalled(r.stalled ? r.stalled.observed : null);
        },
        () => {},
      );
    };
    // The code is dead at its end: stop showing it, and let one last look show a pairing made right at the end.
    const last = setTimeout(() => (setExpired(true), look()), Math.max(0, pair.ends - Date.now()));
    const t = setInterval(look, 2000);
    return () => (clearInterval(t), clearTimeout(last));
  }, [pair, expired, connection]);
  if (error) return <><Banner tone="danger">{error}</Banner><Button disabled={busy} onClick={() => void mint()}>Try again</Button></>;
  if (!pair && pairedAt !== null && pairedAt !== undefined) return <div className="setup-actions setup-paired"><p className="setup-ok-line">Paired.</p><Button disabled={busy} onClick={() => void mint()}>Pair again</Button></div>;
  if (!pair) return <p className="setup-hint" role="status">Getting your pairing code…</p>;
  if (expired) return <div className="setup-actions"><p className="setup-hint">That code expired.</p><Button variant="primary" disabled={busy} onClick={() => void mint()}>Get a new code</Button></div>;
  return (
    <div className="setup-pair">
      {pair.link ? (
        <div className="setup-pair-link">
          <QrCode text={pair.link} label="Scan to open the pairing link on your phone" />
          <div>
            <p className="setup-hint">{pair.label ? "Or scan this with your phone." : "Scan it with your phone's camera, or open the link here."}</p>
            <a className="btn primary" href={pair.link} target="_blank" rel="noreferrer">{pair.label ?? "Open the link"}</a>
          </div>
        </div>
      ) : (
        <p className="setup-hint">{pair.command ? "Send this message to the bot from your own account:" : "Send this code to the bot from your own account:"}</p>
      )}
      <div className="setup-code">{pair.link ? pair.code : (pair.command ?? pair.code)}</div>
      <p className="devsign-wait" role="status"><span className="devsign-pulse" aria-hidden /> Waiting for you to pair. The code works once, for 15 minutes.</p>
      {stalled && (stalled.length > 0 || (check?.length ?? 0) > 0) && (
        <div className="setup-stalled" role="status">
          <p className="setup-hint">Nothing has paired yet.{stalled.length > 0 && " What we see:"}</p>
          {stalled.length > 0 && <ul>{stalled.map((l) => <li key={l}>{l}</li>)}</ul>}
          {check && check.length > 0 && (
            <>
              <p className="setup-hint">What to check (we can't see these):</p>
              <ul>{check.map((l) => <li key={l}>{l}</li>)}</ul>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** Copy `text`; on a plain-http address (no clipboard API) select it so the person can copy it themselves. */
function copy(el: HTMLElement, text: string, button: HTMLButtonElement) {
  const label = button.classList.contains("setup-copy-all") ? "Copy all" : "Copy";
  const done = () => {
    button.textContent = "Copied";
    setTimeout(() => (button.textContent = label), 1500);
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


/** Scrolls to the step a link or an error named (`#/connections/setup/<module>?step=<id>`) and marks it until the next one. */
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
    // A block of values (the scopes) is copied whole, one per line.
    for (const code of root.querySelectorAll<HTMLElement>("pre > code")) {
      if (code.parentElement!.querySelector("button")) continue;
      const b = document.createElement("button");
      b.type = "button";
      b.className = "setup-copy setup-copy-all";
      b.textContent = "Copy all";
      const value = (code.textContent ?? "").trim();
      b.onclick = () => copy(code, value, b);
      code.after(b);
    }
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

