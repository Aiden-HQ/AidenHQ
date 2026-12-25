import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import "./launch-bar.css";
import { nodeOf } from "../../util";

// The one bar at the top of a launcher page (Apps): type to filter what's there, or to start something new. Its rows open under
// it in sections; the arrow keys move between rows and Enter runs the highlighted one (the first, unless moved).

type LaunchRow = { key: string; icon: ReactNode; title: ReactNode; sub?: ReactNode; run: () => void; disabled?: boolean };
export type LaunchSection = { label: string; rows: LaunchRow[]; empty?: ReactNode };

export function LaunchBar({ label, placeholder, value, onChange, sections, inputRef }: { label: string; placeholder: string; value: string; onChange: (v: string) => void; sections: LaunchSection[]; inputRef?: React.RefObject<HTMLInputElement | null> }) {
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const id = useId();
  const rows = sections.flatMap((s) => s.rows).filter((r) => !r.disabled);
  const shown = open && !!value.trim() && sections.length > 0;
  // A new text starts again at the first row.
  useEffect(() => setAt(0), [value]);
  useEffect(() => {
    if (!shown) return;
    const away = (e: PointerEvent) => !box.current?.contains(nodeOf(e.target)) && setOpen(false);
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [shown]);
  const active = rows[Math.min(at, rows.length - 1)];
  const run = (r: LaunchRow) => (setOpen(false), r.run());
  return (
    <div className="lb" ref={box}>
      <div className="lb-field">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
          <circle cx="11" cy="11" r="7" />
          <path d="M20 20l-4-4" />
        </svg>
        <input
          ref={inputRef}
          role="combobox"
          aria-label={label}
          aria-expanded={shown}
          aria-controls={`${id}-rows`}
          aria-activedescendant={shown && active ? `${id}-${active.key}` : undefined}
          aria-autocomplete="list"
          placeholder={placeholder}
          value={value}
          onChange={(e) => (onChange(e.target.value), setOpen(true))}
          onFocus={() => setOpen(true)}
          onKeyDown={(e) => {
            // An input method's Enter commits its candidate, never a row.
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "Escape") return value ? onChange("") : e.currentTarget.blur();
            if (!shown || !rows.length) return;
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              setAt((i) => (Math.min(i, rows.length - 1) + (e.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length);
            } else if (e.key === "Enter" && active) {
              e.preventDefault();
              run(active);
            }
          }}
        />
      </div>
      {shown && (
        <div className="lb-menu" id={`${id}-rows`} role="listbox" aria-label={label}>
          {sections.map((s) => (
            <div key={s.label} role="group" aria-label={s.label}>
              <div className="lb-label" aria-hidden>{s.label}</div>
              {s.rows.length ? s.rows.map((r) => (
                <div
                  key={r.key}
                  id={`${id}-${r.key}`}
                  role="option"
                  aria-selected={r === active}
                  aria-disabled={r.disabled || undefined}
                  className={`lb-row${r === active ? " on" : ""}`}
                  onPointerDown={(e) => e.preventDefault()}
                  onPointerMove={() => !r.disabled && setAt(rows.indexOf(r))}
                  onClick={() => !r.disabled && run(r)}
                >
                  <span className="lb-icon">{r.icon}</span>
                  <span className="lb-text">
                    <span className="lb-title">{r.title}</span>
                    {r.sub && <span className="lb-sub">{r.sub}</span>}
                  </span>
                  {r === active && <span className="lb-enter">Enter</span>}
                </div>
              )) : <div className="lb-empty">{s.empty}</div>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
