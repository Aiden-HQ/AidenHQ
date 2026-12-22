// A setting that saves where it is edited: one tap files the revision and the control shows "Saved · Undo" for 30 s. A stale
// base reads "Changed elsewhere" with the current value, never a bare reload. Used by an agent's fields and a module's
// settings; Settings' cards keep a draft and one Save bar.
import { useCallback, useEffect, useRef, useState } from "react";
import { HttpStatusError, type RefusalBody } from "./kernel";
import "./live-save.css";
import { settingsApi, type Change } from "./kernel-settings";
import { errText } from "./util";

const UNDO_MS = 30_000;

export interface Receipt {
  revision: string;
}

/** What a failed save says: a stale base names what changed it, anything else is the board's reason. */
const saveProblem = (e: unknown) =>
  e instanceof HttpStatusError && e.code === "stale_base" ? "Changed elsewhere. The latest value is shown." : errText(e);

/**
 * `save` files the changes and resolves their revision when they landed, else false (`onChange` then refetches the page); `receipt` is the
 * revision Undo restores until it lapses; `error` is the last refusal.
 */
export function useLiveSave(onChange: () => unknown) {
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // The newer value a stale save found, so the caller can offer "Use theirs" and "Keep mine".
  const [conflict, setConflict] = useState<RefusalBody | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const fail = useCallback(
    (e: unknown) => {
      setConflict(e instanceof HttpStatusError && e.code === "stale_base" ? e.body : null);
      setError(saveProblem(e));
    },
    [],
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
        return r.revision;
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

/** One text field as its page shows it: the text and the revision that text was read at. */
type FieldSource = { key: string; value: string; base: number };
type Draft = { draft: string; value: string; base: number };

/**
 * The drafts of text fields that save on the revision they were read at. An untouched field follows the page (a refresh, an
 * Undo); an edited one keeps its own text and original revision, and when the page moves on without matching it the field is a
 * conflict: Keep mine saves the draft on the new revision, Use theirs takes the page's text. Each field decides alone.
 */
export function useFieldDrafts(sources: FieldSource[]) {
  const [held, setHeld] = useState<Record<string, Draft>>({});
  const viewOf = (h: Draft | undefined, s: FieldSource) => {
    const d = h ?? { draft: s.value, value: s.value, base: s.base };
    const behind = d.value !== s.value || d.base !== s.base;
    // Clean, or already the page's own text (this save landed): the field moves to the page's baseline.
    if (behind && (d.draft === d.value || d.draft === s.value)) return { draft: s.value, value: s.value, base: s.base, behind: false, follows: true };
    return { ...d, behind, follows: false };
  };
  const view = (s: FieldSource) => viewOf(held[s.key], s);
  // A kept draft the page has caught up with is let go, so the field follows every later change.
  useEffect(() => {
    setHeld((p) => {
      const done = sources.filter((s) => p[s.key] && viewOf(p[s.key], s).follows);
      return done.length ? Object.fromEntries(Object.entries(p).filter(([k]) => !done.some((s) => s.key === k))) : p;
    });
  });
  const put = (s: FieldSource, d: Draft) => setHeld((p) => ({ ...p, [s.key]: d }));
  return (key: string) => {
    const s = sources.find((x) => x.key === key)!;
    const v = view(s);
    return {
      draft: v.draft,
      /** The revision a save of this draft is checked against. */
      base: v.base,
      /** The text the draft began from. */
      value: v.value,
      dirty: v.draft !== v.value,
      conflict: v.behind,
      set: (draft: string) => put(s, { ...v, draft }),
      keepMine: () => put(s, { draft: v.draft, value: s.value, base: s.base }),
      useTheirs: () => put(s, { draft: s.value, value: s.value, base: s.base }),
      /** Lets go of the draft: the field follows the page again (after a Reset that landed). */
      follow: () => setHeld((p) => Object.fromEntries(Object.entries(p).filter(([k]) => k !== s.key))),
    };
  };
}

/** The note under a field whose page changed under an unsaved edit. */
export function FieldConflict({ keepMine, useTheirs, disabled }: { keepMine: () => void; useTheirs: () => void; disabled?: boolean }) {
  return (
    <span className="live-note live-bad" role="status">
      Changed elsewhere.{" "}
      <button type="button" className="link-btn" disabled={disabled} onClick={keepMine}>Keep mine</button>{" "}
      <button type="button" className="link-btn" disabled={disabled} onClick={useTheirs}>Use theirs</button>
    </span>
  );
}
