// The sign-in page (#/sign-in, and wherever a 401 lands) and the consent page (#/consent) an MCP client's OAuth flow opens.
// Password mode asks for the email, the password and the authenticator's code or a backup code in one form; `login: oidc`
// shows one button to the company identity provider.
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { clearCache } from "./cache";
import { HttpStatusError, SignInRequired } from "./kernel";
import { accountApi, type SignInOptions } from "./kernel-account";
import "./sign-in.css";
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

/** The page a sign-in came from: `#/sign-in?next=<path>`, a path on this origin only (an MCP client's authorize link, a card). */
const nextOf = () => {
  const q = location.hash.split("?")[1] ?? "";
  const next = new URLSearchParams(q).get("next") ?? "";
  return next.startsWith("/") && !next.startsWith("//") && !next.includes("\\") ? next : null;
};

export function SignIn() {
  const [options, setOptions] = useState<SignInOptions | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [backup, setBackup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    accountApi.options().then(setOptions, (e: Error) => setError(e.message));
  }, []);
  const next = nextOf();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await accountApi.signIn(backup ? { email, password, backupCode: code.trim() } : { email, password, totp: code.trim() });
      clearCache();
      // A full navigation: an authorize link continues on the server, and the board starts over signed in.
      if (next) location.assign(next);
      else {
        if (location.hash.startsWith("#/sign-in")) history.replaceState(null, "", "#/");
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
      {scopes.length > 0 && <ul className="auth-scopes" aria-label="What it asks for">{scopes.map((s) => <li key={s}><code>{s}</code></li>)}</ul>}
      {error && <p className="auth-error" role="alert">{error}</p>}
      <div className="auth-actions">
        <Button variant="quiet" disabled={busy} onClick={() => void answer(false)}>Deny</Button>
        <Button variant="primary" disabled={busy} onClick={() => void answer(true)}>Allow</Button>
      </div>
    </Screen>
  );
}
