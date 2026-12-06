-- Module on/off and the pinned source a local or third-party module runs (the settings `module` subject kind). A module
-- the loader first finds is on; a Library install records its row off until the owner's save turns it on.
alter table core.modules
  add column enabled boolean not null default true,
  add column source jsonb;
