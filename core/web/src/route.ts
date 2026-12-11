// The board's address (the hash): `go` moves to another page or overlay. Each page's address is parsed in App.tsx (parseRoute).

/** Shows `hash` (e.g. "#/tasks"); the address already shown is left alone, so no page re-renders for it. */
export const go = (hash: string) => {
  if (location.hash !== hash) location.hash = hash;
};
