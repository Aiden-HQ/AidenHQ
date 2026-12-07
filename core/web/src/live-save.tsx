// A setting that saves where it is edited: one tap files the revision and the control shows "Saved · Undo" for 30 s. A stale
// base reads "Changed elsewhere" with the current value, never a bare reload. Used by an agent's fields and a module's
// settings; Settings' cards keep a draft and one Save bar.
import { useCallback, useEffect, useRef, useState } from "react";
import { HttpStatusError, SignInRequired, type RefusalBody } from "./kernel";
import "./live-save.css";
import { settingsApi, type Change } from "./kernel-settings";

const UNDO_MS = 30_000;

export interface Receipt {
  revision: string;
}

/** What a failed save says: a stale base names what changed it, anything else is the board's reason. */
const saveProblem = (e: unknown) =>
  e instanceof HttpStatusError && e.code === "stale_base" ? "Changed elsewhere. The latest value is shown." : e instanceof Error ? e.message : String(e);

/**
 * `save` files the changes and resolves true when they landed (`onChange` then refetches the page); `receipt` is the
 * revision Undo restores until it lapses; `error` is the last refusal. A 401 goes to `onSignIn`.
 */
export function useLiveSave(onChange: () => unknown, onSignIn?: () => void) {
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // The newer value a stale save found, so the caller can offer "Use theirs" and "Keep mine".
  const [conflict, setConflict] = useState<RefusalBody | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const fail = useCallback(
    (e: unknown) => {
      if (e instanceof SignInRequired) return onSignIn?.();
      setConflict(e instanceof HttpStatusError && e.code === "stale_base" ? e.body : null);
      setError(saveProblem(e));
    },
    [onSignIn],
  );
  /** Offers Undo for a revision filed elsewhere (an install). */
  const adopt = useCallback((revision: string) => {
    setReceipt({ revision });
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setReceipt(null), UNDO_MS);
  }, []);
  const save = useCallback(
    async (changes: Change[], page?: string) => {
      setBusy(true);
      setError("");
      setConflict(null);
      try {
        const r = await settingsApi.save(changes, page);
        adopt(r.revision);
        return true;
      } catch (e) {
        fail(e);
        return false;
      } finally {
        setBusy(false);
        await onChange();
      }
    },
    [adopt, fail, onChange],
  );
  const undo = useCallback(async () => {
    if (!receipt) return;
    setBusy(true);
    try {
      await settingsApi.undo(receipt.revision);
      setReceipt(null);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
      await onChange();
    }
  }, [receipt, fail, onChange]);
  return { save, adopt, undo, fail, receipt, error, busy, conflict, clear: () => (setError(""), setConflict(null)) };
}

/** "Saved · Undo" (and the last refusal, if any) beside the control that was just saved. */
export function SavedReceipt({ live }: { live: Pick<ReturnType<typeof useLiveSave>, "receipt" | "undo" | "error" | "busy"> }) {
  if (live.error) return <span className="live-note live-bad" role="alert">{live.error}</span>;
  if (!live.receipt) return null;
  return (
    <span className="live-note" role="status">
      Saved ·{" "}
      <button type="button" className="link-btn" disabled={live.busy} onClick={() => void live.undo()}>
        Undo
      </button>
    </span>
  );
}
