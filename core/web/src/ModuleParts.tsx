// Shared by the Modules list, Hire and a module's page: a module's state in one word, who published it, and the on/off switch
// with its turn-off confirm. On and off is the `module` setting, saved live with Undo; turning on takes with it what the
// add-on needs, in one save, after the owner has read what each of them gets.
import { useState } from "react";
import { ADDON_STATE } from "../../sdk/src/state-names";
import { useLiveSave } from "./live-save";
import type { Change } from "./kernel-settings";
import type { ModuleRow, TurnOn } from "./kernel-modules";
import { andList } from "./shared/library-title";
import { Banner, Button, Dialog, Disclosure, StatusDot, Switch, type StatusTone } from "./ui";
import "./library.css";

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

/** What turning a module on needs to know of it. */
type Turnable = Pick<ModuleRow, "name" | "title" | "rev" | "turnOnNote" | "turnOn"> & { source?: ModuleRow["source"] };

const on = (module: string, source: unknown, base: number): Change => ({ subject: { kind: "module", module }, value: { on: true, ...(source ? { source } : {}) }, base });
/** The one save that turns `m` on: with it, everything it needs (each at its own pin and revision). */
export const turnOnChanges = (m: Turnable): Change[] => [on(m.name, m.source, m.rev), ...(m.turnOn?.also ?? []).map((n) => on(n.name, n.source, n.rev))];

/** The first add-on of `also` that can't be turned on, said in full with the way to fix it. */
export function turnOnBlock(title: string, also: TurnOn["also"]): { why: string; href: string; fix: string } | undefined {
  const stuck = also.find((n) => n.unavailable);
  if (!stuck) return undefined;
  const missing = stuck.unavailable === "which isn't installed";
  return {
    why: `${title} needs ${stuck.title}, ${stuck.unavailable}. ${missing ? "Add it first" : "Fix it first"}, then turn this on.`,
    href: missing ? "#/agents/add" : `#/agents/modules/${stuck.name}`,
    fix: missing ? "Browse add-ons" : `Open ${stuck.title}`,
  };
}

/** What else goes on: what each is, then behind one fold everything they get (open when nobody has vouched for one), and what still has to be connected. */
export function AlsoTurnsOn({ turnOn }: { turnOn: TurnOn }) {
  const many = turnOn.also.length > 1;
  return (
    <>
      {turnOn.also.length > 0 && (
        <section className="also-on" aria-label="Also turns on">
          <p><b>Also turns on {andList(turnOn.also.map((n) => n.title))}</b>, which {many ? "are" : "is"} needed.</p>
          {turnOn.also.map((n) => (
            <div key={n.name}>
              <h3 className="lib-h">{n.title}</h3>
              {n.description && <p>{n.description}</p>}
              {n.note && <p>{n.note}</p>}
            </div>
          ))}
          <Disclosure summary={many ? "What they can do" : "What it can do"} defaultOpen={turnOn.also.some((n) => n.thirdParty)}>
            {turnOn.also.map((n) => (
              <div key={n.name}>
                {many && <h3 className="lib-h">{n.title}</h3>}
                {n.access.length ? <ul>{n.access.map((line) => <li key={line}>{line}</li>)}</ul> : <p className="mod-none">{n.note ? "Nothing more than said above." : "Nothing beyond its own settings."}</p>}
              </div>
            ))}
          </Disclosure>
        </section>
      )}
      {turnOn.connect.length > 0 && <p><a href="#/connections">{andList(turnOn.connect)} {turnOn.connect.length > 1 ? "need" : "needs"} connecting next.</a></p>}
    </>
  );
}

/**
 * The switch for one module at a time. Turning on files at once; turning off asks first (its agents and connections stop).
 * `live` is the receipt to show beside the list ("Saved · Undo"); `dialog` goes anywhere in the page.
 */
export function useModuleSwitch(reload: () => unknown) {
  const live = useLiveSave(reload);
  const [ask, setAsk] = useState<ModuleRow | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [starting, setStarting] = useState<{ module: Turnable; run: () => unknown } | null>(null);
  const flip = async (m: ModuleRow, next: boolean) => {
    setBusy(m.name);
    // The route keeps the module's pinned source with the value; `base` is the revision the page showed.
    await live.save(next ? turnOnChanges(m) : [{ subject: { kind: "module", module: m.name }, value: { on: false, ...(m.source ? { source: m.source } : {}) }, base: m.rev }]);
    setBusy(null);
  };
  /** Every way of turning a module on: `run` happens at once, or after the owner has read its `turn_on_note` and what else it turns on. */
  const turnOn = (m: Turnable, run: () => unknown) => (m.turnOnNote || m.turnOn?.also.length || m.turnOn?.connect.length ? setStarting({ module: m, run }) : void run());
  const block = starting && turnOnBlock(starting.module.title, starting.module.turnOn?.also ?? []);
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
          {block ? (
            <Button variant="primary" onClick={() => ((location.hash = block.href), setStarting(null))}>{block.fix}</Button>
          ) : (
            <Button variant="primary" onClick={() => (void starting?.run(), setStarting(null))}>{starting?.module.turnOn?.also.length ? "Turn on all" : "Turn on"}</Button>
          )}
        </>
      }
    >
      {block ? (
        <Banner tone="danger">{block.why} Nothing has been turned on.</Banner>
      ) : (
        <>
          {starting?.module.turnOnNote && <p>{starting.module.turnOnNote}</p>}
          {starting?.module.turnOn && <AlsoTurnsOn turnOn={starting.module.turnOn} />}
        </>
      )}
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
      {ask && ask.neededBy.length > 0 && <p><b>{andList(ask.neededBy)} {ask.neededBy.length > 1 ? "need" : "needs"} {ask.title}</b> and {ask.neededBy.length > 1 ? "stay" : "stays"} on, but may not work without it.</p>}
    </Dialog>
    </>
  );
  return { live, switchFor, turnOn, dialog };
}
