// One Connect for every connection with a sign-in: the Connections door's tiles, a module's page, a setup flow. The kernel
// starts it (`POST /api/connections/:id/connect`) and answers a vendor address (opened in a new tab; the board's own
// address brings the tab back and the `connections` event closes this dialog), a device code, or a QR link. While one is
// open the dialog asks the kernel where it stands (`/test`) until the connection says connected.
import { useEffect, useRef, useState } from "react";
import { HttpStatusError } from "./kernel";
import { connectionsApi, type ConnectionTile, type ConnectStarted, type PairStep } from "./kernel-connections";
import { subscribe } from "./events";
import { QrCode } from "./qr";
import { Banner, Button, Dialog, Field, Input, OptionCard, type ButtonVariant } from "./ui";
import "./setup-flow.css";
import { errText } from "./util";

export interface Connectable {
  /** How the connection signs in (the tile's `signin`): `groups` = what the owner may pick at Connect (`readOnly`: the organisation's app asks none), `mode: qr` = an adapter's pairing. */
  signin?: ConnectionTile["signin"];
  /** The connection's name. */
  id: string;
  label: string;
  /** The module that owns the connection: where its setup is when Connect has no app of its own to sign in with yet. */
  module?: string;
  /** Reconnect one account of it. */
  account?: string;
  /** `account` is a new one being added: the dialog closes once that account is saved, not when the connection's others read connected. */
  adding?: boolean;
  /** Optional scope groups that give what was asked for: one of them starts ticked. */
  want?: string[];
  /** Where the sign-in tab comes back to, instead of Connections. */
  returnTo?: string;
}

const abs = (path: string) => new URL(path, location.href).href;
const POLL_MS = 4_000;

/** A browser sign-in under way: the tab opened in the press's own task (a popup blocker allows that), sent to the vendor once the
 *  kernel answers, and closed if the start fails. Started by the click, so it runs exactly once per press. */
export interface Launch {
  result: Promise<ConnectStarted>;
  /** The scope groups this sign-in asked for, kept so the paste way restarts it with the same ones. */
  groups?: string[];
}
/** `after`: a save the sign-in waits for; the tab still opens in the press's own task. */
export function launchSignIn(c: Connectable, groups?: string[], paste?: boolean, after?: Promise<unknown>): Launch {
  const tab = window.open("about:blank", "_blank");
  if (tab) tab.opener = null;
  // The vendor's tab comes back to the board with `connected=<id>`: that tab says it can be closed (the dialog here closes by itself).
  const start = () => connectionsApi.connect(c.id, { returnTo: c.returnTo ?? `/#/connections?connected=${encodeURIComponent(c.id)}`, ...(c.account ? { account: c.account } : {}), ...(groups ? { groups } : {}), ...(paste ? { paste } : {}) });
  const result = (after ? after.then(start) : start()).then(
    (r) => {
      if ("url" in r && tab) tab.location.href = abs(r.url);
      else tab?.close();
      return r;
    },
    (e) => {
      tab?.close();
      throw e;
    },
  );
  return { result, ...(groups ? { groups } : {}) };
}

/** Whether Connect asks the owner what the product may do: a browser sign-in with optional scope groups, and no read-only organisation app in place. */
const picks = (c: Connectable) => (c.signin?.mode === "redirect" || c.signin?.mode === "device") && !c.signin.readOnly && (c.signin.groups?.length ?? 0) > 0;

export function ConnectButton({ c, variant, size, word, onClose }: { c: Connectable; variant?: ButtonVariant; size?: "sm"; word?: React.ReactNode; onClose?: () => void }) {
  const [open, setOpen] = useState<{ launch?: Launch; pick?: true } | null>(null);
  const close = () => (setOpen(null), onClose?.());
  return (
    <>
      <Button variant={variant} size={size} onClick={() => setOpen(c.signin?.mode === "qr" ? {} : picks(c) ? { pick: true } : { launch: launchSignIn(c) })}>
        {word ?? "Connect"}
      </Button>
      {/* The press that continues opens the sign-in tab, so a popup blocker allows it. */}
      {open?.pick && <ScopePicker c={c} onCancel={close} onContinue={(groups) => setOpen({ launch: launchSignIn(c, groups) })} />}
      {open && !open.pick && <ConnectDialog c={c} launch={open.launch} onClose={close} />}
    </>
  );
}

