-- Module on/off and the pinned source a local or third-party module runs (the settings `module` subject kind). A module
-- the loader first finds is on; a Library install records its row off until the owner's save turns it on. The settings
-- migration may have added both columns already (with `enabled` off by default).
alter table core.modules
  add column if not exists enabled boolean not null default true,
  add column if not exists source jsonb,
  alter column enabled set default true;
