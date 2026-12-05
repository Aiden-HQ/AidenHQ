# tasks

## What it does

The task tools every agent uses to work: read, create, delegate, comment on and close Paperclip tasks, as the calling
agent. It also carries the model tools (`advisor_ask`, `fanout_map`) and `memory_note`.

## Connect

Nothing to connect.

## What agents get

The `paperclip_tasks` connection (22 read, 23 write).

- Read: `task_current`, `task_get`, `task_search`, `task_list`, `task_team`, `task_comments`, `task_files`, `task_file_read`,
  `task_approvals`, `fleet_status`, `fleet_costs`, `fleet_catalog`, `handbook_read`, `advisor_ask`, `fanout_map`,
  `memory_note` and more.
- Reads keep a run's prompt small. `task_get`, `task_comments`, `fleet_status` (and the Fleet Steward's `fleet_generation_status`)
  answer a repeat read in the same job whose result has not changed with "unchanged since <time>"; `full: true` reads it
  again, and `task_comments` takes `since` for the comments after the last one read. `task_list`, `fleet_status`
  and apps-mcp's `warehouse_query` answer about 4k characters of whole rows or entries, with a `more` note
  naming the `cursor` of the next page (`notify_recent` pages 8 at a time by `before`). A `cursor` is opaque: pass it back
  unchanged, and the next page starts after the last row served however the list moved in between (a `task_list` cursor
  carries the last row's order key, not an offset). `fleet_status` cuts its long lists from the tail and returns a `continues`
  map, one cursor per cut list, to page its dropped rows; `full: true` reads the whole reply.
- Write: `task_create`, `task_delegate`, `task_comment`, `task_update`, `task_finish`, `task_wait`, `task_block`,
  `task_cancel`, `task_schedule`, `task_recurring`, `fleet_control` and more.
- By default crew agents hold `task_wait` and `memory_note` (with `memory`); every agent but a check job holds `advisor_ask` (with `model-tools`).

## New installs

In the default bundle. Nothing runs on its own.
