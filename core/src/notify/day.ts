// The owner's day, in the owner's time zone: the 9:00 digest and the per-task notice limit count from it.

// The wall clock in `timeZone` at instant `t`, as if it were UTC.
function wall(t: number, timeZone: string): { at: number; midnight: number } {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(new Date(t))
      .map((x) => [x.type, Number(x.value)]),
  );
  const [y, m, d] = [p["year"] ?? 1970, (p["month"] ?? 1) - 1, p["day"] ?? 1];
  return { at: Date.UTC(y, m, d, p["hour"] ?? 0, p["minute"] ?? 0, p["second"] ?? 0), midnight: Date.UTC(y, m, d) };
}

/** The UTC instant the owner's day began, at the zone's offset at that midnight (DST changes included). */
export function startOfDay(now: Date, timeZone: string): Date {
  const t = Math.floor(now.getTime() / 1000) * 1000;
  const { at, midnight } = wall(t, timeZone);
  const guess = midnight - (at - t);
  return new Date(midnight - (wall(guess, timeZone).at - guess));
}
