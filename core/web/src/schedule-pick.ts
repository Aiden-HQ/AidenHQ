// The plain schedule picker's two conversions: a cron line it can show, and the line a pick stands for. A line it cannot
// show exactly (several times a day, steps of minutes, named or listed months) is null and stays in the Custom box.
export type Every = "day" | "weekdays" | "week" | "month" | "hours";
/** `days`: 0 is Sunday. `date`: of the month. `hours`: the step of "every few hours", which runs at `minute` past. */
export type Pick = { every: Every; hour: number; minute: number; days: number[]; date: number; hours: number };

/** The steps that divide a day evenly. */
export const HOUR_STEPS = [1, 2, 3, 4, 6, 8, 12];
export const DEFAULT_PICK: Pick = { every: "day", hour: 9, minute: 0, days: [1], date: 1, hours: 2 };

const whole = (s: string, min: number, max: number) => (/^\d{1,2}$/.test(s) && Number(s) >= min && Number(s) <= max ? Number(s) : null);

/** A weekday field of numbers and ranges as sorted days, or null. */
function weekdays(field: string): number[] | null {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const [from = "", to = from, ...more] = part.split("-");
    const a = whole(from, 0, 7);
    const b = whole(to, 0, 7);
    if (more.length || a === null || b === null || a > b) return null;
    for (let d = a; d <= b; d++) out.add(d % 7);
  }
  return [...out].sort((a, b) => a - b);
}

export function cronToPick(cron: string): Pick | null {
  const [m = "", h = "", dom = "", month = "", dow = "", ...more] = cron.trim().split(/\s+/);
  const minute = whole(m, 0, 59);
  if (more.length || minute === null || month !== "*") return null;
  const anyDay = dom === "*" && dow === "*";
  const hours = h === "*" ? 1 : Number(/^\*\/(\d+)$/.exec(h)?.[1]);
  if (anyDay && HOUR_STEPS.includes(hours)) return { ...DEFAULT_PICK, every: "hours", minute, hours };
  const hour = whole(h, 0, 23);
  if (hour === null) return null;
  const at = { ...DEFAULT_PICK, hour, minute };
  if (anyDay) return at;
  if (dow === "*") {
    const date = whole(dom, 1, 31);
    return date === null ? null : { ...at, every: "month", date };
  }
  const days = dom === "*" ? weekdays(dow) : null;
  if (!days?.length) return null;
  return days.join() === "1,2,3,4,5" ? { ...at, every: "weekdays" } : { ...at, every: "week", days };
}

export function pickToCron(p: Pick): string {
  if (p.every === "hours") return `${p.minute} ${p.hours === 1 ? "*" : `*/${p.hours}`} * * *`;
  const at = `${p.minute} ${p.hour}`;
  if (p.every === "month") return `${at} ${p.date} * *`;
  return `${at} * * ${p.every === "day" ? "*" : p.every === "weekdays" ? "1-5" : [...p.days].sort((a, b) => a - b).join(",")}`;
}