/** What the product may do as the owner: the optional scope groups, the kernel's recommended ones ticked. Whatever is unticked is never asked of the vendor. */
function ScopePicker({ c, onCancel, onContinue }: { c: Connectable; onCancel: () => void; onContinue: (groups: string[]) => void }) {
  const groups = c.signin?.groups ?? [];
  // Reconnecting one account starts from what that account's grant holds (nothing, when its token records no scope); otherwise
  // from the tile's own start, which is the recommended groups for a first connect and the grant's for a saved one.
  const held = c.account ? (c.signin?.granted?.[c.account] ?? []) : undefined;
  const [on, setOn] = useState(() => {
    const start = held ?? groups.filter((g) => g.on).map((g) => g.id);
    const want = c.want?.some((g) => start.includes(g)) ? undefined : c.want?.[0];
    return new Set(want ? [...start, want] : start);
  });
  const toggle = (id: string, checked: boolean) => setOn((cur) => new Set(checked ? [...cur, id] : [...cur].filter((x) => x !== id)));
  return (
    <Dialog open onClose={onCancel} title={`Connect ${c.label}`} actions={<><Button onClick={onCancel}>Cancel</Button><Button variant="primary" onClick={() => onContinue(groups.filter((g) => on.has(g.id)).map((g) => g.id))}>Continue</Button></>}>
      <div className="devsign">
        <p className="devsign-lead">Tick what agents may do as you in {c.label}. Anything left unticked is never asked of {c.label}. Unticking asks for less this time; access you already gave can stay with {c.label} until you remove it in your {c.label} account settings.</p>
        {groups.map((g) => (
          <OptionCard key={g.id} type="checkbox" name="scope-group" value={g.id} checked={on.has(g.id)} onChange={(checked) => toggle(g.id, checked)} title={g.label} sub={g.scopes.join(", ")} />
        ))}
        <p className="devsign-wait">{on.size === 0 ? "Nothing extra ticked." : `${on.size} of ${groups.length} ticked.`}</p>
      </div>
    </Dialog>
  );
}

/** Shows what the person does next for the sign-in the press started (`launch`), and closes itself once the connection is in. */
export function ConnectDialog({ c, launch, onClose }: { c: Connectable; launch?: Launch; onClose: () => void }) {
  return c.signin?.mode === "qr" || !launch ? <DeviceSignIn c={c} label={c.label} phone={c.signin?.mode === "qr" ? c.signin.phone : false} onClose={onClose} /> : <BrowserConnect c={c} launch={launch} onClose={onClose} />;
}

