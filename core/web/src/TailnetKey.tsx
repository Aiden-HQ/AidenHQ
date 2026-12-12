// Board access › Tailnet key: the Tailscale auth key a switch to Tailnet joins with, so a server that is not on a tailnet yet can
// switch without a shell on it. It goes to the vault and is never shown again; the row only says whether one is kept.
import { useEffect, useState } from "react";
import { accessApi } from "./kernel-access";
import { Button, Input, StatusDot } from "./ui";
import { errText } from "./util";

export function TailnetKey() {
  const [kept, setKept] = useState<boolean | null>(null);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState("");
  // A key is only ever added here, so a read that lands late never takes the set state back.
  useEffect(() => void accessApi.tailnetKey().then((r) => setKept((k) => k || r.set), () => setKept((k) => k)), []);
  async function save() {
    setBusy(true);
    setSaid("");
    try {
      await accessApi.saveTailnetKey(key.trim());
      setKey("");
      setKept(true);
      setSaid("Saved. Switch Board access to Tailnet to use it.");
    } catch (e) {
      // A refusal and a lost answer read alike here: the status beside the field says what is kept.
      setSaid(errText(e));
      void accessApi.tailnetKey().then((r) => setKept((k) => k || r.set), () => {});
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="st-group">
      <header className="st-group-head"><h2>Tailnet key</h2></header>
      <div className="st-rows">
        <div className="st-key-row">
          <div className="ui-field-row-text">
            <b>Tailscale auth key</b>
            <span>Lets this server join your tailnet when you switch Board access to Tailnet. Kept in the vault; never shown again.</span>
          </div>
          <form className="st-key-form" autoComplete="off" onSubmit={(e) => (e.preventDefault(), key.trim() && void save())}>
            {kept !== null && <StatusDot tone={kept ? "ok" : "idle"}>{kept ? "Set" : "Not set"}</StatusDot>}
            <Input type="password" autoComplete="off" spellCheck={false} aria-label="Tailscale auth key" placeholder="tskey-auth-…" value={key} maxLength={512} onChange={(e) => setKey(e.target.value)} />
            <Button type="submit" variant="primary" disabled={busy || !key.trim()}>{busy ? "Saving…" : kept ? "Replace key" : "Save key"}</Button>
          </form>
          {said && <p className="st-hint" role="status">{said}</p>}
        </div>
      </div>
    </section>
  );
}
