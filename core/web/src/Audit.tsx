// Settings › System › Audit log: the event log's person actions, newest first, with filters for person, action and dates.
// The page is the owner's alone (the board's gate admits no other role); an operator's action has no board account.
import { useCallback, useEffect, useRef, useState } from "react";
import { auditApi, type AuditRead, type AuditRow } from "./kernel-audit";
import { SignInRequired } from "./kernel";
import { Page } from "./settings-ui";
import { Banner, Button } from "./ui";
import { agoLabel, stamp, when } from "./util";
import "./settings.css";

const LIMIT = 100;

const ACTION_NAMES: Record<string, string> = {
  "account.member_added": "Member added",
  "account.invited": "Invitation made",
  "account.disabled": "Account turned off",
  "account.enabled": "Account turned on",
  "account.authenticator_reset": "Authenticator reset",
  "account.password_link": "Password link made",
  "account.password_changed": "Password changed",
  "account.session_revoked": "Session revoked",
  "account.mcp_client_revoked": "MCP client access revoked",
  "connection.connect_started": "Connect started",
  "connection.disconnected": "Connection disconnected",
  "connection.added": "Connection added",
  "connection.changed": "Connection changed",
  "connection.removed": "Connection removed",
  "app.access": "App sharing changed",
  "app.role": "App role changed",
  "decision.made": "Decision",
  "settings.changed": "Setting saved",
  "comment.added": "Comment",
  "ops.audit": "Operator action",
};

const actionLabel = (kind: string) => ACTION_NAMES[kind] ?? kind.replace(/[._]/g, " ").replace(/^\w/, (c) => c.toUpperCase());
const personLabel = (r: AuditRow) => (r.action === "ops.audit" ? "Operator" : r.person ? r.person.name : "—");
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
// The date inputs are the viewer's own days; the API compares instants, so send each day's local boundaries.
const dayStart = (d: string) => new Date(`${d}T00:00:00`).toISOString();
const dayEnd = (d: string) => {
  const next = new Date(`${d}T00:00:00`);
  next.setDate(next.getDate() + 1);
  return next.toISOString();
};

export function AuditView({ onSignIn }: { onSignIn: () => void }) {
  const [data, setData] = useState<AuditRead | null>(null);
  const [rows, setRows] = useState<AuditRow[]>([]);
  const [person, setPerson] = useState("");
  const [action, setAction] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(false);
  const seq = useRef(0);

  const load = useCallback(
    async (after?: string) => {
      const mine = ++seq.current;
      setLoading(true);
      try {
        const r = await auditApi.read({
          person,
          action,
          ...(from ? { from: dayStart(from) } : {}),
          ...(to ? { to: dayEnd(to) } : {}),
          ...(after ? { after } : {}),
          limit: LIMIT,
        });
        if (mine !== seq.current) return;
        setData(r);
        setRows((old) => (after ? [...old, ...r.rows] : r.rows));
        setMore(r.rows.length === LIMIT);
        setError("");
      } catch (e) {
        if (mine !== seq.current) return;
        if (e instanceof SignInRequired) onSignIn();
        else setError(message(e));
      } finally {
        if (mine === seq.current) setLoading(false);
      }
    },
    [person, action, from, to, onSignIn],
  );

  useEffect(() => void load(), [load]);

  const people = data?.people ?? [];
  const actions = data?.actions ?? [];
  const hasFilters = person !== "" || action !== "" || from !== "" || to !== "";

  return (
    <Page title="Audit log" sub="Every person's action on the board, newest first.">
      <p className="st-hint">This log keeps the event log's {data?.windowDays ?? 14}-day window.</p>
      <div className="st-audit-filters">
        <label className="st-audit-filter">
          <span>Person</span>
          <select value={person} onChange={(e) => setPerson(e.target.value)} aria-label="Person">
            <option value="">Everyone</option>
            {people.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.email})</option>)}
          </select>
        </label>
        <label className="st-audit-filter">
          <span>Action</span>
          <select value={action} onChange={(e) => setAction(e.target.value)} aria-label="Action">
            <option value="">All actions</option>
            {actions.map((a) => <option key={a} value={a}>{actionLabel(a)}</option>)}
          </select>
        </label>
        <label className="st-audit-filter">
          <span>From</span>
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="From date" />
        </label>
        <label className="st-audit-filter">
          <span>To</span>
          <input type="date" value={to} onChange={(e) => setTo(e.target.value)} aria-label="To date" />
        </label>
      </div>
      {error && <Banner tone="danger">Couldn't load the audit log: {error}.</Banner>}
      <div className="st-audit-wrap">
        <table className="st-audit">
          <thead>
            <tr><th>Time</th><th>Person</th><th>Action</th><th>Target</th><th>Detail</th></tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.position}>
                <td className="st-audit-time" title={stamp(r.at)}>
                  <span>{when(r.at)}</span>
                  <small>{agoLabel(r.at)}</small>
                </td>
                <td>{personLabel(r)}</td>
                <td>{actionLabel(r.action)}</td>
                <td>{r.target || "—"}</td>
                <td>{r.detail || "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {loading && rows.length === 0 && <p className="st-empty">Loading…</p>}
        {!loading && rows.length === 0 && <p className="st-empty">{hasFilters ? "No actions match these filters." : "No actions in this window yet."}</p>}
      </div>
      {more && (
        <div className="st-audit-more">
          <Button size="sm" disabled={loading} onClick={() => void load(rows[rows.length - 1]?.position)}>
            {loading ? "Loading…" : "Load more"}
          </Button>
        </div>
      )}
    </Page>
  );
}
