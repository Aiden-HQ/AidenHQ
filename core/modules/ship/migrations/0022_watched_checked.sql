-- Where a quiet scan reached: rows it read move to the back, so a pass its call cut short leaves the rest for the next tick.
alter table watched add column checked_at timestamptz;
