-- The repo-image prebuilder and its `build` sandboxes are gone: their rows go, so no reconciler pass reads a kind it no longer
-- runs. Expand only: `core.repo_images` and `core.sandboxes.image` stay for the release before this one, which still reads
-- them (retention removes each recorded image from Docker and its row); a later release drops them.
delete from core.sandboxes where kind = 'build';