function BrowserConnect({ c, launch: first, onClose }: { c: Connectable; launch: Launch; onClose: () => void }) {
  const [launch, setLaunch] = useState(first);
  const [copied, setCopied] = useState(false);
  const [started, setStarted] = useState<ConnectStarted | null>(null);
  const wasDevice = useRef(false);
  const [error, setError] = useState("");
  const [code, setCode] = useState("");
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const done = useRef(false);

  const check = async (pasted?: string) => {
    try {
      const r = await connectionsApi.test(c.id, pasted, c.account ?? "default");
      if (r.state === "connected" || (r.state === "checked" && r.status === "connected")) {
        if (c.adding && !(await connectionsApi.list()).tiles.some((t) => t.name === c.id && t.accounts?.some((a) => a.id === c.account))) return;
        done.current = true;
        onClose();
      } else if (r.state === "ended") {
        // The code expired or was denied: it is no use to enter, so stop asking and say why.
        done.current = true;
        setStarted(null);
        setError(r.problem ?? "The sign-in ended before it finished.");
      } else if (r.problem) setError(r.problem);
    } catch (e) {
      setError(errText(e));
    }
  };

  // Another go at the same sign-in: on the paste way (the callback won't come back to this browser), or a new device code.
  const again = (paste?: boolean) => {
    done.current = false;
    setStarted(null);
    setError("");
    setLaunch(launchSignIn(c, launch.groups, paste));
  };
  const close = () => {
    // best effort: an unfinished device code ends by itself
    if (started && "device" in started && !done.current) void connectionsApi.pairCancel(c.id).catch(() => {});
    onClose();
  };
  const copy = (text: string) => void navigator.clipboard?.writeText(text).then(() => (setCopied(true), setTimeout(() => setCopied(false), 1500)), () => {});

  useEffect(() => {
    let live = true;
    launch.result.then(
      (r) => live && (wasDevice.current = "device" in r, setStarted(r)),
      (e) => {
        if (!live) return;
        const fail = () => setError(e instanceof HttpStatusError ? e.body.why : errText(e));
        // No sign-in app exists yet (`no_client`): the module's setup makes one, so Connect opens it instead of failing. Inside that
        // setup, or for a module with no setup, the reason stays.
        const setup = c.module ? `#/connections/setup/${c.module}` : undefined;
        if (!setup || !(e instanceof HttpStatusError) || e.code !== "no_client" || location.hash.startsWith(setup)) return fail();
        void connectionsApi.flows(c.module!).then(
          (r) => {
            if (!live) return;
            if (r.flows.length === 0) return fail();
            location.hash = setup;
            onClose();
          },
          () => live && fail(),
        );
      },
    );
    return () => void (live = false);
  }, [launch]);

  // The vendor sent the tab to a loopback page this browser can't open: the address it ended on redeems the sign-in.
  const finish = async () => {
    setBusy(true);
    setError("");
    try {
      await connectionsApi.finish(c.id, address.trim());
      await check();
    } catch (e) {
      setError(e instanceof HttpStatusError ? e.body.why : errText(e));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => subscribe(["connections"], () => void check()), []);
  // A device sign-in has no address that returns here: ask the kernel while it is open.
  const waiting = started && "device" in started;
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => !done.current && void check(), POLL_MS);
    return () => clearInterval(t);
  }, [waiting]);

  const paste = started && "url" in started && started.paste === "code";
  // The kernel says `paste: "url"` when the callback is a loopback address this browser may not reach; until it says so, the
  // paste-back field stays folded under "won't open?" on every redirect.
  const pasteUrl = started && "url" in started && started.paste === "url";
  const device = started && "device" in started ? started.device : null;
  const pasteField = (
    <>
      <Field label="Paste that page's whole address here">
        {(id) => <Input id={id} value={address} onChange={(e) => setAddress(e.target.value)} autoComplete="off" placeholder="http://localhost:…/…?code=…&state=…" />}
      </Field>
      <Button variant="primary" disabled={!address.trim() || busy} onClick={() => void finish()}>Finish connecting</Button>
    </>
  );
  return (
    <Dialog open onClose={close} title={`Connect ${c.label}`} actions={<>{!started && error && <Button variant="primary" onClick={() => again()}>{wasDevice.current ? "Get a new code" : "Try again"}</Button>}<Button onClick={close}>Close</Button></>}>
      <div className="devsign">
        {error && <Banner tone="danger">{error}</Banner>}
        {!started && !error && <p className="devsign-wait"><span className="devsign-pulse" aria-hidden /> Starting the sign-in…</p>}
        {started && "url" in started && (
          <>
            <p className="devsign-lead">
              {c.label} opened in a new tab. Sign in there{paste ? ", then paste the code it shows." : "; this page connects by itself when you are back."} <a href={abs(started.url)} target="_blank" rel="noreferrer noopener">Open it again</a>
            </p>
            {paste ? (
              <Field label="Code from the sign-in">
                {(id) => <Input id={id} value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" />}
              </Field>
            ) : (
              <>
                <p className="devsign-wait"><span className="devsign-pulse" aria-hidden /> Waiting for you to finish signing in</p>
                {!pasteUrl && (
                  <p className="devsign-lead">Not coming back? <Button size="sm" variant="quiet" onClick={() => again(true)}>Use the paste way</Button></p>
                )}
                {pasteUrl ? (
                  <div className="devsign-stuck">
                    <p className="devsign-lead">If the tab ends on a page that won't open, that's expected here: copy its address.</p>
                    {pasteField}
                  </div>
                ) : (
                  <details className="devsign-stuck">
                    <summary>The tab ended on a page that won't open?</summary>
                    {pasteField}
                  </details>
                )}
              </>
            )}
            {paste && (
              <Button variant="primary" disabled={!code.trim() || busy} onClick={() => (setBusy(true), void check(code.trim()).finally(() => setBusy(false)))}>
                Finish connecting
              </Button>
            )}
          </>
        )}
        {device && (
          <>
            <p className="devsign-lead">Open <a href={device.verifyUrl} target="_blank" rel="noreferrer noopener">{device.verifyUrl}</a> and enter this code.</p>
            <div className="devsign-code"><output>{device.code}</output><Button size="sm" variant="quiet" onClick={() => copy(device.code)}>{copied ? "Copied" : "Copy"}</Button></div>
            <p className="devsign-wait"><span className="devsign-pulse" aria-hidden /> Waiting for you to approve it</p>
          </>
        )}
      </div>
    </Dialog>
  );
}

const minutes = (ms: number) => (ms < 60_000 ? "under a minute" : `${Math.ceil(ms / 60_000)} minutes`);

/**
 * An adapter's pairing (`POST /api/connections/:id/connect` answers a `pair` step; `GET .../pair` follows it): a QR code that
 * refreshes while it waits, the two-step password the adapter asks for (`.../pair/submit`, passed on and never kept), or, for
 * the owner's number, a code typed in the vendor's app. A failed or expired link says why and offers a new code. Closing cancels.
 * A connection whose service starts on demand answers `starting` first: the code follows once it is up.
 */
