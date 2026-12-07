-- The merge queue is entered through GraphQL's enqueuePullRequest, answered at once: no async request to follow.
drop table queue_requests;
