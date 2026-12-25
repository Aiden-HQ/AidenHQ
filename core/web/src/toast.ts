// The board's toasts: short notes after an action, some with one action (Undo). Any view says one with `toast`; App's Frame draws
// the newest three, each leaving after a few seconds (longer with an action, to give it time).
import { useSyncExternalStore } from "react";

export type ToastAction = { label: string; run: () => void };
type Shown = { id: number; text: string; action?: ToastAction; /** Sliding out (shell.css .toast.leaving), removed a moment later. */ leaving?: boolean };

let shown: Shown[] = [];
const listeners = new Set<() => void>();
const set = (next: Shown[]) => {
  shown = next;
  for (const f of listeners) f();
};

export function toast(text: string, action?: ToastAction) {
  const id = Date.now() + Math.random();
  set([...shown.slice(-2), { id, text, action }]);
  setTimeout(() => {
    set(shown.map((x) => (x.id === id ? { ...x, leaving: true } : x)));
    setTimeout(() => set(shown.filter((x) => x.id !== id)), 160);
  }, action ? 7000 : 3500);
}

/** Takes a toast away at once (its action ran). */
export const dismissToast = (id: number) => set(shown.filter((x) => x.id !== id));

const subscribe = (f: () => void) => {
  listeners.add(f);
  return () => void listeners.delete(f);
};
/** The toasts on screen now, oldest first. */
export const toastsNow = () => shown;
export const useToasts = () => useSyncExternalStore(subscribe, toastsNow);