export function DeviceSignIn({ c, label, phone, onClose }: { c: Connectable; label: string; phone?: boolean; onClose: () => void }) {
  const [started, setStarted] = useState(false);
  const [booting, setBooting] = useState(false);
  const [bootFailed, setBootFailed] = useState(false);
  const [link, setLink] = useState("");
  const [secret, setSecret] = useState<PairStep | null>(null);
  const [value, setValue] = useState("");
  const [wrong, setWrong] = useState("");
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const [byPhone, setByPhone] = useState(false);
  const [number, setNumber] = useState("");
  const [numberWrong, setNumberWrong] = useState("");
  const [typed, setTyped] = useState<{ code: string; until: number } | null>(null);
  const [now, setNow] = useState(Date.now());
  const [every, setEvery] = useState(2);
  const [copied, setCopied] = useState(false);
  const lastOk = useRef(Date.now());
  // Closed: an answer still on its way starts nothing.
  const gone = useRef(false);
  const say = (e: unknown) => setProblem(errText(e));

  const start = () => {
    setBusy(true);
    setProblem("");
    setSecret(null);
    setWrong("");
    setTyped(null);
    setByPhone(false);
    setBootFailed(false);
    connectionsApi.connect(c.id).then(
      (r) => {
        if (gone.current) return void connectionsApi.pairCancel(c.id).catch(() => {});
        lastOk.current = Date.now();
        if ("starting" in r) return setBooting(true);
        if (!("pair" in r)) return setProblem("This connection doesn't pair: reload the page.");
        setBooting(false);
        setLink(r.pair.kind === "qr" ? (r.pair.value ?? "") : "");
        setEvery(r.pair.interval ?? 2);
        setStarted(true);
      },
      say,
    ).finally(() => setBusy(false));
  };
  useEffect(start, [c.id]);

  useEffect(() => {
    if (!booting) return;
    // One request at a time, and nothing once startup is over: a second "ready" would reset the code already shown.
    // A request with no answer in 10 s no longer holds the next one back.
    let asked = 0;
    let over = false;
    const fail = (e: unknown) => {
      if (over || Date.now() - lastOk.current < 60_000) return;
      over = true;
      setBooting(false);
      setBootFailed(true);
      say(e);
    };
    const t = setInterval(() => {
      if (over) return;
      if (asked) {
        if (Date.now() - asked < 10_000) return;
        fail(new Error("The server didn't answer."));
      }
      asked = Date.now();
      void connectionsApi.pairState(c.id).then(
        (p) => {
          asked = 0;
          if (over || gone.current) return;
          lastOk.current = Date.now();
          if (p.state === "starting") return;
          over = true;
          if (p.state === "linked") return onClose();
          setBooting(false);
          if (p.state === "start_failed") return (setBootFailed(true), setProblem(p.why ?? "It didn't start."));
          // It answers now: the pairing step follows.
          start();
        },
        (e) => {
          asked = 0;
          fail(e);
        },
      );
    }, 2000);
    return () => {
      over = true;
      clearInterval(t);
    };
  }, [booting, c.id]);

  useEffect(() => {
    if (!started) return;
    // A blip keeps polling while it answered lately (a QR code refreshes).
    const lost = () => {
      if (Date.now() - lastOk.current < 60_000) return;
      setStarted(false);
      setTyped(null);
      setProblem("Couldn't check the sign-in. Get a new code to try again.");
    };
    const t = setInterval(() => {
      setNow(Date.now());
      void connectionsApi.pairState(c.id).then(
        (p) => {
          // An adapter that stopped answering mid-pairing reads as a start still under way: the same blip.
          if (p.state === "starting" || p.state === "start_failed") return lost();
          lastOk.current = Date.now();
          if (p.state === "linked") return onClose();
          if (p.state === "failed") {
            setStarted(false);
            setSecret(null);
            setTyped(null);
            return setProblem(`${p.why ?? "The sign-in stopped."} Get a new code to try again.`);
          }
          const step = p.step;
          if (step?.kind === "qr" && step.value) setLink(step.value);
          if (step?.kind === "password_needed") {
            setSecret(step);
            if (p.why) setWrong(p.why);
          } else setSecret(null);
        },
        lost,
      );
    }, Math.max(2, every) * 1000);
    return () => clearInterval(t);
  }, [started, c.id, every]);

  const close = () => {
    gone.current = true;
    // best effort: an unfinished pairing ends by itself
    if (started || booting) void connectionsApi.pairCancel(c.id).catch(() => {});
    onClose();
  };
  const submit = () => {
    if (!value || busy) return;
    setBusy(true);
    setWrong("");
    connectionsApi.pairSubmit(c.id, value).then(() => undefined, (e) => setWrong(errText(e))).finally(() => (setValue(""), setBusy(false)));
  };
  const clean = number.replace(/[\s-]/g, "");
  const validNumber = /^\+[1-9][0-9]{6,14}$/.test(clean);
  const copy = () => typed && void navigator.clipboard?.writeText(typed.code).then(() => (setCopied(true), setTimeout(() => setCopied(false), 1500)), () => {});
  const getTyped = () => {
    if (!validNumber || busy) return;
    setBusy(true);
    setNumberWrong("");
    connectionsApi.pair(c.id, { phone: clean }).then(
      (r) => setTyped({ code: r.pair.value ?? "", until: r.pair.expiresAt ?? Date.now() + 160_000 }),
      (e) => setNumberWrong(errText(e)),
    ).finally(() => setBusy(false));
  };

  return (
    <Dialog
      open
      onClose={close}
      title={`Connect ${label}`}
      actions={
        <>
          <Button onClick={close}>Cancel</Button>
          {secret ? (
            <Button variant="primary" disabled={busy || !value} onClick={submit}>{busy ? "Checking…" : "Submit"}</Button>
          ) : !started && !booting ? (
            <Button variant="primary" disabled={busy} onClick={start}>{bootFailed ? "Try again" : busy ? "Getting a code…" : "Get a new code"}</Button>
          ) : null}
        </>
      }
    >
      {problem && <Banner tone="danger">{problem}</Banner>}
      {booting && (
        <div className="devsign" role="status">
          <p className="devsign-lead">Starting up. This takes a few seconds the first time.</p>
          <p className="devsign-wait"><span className="devsign-pulse" aria-hidden /> The code appears here by itself</p>
        </div>
      )}
      {started && secret && (
        <form className="devsign" onSubmit={(e) => (e.preventDefault(), submit())}>
          <label className="ui-field">
            <span className="ui-field-label">{secret.label ?? "Password"}</span>
            <input className="ui-input" type="password" autoComplete="off" spellCheck={false} autoFocus value={value} aria-invalid={Boolean(wrong)} onChange={(e) => setValue(e.target.value)} />
            {wrong ? <span className="ui-field-error">{wrong}</span> : secret.hint && <span className="ui-field-help">Hint: {secret.hint}</span>}
          </label>
        </form>
      )}
      {started && !secret && byPhone && (
        <form className="devsign" onSubmit={(e) => (e.preventDefault(), getTyped())}>
          <p className="devsign-lead">Enter your phone number, then type the code it shows in {label} on your phone: linked devices, link with phone number.</p>
          <label className="ui-field">
            <span className="ui-field-label">Phone number</span>
            <input className="ui-input" type="tel" inputMode="tel" autoComplete="tel" placeholder="+14155550123" autoFocus value={number} aria-invalid={Boolean(numberWrong)} onChange={(e) => setNumber(e.target.value)} />
            {numberWrong ? <span className="ui-field-error">{numberWrong}</span> : <span className="ui-field-help">International format, starting with +.</span>}
          </label>
          {typed && (
            <>
              <div className="devsign-code"><output aria-label="Your code">{typed.code}</output><Button size="sm" variant="quiet" onClick={copy}>{copied ? "Copied" : "Copy"}</Button></div>
              <p className="devsign-wait">
                <span className="devsign-pulse" aria-hidden />
                {typed.until > now ? `Waiting for ${label}. The code works for ${minutes(typed.until - now)}.` : "The code expired. Get a new one."}
              </p>
            </>
          )}
          <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
            <Button variant={typed ? "default" : "primary"} disabled={busy || !validNumber} onClick={getTyped}>{busy ? "Getting a code…" : typed ? "New code" : "Get a code"}</Button>
            <Button size="sm" variant="quiet" onClick={() => (typed ? start() : setByPhone(false))}>Scan a QR code instead</Button>
          </div>
        </form>
      )}
      {started && !secret && !byPhone && link && (
        <div className="devsign">
          <p className="devsign-lead">Open {label} on your phone and scan this code from its linked devices settings.</p>
          <QrCode text={link} label={`Scan to sign in to ${label}`} className="devsign-qr" />
          <p className="devsign-wait"><span className="devsign-pulse" aria-hidden /> Waiting for {label}. The code refreshes by itself.</p>
          {phone && <Button size="sm" variant="quiet" onClick={() => setByPhone(true)}>Link with phone number instead</Button>}
        </div>
      )}
    </Dialog>
  );
}
