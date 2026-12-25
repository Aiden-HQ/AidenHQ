# Capture

```sh
ui-review capture <url> --out review --workers 4 [--pages-file pages.json]   # seven widths 390 to 2560, light and dark
ui-review routes <url> --out review/routes [--pages-file pages.json]          # the route check, local builds only
```

- The engine reads `feature-map.json` by itself only from the folder it runs in; else pass `--map <path>`.
- `--widths 360,…` adds a width, `--states empty,error,loading` adds states, `--resume` continues a stopped run. A run
  takes at most 120 pages and records the rest `deferred`. A `not settled` note means read it before judging the page.
- Every automated finding is a lead: confirm it on a picture or in `agent-browser`. The route check's "To look at" list is
  a bug only once you see it act wrongly.
- **A PR:** capture the base into `review/before/`, then the head into `review/` with `--baseline review/before`, on the
  pages the change renders (for a shared shell, `/` and one more).
- **A mockup named as the spec:** also capture `--baseline <its screenshots>` into `vs-mockup/` and report what differs at a
  glance.
