// The page an invitation link opens (#/invite/<code>, no session): the invited person chooses their name and password, which
// creates their account, then lands on the sign-in page's authenticator step. The invitation is for one address; the code names it
// (the kernel is the judge: this only reads it to save typing, and asks for the address when it can't).
import { useState, type FormEvent } from "react";
import { HttpStatusError } from "./kernel";
import { accountApi } from "./kernel-account";
import { SignIn } from "./SignIn";
import "./sign-in.css";
import { Button, Input } from "./ui";
import { errText } from "./util.js";

/** The address inside an invitation code (`ahqi_<base64url json>.<mac>`), or "" when it can't be read. */
export function inviteEmail(code: string): string {
  try {
    const body = code.replace(/^ahqi_/, "").split(".")[0] ?? "";
    const json: { email?: unknown } = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(body.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))));
    return typeof json.email === "string" ? json.email : "";
  } catch {
    return "";
  }
}

export function Invite({ code }: { code: string }) {
  const known = inviteEmail(code);
  const [email, setEmail] = useState(known);
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [made, setMade] = useState<{ email: string; password: string } | null>(null);
  if (made) return <SignIn invited={made} />;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await accountApi.acceptInvite({ code, name: name.trim(), password });
      setMade({ email: email.trim(), password });
    } catch (err) {
      // invalid_invite, email_taken and weak_password each carry the kernel's own words.
      setError(err instanceof HttpStatusError ? err.body.why : errText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <main className="auth-screen">
      <img src="/icon.png" alt="" />
      <h1>You're invited</h1>
      <p className="muted">{known ? <>Choose your name and password for <b>{known}</b>. Next you set up an authenticator.</> : "Choose your name and password. Next you set up an authenticator."}</p>
      <form className="auth-form" onSubmit={(e) => void submit(e)}>
        {!known && <label className="ui-field"><span className="ui-field-label">Email the invitation was sent to</span><Input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required /></label>}
        <label className="ui-field"><span className="ui-field-label">Your name</span><Input autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} required /></label>
        <label className="ui-field"><span className="ui-field-label">Password</span><Input type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></label>
        {error && <p className="auth-error" role="alert">{error}</p>}
        <Button type="submit" variant="primary" disabled={busy || !name.trim() || !password || !email.trim()}>{busy ? "Creating your account…" : "Create account"}</Button>
        <a className="link-btn" href="#/sign-in">Already have an account? Sign in</a>
      </form>
    </main>
  );
}
