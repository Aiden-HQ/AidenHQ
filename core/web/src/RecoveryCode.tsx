// The owner's recovery code (docs/design/master-key.md). An owner who signs in through the company's identity provider has no
// password on this board, so a backup of the install opens with this code instead. It is shown once and works only once typed
// back; until then the previous code keeps working. The step shows after sign-in while the owner has none, and Accounts makes a new one.
import { useEffect, useRef, useState, type FormEvent } from "react";
import { HttpStatusError } from "./kernel";
import { accountApi } from "./kernel-account";
import { Screen } from "./SignIn";
import { Button, Input } from "./ui";
import "./sign-in.css";

/** Shows a new code and takes it back; `onDone` once it is the one that opens backups. */
export function RecoveryCodeForm({ onDone, onCancel }: { onDone(): void; onCancel?(): void }) {
  const [code, setCode] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // One code per request: a second request replaces the one on screen (another tab's too), so a new one is asked for only on purpose.
  const [asking, setAsking] = useState(false);
  const ask = () => {
    setAsking(true);
    setCode(null);
    setTyped("");
    setCopied(false);
    setError("");
    accountApi
      .recoveryCode()
      .then((r) => setCode(r.code), (e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setAsking(false));
  };
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current) return;
    asked.current = true;
    ask();
  }, []);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await accountApi.confirmRecoveryCode(typed);
      onDone();
    } catch (err) {
      setError(err instanceof HttpStatusError && err.code === "wrong_code" ? "That doesn't match the code above. Check it and type it again, or show a new code (one opened in another tab replaces this one)." : err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="auth-form recovery-form" onSubmit={(e) => void save(e)}>
      <div className="recovery-code" aria-live="polite">
        {code ? <code>{code}</code> : <span className="muted">Making your code…</span>}
        {code && <button type="button" className="link-btn" onClick={() => void navigator.clipboard?.writeText(code).then(() => setCopied(true), () => undefined)}>{copied ? "Copied" : "Copy"}</button>}
      </div>
      <p className="small">Save it in your password manager now: it is shown only once.</p>
      <label className="ui-field">
        <span className="ui-field-label">Type the code to confirm you saved it</span>
        <Input autoComplete="off" spellCheck={false} value={typed} onChange={(e) => setTyped(e.target.value)} required />
      </label>
      {error && <p className="auth-error" role="alert">{error}</p>}
      <Button type="submit" variant="primary" disabled={busy || !code || !typed.trim()}>{busy ? "Saving…" : "I saved it"}</Button>
      <button type="button" className="link-btn" disabled={busy || asking} onClick={ask}>Show a new code</button>
      {onCancel && <button type="button" className="link-btn" onClick={onCancel}>Cancel</button>}
    </form>
  );
}

/** After sign-in, before the board: the owner has no recovery code yet. */
export function RecoveryStep({ onDone }: { onDone(): void }) {
  return (
    <Screen title="Save your recovery code" sub="You sign in with your company's login, so there is no password here. If you ever restore this install from a backup on a new server, this code opens it.">
      <RecoveryCodeForm onDone={onDone} />
    </Screen>
  );
}
