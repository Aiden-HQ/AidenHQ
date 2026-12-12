# Conventions: web

Rules for React code: the Board web (`core/web`) and the apps starter (`core/modules/apps-platform/starter`). Part of the
rule set that starts at [conventions-code.md](conventions-code.md) (rule ids, how to cite them).

- **[R:web.no-waterfalls]** MUST: independent requests start together (`Promise.all`), never one awaited after another.
  Checked by: code review.
- **[R:web.no-barrels]** MUST: import from the file that defines a name, never through an `index` barrel, on any path the bundle
  loads. Checked by: code review.
- **[R:web.derive-in-render]** SHOULD: a value computed from props or state is computed in render, not copied into state and
  synced by an effect.
- **[R:web.no-nested-components]** SHOULD: a component is declared at module level, never inside another component (it
  remounts on every render).
- **[R:web.composition]** SHOULD: variants are composed (children, slots) rather than switched by boolean props.
- **[R:web.stored-state]** SHOULD: anything kept in `localStorage` carries a version and a schema, and an unreadable or old value is discarded.
