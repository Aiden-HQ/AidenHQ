// The sign-in page (#/sign-in, and wherever a 401 lands) and the consent page (#/consent) an MCP client's OAuth flow opens.
// Password mode asks for the email, the password and the authenticator's code or a backup code in one form; `login: oidc`
// shows one button to the company identity provider. A member's first sign-in has no authenticator yet: the kernel answers
// that like a wrong code (it must not reveal which accounts exist), so the form offers "set up your authenticator", which
// enrols with the typed email and password, shows the QR and secret, and signs in with the first code.
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { clearCache } from "./cache";
import { HttpStatusError, SignInRequired } from "./kernel";
import { accountApi, type SignInOptions } from "./kernel-account";
import "./sign-in.css";
import { QrCode } from "./Connect";
import { Button, Input } from "./ui";

function Screen({ title, sub, children }: { title: string; sub?: ReactNode; children: ReactNode }) {
  return (
    <main className="auth-screen">
      <img src="/icon.png" alt="" />
      <h1>{title}</h1>
      {sub && <p className="muted">{sub}</p>}
      {children}
    </main>
  );
}

// The kernel routes a sign-in may continue to: an app's handoff (the apps gate) and an MCP client's authorize link.
const KERNEL_NEXT = new Set(["/auth/app-handoff", "/oauth2/authorize"]);

/**
 * Where a sign-in goes after `#/sign-in?next=<url>`: a Board page (`#/…` or `/#/…`), or one of the kernel routes above on this
 * origin. The value is parsed the way the browser will parse it for `location.assign`, and the parsed origin and path are
 * checked, so `next` is never an open redirect. Control characters, spaces and backslashes are refused outright: the browser
 * strips or rewrites them while parsing, which can turn a check on the raw text into a cross-origin destination.
 */
export function nextOf(hash: string): string | null {
  const next = new URLSearchParams(hash.split("?").slice(1).join("?")).get("next") ?? "";
  if (!next || [...next].some((c) => c <= " " || (c >= "\u007f" && c <= "\u009f") || c === "\\")) return null;
  let url: URL;
  try {
    url = new URL(next, location.origin);
  } catch {
    return null;
  }
  if (url.origin !== location.origin) return null;
  if (url.pathname === "/" && !url.search && url.hash.startsWith("#/")) return `/${url.hash}`;
  return KERNEL_NEXT.has(url.pathname) ? url.pathname + url.search : null;
}

/** The shared secret in an otpauth:// URI, for phones that can't scan. */
const secretOf = (uri: string): string => {
  try {
    return new URL(uri).searchParams.get("secret") ?? "";
  } catch {
    return "";
  }
};

function CopyKey({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button" className="link-btn" onClick={() => void navigator.clipboard?.writeText(text).then(() => setDone(true), () => undefined)}>
      {done ? "Copied" : "Copy"}
    </button>
  );
}

