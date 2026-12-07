-- The event position whose handler owes a review's post (claimed once, by whichever path settles the run first): a later event
-- for the same run owes none, so one review is one post.
alter table runs add column post_position text;
