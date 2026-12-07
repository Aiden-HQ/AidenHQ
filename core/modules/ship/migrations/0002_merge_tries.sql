-- Merges are Ship's own gated writes again (no merge task per try): the counter that named each task goes.
alter table adoptions drop column merge_tries;
