import { useState } from "react";
import { useQuery } from "../../cache";
import { appsApi } from "./apps-api";
import { APP_QUERIES } from "./hooks";
import { Banner, Button, Card, Facts, Field, Input, Select, Tag, Tags } from "../../ui";
import type { AppAccess } from "./data";
import { toast } from "../../toast";
import { errText } from "../../util.js";

// The roles an app understands are its own (it keys its rules on `user.role`): these are the ones every app can use, and a role the
// app's people already hold still shows as itself.
const DEFAULT_ROLES = [["blocked", "No one"], ["member", "Everyone with an account"]] as const;
const PERSON_ROLES = [["member", "Member"], ["admin", "Admin"], ["blocked", "Blocked"]] as const;
const DEFAULT_WORD: Record<string, string> = { blocked: "No one else", member: "Everyone with an account, as a member" };

/**
 * Who may open one app besides you: the address it is shared at, what everyone with an account gets, and the people with a
 * role of their own. The owner's own session writes these rows (the Board's /api/apps/:app/access); the gate reads them.
 */
export function Sharing({ app, access }: { app: string; access?: AppAccess }) {
  const { reload } = useQuery(APP_QUERIES.access);
  // The app list carries each app's address: a new host changes it.
  const { reload: reloadApps } = useQuery(APP_QUERIES.apps);
  const [editing, setEditing] = useState(false);
  const shown: AppAccess = access ?? { app, host: null, aud: null, default_role: "blocked", roles: [] };
  const [host, setHost] = useState("");
  const [aud, setAud] = useState("");
  const [role, setRole] = useState("blocked");
  const [email, setEmail] = useState("");
  const [person, setPerson] = useState("member");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // One write at a time; the page's list reads again once it lands.
  async function write(run: () => Promise<unknown>, said: string) {
    setBusy(true);
    setError("");
    try {
      await run();
      await Promise.all([reload(), reloadApps()]);
      toast(said);
      return true;
    } catch (e) {
      setError(errText(e));
      return false;
    } finally {
      setBusy(false);
    }
  }
  // Without the stored row (still loading, or failed) the form would seed from a blank placeholder and Save would unshare the app.
  const open = () => {
    setHost(shown.host ?? "");
    setAud(shown.aud ?? "");
    setRole(shown.default_role);
    setError("");
    setEditing(true);
  };

  return (
    <Card>
      <Facts
        items={[
          ["Shared at", shown.host ? <code key="h">{shown.host}</code> : <span className="ui-none">not shared: only you open it</span>],
          shown.host ? ["Everyone else", DEFAULT_WORD[shown.default_role] ?? `Everyone with an account, as ${shown.default_role}`] : false,
          shown.roles.length > 0 && !editing && ["People", <Tags key="p">{shown.roles.map((r) => <Tag key={r.email}>{`${r.email} · ${r.role}`}</Tag>)}</Tags>],
        ]}
      />
      {error && <Banner tone="danger">{error}</Banner>}
      {!editing ? (
        <p><button type="button" className="link-btn" onClick={open} disabled={!access}>Change who can open it</button></p>
      ) : (
        <form
          className="apps-share"
          onSubmit={(e) => {
            e.preventDefault();
            // An audience tag belongs to its host: a new host with the tag left as it was names none, and the Board drops the old one's.
            const next = host.trim() || null;
            const tag = aud.trim() || null;
            const moved = next !== shown.host && tag === shown.aud;
            void write(() => appsApi.setAccess(app, { host: next, ...(moved ? {} : { aud: tag }), default_role: role }), "Sharing saved").then((ok) => ok && setEditing(false));
          }}
        >
          <Field label="Address" help="The host people open it at, like tracker.example.com. Leave empty to share with no one.">{(id, note) => <Input id={id} aria-describedby={note} value={host} onChange={(e) => setHost(e.target.value)} placeholder="tracker.example.com" inputMode="url" autoCapitalize="none" spellCheck={false} />}</Field>
          <Field label="Audience tag" help="Only when sign-in goes through Cloudflare Access or a front door: that host's audience tag. Leave empty for AidenHQ accounts.">{(id, note) => <Input id={id} aria-describedby={note} value={aud} onChange={(e) => setAud(e.target.value)} autoCapitalize="none" spellCheck={false} />}</Field>
          <Field label="Everyone else gets" help="Anyone with an account who has no role of their own.">{(id) => <Select id={id} value={role} options={DEFAULT_ROLES.some(([v]) => v === role) ? DEFAULT_ROLES : [...DEFAULT_ROLES, [role, role]]} onChange={setRole} />}</Field>
          <div className="apps-share-actions">
            <Button type="submit" disabled={busy}>Save</Button>
            <Button variant="quiet" onClick={() => setEditing(false)} disabled={busy}>Cancel</Button>
          </div>
        </form>
      )}
      {editing && (
        <div className="apps-people">
          {shown.roles.map((r) => (
            <div key={r.email} className="apps-person">
              <span>{r.email}</span>
              <Select aria-label={`Role of ${r.email}`} value={r.role} options={PERSON_ROLES.some(([v]) => v === r.role) ? PERSON_ROLES : [...PERSON_ROLES, [r.role, r.role]]} disabled={busy} onChange={(v) => void write(() => appsApi.setRole(app, r.email, v), `${r.email} is now ${v}`)} />
              <Button size="sm" variant="quiet" disabled={busy} onClick={() => void write(() => appsApi.setRole(app, r.email, null), shown.default_role === "blocked" ? `${r.email} can no longer open it` : `${r.email}'s own role is cleared: they now get the default, ${shown.default_role}`)} aria-label={`Clear the role of ${r.email}`}>Clear role</Button>
            </div>
          ))}
          {editing && (
            <form
              className="apps-person apps-person-add"
              onSubmit={(e) => {
                e.preventDefault();
                void write(() => appsApi.setRole(app, email, person), `${email.trim().toLowerCase()} added`).then((ok) => ok && setEmail(""));
              }}
            >
              <Input type="email" aria-label="Email of the person to add" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@example.com" required />
              <Select aria-label="Their role" value={person} options={PERSON_ROLES} onChange={setPerson} />
              <Button type="submit" disabled={busy || !email.trim()}>Add</Button>
            </form>
          )}
        </div>
      )}
    </Card>
  );
}
