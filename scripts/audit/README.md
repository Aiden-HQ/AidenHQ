# Audit evidence

`evidence.sh <worktree> <outdir> [since]` counts the code of a checkout the way the simplification audit did: lines per file
(production `P` and test `T`; JSON, YAML, HTML and Markdown are not counted), churn since a date, hotspots (churn x lines),
co-change between areas, special-case greps, vendor names in `core/src` and the test:product ratio per area. Run it on demand
or quarterly against a fresh worktree, and read the lanes' findings against `docs/design/simplification.md`; it is a cheap
check, never a CI gate or a size ratchet. At `f7d8f503db` it lists 2,351 files and about 371,300 lines (228,000 production,
143,300 test).
