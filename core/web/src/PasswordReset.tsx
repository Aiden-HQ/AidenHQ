// The page a member's reset link opens (#/reset/<code>, no session): they choose a new password, then sign in with it and the
// authenticator they already have. The link works once; the kernel is the judge of the code.
import { useState, type FormEvent } from "react";
import { HttpStatusError } from "./kernel";
import { accountApi } from "./kernel-account";
import { inviteEmail } from "./Invite";
import "./sign-in.css";
import { Button, Input } from "./ui";
import { errText } from "./util.js";

export function PasswordReset({ code }: { code: string }) {
  const known = inviteEmail(code);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await accountApi.resetPassword({ code, password });
      setDone(true);
    } catch (err) {
      setError(err instanceof HttpStatusError ? err.body.why : errText(err));
    } finally {
      setBusy(false);
    }
  };
  if (done)
    return (
      <main className="auth-screen">
        <img src="/icon.png" alt="" />
        <h1>Password changed</h1>
        <p className="muted">You were signed out everywhere and your devices were unpaired. Sign in with your new password and your authenticator, then pair your devices again.</p>
        <a className="btn primary" href="#/sign-in">Sign in</a>
      </main>
    );
  return (
    <main className="auth-screen">
      <img src="/icon.png" alt="" />
      <h1>Choose a new password</h1>
      <p className="muted">{known ? <>For <b>{known}</b>. </> : null}This link works once.</p>
      <form className="auth-form" onSubmit={(e) => void submit(e)}>
        <label className="ui-field"><span className="ui-field-label">New password</span><Input type="password" autoComplete="new-password" disabled={busy} value={password} onChange={(e) => setPassword(e.target.value)} required /></label>
        {error && <p className="auth-error" role="alert">{error}</p>}
        <Button type="submit" variant="primary" disabled={busy || !password}>{busy ? "Saving…" : "Set password"}</Button>
      </form>
    </main>
  );
}
