-- While Ship is paused, an adoption or hand-off intent waits for the resume; this mark lets the paused pass keep it
-- queued while stops, drafts and closes still land.
alter table pending add column held boolean not null default false;
