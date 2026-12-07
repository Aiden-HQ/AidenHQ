import { useState } from "react";
import { api } from "../../api";
import { QUERIES, useQuery } from "../../queries";
import { Banner, Button, Card, Facts, Field, Input, Select, Tag, Tags } from "../../ui";
import type { AppAccess } from "./data";

const DEFAULT_ROLES = [["blocked", "No one"], ["member", "Members"], ["viewer", "Viewers"]] as const;
const PERSON_ROLES = [["member", "Member"], ["viewer", "Viewer"], ["admin", "Admin"], ["blocked", "Blocked"]] as const;
const DEFAULT_WORD: Record<string, string> = { blocked: "No one else", member: "Everyone with an account, as a member", viewer: "Everyone with an account, as a viewer" };

/**
 * Who may open one app besides you: the address it is shared at, what everyone with an account gets, and the people with a
 * role of their own. The owner's own session writes these rows (the Board's /api/apps/:app/access); the gate reads them.
 */
export function Sharing({ app, access, toast }: { app: string; access?: AppAccess; toast: (t: string) => void }) {
  const { reload } = useQuery(QUERIES.appAccess);
  const [editing, setEditing] = useState(false);
  const shown: AppAccess = access ?? { app, host: null, aud: null, default_role: "blocked", roles: [] };
  const [host, setHost] = useState("");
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
      await reload();
      toast(said);
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }
  const open = () => {
    setHost(shown.host ?? "");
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
          shown.roles.length > 0 && ["People", <Tags key="p">{shown.roles.map((r) => <Tag key={r.email}>{`${r.email} · ${r.role}`}</Tag>)}</Tags>],
        ]}
      />
      {error && <Banner tone="danger">{error}</Banner>}
      {!editing ? (
        <p><button type="button" className="link-btn" onClick={open}>Change who can open it</button></p>
      ) : (
        <form
          className="apps-share"
          onSubmit={(e) => {
            e.preventDefault();
            void write(() => api.setAppAccess(app, { host: host.trim() || null, default_role: role }), "Sharing saved").then((ok) => ok && setEditing(false));
          }}
        >
          <Field label="Address" help="The host people open it at, like tracker.example.com. Leave empty to share with no one.">{(id, note) => <Input id={id} aria-describedby={note} value={host} onChange={(e) => setHost(e.target.value)} placeholder="tracker.example.com" inputMode="url" autoCapitalize="none" spellCheck={false} />}</Field>
          <Field label="Everyone else gets" help="Anyone with an account who has no role of their own.">{(id) => <Select id={id} value={role} options={DEFAULT_ROLES} onChange={setRole} />}</Field>
          <div className="apps-share-actions">
            <Button variant="primary" type="submit" disabled={busy}>Save</Button>
            <Button variant="quiet" onClick={() => setEditing(false)} disabled={busy}>Cancel</Button>
          </div>
        </form>
      )}
      {(editing || shown.roles.length > 0) && (
        <div className="apps-people">
          {shown.roles.map((r) => (
            <div key={r.email} className="apps-person">
              <span>{r.email}</span>
              <Select aria-label={`Role of ${r.email}`} value={r.role} options={PERSON_ROLES.some(([v]) => v === r.role) ? PERSON_ROLES : [...PERSON_ROLES, [r.role, r.role]]} disabled={busy} onChange={(v) => void write(() => api.setAppRole(app, r.email, v), `${r.email} is now ${v}`)} />
              <Button size="sm" variant="quiet" disabled={busy} onClick={() => void write(() => api.setAppRole(app, r.email, null), `${r.email} removed`)} aria-label={`Remove ${r.email}`}>Remove</Button>
            </div>
          ))}
          {editing && (
            <form
              className="apps-person apps-person-add"
              onSubmit={(e) => {
                e.preventDefault();
                void write(() => api.setAppRole(app, email, person), `${email.trim().toLowerCase()} added`).then((ok) => ok && setEmail(""));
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
