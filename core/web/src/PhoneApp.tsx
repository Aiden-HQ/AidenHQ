// Settings' Phone app card: install AidenHQ on a phone or desktop, turn on its notifications, and see which devices get them.
import { useCallback, useEffect, useState } from "react";
import { SignInRequired, api } from "./api";
import { hereId, platformOf, preparePush, pushSupported, removeDevice, standalone, subscribeHere, type Prepared } from "./phone";
import type { PushDevice } from "./types";
import { agoLabel } from "./util";
import { Button, FieldRow, Input, StatusDot } from "./ui";

const INSTALL = {
  ios: "Open this page in Safari, tap Share, then Add to Home Screen. Open AidenHQ from the Home Screen to turn on notifications.",
  android: "In Chrome, open the menu and tap Install app (or Add to Home screen).",
  desktop: "In Chrome or Edge, click the install icon in the address bar. Safari: File, Add to Dock.",
} as const;

export function PhoneApp({ owner, onSignIn }: { owner: boolean; onSignIn: () => void }) {
  const platform = platformOf();
  const app = standalone();
  const [prepared, setPrepared] = useState<Prepared | null>(null);
  const [devices, setDevices] = useState<PushDevice[] | null>(null);
  const [off, setOff] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const supported = pushSupported();
  // iOS subscribes only from an installed app.
  const needsInstall = platform === "ios" && !app;

  const fail = useCallback((e: unknown) => (e instanceof SignInRequired ? onSignIn() : setNote((e as Error).message)), [onSignIn]);
  // The worker and the key load now, so the tap below can subscribe at once (iOS needs the subscribe call to come from the tap).
  const refused = useCallback((e: unknown) => (e instanceof SignInRequired ? onSignIn() : setOff((e as { status?: number }).status === 503 ? "Push notifications aren't set up on this server." : (e as Error).message)), [onSignIn]);
  useEffect(() => {
    if (!owner) return;
    // Any browser lists the enrolled devices; only one that can subscribe loads the worker for the tap.
    if (!supported || needsInstall) return void api.push().then((l) => setDevices(l.devices), refused);
    preparePush().then((p) => (setPrepared(p), setDevices(p.devices)), refused);
  }, [owner, supported, needsInstall, refused]);

  const reload = () => api.push().then((l) => setDevices(l.devices), fail);
  const turnOn = () => {
    if (!prepared || busy) return;
    setBusy(true);
    setNote("");
    // The subscribe starts here, inside the tap.
    subscribeHere(prepared).then(reload, fail).finally(() => setBusy(false));
  };
  const remove = (id: string) => void removeDevice(id).then(reload, fail);
  // The device being renamed, and the name typed so far.
  const [renaming, setRenaming] = useState<{ id: string; label: string } | null>(null);
  const rename = () => {
    if (!renaming || !renaming.label.trim()) return;
    setBusy(true);
    api.pushRename(renaming.id, renaming.label.trim()).then(() => (setRenaming(null), reload()), fail).finally(() => setBusy(false));
  };
  const test = () => {
    setBusy(true);
    setNote("");
    api.notifyTest("channel-push").then((r) => (void reload(), setNote(r.sent ? "Sent to the devices above. It should arrive on at least one in a moment." : r.reason ?? "Nothing was sent to the devices above: turn notifications on first.")), fail).finally(() => setBusy(false));
  };

  const here = hereId();
  const onHere = Boolean(here && devices?.some((d) => d.id === here));
  const state = !owner ? "Only the owner turns on notifications." : off || (!supported ? "This browser can't show notifications." : needsInstall ? "Add AidenHQ to your Home Screen first." : "");

  const hasDevices = Boolean(devices && devices.length > 0);
  return (
    <div className="st-card-wrap">
      <header className="st-group-head">
        <h2>Phone app</h2>
        <span className="st-group-hint">Install AidenHQ and get notified when something needs you.</span>
      </header>
      <div className="st-card">
        <FieldRow title="Install" help={INSTALL[platform]}>
          {app && <StatusDot tone="ok">Installed</StatusDot>}
        </FieldRow>
        <FieldRow title="Notifications" help={state || "Approvals arrive with Approve and Reject buttons where your phone shows them."}>
          {!state && (onHere ? <StatusDot tone="ok">On for this device</StatusDot> : <Button variant="primary" disabled={!prepared || busy} onClick={turnOn}>Turn on notifications</Button>)}
        </FieldRow>
        {devices?.map((d) => (
          <FieldRow key={d.id} title={renaming?.id === d.id ? <label htmlFor={`rename-${d.id}`}>Name this device</label> : d.label || "Device"} help={`${d.id === here ? "This device" : "Another device"} · ${d.last_ok ? `Last delivered ${agoLabel(d.last_ok)}` : "Nothing delivered yet"}`}>
            {renaming?.id === d.id ? (
              <form className="ph-rename" onSubmit={(e) => (e.preventDefault(), rename())}>
                <Input id={`rename-${d.id}`} value={renaming.label} maxLength={80} autoFocus onChange={(e) => setRenaming({ id: d.id, label: e.target.value })} />
                <Button variant="primary" type="submit" disabled={busy || !renaming.label.trim()}>Save name</Button>
                <Button variant="quiet" type="button" onClick={() => setRenaming(null)}>Cancel</Button>
              </form>
            ) : (
              <>
                <Button variant="quiet" onClick={() => setRenaming({ id: d.id, label: d.label })}>Rename</Button>
                <Button variant="quiet" onClick={() => remove(d.id)}>Remove</Button>
              </>
            )}
          </FieldRow>
        ))}
        {hasDevices && (
          <FieldRow title="Test these devices" help={note || "A notification to every device above only. Telegram, Slack and the other chat channels have their own test in the channel list below."}>
            <Button disabled={busy} onClick={test}>Test these devices</Button>
          </FieldRow>
        )}
        {note && !hasDevices && <FieldRow title={note} />}
      </div>
    </div>
  );
}
