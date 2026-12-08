// A time of day in the owner's `time_format` setting (kernel/settings.json): the web app's reading of it. Machine values (ISO instants, "HH:MM" inputs) stay 24-hour.
export type TimeFormat = "12h" | "24h";

/** The setting's value as a format: 12h unless the owner chose 24h. */
export const timeFormatOf = (v: unknown): TimeFormat => (v === "24h" ? "24h" : "12h");
