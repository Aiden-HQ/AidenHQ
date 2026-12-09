// One Connect for every module sign-in (board.signins), wherever a connection is listed: Settings > Connections, a module's
// page, the sign-in banners, a setup flow. The vendor's sign-in opens in a new tab. Where the vendor takes the board's own
// https address (the server decides: signin-route.ts, `via: callback`) that tab returns to the board, which finishes the
// sign-in and says Connected; this dialog follows by itself. Only where the vendor can't (`via: loopback`) the tab ends on
// an address that doesn't load, and the dialog asks for it and finishes the sign-in with it; "Use the paste way" starts that
// fresh from a callback that didn't work. Before that, in the same dialog and only when needed: the sign-in's per-install
// values (its `secrets`: saved to the vault, then the proxy restarts with them) and the choice of scopes the vendor offers.
// An address field starts on the saved address, else a guess from the signed-in email; it stays in the dialog after the first
// connect, so a refused sign-in (its message above it) or a site the account can't reach is corrected right there.
import { useEffect, useMemo, useRef, useState } from "react";
import qrcode from "qrcode-generator";
import { HttpStatusError, SignInRequired, api, type DeviceCode, type DeviceProgress, type Redo, type SignInView } from "./api";
import { connectionStatus, displayName, type SignIn } from "./connections";
import { useEvents } from "./events";
import { changes, groupScopes } from "./scopes";
import { Banner, Button, Dialog, type ButtonVariant } from "./ui";
import "./setup-flow.css";

export interface Connectable {
  id: string;
  label: string;
  signIn: Pick<SignIn, "state" | "offer" | "firstPick" | "fields" | "mode"> | null;
  /** Extra query parameters on its connect path (an account to reconnect, an app to sign a new one in with). */
  params?: Record<string, string>;
  /** Its connect path where it isn't /<id>/connect (a connection added from the form: /connections/<name>/connect). */
  connect?: string;
}

/** The connect path's own query: the Connectable's extra parameters first, then the picker's. */
const connectPath = (base: string, c: Connectable, more?: URLSearchParams) => {
  const q = new URLSearchParams(c.params);
  more?.forEach((v, k) => q.append(k, v));
  return q.size ? `${base}?${q}` : base;
};

export type Can = { signIn: boolean };

/**
 * Each module's sign-in the board can act on (as Settings > Connections has it), refetched when a sign-in lands: what is
 * waiting for a Connect, and a connected sign-in's Reconnect/Change access (carrying `connected: true`). A view that lists
 * only what is waiting (GettingStarted) skips the connected ones.
 */
export function useConnectNeeded(can: Can): Map<string, { c: Connectable; word: string; connected?: true }> {
  const [needed, setNeeded] = useState<Map<string, { c: Connectable; word: string; connected?: true }>>(new Map());
  const load = () =>
    api.connections().then(
      (d) =>
        setNeeded(
          new Map(
            d.connections.flatMap((r) => {
              const v = connectionStatus(r, can);
              if (!r.signIn || !v.action) return [];
              const c = { id: r.signIn.id ?? r.name, label: displayName(r.name), signIn: r.signIn };
              return [[r.module, { c, word: v.action.label, ...(v.status === "connected" ? { connected: true } : {}) }] as const];
            }),
          ),
        ),
      () => {},
    );
  useEvents(["connections"], load);
  useEffect(() => void load(), [can.signIn]);
  return needed;
}

/** "Connect", "Reconnect" or (connected, with scopes on offer) "Change access". */
export const connectWord = (s: Connectable["signIn"]) => (s?.state === "ok" || s?.state === "none" ? (s.offer ? "Change access" : "Reconnect") : s?.state === "expired" || s?.state === "unknown" ? "Reconnect" : "Connect");

/** A new tab for the vendor's sign-in, opened in the click itself (so no popup blocker stops it), cut off from this one. */
function newTab(): Window | null {
  const w = window.open("", "_blank");
  if (w) w.opener = null;
  return w;
}
const abs = (path: string) => new URL(path, location.href).href;
/** How a Connect with nothing to ask started its sign-in: in a new tab, or (the browser refused one) a link in the dialog. */
type Started = "tab" | "link";

export function ConnectButton({ c, variant, size, word, open: startOpen, error, onClose }: { c: Connectable; variant?: ButtonVariant; size?: "sm"; word?: string; open?: boolean; error?: string | null; onClose?: () => void }) {
  const [open, setOpen] = useState(Boolean(startOpen));
  const [started, setStarted] = useState<Started | undefined>();
  // Nothing to ask: straight to the vendor (a first connect takes the read-only scopes, unless `firstPick` opens the picker to
  // untick a write group), and the dialog waits for the address the sign-in ends on.
  const direct = !c.signIn?.fields?.length && (!c.signIn?.offer || (c.signIn.state === "missing" && !c.signIn.firstPick)) && !error && c.signIn?.mode !== "device" && c.signIn?.mode !== "qr";
  const close = () => (setOpen(false), setStarted(undefined), onClose?.());
  const press = () => {
    if (direct) {
      const w = newTab();
      if (w) w.location.href = abs(connectPath(c.connect ?? `/${c.id}/connect`, c));
      setStarted(w ? "tab" : "link");
    }
    setOpen(true);
  };
  return (
    <>
      <Button variant={variant} size={size} onClick={press}>
        {word ?? connectWord(c.signIn)}
      </Button>
      {open && <ConnectDialog c={c} error={error ?? null} started={started} onClose={close} />}
    </>
  );
}