/** `invited`: someone who just accepted an invitation lands on the authenticator step with the address and password they chose. */
export function SignIn({ invited }: { invited?: { email: string; password: string } } = {}) {
  const [options, setOptions] = useState<SignInOptions | null>(null);
  const [email, setEmail] = useState(invited?.email ?? "");
  const [password, setPassword] = useState(invited?.password ?? "");
  const [code, setCode] = useState("");
  const [backup, setBackup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [secret, setSecret] = useState<{ uri: string; key: string } | null>(null);
  useEffect(() => {
    accountApi.options().then(setOptions, (e: Error) => setError(e.message));
  }, []);
  // A Board page shown signed out (an expired session on a task link) is where a company sign-in comes back to.
  const next = nextOf(location.hash) ?? (location.hash.startsWith("#/") && !location.hash.startsWith("#/sign-in") ? `/${location.hash}` : null);

  const enrol = async (em = email, pw = password) => {
    if (busy) return;
    if (!em || !pw) return setError("Enter your email and password first.");
    setBusy(true);
    setError("");
    try {
      const { uri } = await accountApi.enroll({ email: em, password: pw });
      setSecret({ uri, key: secretOf(uri) });
      // The setup screen takes the authenticator's six digits: a backup-code mode left on would send them as a backup code.
      setBackup(false);
      setCode("");
    } catch (err) {
      // An enrolled account, a wrong password and an unknown email all answer 401 alike.
      setError(err instanceof SignInRequired ? "The email or password is wrong, or this account already has an authenticator: sign in with its code." : (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const started = useRef(false);
  useEffect(() => {
    if (invited && !started.current) (started.current = true), void enrol(invited.email, invited.password);
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await accountApi.signIn(backup ? { email, password, backupCode: code.trim() } : { email, password, totp: code.trim() });
      clearCache();
      // A full navigation: a kernel route continues on the server; a Board page reloads signed in.
      if (next?.startsWith("/#/")) (history.replaceState(null, "", next.slice(1)), location.reload());
      else if (next) location.assign(next);
      else {
        if (location.hash.startsWith("#/sign-in") || location.hash.startsWith("#/invite")) history.replaceState(null, "", "#/");
        location.reload();
      }
    } catch (err) {
      // A wrong email, password or code answers 401, which the client reads as "signed out": here it is the form's answer.
      setError(err instanceof SignInRequired ? "The email, password or code is wrong." : err instanceof HttpStatusError ? err.message : (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (options?.login === "oidc")
    return (
      <Screen title="Sign in" sub={options.issuer ? `Your company sign-in (${new URL(options.issuer).host}) signs you in to AidenHQ.` : "Your company sign-in signs you in to AidenHQ."}>
        <a className="btn primary" href={`/api/sign-in/oidc${next ? `?next=${encodeURIComponent(next)}` : ""}`}>Continue with your company sign-in</a>
        {error && <p className="auth-error" role="alert">{error}</p>}
      </Screen>
    );
  if (secret)
    return (
      <Screen title="Set up your authenticator" sub="Scan this code with an authenticator app, then enter the 6-digit code it shows.">
        <form className="auth-form" onSubmit={(e) => void submit(e)}>
          <QrCode text={secret.uri} label="QR code for your authenticator app" />
          {secret.key && <p className="small">Can't scan? Enter this key in the app: <code>{secret.key}</code> <CopyKey text={secret.key} /></p>}
          <label className="ui-field">
            <span className="ui-field-label">Authenticator code</span>
            <Input inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} required />
          </label>
          {error && <p className="auth-error" role="alert">{error}</p>}
          <Button type="submit" variant="primary" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</Button>
          <button type="button" className="link-btn" onClick={() => (setSecret(null), setError(""))}>Back</button>
        </form>
      </Screen>
    );
  return (
    <Screen title="Sign in" sub="Your password, then the code from your authenticator.">
      <form className="auth-form" onSubmit={(e) => void submit(e)}>
        <label className="ui-field"><span className="ui-field-label">Email</span><Input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required /></label>
        <label className="ui-field"><span className="ui-field-label">Password</span><Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></label>
        <label className="ui-field">
          <span className="ui-field-label">{backup ? "Backup code" : "Authenticator code"}</span>
          <Input inputMode={backup ? "text" : "numeric"} autoComplete="one-time-code" pattern={backup ? undefined : "[0-9]{6}"} maxLength={backup ? 64 : 6} value={code} onChange={(e) => setCode(e.target.value)} required />
        </label>
        {error && <p className="auth-error" role="alert">{error}</p>}
        <Button type="submit" variant="primary" disabled={busy || !options}>{busy ? "Signing in…" : "Sign in"}</Button>
        <button type="button" className="link-btn" onClick={() => (setBackup(!backup), setCode(""))}>{backup ? "Use my authenticator instead" : "Use a backup code instead"}</button>
        <button type="button" className="link-btn" disabled={busy} onClick={() => void enrol()}>First time signing in? Set up your authenticator</button>
      </form>
    </Screen>
  );
}

/** Where the consent answer sends the browser: the client's redirect, as Better Auth names it. */
const redirectOf = (r: unknown): string | null => {
  if (!r || typeof r !== "object") return null;
  for (const k of ["url", "redirectTo", "redirect_uri", "redirectURI"]) {
    const v = (r as Record<string, unknown>)[k];
    if (typeof v === "string") return v;
  }
  return null;
};

/** An MCP client asks to use AidenHQ as the owner; the signed query that came with the redirect rides back with the answer. */
export function Consent() {
  const query = location.hash.split("?")[1] ?? "";
  const params = new URLSearchParams(query);
  const scopes = (params.get("scope") ?? "").split(/\s+/).filter(Boolean);
  // The signed authorize query carries the client's id and where Allow sends the browser; the kernel resolves the name the
  // client registered under (its own claim), so the owner checks that, the id and the redirect host.
  const client = params.get("client_id");
  // The name belongs to the client id it was looked up for: another client's name never shows beside this id.
  const [named, setNamed] = useState<{ id: string; name: string | null } | null>(null);
  useEffect(() => {
    if (!client) return;
    let current = true;
    accountApi.clientName(client).then((r) => current && setNamed({ id: client, name: r.name }), () => undefined);
    return () => void (current = false);
  }, [client]);
  const name = named?.id === client ? named.name : null;
  const host = (() => {
    try {
      return new URL(params.get("redirect_uri") ?? "").host || null;
    } catch {
      return null;
    }
  })();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const answer = async (accept: boolean) => {
    setBusy(true);
    setError("");
    try {
      const to = redirectOf(await accountApi.consent(accept, query));
      if (to) location.assign(to);
      else if (!accept) history.replaceState(null, "", "#/"), location.reload();
      else setError("The app was allowed, but there is nowhere to send you back to. You can close this page.");
    } catch (e) {
      setError(e instanceof SignInRequired ? "Sign in again, then retry from your app." : (e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (!query) return <Screen title="Nothing to allow" sub="This page opens from an app asking to connect to AidenHQ."><a className="btn" href="#/">Go to AidenHQ</a></Screen>;
  return (
    <Screen title="Allow this app?" sub="An app is asking to use AidenHQ as you: it can read and act with your access, and you can revoke it under Settings › Accounts and devices.">
      {(client || host) && (
        <p className="small" aria-label="Which app">
          {client && <>App {name && <><bdi><strong>{name}</strong></bdi> (its own name for itself)</>} <code>{client}</code></>}
          {client && host && " · "}
          {host && <>sends you back to <code>{host}</code></>}
        </p>
      )}
      {scopes.length > 0 && <ul className="auth-scopes" aria-label="What it asks for">{scopes.map((s) => <li key={s}><code>{s}</code></li>)}</ul>}
      {error && <p className="auth-error" role="alert">{error}</p>}
      <div className="auth-actions">
        <Button variant="quiet" disabled={busy} onClick={() => void answer(false)}>Deny</Button>
        <Button variant="primary" disabled={busy} onClick={() => void answer(true)}>Allow</Button>
      </div>
    </Screen>
  );
}
