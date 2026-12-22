// Shared by the Modules list, Hire and a module's page: a module's state in one word, who published it, and the on/off switch
// with its turn-off confirm. On and off is the `module` setting, saved live with Undo.
import { useState } from "react";
import { ADDON_STATE } from "../../sdk/src/state-names";
import { useLiveSave } from "./live-save";
import type { ModuleRow } from "./kernel-modules";
import { Banner, Button, Dialog, StatusDot, Switch, type StatusTone } from "./ui";

/** "Official", "Local", or the marketplace a third-party module comes from. */
export const publisher = (m: Pick<ModuleRow, "tier" | "source">) =>
  m.tier === "official" ? "Official" : m.tier === "local" ? "Local" : `Third party${m.source && "marketplace" in m.source ? `, ${m.source.marketplace}` : ""}`;

/** The commit a module is pinned at, shortened, for the details fold. */
export const pinned = (m: Pick<ModuleRow, "source">) => (m.source ? m.source.sha.slice(0, 10) : null);

/** A module's state in one tone and word: refused with its reason, on but not running, on, or off. */
export function moduleState(m: Pick<ModuleRow, "on" | "running" | "why">): { tone: StatusTone; word: string } {
  if (m.why) return { tone: "failed", word: ADDON_STATE.cantRun };
  if (m.on && !m.running) return { tone: "needs", word: "Starting or stopped" };
  // Turned off, but its service keeps running until the updater applies the change.
  if (!m.on && m.running) return { tone: "needs", word: "Turning off" };
  return m.on ? { tone: "working", word: ADDON_STATE.on } : { tone: "done", word: ADDON_STATE.off };
}

/** A marketplace advisory against the commit a module runs at: said at the top, with its details. The fix is an ordinary update; nothing changes by itself. */
export function AdvisoryBanner({ m, a }: { m: Pick<ModuleRow, "name" | "title">; a: ModuleRow["advisories"][number] }) {
  const details = a.url.startsWith("https://") ? a.url : "";
  return (
    <Banner tone={a.severity === "high" || a.severity === "critical" ? "danger" : "warn"} action={<>{details && <a className="btn" href={details} target="_blank" rel="noreferrer noopener">Details</a>}<a className="btn" href={`#/agents/modules/${m.name}`}>{a.fixed ? "Review the fix" : "Open it"}</a></>}>
      <b>Security advisory for {m.title} ({a.severity}).</b> {a.summary}
    </Banner>
  );
}

export function ModuleStatus({ s }: { s: { tone: StatusTone; word: string } }) {
  return <StatusDot tone={s.tone}>{s.word}</StatusDot>;
}

/**
 * The switch for one module at a time. Turning on files at once; turning off asks first (its agents and connections stop).
 * `live` is the receipt to show beside the list ("Saved · Undo"); `dialog` goes anywhere in the page.
 */
export function useModuleSwitch(reload: () => unknown) {
  const live = useLiveSave(reload);
  const [ask, setAsk] = useState<ModuleRow | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [starting, setStarting] = useState<{ module: ModuleRow; run: () => unknown } | null>(null);
  const flip = async (m: ModuleRow, on: boolean) => {
    setBusy(m.name);
    // The route keeps the module's pinned source with the value; `base` is the revision the page showed.
    await live.save([{ subject: { kind: "module", module: m.name }, value: { on, ...(m.source ? { source: m.source } : {}) }, base: m.rev }]);
    setBusy(null);
  };
  /** Every way of turning a module on: `run` happens at once, or after the owner has read its `turn_on_note`. */
  const turnOn = (m: ModuleRow, run: () => unknown) => (m.turnOnNote ? setStarting({ module: m, run }) : void run());
  const switchFor = (m: ModuleRow) => (
    <Switch on={m.on} label={`${m.title}: ${m.on ? "on" : "off"}`} danger disabled={busy === m.name} onChange={(v) => (v ? turnOn(m, () => flip(m, true)) : setAsk(m))} />
  );
  const dialog = (
    <>
    <Dialog
      open={starting !== null}
      onClose={() => setStarting(null)}
      title={`Turn on ${starting?.module.title ?? ""}?`}
      actions={
        <>
          <Button variant="quiet" onClick={() => setStarting(null)}>Cancel</Button>
          <Button variant="primary" onClick={() => (void starting?.run(), setStarting(null))}>Turn on</Button>
        </>
      }
    >
      <p>{starting?.module.turnOnNote}</p>
    </Dialog>
    <Dialog
      open={ask !== null}
      onClose={() => setAsk(null)}
      title={`Turn off ${ask?.title ?? ""}?`}
      actions={
        <>
          <Button variant="quiet" onClick={() => setAsk(null)}>Cancel</Button>
          <Button variant="primary" onClick={() => (ask && void flip(ask, false), setAsk(null))}>Turn off</Button>
        </>
      }
    >
      <p>Its agents, routines and connections stop. Their tasks and the add-on's data are kept, and turning it back on resumes. You can undo this for 30 seconds.</p>
      {ask && ask.neededBy.length > 0 && <p><b>Also stops {ask.neededBy.join(", ")}:</b> {ask.neededBy.length > 1 ? "they need" : "it needs"} {ask.title}.</p>}
    </Dialog>
    </>
  );
  return { live, switchFor, turnOn, dialog };
}