/** A value against its declared pattern (the kernel checks again on save); a pattern the browser can't read passes. */
function fits(pattern: string, value: string): boolean {
  try {
    return new RegExp(pattern).test(value);
  } catch {
    return true;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The picker's start: what the grant holds, else (a first connect, or a new workspace's own app) the recommended set, else (a
 * saved sign-in whose token records no scope) the read-only scopes, so Continue stays usable without asking a write.
 */
const seedPicks = (offer: NonNullable<SignInView["scopes"]>, first: boolean) => {
  const held = offer.granted ?? (first ? offer.recommended : groupScopes(offer.supported).flatMap((g) => g.items).filter((i) => i.access === "read" || i.access === "search" || (!i.access && offer.recommended.includes(i.scope))).map((i) => i.scope));
  return new Set(held.filter((s) => offer.supported.includes(s)));
};

export function ConnectDialog({ c, error, started, onClose }: { c: Connectable; error: string | null; started?: Started; onClose: () => void }) {
  const [view, setView] = useState<SignInView | null>(null);
  // "paste": the sign-in is open; waiting for the address it ended on. `link`: where it is, when the browser refused a tab.
  // "wait": the sign-in is open in its tab and returns to the board by itself. "paste": it ends on an address that doesn't load; waiting for it.
  const [phase, setPhase] = useState<"ask" | "wait" | "paste">(started ? "wait" : "ask");
  // A device sign-in starts its code only once the address dialog is done: a saved address stays editable before Connect.
  const [device, setDevice] = useState(false);
  const [link, setLink] = useState<string | null>(started === "link" ? abs(connectPath(c.connect ?? `/${c.id}/connect`, c)) : null);
  const [pasted, setPasted] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const [on, setOn] = useState<Set<string> | null>(null);
  const [busy, setBusy] = useState("");
  const [problem, setProblem] = useState(error ? error.replace(/^Couldn't connect [^:]+: /, "") : "");
  const [touched, setTouched] = useState(false);
  useEffect(() => {
    api.signIn(c.id, c.params).then(
      (v) => {
        landed.current = v.landed;
        if (started) setPhase(v.via === "loopback" ? "paste" : v.via === "callback" ? "wait" : "ask");
        // A suggestion is a placeholder, never a value: an untouched guess is not saved (the owner types the address).
        setValues(Object.fromEntries(v.fields.map((f) => [f.secret, f.value ?? ""])));
        setView(v);
        // The picker starts from what the grant holds, else the recommended set. A saved Reconnect whose token records no scope
        // holds nothing known, so it starts on the read-only scopes only (never the newly recommended writes) so Continue is
        // usable; a first connect or a new workspace's own app has no grant either, and starts from the recommended set.
        const first = v.state === "missing" || Boolean(c.params?.client_id);
        setOn(v.scopes ? seedPicks(v.scopes, first) : null);
      },
      (e) => setProblem(e instanceof SignInRequired ? "Your session ended. Sign in again, then press Connect." : `Couldn't load this connection: ${(e as Error).message}`),
    );
  }, [c.id]);
  // A sign-in that lands (the callback, or a tunnel that brings the loopback address to the board) closes the dialog: the board
  // says so by `landed` changing, on a first sign-in and on a Reconnect alike. Polled as well as pushed, so a missed event can't strand it.
  const landed = useRef<string | null | undefined>(undefined);
  const check = () => void api.signIn(c.id, c.params).then((v) => landed.current !== undefined && v.landed !== landed.current && onClose(), () => {});
  useEvents(["connections"], () => phase !== "ask" && check());
  useEffect(() => {
    if (phase === "ask") return;
    const t = setInterval(check, 3000);
    return () => clearInterval(t);
  }, [phase]);
  // Set up already: its address fields, on the saved address, to change a wrong one (unchanged, Connect goes straight on). One
  // whose saved address couldn't be read stays hidden, so an empty field or a guess never replaces it.
  const fields = view?.asks ? view.fields : (view?.fields.filter((f) => f.address && f.value) ?? []);
  /** The owner's pick of scopes, for the Connect path. */
  const picked = () => {
    const q = new URLSearchParams();
    if (on) {
      q.set("picked", "1");
      for (const s of view!.scopes!.supported) if (on.has(s)) q.append("scope", s);
    }
    return q;
  };
  /** The callback didn't work: a fresh sign-in on the loopback way, with the same target and scopes. */
  const pasteWay = () => {
    const w = newTab();
    const q = picked();
    q.set("via", "paste");
    const path = connectPath(view!.connect, c, q);
    if (w) w.location.href = abs(path);
    setLink(w ? null : abs(path));
    setProblem("");
    setPhase("paste");
    void api.signIn(c.id, { ...c.params, via: "paste" }).then(setView, () => {});
  };
  const finish = async () => {
    if (!pasted.trim()) return;
    setProblem("");
    setBusy("Finishing…");
    try {
      await api.signInFinish(c.id, pasted.trim(), c.params);
      onClose();
    } catch (e) {
      setProblem(e instanceof SignInRequired ? "Your session ended. Sign in again, then press Connect." : (e as Error).message.replace(/^Couldn't connect [^:]+: (.)/, (_m, c: string) => c.toUpperCase()));
      setBusy("");
    }
  };
  const bad = fields.filter((f) => !fits(f.pattern, (values[f.secret] ?? "").trim()));

  const connect = async () => {
    setTouched(true);
    // A device grant asks its fixed scopes (Primer's read, write and share), so its Connect never waits on a picker's selection.
    if (!view || busy || view.preflight || bad.length || (view.mode !== "device" && on && !on.size && view.state !== "missing")) return;
    // A device or QR sign-in continues in this dialog once its fields are saved: no tab.
    const inDialog = view.mode === "device" || view.mode === "qr";
    const w = inDialog ? null : newTab();
    let now = view;
    setProblem("");
    try {
      // Only what changed is saved: an unchanged address goes straight on to the vendor.
      const changed = fields.filter((f) => values[f.secret]!.trim() !== (f.value ?? ""));
      const moved = changed.find((f) => f.address);
      if (changed.length) {
        setBusy("Saving…");
        const saved: Record<string, string> = {};
        for (const f of changed) saved[f.secret] = (await api.signInSecret(c.id, f.secret, values[f.secret]!.trim())).saved;
        // Its services restart to read it. The sign-in starts once they restarted after the save (before that, an old one may
        // already serve the new value, and the restart would wipe a sign-in it began) and it reports itself set up.
        setBusy(`Starting ${view.label}…`);
        let ready = false;
        for (let i = 0; i < 60 && !ready; i++) {
          await sleep(2000);
          ready = await api.signIn(c.id, c.params).then((v) => (!v.asks || Boolean(v.detail)) && changed.every((f) => (v.restarted[f.secret] ?? "") > saved[f.secret]!), () => false);
        }
        if (!ready) throw new Error(`Saved. ${view.label} is still restarting: press Connect again in a minute.`);
        const fresh = await api.signIn(c.id, c.params);
        // A pasted token that Primer accepts is the whole sign-in; one it refused says why, and stays to be pasted again.
        if (fresh.asks) throw new Error(fresh.detail ?? "That value didn't work.");
        // An address edit isn't a completed sign-in: a token bound to the old one can still read ok, so continue to the vendor
        // (Jira's token is for the shared Atlassian endpoint, not the site, and reads ok after a new site is saved).
        if (fresh.state === "ok" && !moved) return (w?.close(), onClose());
        if (inDialog) {
          setView(fresh);
          if (view.mode === "device") setDevice(true);
          setBusy("");
          return;
        }
        now = fresh;
        // Its scopes are on offer only once it knows its address: the picker comes now, and Connect again. A never-connected
        // sign-in opens it too when `firstPick` (its recommended set includes a write the owner can untick), rather than a tab.
        if (fresh.scopes && !on && (fresh.state !== "missing" || fresh.firstPick)) {
          w?.close();
          setView(fresh);
          setOn(seedPicks(fresh.scopes, fresh.state === "missing" || Boolean(c.params?.client_id)));
          setBusy("");
          return;
        }
      }
      // A device sign-in has no vendor address to open: its code starts here once the saved address is confirmed.
      if (view.mode === "device") return (setDevice(true), setBusy(""));
      const path = connectPath(view.connect, c, on ? picked() : undefined);
      if (w) w.location.href = abs(path);
      setLink(w ? null : abs(path));
      setView(now);
      setPhase(now.via === "loopback" ? "paste" : "wait");
      setBusy("");
    } catch (e) {
      w?.close();
      const msg = e instanceof SignInRequired ? "Your session ended. Sign in again, then press Connect." : (e as Error).message;
      setProblem(/only the owner/.test(msg) ? "Only the owner can set this up. Ask them to press Connect." : msg);
      setBusy("");
    }
  };

  const label = view?.label ?? c.label;
  // A device sign-in: a code to type on the vendor's page, followed here until it lands (nothing opens, nothing to paste).
  // Its address editor keeps the first step while it has one, saved or not, so a wrong hosted Primer can be corrected; Connect
  // saves it and then starts the code. A QR sign-in keeps its own credential step before the code (Telegram's app id and hash).
  const deviceSignIn = view?.mode === "device" && (device || !fields.length);
  const qrSignIn = view?.mode === "qr" && !(view.asks && fields.length);
  if (deviceSignIn || qrSignIn) return <DeviceSignIn c={c} label={label} phone={view.phone} onClose={onClose} />;
  return (
    <Dialog
      open
      onClose={onClose}
      title={connectWord(c.signIn) === "Change access" ? `${label} access` : `${connectWord(c.signIn)} ${label}`}
      wide={Boolean(view?.scopes)}
      actions={
        phase === "wait" ? (
          <Button onClick={onClose}>Close</Button>
        ) : phase === "paste" ? (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" disabled={!view || Boolean(busy) || !pasted.trim()} onClick={() => void finish()}>
              {busy || "Finish"}
            </Button>
          </>
        ) : (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" disabled={!view || Boolean(busy) || Boolean(view.preflight) || (on !== null && !on.size)} onClick={() => void connect()}>
              {busy || (error && !fields.length ? "Try again" : "Connect")}
            </Button>
          </>
        )
      }
    >
      {problem && <Banner tone="danger">{problem}</Banner>}
      {view?.preflight && <Banner tone="warn">{view.preflight}</Banner>}
      {phase === "wait" && view?.via === "callback" && (
        <>
          <ol className="connect-steps">
            <li>
              Sign in to {label} in {link ? <a href={link} target="_blank" rel="noopener noreferrer">its sign-in page</a> : "the tab that opened"} and allow access.
            </li>
            <li>The tab returns to the board, and this page turns Connected by itself. You can close that tab.</li>
          </ol>
          {view.canPaste && (
            <p className="connect-alt">
              Not coming back? <Button size="sm" variant="quiet" onClick={pasteWay}>Use the paste way</Button>
            </p>
          )}
        </>
      )}
      {phase === "paste" && view?.redirect && (
        <>
          <ol className="connect-steps">
            <li>
              Sign in to {label} in {link ? <a href={link} target="_blank" rel="noopener noreferrer">its sign-in page</a> : "the tab that opened"} and allow access.
            </li>
            <li>After you approve, your browser shows a page that can't load. Copy its full address and paste it here.</li>
          </ol>
          <label className="ui-field">
            <span className="ui-field-label">Address of that page</span>
            <input
              className="ui-input"
              type="url"
              inputMode="url"
              spellCheck={false}
              autoComplete="off"
              autoFocus
              placeholder={`${view.redirect}?code=…`}
              value={pasted}
              onChange={(e) => setPasted(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && void finish()}
            />
            <span className="ui-field-help">It starts with {view.redirect} and holds a one-time code for this sign-in.</span>
          </label>
        </>
      )}
      {phase === "ask" && fields.map((f) => {
        // An empty field the owner hasn't typed in is not an error: its note asks for the address, and Connect refuses to go on.
        const wrong = touched && bad.includes(f) && Boolean(values[f.secret]?.trim());
        // The guess shows as the placeholder, and its note says it is unverified, until the owner types an address.
        const guessed = Boolean(f.suggested) && !values[f.secret]?.trim() && f.value == null;
        return (
          <label key={f.secret} className="ui-field">
            <span className="ui-field-label">{f.label}</span>
            <input
              className="ui-input"
              type={f.pattern.startsWith("^https") ? "url" : "text"}
              spellCheck={false}
              autoComplete="off"
              autoFocus
              placeholder={f.suggested}
              value={values[f.secret] ?? ""}
              aria-invalid={wrong}
              onChange={(e) => setValues({ ...values, [f.secret]: e.target.value })}
              onKeyDown={(e) => e.key === "Enter" && void connect()}
            />
            <span className={wrong ? "ui-field-error" : "ui-field-help"}>{wrong ? `That doesn't look right. ${f.help ?? ""}` : guessed ? "Guessed from your email, not verified as your company's. Type the address your organisation uses, then Connect." : f.help}</span>
          </label>
        );
      })}
      {phase === "ask" && view?.scopes && on && (view.state !== "missing" || view.firstPick) && view.mode !== "device" && <Picker offer={view.scopes} on={on} setOn={setOn} />}
      {phase === "ask" && view && !fields.length && !view.scopes && !problem && <p>{label} opens in a new tab. Sign in there and allow access.</p>}
    </Dialog>
  );
}

/** What agents may do as the owner in the vendor: its scopes grouped by product, what is granted now (else the recommended ones) on. */
function Picker({ offer, on, setOn }: { offer: NonNullable<SignInView["scopes"]>; on: Set<string>; setOn: (s: Set<string>) => void }) {
  const groups = useMemo(() => groupScopes(offer.supported), [offer.supported]);
  const [raw, setRaw] = useState(false);
  const toggle = (scope: string) => {
    const next = new Set(on);
    if (!next.delete(scope)) next.add(scope);
    setOn(next);
  };
  const writes = groups.flatMap((g) => g.items).filter((i) => on.has(i.scope) && changes(i.access)).length;
  return (
    <section className="setup-card connect-card">
      <header className="connect-head">
        <h2>Access</h2>
        <div className="connect-tools">
          <Button size="sm" variant="quiet" onClick={() => setOn(new Set(offer.recommended))}>Recommended</Button>
          <Button size="sm" variant="quiet" onClick={() => setOn(new Set(groups.flatMap((g) => g.items).filter((i) => i.access === "read" || i.access === "search" || (!i.access && offer.recommended.includes(i.scope))).map((i) => i.scope)))}>
            All read access
          </Button>
          <Button size="sm" variant="quiet" aria-pressed={raw} onClick={() => setRaw(!raw)}>{raw ? "Hide scope names" : "Show scope names"}</Button>
        </div>
      </header>
      <div className="connect-rows">
        {groups.map((g) => (
          <div key={g.key} className="connect-row">
            <div className="connect-name">
              <b>{g.name}</b>
              <span>{g.items.filter((i) => on.has(i.scope)).length ? describe(g.items.filter((i) => on.has(i.scope)).map((i) => i.label)) : "No access"}</span>
            </div>
            <div className="ui-checks" role="group" aria-label={g.name}>
              {g.items.map((i) => (
                <label key={i.scope} title={i.scope} className={`ui-check${on.has(i.scope) ? " on" : ""}${changes(i.access) ? " connect-change" : ""}`}>
                  <input type="checkbox" checked={on.has(i.scope)} onChange={() => toggle(i.scope)} />
                  {raw ? <code>{i.scope}</code> : i.label}
                </label>
              ))}
            </div>
          </div>
        ))}
      </div>
      <p className="connect-sum">
        {on.size} of {offer.supported.length} on{writes ? `, ${writes} that can change things. Anything agents write is still reviewed before it runs.` : ", read only."}
      </p>
    </section>
  );
}

/** "Read, Search and Write". */
const describe = (labels: string[]) => (labels.length < 2 ? labels.join("") : `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`);

const host = (u: string) => (URL.canParse(u) ? new URL(u).host : u);
const minutes = (ms: number) => (ms < 60_000 ? "under a minute" : `${Math.ceil(ms / 60_000)} minutes`);

/**
 * A device sign-in (board.signins `mode: device`, GitHub's model): the board asks for a code, the person types it on the vendor's
 * page, and the board follows it until the token lands. `mode: qr` shows a link as a QR code to scan in the vendor's app instead
 * (it refreshes while pending) and may stop on a secret step: one password the proxy asks for, passed on and never kept. The
 * code belongs to this session; closing cancels it.
 */
export function DeviceSignIn({ c, label, phone, onClose }: { c: Connectable; label: string; phone?: boolean; onClose: () => void }) {
  const [code, setCode] = useState<(DeviceCode & { until: number }) | null>(null);
  const [link, setLink] = useState("");
  const [secret, setSecret] = useState<NonNullable<DeviceProgress["secret"]> | null>(null);
  const [value, setValue] = useState("");
  const [wrong, setWrong] = useState("");
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(Date.now());
  // `phone`: the person may link by a code typed in the vendor's app for their number instead of scanning.
  const [byPhone, setByPhone] = useState(false);
  const [number, setNumber] = useState("");
  const [numberWrong, setNumberWrong] = useState("");
  const [typed, setTyped] = useState<{ code: string; until: number } | null>(null);
  const lastOk = useRef(Date.now());
  const say = (e: unknown) => setProblem(e instanceof SignInRequired ? "Your session ended. Sign in again, then press Connect." : (e as Error).message);
  const start = () => {
    setBusy(true);
    setProblem("");
    setSecret(null);
    setWrong("");
    setTyped(null);
    setByPhone(false);
    api.deviceStart(c.id).then((r) => {
      lastOk.current = Date.now();
      setLink("qr" in r ? r.qr : "");
      setCode({ ...r, until: Date.now() + r.expires_in * 1000 });
    }, say).finally(() => setBusy(false));
  };
  useEffect(start, [c.id]);
  // Follow it: the board asks the connection, which polls the vendor itself.
  useEffect(() => {
    if (!code) return;
    const isQr = "qr" in code;
    const t = setInterval(() => {
      setNow(Date.now());
      void api.deviceProgress(c.id).then((p) => {
        lastOk.current = Date.now();
        if (p.state === "ok") return onClose();
        if (p.state === "pending") return p.qr ? setLink(p.qr) : undefined;
        if (p.state === "secret") return p.secret ? setSecret(p.secret) : undefined;
        setCode(null);
        setSecret(null);
        setTyped(null);
        setProblem(p.state === "expired" ? (isQr ? "The sign-in expired. Get a new code." : "The code expired before it was entered. Get a new code.") : `${p.detail ?? "The sign-in stopped."} Get a new code to try again.`);
      }, (e) => {
        // A blip keeps polling while the code is good (a QR refreshes, so: while it answered lately); an ended session or an expired code stops.
        const ended = e instanceof SignInRequired;
        if (!ended && (isQr ? Date.now() - lastOk.current < 60_000 : Date.now() < code.until)) return;
        setCode(null);
        setTyped(null);
        setProblem(ended ? "Your session ended. Sign in again, then press Connect." : "Couldn't check the sign-in before the code expired. Get a new code to try again.");
      });
    }, Math.max(2, code.interval) * 1000);
    return () => clearInterval(t);
  }, [code, c.id]);
  const close = () => {
    // ignore: cancelling the device code is best effort; it expires
    if (code) void api.deviceCancel(c.id).catch(() => {});
    onClose();
  };
  const submit = () => {
    if (!value || busy) return;
    setBusy(true);
    setWrong("");
    api.deviceSecret(c.id, value).then(() => undefined, (e) => (e instanceof SignInRequired ? say(e) : setWrong((e as Error).message))).finally(() => (setValue(""), setBusy(false)));
  };
  const validNumber = /^\+[1-9][0-9]{6,14}$/.test(number.replace(/[\s-]/g, ""));
  const getTyped = () => {
    if (!validNumber || busy) return;
    setBusy(true);
    setNumberWrong("");
    api.devicePhone(c.id, number.replace(/[\s-]/g, "")).then((r) => setTyped({ code: r.code, until: Date.now() + r.expires_in * 1000 }), (e) => (e instanceof SignInRequired ? say(e) : setNumberWrong((e as Error).message))).finally(() => setBusy(false));
  };
  const qr = code && "qr" in code;
  const copy = () => void navigator.clipboard?.writeText(typed ? typed.code : (code as { user_code: string }).user_code).then(() => (setCopied(true), setTimeout(() => setCopied(false), 1500)), () => {});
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
          ) : code && !qr ? (
            <a className="btn primary" href={(code as { verification_uri_complete?: string; verification_uri: string }).verification_uri_complete ?? (code as { verification_uri: string }).verification_uri} target="_blank" rel="noopener noreferrer">
              Open {host((code as { verification_uri: string }).verification_uri)}
            </a>
          ) : !code ? (
            <Button variant="primary" disabled={busy} onClick={start}>{busy ? "Getting a code…" : "Get a new code"}</Button>
          ) : null}
        </>
      }
    >
      {problem && <Banner tone="danger">{problem}</Banner>}
      {code && secret && (
        <form className="devsign" onSubmit={(e) => (e.preventDefault(), submit())}>
          <label className="ui-field">
            <span className="ui-field-label">{secret.label}</span>
            <input className="ui-input" type="password" autoComplete="off" spellCheck={false} autoFocus value={value} aria-invalid={Boolean(wrong)} onChange={(e) => setValue(e.target.value)} />
            {wrong ? <span className="ui-field-error">{wrong}</span> : secret.hint && <span className="ui-field-help">Hint: {secret.hint}</span>}
          </label>
        </form>
      )}
      {code && !secret && qr && byPhone && (
        <form className="devsign" onSubmit={(e) => (e.preventDefault(), getTyped())}>
          <p className="devsign-lead">Enter your phone number, then type the code it shows in {label} on your phone: linked devices, link with phone number.</p>
          <label className="ui-field">
            <span className="ui-field-label">Phone number</span>
            <input className="ui-input" type="tel" inputMode="tel" autoComplete="tel" placeholder="+14155550123" autoFocus value={number} aria-invalid={Boolean(numberWrong)} onChange={(e) => setNumber(e.target.value)} />
            {numberWrong ? <span className="ui-field-error">{numberWrong}</span> : <span className="ui-field-help">International format, starting with +.</span>}
          </label>
          {typed && (
            <>
              <div className="devsign-code">
                <output aria-label="Your code">{typed.code}</output>
                <Button size="sm" variant="quiet" onClick={copy}>{copied ? "Copied" : "Copy"}</Button>
              </div>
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
      {code && !secret && qr && link && !byPhone && (
        <div className="devsign">
          <p className="devsign-lead">Open {label} on your phone and scan this code from its linked devices settings.</p>
          <QrCode text={link} label={`Scan to sign in to ${label}`} className="devsign-qr" />
          <p className="devsign-wait">
            <span className="devsign-pulse" aria-hidden />
            Waiting for {label}. The code refreshes by itself.
          </p>
          {phone && <Button size="sm" variant="quiet" onClick={() => setByPhone(true)}>Link with phone number instead</Button>}
        </div>
      )}
      {code && !qr && (
        <div className="devsign">
          <p className="devsign-lead">Enter this code on {host((code as { verification_uri: string }).verification_uri)} and allow access.</p>
          <div className="devsign-code">
            <output aria-label="Your code">{(code as { user_code: string }).user_code}</output>
            <Button size="sm" variant="quiet" onClick={copy}>{copied ? "Copied" : "Copy"}</Button>
          </div>
          <p className="devsign-wait">
            <span className="devsign-pulse" aria-hidden />
            Waiting for {label}. The code works for {minutes(code.until - now)}.
          </p>
        </div>
      )}
      {!code && !problem && <p className="devsign-lead">Getting a code from {label}…</p>}
    </Dialog>
  );
}

/**
 * Whether this browser is at the sign-in loopback (`localhost:3121`, the board's `loopbackPort` check): the board answers the
 * callback itself, so the tab comes back and connects by itself. The board's configured url can be its https name while the
 * person opened it through the tunnel, so this reads the address they actually opened.
 */
export function loopbackBrowser(): boolean {
  return /^(?:localhost|127\.0\.0\.1):3121$/i.test(location.host);
}

/** Whether a Google sign-in returns to the board by itself: a Web client on the board's https address, or this browser at its loopback. */
const googleReturnsHere = (web?: boolean) => Boolean(web) || loopbackBrowser();

/** The Google Connect dialog's start path: the loopback way when the owner asks for it (a pasted Desktop client elsewhere), else the default. */
const googlePath = (account?: string | null, paste = false) => `/google/connect?go=1${account ? `&account=${encodeURIComponent(account)}` : ""}${paste ? "&via=paste" : ""}`;

/**
 * Google Connect. A Web client (the owner's own) returns to the board's https callback and connects by itself; a Desktop client
 * (the organisation's, or a pasted one) ends on a loopback address that doesn't load, and the person pastes the address it ended
 * on. "Use the paste way" starts the loopback way for an existing instance whose pasted client is a Desktop app. `web`: whether
 * the client on file is a Web one (the board sends it with the connection list).
 */
export function GoogleConnect({ account, error, redo: redoFrom, started, web, accountVia, onClose }: { account?: string | null; error?: string | null; redo?: Redo | null; started?: Started; web?: boolean; accountVia?: "callback" | "loopback"; onClose: () => void }) {
  const [opened, setOpened] = useState(Boolean(started));
  const [redo, setRedo] = useState<Redo | null>(redoFrom ?? null);
  const [pasted, setPasted] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(error ? error.replace(/^Couldn't connect Google: /, "") : "");
  // The paste way: the sign-in restarted on the loopback redirect (a pasted Desktop client this instance signed in with).
  const [paste, setPaste] = useState(false);
  // Through a tunnel the sign-in lands on the board itself and the accounts change: the dialog closes then, nothing to paste.
  const accountsNow = useRef<string | undefined>(undefined);
  const looked = () => api.connections().then((d) => JSON.stringify(d.connections.find((r) => r.google)?.google?.accounts ?? []), () => undefined);
  useEffect(() => void looked().then((k) => (accountsNow.current = k)), []);
  useEvents(["connections"], () => void looked().then((k) => k !== undefined && accountsNow.current !== undefined && k !== accountsNow.current && onClose()));
  const path = googlePath(account, paste);
  // The browser refused the tab: the same sign-in as a link, which opens one on a click.
  const [link, setLink] = useState<string | null>(started === "link" ? abs(path) : null);
  const open = () => {
    const w = newTab();
    if (w) w.location.href = abs(path);
    setLink(w ? null : abs(path));
    setOpened(true);
  };
  const finish = async () => {
    setBusy(true);
    setProblem("");
    setRedo(null);
    try {
      await api.googleFinish(pasted.trim());
      onClose();
    } catch (e) {
      if (e instanceof HttpStatusError) setRedo(e.redo ?? null);
      setProblem(e instanceof SignInRequired ? "Your session ended. Sign in again, then press Connect." : (e as Error).message.replace(/^Couldn't connect Google: (.)/, (_m, x: string) => x.toUpperCase()));
    } finally {
      setBusy(false);
    }
  };
  // A Web client, or this browser at the board's loopback, returns and connects by itself; the field below stays as the way back
  // if it doesn't. The paste way always ends on the loopback page.
  // The account reconnecting keeps its own client's return (a Web client's callback even after another, Desktop client is applied).
  const back = !paste && (accountVia ? accountVia === "callback" : googleReturnsHere(web));
  // The paste way restarts the sign-in on the loopback redirect: a fresh tab, the same account.
  const sharePasteWay = () => {
    setPaste(true);
    setOpened(true);
    setProblem("");
    setPasted("");
    const w = newTab();
    if (w) w.location.href = abs(googlePath(account, true));
    else setLink(abs(googlePath(account, true)));
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title={account ? `Reconnect ${account}` : "Connect Google"}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          {opened ? (
            <Button variant="primary" disabled={busy || !pasted.trim()} onClick={() => void finish()}>{busy ? "Finishing…" : "Finish"}</Button>
          ) : (
            <Button variant="primary" onClick={open}>Open Google</Button>
          )}
        </>
      }
    >
      {problem && (
        <Banner
          tone="danger"
          action={back ? <Button size="sm" variant="quiet" onClick={sharePasteWay}>Use the paste way</Button> : undefined}
        >
          {problem}{redo && <RedoLinks redo={redo} onGo={onClose} />}
        </Banner>
      )}
      <ol className="connect-steps">
        <li>Sign in to Google in {link ? <a href={link} target="_blank" rel="noopener noreferrer">its sign-in page</a> : "the tab that opens"} and allow access. If Google says <strong>hasn't verified this app</strong>, press <strong>Advanced</strong>, then <strong>Go to AidenHQ (unsafe)</strong>.</li>
        {back ? (
          <li>Google then comes back to this board and connects by itself, so there is nothing to copy. If the tab instead ends on a page that can't load, copy its full address and paste it below.</li>
        ) : (
          <li>Google then sends you to a page that can't load (your browser says it can't connect to 127.0.0.1 or localhost). That is expected: copy the page's full address and paste it below.</li>
        )}
      </ol>
      {back && (
        <p className="connect-alt">
          An existing Desktop client pasted here? <Button size="sm" variant="quiet" onClick={sharePasteWay}>Use the paste way</Button>
        </p>
      )}
      <label className="ui-field">
        <span className="ui-field-label">{back ? "Address of that page (only if it didn't come back)" : "Address of that page"}</span>
        <input className="ui-input" type="url" inputMode="url" spellCheck={false} autoComplete="off" placeholder="http://localhost:3121/google/callback?…" value={pasted} onChange={(e) => setPasted(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void finish()} />
        <span className="ui-field-help">It starts with http://localhost:3121/google/callback and holds a one-time code for this sign-in.</span>
      </label>
    </Dialog>
  );
}

/**
 * Connect or reconnect a Google account in one press: Google's consent opens in a new tab in the click itself, and the dialog
 * waits for the address it ends on (GoogleConnect). `account`: the one to reconnect.
 */
export function GoogleButton({ account, word, variant, size, web, accountVia, before }: { account?: string; word: string; variant?: ButtonVariant; size?: "sm"; web?: boolean; accountVia?: "callback" | "loopback"; before?: () => Promise<void> }) {
  const [started, setStarted] = useState<Started | undefined>();
  const [busy, setBusy] = useState(false);
  // `before`: what must be in place first (the organisation's app applied); the tab is opened in the click, then sent on.
  const press = async () => {
    const w = newTab();
    const path = googlePath(account);
    if (before) {
      setBusy(true);
      try {
        await before();
      } catch {
        w?.close();
        return;
      } finally {
        setBusy(false);
      }
    }
    if (w) w.location.href = abs(path);
    setStarted(w ? "tab" : "link");
  };
  return (
    <>
      <Button variant={variant} size={size} disabled={busy} onClick={() => void press()}>{busy ? "Working…" : word}</Button>
      {started && <GoogleConnect account={account} started={started} web={web} accountVia={accountVia} onClose={() => setStarted(undefined)} />}
    </>
  );
}

/** The setup step an error says to redo, and the console page that does it (only a Google Cloud console link is opened). */
export function RedoLinks({ redo, onGo }: { redo: Redo; onGo?: () => void }) {
  const console = redo.link.startsWith("https://console.cloud.google.com/");
  return (
    <>
      {" "}
      <a href={`#/setup/google?step=${encodeURIComponent(redo.step)}`} onClick={onGo}>Show me the step</a>
      {console && (
        <>
          {" · "}
          <a href={redo.link} target="_blank" rel="noreferrer">Open it in Google ↗</a>
        </>
      )}
    </>
  );
}

/** A link as a QR code (a phone's camera opens it), drawn as one SVG path from the encoder's modules. */
export function QrCode({ text, label, className = "setup-qr" }: { text: string; label: string; className?: string }) {
  const { size, d } = useMemo(() => {
    const qr = qrcode(0, "M");
    qr.addData(text);
    qr.make();
    const count = qr.getModuleCount();
    let path = "";
    for (let r = 0; r < count; r++) for (let c = 0; c < count; c++) if (qr.isDark(r, c)) path += `M${c + 4} ${r + 4}h1v1h-1z`;
    return { size: count + 8, d: path };
  }, [text]);
  return (
    <svg className={className} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={label} shapeRendering="crispEdges">
      <rect width={size} height={size} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  );
}
