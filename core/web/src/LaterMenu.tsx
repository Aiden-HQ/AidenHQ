// Later: puts a row off Home until a day the owner picks (08:00 that day in the board's timezone). One menu for every
// Home row and drawer, so the word, the presets and the date step read the same everywhere.
import { useRef, useState } from "react";
import { DateForm, Popover } from "./components";
import { dayDate, snoozeOptions, todayIn } from "./util";

/** The instant it is `hour`:00 on `date` in `zone` (an ISO string the kernel takes as `until`). */
export function localInstant(date: string, hour: number, zone: string): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const guess = Date.UTC(y, m - 1, d, hour);
  const offset = (at: number) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }).formatToParts(at).map((x) => [x.type, Number(x.value)]));
    return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!) - at;
  };
  // A zone's offset changes at DST: read it at the guess, then again at the corrected instant.
  const first = guess - offset(guess);
  return new Date(guess - offset(first)).toISOString();
}

export function LaterMenu({ timezone, onPick, className, disabled }: { timezone: string; onPick: (date: string) => void; className?: string; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const [picking, setPicking] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const today = todayIn(timezone);
  const pick = (d: string) => (setOpen(false), onPick(d));
  return (
    <div className={`menu-wrap${open ? " open" : ""}`}>
      <button ref={ref} type="button" className={className ?? "btn quiet"} title="Hide it from Home until a day you pick" disabled={disabled} onClick={(e) => (e.stopPropagation(), setOpen(!open), setPicking(false))}>
        Later
      </button>
      {open && (
        <Popover anchor={ref.current} onClose={() => setOpen(false)} stop>
          <div className="menu-head">Back on Home</div>
          {snoozeOptions(today).map((o) => (
            <button key={o.label} type="button" role="menuitem" onClick={() => pick(o.date)}>
              <span>{o.label}</span>
              <span className="menu-hint">{dayDate(o.date)}</span>
            </button>
          ))}
          {picking ? (
            <DateForm today={today} action="Later" onPick={pick} />
          ) : (
            <button type="button" role="menuitem" onClick={() => setPicking(true)}>
              <span>Pick a date…</span>
            </button>
          )}
        </Popover>
      )}
    </div>
  );
}
