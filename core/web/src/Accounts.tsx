// Settings › You › Accounts and devices: who is signed in, the password, the people with accounts (and adding a member), new
// backup codes, the browsers and agent sessions that hold a session, and the Claude apps the owner allowed. Roles and invite
// links come with the team version, and app admins with the apps platform.
import { useCallback, useEffect, useState } from "react";
import { clearSession } from "./cache";
import { HttpStatusError, SignInRequired, type C, type Of } from "./kernel";
import { accountApi, type McpClient, type Person, type SessionRow } from "./kernel-account";
import { Page, Group } from "./settings-ui";
import { SkeletonLines } from "./Skeleton";
import { agoLabel } from "./util";
import { Banner, Button, Dialog, Input, StatusDot, Tag } from "./ui";
import { RecoveryCodeForm } from "./RecoveryCode";

type Session = Of<typeof C.SessionView>;

const whose = (s: SessionRow) => (s.agent ? `Agent ${s.agent}` : "Browser");
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function AccountsView({ session }: { session: Session }) {
  const [sessions, setSessions] = useState<SessionRow[] | null>(null);
  const [apps, setApps] = useState<McpClient[] | null>(null);
  const [error, setError] = useState("");
  const [codes, setCodes] = useState<string[] | null>(null);
  const [asking, setAsking] = useState(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [people, setPeople] = useState<Person[] | null>(null);
  const [changing, setChanging] = useState<{ current: string; next: string } | null>(null);
  const [adding, setAdding] = useState<{ email: string; name: string; password: string } | null>(null);
  const [inviting, setInviting] = useState<{ email: string; made: { link: string; expires: string } | null } | null>(null);
  const [copied, setCopied] = useState(false);
  const [notice, setNotice] = useState("");
  // The member whose authenticator the owner is about to reset.
  const [resetting, setResetting] = useState<Person | null>(null);
  // A one-time link just made for a member who lost their password.
  const [linked, setLinked] = useState<{ who: Person; link: string; expires: string } | null>(null);
  const makeLink = (p: Person) => void accountApi.resetLink(p.id).then((r) => (setLinked({ who: p, link: r.link, expires: r.expires }), setCopied(false)), fail);
  const fail = useCallback((e: unknown) => setError(e instanceof Error ? e.message : String(e)), []);

  const load = useCallback(async () => {
    try {
      const [s, a, p] = await Promise.all([accountApi.sessions(), accountApi.mcpClients(), accountApi.people()]);
      setSessions(s.sessions);
      setApps(a.clients);
      setPeople(p.people);
      setError("");
    } catch (e) {
      fail(e);
    }
  }, [fail]);
  useEffect(() => void load(), [load]);

  const act = (run: () => Promise<unknown>) => () => void run().then(load, fail);
  const signOut = () =>
    // The session ends only once the kernel confirmed it: a failed sign-out says so here, and the button retries.
    void accountApi.signOut().then(
      () => (clearSession(), location.reload()),
      (e: Error) => setError(`Sign-out didn't finish: ${e.message}. Try again.`),
    );
  const makeCodes = async () => {
    setBusy(true);
    setError("");
    try {
      setCodes((await accountApi.backupCodes(password)).codes);
      setAsking(false);
      setPassword("");
    } catch (e) {
      // A wrong password is the form's answer, not a lost session.
      setError(e instanceof SignInRequired ? "The password is wrong." : e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const changePassword = async () => {
    if (!changing) return;
    setBusy(true);
    setError("");
    try {
      await accountApi.changePassword({ current: changing.current, password: changing.next });
      setChanging(null);
      setNotice("Password changed. Pair your devices and sign your MCP clients in again.");
      void load();
    } catch (e) {
      setError(e instanceof HttpStatusError && e.code === "wrong_password" ? "Your current password is wrong." : message(e));
    } finally {
      setBusy(false);
    }
  };
  const addPerson = async () => {
    if (!adding) return;
    setBusy(true);
    setError("");
    try {
      await accountApi.addPerson({ email: adding.email.trim(), name: adding.name.trim(), password: adding.password });
      setNotice(`${adding.name.trim() || adding.email.trim()} was added as a member.`);
      setAdding(null);
      await load();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };
  const invite = async () => {
    if (!inviting) return;
    setBusy(true);
    setError("");
    try {
      setInviting({ ...inviting, made: await accountApi.invite(inviting.email.trim()) });
      setCopied(false);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };
  const [recovering, setRecovering] = useState(false);
  const company = session.login === "oidc";

  return (
    <Page title="Accounts and devices" sub={<>Signed in as {session.name}{session.role === "owner" ? " (owner)" : ""}.</>} tools={<Button onClick={signOut}>Sign out</Button>}>
      {error && <Banner tone="danger">{error}</Banner>}

      {notice && <Banner action={<Button variant="quiet" size="sm" onClick={() => setNotice("")}>Dismiss</Button>}>{notice}</Banner>}

      {!company && (
        <Group title="Password">
          <div className="st-card st-pad">
            {changing ? (
              <form className="st-inline" onSubmit={(e) => (e.preventDefault(), void changePassword())}>
                <Input type="password" autoComplete="current-password" aria-label="Current password" placeholder="Current password" value={changing.current} onChange={(e) => setChanging({ ...changing, current: e.target.value })} />
                <Input type="password" autoComplete="new-password" aria-label="New password" placeholder="New password" value={changing.next} onChange={(e) => setChanging({ ...changing, next: e.target.value })} />
                <Button type="submit" variant="primary" disabled={busy || !changing.current || !changing.next}>{busy ? "Changing…" : "Change password"}</Button>
                <Button variant="quiet" onClick={() => setChanging(null)}>Cancel</Button>
              </form>
            ) : (
              <>
                <p className="st-hint">Changing it signs your other browsers out, unpairs your devices and signs your MCP clients out.</p>
                <div className="st-inline"><Button onClick={() => (setNotice(""), setChanging({ current: "", next: "" }))}>Change password</Button></div>
              </>
            )}
          </div>
        </Group>
      )}

      {company && session.role === "owner" && (
        <Group title="Recovery code">
          <div className="st-card st-pad">
            {recovering ? (
              <RecoveryCodeForm onDone={() => (setRecovering(false), setNotice("Your new recovery code is saved. The old one no longer opens new backups."))} onCancel={() => setRecovering(false)} />
            ) : (
              <>
                <p className="st-hint">You sign in with your company's login, so a backup of this install opens with your recovery code. A new one replaces it once you confirm it.</p>
                <div className="st-inline"><Button onClick={() => (setNotice(""), setRecovering(true))}>New recovery code</Button></div>
              </>
            )}
          </div>
        </Group>
      )}

      <Group title="People" count={people?.length}>
        <div className="st-card">
          {!people ? <div className="st-pad"><SkeletonLines lines={2} /></div> : people.map((p) => (
            <div key={p.id} className="st-device">
              <span className="st-device-name">{p.name || p.email}</span>
              <Tag>{p.role === "owner" ? "Owner" : "Member"}</Tag>
              {p.disabled ? <StatusDot tone="idle">Off</StatusDot> : p.role === "member" && !p.enrolled ? <StatusDot tone="needs" title="They enrol an authenticator the first time they sign in">Authenticator not set up</StatusDot> : <StatusDot tone="ok">Active</StatusDot>}
              <span className="muted">{p.email}</span>
              {p.role !== "owner" && (
                <span className="st-device-acts">
                  {!company && !p.disabled && <Button variant="quiet" size="sm" title="They lost their password: a one-time link lets them choose a new one; older links stop working" onClick={() => makeLink(p)}>New link</Button>}
                  {!company && p.enrolled && !p.disabled && <Button variant="quiet" size="sm" title="They lost their authenticator: it is removed and they set up a new one at sign-in" onClick={() => setResetting(p)}>Reset authenticator</Button>}
                  <Button variant="quiet" size="sm" onClick={act(() => accountApi.setDisabled(p.id, !p.disabled))}>{p.disabled ? "Turn on" : "Turn off"}</Button>
                </span>
              )}
            </div>
          ))}
        {company && <div className="st-pad"><p className="st-hint">People sign in with your company's login, so there is no link to send or password to set here.</p></div>}
        {!company && (
          <div className="st-pad">
            <p className="st-hint">A member signs in with a password and an authenticator: set their password here, or send an invitation link and they choose their own. They can't open the Board yet.</p>
            {adding ? (
              <form className="st-inline" onSubmit={(e) => (e.preventDefault(), void addPerson())}>
                <Input type="email" autoComplete="off" aria-label="Member's email" placeholder="Email" value={adding.email} onChange={(e) => setAdding({ ...adding, email: e.target.value })} />
                <Input aria-label="Member's name" placeholder="Name" value={adding.name} onChange={(e) => setAdding({ ...adding, name: e.target.value })} />
                <Input type="password" autoComplete="new-password" aria-label="Member's password" placeholder="Their password" value={adding.password} onChange={(e) => setAdding({ ...adding, password: e.target.value })} />
                <Button type="submit" variant="primary" disabled={busy || !adding.email.trim() || !adding.name.trim() || !adding.password}>{busy ? "Adding…" : "Add member"}</Button>
                <Button variant="quiet" onClick={() => setAdding(null)}>Cancel</Button>
              </form>
            ) : (
              <div className="st-inline"><Button onClick={() => (setNotice(""), setAdding({ email: "", name: "", password: "" }))}>Add a member</Button></div>
            )}
            {inviting ? (
              <form className="st-inline" onSubmit={(e) => (e.preventDefault(), void invite())}>
                <Input type="email" autoComplete="off" aria-label="Invite's email" placeholder="Email to invite" value={inviting.email} onChange={(e) => setInviting({ email: e.target.value, made: null })} />
                <Button type="submit" variant="primary" disabled={busy || !inviting.email.trim()}>{busy ? "Making…" : inviting.made ? "New link" : "Make a link"}</Button>
                <Button variant="quiet" onClick={() => setInviting(null)}>Close</Button>
                {inviting.made && (
                  <>
                    <Input readOnly aria-label="Invitation link" value={inviting.made.link} onFocus={(e) => e.currentTarget.select()} />
                    <Button onClick={() => void navigator.clipboard?.writeText(inviting.made!.link).then(() => setCopied(true), () => undefined)}>{copied ? "Copied" : "Copy link"}</Button>
                    <span className="st-hint">Works once, for {inviting.email.trim()}, until {new Date(inviting.made.expires).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}.</span>
                  </>
                )}
              </form>
            ) : (
              <div className="st-inline"><Button onClick={() => (setNotice(""), setInviting({ email: "", made: null }))}>Invite by link</Button></div>
            )}
          </div>
        )}
        </div>
      </Group>

      <Dialog open={linked !== null} onClose={() => setLinked(null)} title="Password link" actions={<Button onClick={() => setLinked(null)}>Done</Button>}>
        {linked && (
          <>
            <p>Send this to {linked.who.name || linked.who.email}. It works once, until {new Date(linked.expires).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}; they choose a new password and keep their authenticator, and their devices must pair again. A newer link stops this one.</p>
            <div className="st-inline">
              <Input readOnly aria-label="Password link" value={linked.link} onFocus={(e) => e.currentTarget.select()} />
              <Button variant="primary" onClick={() => void navigator.clipboard?.writeText(linked.link).then(() => setCopied(true), () => undefined)}>{copied ? "Copied" : "Copy link"}</Button>
            </div>
          </>
        )}
      </Dialog>

      <Dialog
        open={resetting !== null}
        onClose={() => setResetting(null)}
        title="Reset their authenticator?"
        actions={
          <>
            <Button variant="quiet" onClick={() => setResetting(null)}>Cancel</Button>
            <Button variant="primary" disabled={busy} onClick={() => resetting && (setBusy(true), void accountApi.resetAuthenticator(resetting.id).then(() => (setNotice(`${resetting.name || resetting.email} is signed out. They set up a new authenticator the next time they sign in.`), setResetting(null), load()), fail).finally(() => setBusy(false)))}>{busy ? "Resetting…" : "Reset authenticator"}</Button>
          </>
        }
      >
        <p>{resetting?.name || resetting?.email} is signed out everywhere, their devices are unpaired, and their authenticator and backup codes are removed. Their password stays; they set up a new authenticator at the sign-in page.</p>
      </Dialog>

      {!company && (
        <Group title="Backup codes">
          <div className="st-card st-pad">
            <p className="st-hint">Single-use codes that sign you in if you lose your authenticator. Making new ones stops the old ones working.</p>
            {codes ? (
              <>
                <ul className="st-codes" aria-label="Backup codes">{codes.map((c) => <li key={c}><code>{c}</code></li>)}</ul>
                <div className="st-inline">
                  <Button onClick={() => void navigator.clipboard?.writeText(codes.join("\n"))}>Copy all</Button>
                  <Button variant="quiet" onClick={() => setCodes(null)}>Done</Button>
                </div>
                <p className="st-hint warn">Keep them somewhere safe: they are not shown again.</p>
              </>
            ) : asking ? (
              <form className="st-inline" onSubmit={(e) => (e.preventDefault(), void makeCodes())}>
                <Input type="password" autoComplete="current-password" aria-label="Your password" placeholder="Your password" value={password} onChange={(e) => setPassword(e.target.value)} />
                <Button type="submit" variant="primary" disabled={busy || !password}>{busy ? "Making…" : "Make new codes"}</Button>
                <Button variant="quiet" onClick={() => (setAsking(false), setPassword(""))}>Cancel</Button>
              </form>
            ) : (
              <div className="st-inline"><Button onClick={() => setAsking(true)}>Make new backup codes</Button></div>
            )}
          </div>
        </Group>
      )}

      <Group title="Signed-in browsers and agents">
        <div className="st-card">
          {!sessions ? <div className="st-pad"><SkeletonLines lines={3} /></div> : sessions.length === 0 ? <p className="st-empty">No other sessions.</p> : sessions.map((s) => (
            <div key={s.id} className="st-device">
              <span className="st-device-name">{whose(s)}</span>
              <Tag>{s.agent ? "Agent" : s.current ? "This browser" : "You"}</Tag>
              <span className="muted">active {agoLabel(s.seen)} · signed in {agoLabel(s.created)}</span>
              {/* This browser ends from the page's own Sign out, which also clears what it holds. */}
              {!s.current && <Button variant="quiet" size="sm" onClick={act(() => accountApi.revokeSession(s.id))}>Sign out</Button>}
            </div>
          ))}
        </div>
      </Group>

      <Group title="Connected Claude apps">
        <div className="st-card">
          {!apps ? <div className="st-pad"><SkeletonLines lines={2} /></div> : apps.length === 0 ? <p className="st-empty">None yet. Add this board's /mcp address to your Claude (Settings › System › Board access) and sign in.</p> : apps.map((c) => (
            <div key={c.id} className="st-device">
              <span className="st-device-name">{c.name || c.client}</span>
              <span className="muted">{c.lastUsed ? `used ${agoLabel(c.lastUsed)}` : "not used yet"}</span>
              <Button variant="quiet" size="sm" onClick={act(() => accountApi.revokeMcpClient(c.id))}>Revoke</Button>
            </div>
          ))}
        </div>
      </Group>
    </Page>
  );
}
