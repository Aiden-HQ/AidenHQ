-- What the teammate's "How to reach" card says of each agent's own Slack app: connected, or what is wrong (a pair that does not prove,
-- a rotated token, a socket that is down). One row per agent the module has anything to say of. "Connected" also needs the listen
-- that holds the sockets to be alive (its claim is renewed every half minute): a row left by a worker that died proves nothing.
create view reach_status as
  select coalesce(a.agent, p.agent) as agent,
         case when live.up and a.state = 'connected' and p.agent is null then 'on' else 'needs' end as state,
         case when live.up and a.state = 'connected' and p.agent is null then 'Connected as its own app' else coalesce(p.detail, 'Not connected right now') end as detail
    from agent_apps a
    full join agent_app_problems p on p.agent = a.agent
    cross join (select exists (select 1 from socket_holder h where h.beat_at > now() - interval '90 seconds') as up) live;
