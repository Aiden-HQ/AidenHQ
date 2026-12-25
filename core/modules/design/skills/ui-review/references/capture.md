## Capture

```sh
ui-review capture <url> --out review --workers 4 [--pages-file pages.json]   # 390 … 2560 wide (seven widths), light and dark
ui-review routes <url> --out review/routes [--pages-file pages.json]          # the route check: local builds only
```

Every automated finding is a lead: confirm it on a picture or in `agent-browser` before you call it a bug (a page that was
still loading, a toggle already chosen or a hash-routed app can read as broken). The route check's "To look at" list (controls
a click didn't visibly change, links that show the same page) is never a bug until you see it act wrongly. On a local build,
also try the main flow once:

```sh
agent-browser open <url>; agent-browser wait --text "<what the page shows>"
agent-browser snapshot -i                      # interactive elements with refs @e1...
agent-browser click @e1; agent-browser screenshot flow-1.png; agent-browser errors
```

Pass `--pages-file pages.json` when you wrote one, else `--map <the app's folder>/feature-map.json` when the app has one (the
engine reads a `feature-map.json` by itself only from the folder it runs in).
`--widths 360,…` adds a width, `--states empty,error,loading` the states the app can show, `--pages-file <f>` a subset of
pages, `--resume` continues a run that stopped (a big app queues at most 120 pages per run and records the rest as
`deferred`). A page that never settles is captured with a `not settled` note: read the note before judging it.
For a PR, capture the base into `review/before/` and the head with `--baseline review/before` into `review/` (so `review/` is
always what you review, fix and report on); run the pages the changed
files render (a shared shell or header shows on every page: `/` and one other page cover it). A page with no before
capture is a cold page: describe what you see there as notes. When the task names a mockup in the repo as its spec, also capture
`--baseline <the mockup's screenshots folder>` into `vs-mockup/` and report what shows at a glance side by side (a missing
section, state or view, a different look). A mockup only attached to a task can't reach a session: compare against its
pictures yourself.
