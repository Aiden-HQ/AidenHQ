-- The repo-image prebuilder and its `build` sandboxes are gone. A build still live at upgrade is marked exited, so the reconciler
-- removes its containers and purges its folder like a finished check's, and retention deletes the row after 14 days. Expand only:
-- `core.repo_images`, `core.sandboxes.image` and the `build` kind stay for the release before this one, which still reads them
-- (retention removes each recorded image from Docker and its row); a later release drops them.
update core.sandboxes set state = 'exited', stop_reason = coalesce(stop_reason, 'stopped'), ended_at = coalesce(ended_at, now())
where kind = 'build' and state in ('launching', 'running', 'stopping');
