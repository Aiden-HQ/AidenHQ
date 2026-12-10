-- The feed's `github.pr_state` snapshots: where each repo's last one stood in the log (an older one, a replay, is skipped) and
-- the default branch tip it carried; and each open PR's entry as last seen (a digest), so a PR whose entry changed is due.
create table snapshots (repo text primary key, position bigint not null, tip text not null);
create table seen (repo text not null, number int not null, fp text not null, primary key (repo, number));
