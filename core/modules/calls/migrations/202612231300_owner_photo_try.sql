-- The owner's Google account picture, known from their own "Yes, that's me", and since when a test call asked for is being made.
alter table control add column owner_photo text;
alter table control add column try_at timestamptz;
-- One other person is in the call, for sure: `people` holds only those the page shows.
alter table calls add column pair boolean not null default false;
