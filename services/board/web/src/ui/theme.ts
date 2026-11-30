// The board's theme choice: this browser's own preference, never an instance setting. Light or dark is kept in localStorage and
// forced as data-theme on <html> (tokens.css); System keeps neither and follows the device. public/theme.js applies the saved
// choice before first paint; the colours below are the theme-color metas in index.html.
import { useSyncExternalStore } from "react";

export type Theme = "system" | "light" | "dark";
export const THEMES: readonly (readonly [Theme, string])[] = [["system", "System"], ["light", "Light"], ["dark", "Dark"]];

const KEY = "aidenhq.theme";
const BAR = { light: "#f6f5f2", dark: "#000000" };
const listeners = new Set<() => void>();

export function getTheme(): Theme {
  try {
    const t = localStorage.getItem(KEY);
    return t === "light" || t === "dark" ? t : "system";
  } catch {
    return "system";
  }
}

export function setTheme(t: Theme) {
  try {
    if (t === "system") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, t);
  } catch {}
  const root = document.documentElement;
  if (t === "system") delete root.dataset.theme;
  else root.dataset.theme = t;
  document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]').forEach((m) => (m.content = BAR[t === "system" ? (m.media.includes("dark") ? "dark" : "light") : t]));
  listeners.forEach((l) => l());
}

/** The theme in force: the chosen one, else the device's. */
export const resolvedTheme = (): "light" | "dark" => {
  const t = getTheme();
  return t === "system" ? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light") : t;
};

export const onThemeChange = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));

export const useTheme = () => useSyncExternalStore(onThemeChange, getTheme);
