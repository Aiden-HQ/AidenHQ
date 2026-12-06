// A sign-in with several accounts (Slack workspaces), in its connection's dialog: each account with its state, Reconnect when it
// stopped working, Disconnect when it can be; an app made for an account waiting on its admin (Connect again); and, for Slack,
// adding a workspace: its own app, made from a pasted App Configuration Token (used once) or one already there (its Client ID).
import { useState } from "react";
import { api } from "./api";
import { ConnectButton, ConnectDialog, type Connectable } from "./Connect";
import type { SignIn } from "./connections";
import { Banner, Button, Dialog, StatusDot } from "./ui";

const CLIENT_ID = /^[0-9]{6,20}\.[0-9]{6,20}$/;
const TOKEN = /^xoxe\.xoxp-[A-Za-z0-9-]{20,400}$/;
const WORDS = { ok: "Working", expired: "Stopped working", unknown: "Checking" } as const;

export function SignInAccounts({ c, s, can, onChanged }: { c: Connectable; s: SignIn; can: boolean; onChanged: () => void }) {
  const [adding, setAdding] = useState(false);
  const [leaving, setLeaving] = useState<NonNullable<SignIn["accounts"]>[number] | null>(null);
  if (!s.accounts?.length && !s.staged) return null;
  return (
    <ul className="st-accounts" aria-label={`${c.label} accounts`}>
      {s.accounts?.map((a) => (
        <li key={a.id}>
          <StatusDot tone={a.state === "ok" ? "ok" : a.state === "unknown" ? "idle" : "needs"}>{WORDS[a.state]}</StatusDot>
          <span className="st-account">
            {a.label}
            {a.detail && <span className="muted"> {a.detail}</span>}
            {(a.note || a.primary) && <span className="muted"> ({a.note ?? "primary"})</span>}
          </span>
          {/* A workspace that stopped working: Reconnect is its one action; one not checked yet keeps a plain Reconnect. Disconnect stays quiet.
              A working one keeps Change access where the app offers a scope picker, so a grant added in Slack can be given here too. */}
          {can && a.state !== "ok" && <ConnectButton c={{ ...c, params: { account: a.id } }} size="sm" variant={a.state === "expired" ? "primary" : undefined} word="Reconnect" />}
          {can && a.state === "ok" && s.offer && <ConnectButton c={{ ...c, params: { account: a.id } }} size="sm" word="Change access" />}
          {can && a.disconnect && <Button size="sm" variant="quiet" onClick={() => setLeaving(a)}>Disconnect</Button>}
        </li>
      ))}
      {can && s.staged && (
        <li>
          <span className="st-account">An app is made for another workspace and waits for its admin.</span>
          <ConnectButton c={{ ...c, params: { client_id: s.staged.client_id } }} size="sm" word="Connect it again" />
        </li>
      )}
      {can && c.id === "slack" && !s.hosted && (
        <li>
          <Button size="sm" onClick={() => setAdding(true)}>Add a Slack workspace</Button>
        </li>
      )}
      {adding && <AddWorkspace c={c} onClose={() => (setAdding(false), onChanged())} />}
      {leaving && <Leave c={c} a={leaving} onClose={(done) => (setLeaving(null), done && onChanged())} />}
    </ul>
  );
}

function Leave({ c, a, onClose }: { c: Connectable; a: NonNullable<SignIn["accounts"]>[number]; onClose: (done?: boolean) => void }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const confirm = () => {
    setBusy(true);
    setProblem("");
    api.disconnect(c.id, a.id).then(() => onClose(true), (e: Error) => (setProblem(e.message), setBusy(false)));
  };
  return (
    <Dialog
      open
      onClose={() => onClose()}
      title={`Disconnect ${a.label}`}
      actions={
        <>
          <Button onClick={() => onClose()}>Cancel</Button>
          <Button variant="primary" disabled={busy} onClick={confirm}>{busy ? "Disconnecting…" : "Disconnect"}</Button>
        </>
      }
    >
      {problem && <Banner tone="danger">{problem}</Banner>}
      <p>Disconnect {a.label}? Agents stop reading it, and what was saved from it is removed. Reconnecting needs a new sign-in.</p>
    </Dialog>
  );
}

/** Adds a workspace: its app's Client ID (made here from a one-time token, or pasted), then the usual Connect with it. */
function AddWorkspace({ c, onClose }: { c: Connectable; onClose: () => void }) {
  const [token, setToken] = useState("");
  const [clientId, setClientId] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [made, setMade] = useState<string | null>(null);
  if (made) return <ConnectDialog c={{ ...c, params: { client_id: made } }} error={null} onClose={onClose} />;
  const t = token.trim();
  const id = clientId.trim();
  const ready = Boolean(t ? TOKEN.test(t) && !id : CLIENT_ID.test(id));
  const go = () => {
    if (!ready || busy) return;
    if (!t) return setMade(id);
    setBusy(true);
    setProblem("");
    api.setupWorkspaceApp("slack", t).then((r) => setMade(r.client_id), (e: Error) => (setProblem(e.message), setBusy(false)));
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title="Add a Slack workspace"
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!ready || busy} onClick={go}>{busy ? "Making the app…" : "Continue"}</Button>
        </>
      }
    >
      {problem && <Banner tone="danger">{problem}</Banner>}
      <p>Each workspace gets its own Slack app, made in that workspace. Paste a token and AidenHQ makes it, or paste the Client ID of an app that is already there.</p>
      <label className="ui-field">
        <span className="ui-field-label">App Configuration Token</span>
        <input className="ui-input" type="password" spellCheck={false} autoComplete="off" autoFocus value={token} onChange={(e) => setToken(e.target.value)} aria-invalid={Boolean(t) && !TOKEN.test(t)} />
        <span className="ui-field-help">
          Generate it at <a href="https://api.slack.com/apps" target="_blank" rel="noreferrer">api.slack.com/apps</a> under Your App Configuration Tokens, picking that workspace. It starts xoxe.xoxp-. It is used once and kept nowhere.
        </span>
      </label>
      <label className="ui-field">
        <span className="ui-field-label">Or the Client ID of an app already in that workspace</span>
        <input className="ui-input" spellCheck={false} autoComplete="off" value={clientId} disabled={Boolean(t)} onChange={(e) => setClientId(e.target.value)} aria-invalid={Boolean(id) && !CLIENT_ID.test(id)} />
        <span className="ui-field-help">Looks like 1234567890.1234567890.</span>
      </label>
    </Dialog>
  );
}
