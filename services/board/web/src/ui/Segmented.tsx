// A small set of exclusive choices (a filter, a view, a setting with two to four values), side by side in one track.
export function Segmented<T extends string>({ options, value, onChange, label, disabled }: { options: readonly (readonly [T, React.ReactNode])[]; value: T; onChange: (v: T) => void; label: string; disabled?: boolean }) {
  return (
    <div className="ui-seg" role="group" aria-label={label} aria-disabled={disabled || undefined}>
      {options.map(([v, name]) => (
        <button key={v} type="button" aria-pressed={value === v} disabled={disabled} onClick={() => onChange(v)}>
          {name}
        </button>
      ))}
    </div>
  );
}
