-- The core schema as of core-2026.12.10.1: the 103 migrations before it squashed into one file (ADR 0031). Generated
-- with pg_dump --schema-only --no-owner from a database those migrations built, plus what pg_dump leaves out: the
-- cluster's roles, this database's CONNECT grant and the engine queue's row. core/test/updater/baseline.test.ts proves it equal
-- to the old chain. Never edit it: a later change is a new YYYYMMDDHHMM_ file.

-- pg_dump orders functions before the tables they read: off for this file only (set back at its end).
set local check_function_bodies = false;

-- The kernel's non-bypass role. Roles are cluster-wide and other databases in the cluster may migrate at the same time.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'aidenhq_app') then
    create role aidenhq_app nologin nobypassrls;
  end if;
exception when duplicate_object or unique_violation then null;
end $$;
do $$ begin execute format('grant aidenhq_app to %I', current_user); end $$;
-- The role is shared by every database in the cluster, so only this database's own logins may connect to it.
do $$ begin execute format('revoke connect on database %I from public', current_database()); end $$;

-- Readers of source views (agents' warehouse reads). Roles are cluster-wide, so another database may have made it.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'agents_open') then
    create role agents_open nologin nobypassrls;
  end if;
exception when duplicate_object or unique_violation then null;
end $$;

CREATE SCHEMA absurd;

CREATE SCHEMA auth;

CREATE SCHEMA core;

CREATE SCHEMA IF NOT EXISTS core_meta;

CREATE SCHEMA cutover;

CREATE SCHEMA events;

CREATE SCHEMA src_meta;

CREATE EXTENSION IF NOT EXISTS pg_stat_statements WITH SCHEMA public;

CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;

CREATE FUNCTION absurd.await_event(p_queue_name text, p_task_id uuid, p_run_id uuid, p_step_name text, p_event_name text, p_timeout integer DEFAULT NULL::integer) RETURNS TABLE(should_suspend boolean, payload jsonb)
    LANGUAGE plpgsql
    AS $_$
declare
  v_run_state text;
  v_existing_payload jsonb;
  v_event_payload jsonb;
  v_checkpoint_payload jsonb;
  v_resolved_payload jsonb;
  v_timeout_at timestamptz;
  v_available_at timestamptz;
  v_now timestamptz := absurd.current_time();
  v_task_state text;
  v_wake_event text;
begin
  if p_event_name is null or length(trim(p_event_name)) = 0 then
    raise exception 'event_name must be provided';
  end if;

  if p_timeout is not null then
    if p_timeout < 0 then
      raise exception 'timeout must be non-negative';
    end if;
    v_timeout_at := v_now + (p_timeout::double precision * interval '1 second');
  end if;

  v_available_at := coalesce(v_timeout_at, 'infinity'::timestamptz);

  execute format(
    'select state
       from absurd.%I
      where task_id = $1
        and checkpoint_name = $2',
    'c_' || p_queue_name
  )
  into v_checkpoint_payload
  using p_task_id, p_step_name;

  if v_checkpoint_payload is not null then
    return query select false, v_checkpoint_payload;
    return;
  end if;

  -- Ensure a row exists for this event so we can take a row-level lock.
  --
  -- We use payload IS NULL as the sentinel for "not emitted yet".  emit_event
  -- always writes a non-NULL payload (at minimum JSON null).
  --
  -- Lock ordering is important to avoid deadlocks: await_event locks the event
  -- row first (FOR SHARE) and then the run row (FOR UPDATE).  emit_event
  -- naturally locks the event row via its UPSERT before touching waits/runs.
  execute format(
    'insert into absurd.%I (event_name, payload, emitted_at)
     values ($1, null, ''epoch''::timestamptz)
     on conflict (event_name) do nothing',
    'e_' || p_queue_name
  ) using p_event_name;

  execute format(
    'select 1
       from absurd.%I
      where event_name = $1
      for share',
    'e_' || p_queue_name
  ) using p_event_name;

  execute format(
    'select r.state, r.event_payload, r.wake_event, t.state
       from absurd.%I r
       join absurd.%I t on t.task_id = r.task_id
      where r.run_id = $1
      for update',
    'r_' || p_queue_name,
    't_' || p_queue_name
  )
  into v_run_state, v_existing_payload, v_wake_event, v_task_state
  using p_run_id;

  if v_run_state is null then
    raise exception 'Run "%" not found while awaiting event', p_run_id;
  end if;

  if v_task_state = 'cancelled' then
    raise exception sqlstate 'AB001' using message = 'Task has been cancelled';
  end if;

  execute format(
    'select payload
       from absurd.%I
      where event_name = $1',
    'e_' || p_queue_name
  )
  into v_event_payload
  using p_event_name;

  if v_existing_payload is not null then
    execute format(
      'update absurd.%I
          set event_payload = null
        where run_id = $1',
      'r_' || p_queue_name
    ) using p_run_id;

    if v_event_payload is not null and v_event_payload = v_existing_payload then
      v_resolved_payload := v_existing_payload;
    end if;
  end if;

  if v_run_state <> 'running' then
    raise exception 'Run "%" must be running to await events', p_run_id;
  end if;

  if v_resolved_payload is null and v_event_payload is not null then
    v_resolved_payload := v_event_payload;
  end if;

  if v_resolved_payload is not null then
    execute format(
      'insert into absurd.%I (task_id, checkpoint_name, state, status, owner_run_id, updated_at)
       values ($1, $2, $3, ''committed'', $4, $5)
       on conflict (task_id, checkpoint_name)
       do update set state = excluded.state,
                     status = excluded.status,
                     owner_run_id = excluded.owner_run_id,
                     updated_at = excluded.updated_at',
      'c_' || p_queue_name
    ) using p_task_id, p_step_name, v_resolved_payload, p_run_id, v_now;
    return query select false, v_resolved_payload;
    return;
  end if;

  -- Detect if we resumed due to timeout: wake_event matches and payload is null
  if v_resolved_payload is null and v_wake_event = p_event_name and v_existing_payload is null then
    -- Resumed due to timeout; don't re-sleep and don't create a new wait
    execute format(
      'update absurd.%I set wake_event = null where run_id = $1',
      'r_' || p_queue_name
    ) using p_run_id;
    return query select false, null::jsonb;
    return;
  end if;

  execute format(
    'insert into absurd.%I (task_id, run_id, step_name, event_name, timeout_at, created_at)
     values ($1, $2, $3, $4, $5, $6)
     on conflict (run_id, step_name)
     do update set event_name = excluded.event_name,
                   timeout_at = excluded.timeout_at,
                   created_at = excluded.created_at',
    'w_' || p_queue_name
  ) using p_task_id, p_run_id, p_step_name, p_event_name, v_timeout_at, v_now;

  execute format(
    'update absurd.%I
        set state = ''sleeping'',
            claimed_by = null,
            claim_expires_at = null,
            available_at = $3,
            wake_event = $2,
            event_payload = null
      where run_id = $1',
    'r_' || p_queue_name
  ) using p_run_id, p_event_name, v_available_at;

  execute format(
    'update absurd.%I
        set state = ''sleeping''
      where task_id = $1',
    't_' || p_queue_name
  ) using p_task_id;

  return query select true, null::jsonb;
  return;
end;
$_$;

CREATE FUNCTION absurd.cancel_task(p_queue_name text, p_task_id uuid) RETURNS void
    LANGUAGE plpgsql
    AS $_$
declare
  v_now timestamptz := absurd.current_time();
  v_task_state text;
begin
  -- Lock active runs before the task row so cancel_task() uses the same
  -- lock acquisition order as complete_run()/fail_run().
  execute format(
    'select run_id
       from absurd.%I
      where task_id = $1
        and state not in (''completed'', ''failed'', ''cancelled'')
      order by run_id
      for update',
    'r_' || p_queue_name
  ) using p_task_id;

  execute format(
    'select state
       from absurd.%I
      where task_id = $1
      for update',
    't_' || p_queue_name
  )
  into v_task_state
  using p_task_id;

  if v_task_state is null then
    raise exception 'Task "%" not found in queue "%"', p_task_id, p_queue_name;
  end if;

  if v_task_state in ('completed', 'failed', 'cancelled') then
    return;
  end if;

  execute format(
    'update absurd.%I
        set state = ''cancelled'',
            cancelled_at = coalesce(cancelled_at, $2)
      where task_id = $1',
    't_' || p_queue_name
  ) using p_task_id, v_now;

  execute format(
    'update absurd.%I
        set state = ''cancelled'',
            claimed_by = null,
            claim_expires_at = null
      where task_id = $1
        and state not in (''completed'', ''failed'', ''cancelled'')',
    'r_' || p_queue_name
  ) using p_task_id;

  execute format(
    'delete from absurd.%I where task_id = $1',
    'w_' || p_queue_name
  ) using p_task_id;
end;
$_$;

CREATE FUNCTION absurd.claim_task(p_queue_name text, p_worker_id text, p_claim_timeout integer DEFAULT 30, p_qty integer DEFAULT 1) RETURNS TABLE(run_id uuid, task_id uuid, attempt integer, task_name text, params jsonb, retry_strategy jsonb, max_attempts integer, headers jsonb, wake_event text, event_payload jsonb)
    LANGUAGE plpgsql
    AS $_$
declare
  v_now timestamptz := absurd.current_time();
  v_claim_timeout integer := greatest(coalesce(p_claim_timeout, 30), 0);
  v_worker_id text := coalesce(nullif(p_worker_id, ''), 'worker');
  v_qty integer := greatest(coalesce(p_qty, 1), 1);
  v_claim_until timestamptz := null;
  v_sql text;
  v_expired_run record;
  v_cancel_candidate record;
  v_expired_sweep_limit integer;
begin
  if v_claim_timeout > 0 then
    v_claim_until := v_now + make_interval(secs => v_claim_timeout);
  end if;

  -- Keep claim polling work bounded: process at most v_qty expired leases
  -- per claim call.
  v_expired_sweep_limit := greatest(v_qty, 1);

  -- Apply cancellation rules before claiming.
  --
  -- Use cancel_task() so lock order stays consistent (runs first, task second)
  -- with complete_run()/fail_run().
  for v_cancel_candidate in
    execute format(
      'select task_id
         from absurd.%I
        where state in (''pending'', ''sleeping'', ''running'')
          and cancellation is not null
          and (
            (
              (cancellation->>''max_delay'')::bigint is not null
              and first_started_at is null
              and extract(epoch from ($1 - enqueue_at)) >= (cancellation->>''max_delay'')::bigint
            )
            or
            (
              (cancellation->>''max_duration'')::bigint is not null
              and first_started_at is not null
              and extract(epoch from ($1 - first_started_at)) >= (cancellation->>''max_duration'')::bigint
            )
          )
        order by task_id',
      't_' || p_queue_name
    )
  using v_now
  loop
    perform absurd.cancel_task(p_queue_name, v_cancel_candidate.task_id);
  end loop;

  for v_expired_run in
    execute format(
      'select run_id,
              claimed_by,
              claim_expires_at,
              attempt
         from absurd.%I
        where state = ''running''
          and claim_expires_at is not null
          and claim_expires_at <= $1
        order by claim_expires_at, run_id
        limit $2
        for update skip locked',
      'r_' || p_queue_name
    )
  using v_now, v_expired_sweep_limit
  loop
    perform absurd.fail_run(
      p_queue_name,
      v_expired_run.run_id,
      jsonb_strip_nulls(jsonb_build_object(
        'name', '$ClaimTimeout',
        'message', 'worker did not finish task within claim interval',
        'workerId', v_expired_run.claimed_by,
        'claimExpiredAt', v_expired_run.claim_expires_at,
        'attempt', v_expired_run.attempt
      )),
      null
    );
  end loop;

  v_sql := format(
    'with candidate as (
        select r.run_id
          from absurd.%1$I r
          join absurd.%2$I t on t.task_id = r.task_id
         where r.state in (''pending'', ''sleeping'')
           and t.state in (''pending'', ''sleeping'', ''running'')
           and r.available_at <= $1
         order by r.available_at, r.run_id
         limit $2
         for update skip locked
     ),
     updated as (
        update absurd.%1$I r
           set state = ''running'',
               claimed_by = $3,
               claim_expires_at = $4,
               started_at = $1,
               available_at = $1
         where run_id in (select run_id from candidate)
         returning r.run_id, r.task_id, r.attempt
     ),
     task_upd as (
        update absurd.%2$I t
           set state = ''running'',
               attempts = greatest(t.attempts, u.attempt),
               first_started_at = coalesce(t.first_started_at, $1),
               last_attempt_run = u.run_id
          from updated u
         where t.task_id = u.task_id
         returning t.task_id
     ),
     wait_cleanup as (
        delete from absurd.%3$I w
         using updated u
        where w.run_id = u.run_id
          and w.timeout_at is not null
          and w.timeout_at <= $1
        returning w.run_id
     )
     select
       u.run_id,
       u.task_id,
       u.attempt,
       t.task_name,
       t.params,
       t.retry_strategy,
       t.max_attempts,
      t.headers,
      r.wake_event,
      r.event_payload
     from updated u
     join absurd.%1$I r on r.run_id = u.run_id
     join absurd.%2$I t on t.task_id = u.task_id
     order by r.available_at, u.run_id',
    'r_' || p_queue_name,
    't_' || p_queue_name,
    'w_' || p_queue_name
  );

  return query execute v_sql using v_now, v_qty, v_worker_id, v_claim_until;
end;
$_$;

CREATE FUNCTION absurd.cleanup_all_queues(p_queue_name text DEFAULT NULL::text) RETURNS TABLE(queue_name text, tasks_deleted integer, events_deleted integer)
    LANGUAGE plpgsql
    AS $$
declare
  v_queue record;
  v_cleanup_ttl_seconds integer;
begin
  if p_queue_name is not null then
    p_queue_name := absurd.validate_queue_name(p_queue_name);

    if not exists (
      select 1
      from absurd.queues q
      where q.queue_name = p_queue_name
    ) then
      raise exception 'Queue "%" does not exist', p_queue_name;
    end if;
  end if;

  for v_queue in
    select
      q.queue_name,
      q.cleanup_ttl,
      q.cleanup_limit
    from absurd.queues q
    where p_queue_name is null or q.queue_name = p_queue_name
    order by q.queue_name
  loop
    v_cleanup_ttl_seconds := greatest(
      floor(extract(epoch from v_queue.cleanup_ttl))::integer,
      0
    );

    queue_name := v_queue.queue_name;
    tasks_deleted := absurd.cleanup_tasks(
      v_queue.queue_name,
      v_cleanup_ttl_seconds,
      v_queue.cleanup_limit
    );
    events_deleted := absurd.cleanup_events(
      v_queue.queue_name,
      v_cleanup_ttl_seconds,
      v_queue.cleanup_limit
    );
    return next;
  end loop;
end;
$$;

CREATE FUNCTION absurd.cleanup_events(p_queue_name text, p_ttl_seconds integer, p_limit integer DEFAULT 1000) RETURNS integer
    LANGUAGE plpgsql
    AS $_$
declare
  v_now timestamptz := absurd.current_time();
  v_cutoff timestamptz;
  v_deleted_count integer;
begin
  if p_ttl_seconds is null or p_ttl_seconds < 0 then
    raise exception 'TTL must be a non-negative number of seconds';
  end if;

  v_cutoff := v_now - (p_ttl_seconds * interval '1 second');

  execute format(
    'with to_delete as (
        select event_name
          from absurd.%I
         where emitted_at < $1
         order by emitted_at
         limit $2
     ),
     del_events as (
        delete from absurd.%I e
         where e.event_name in (select event_name from to_delete)
         returning 1
     )
     select count(*) from del_events',
    'e_' || p_queue_name,
    'e_' || p_queue_name
  )
  into v_deleted_count
  using v_cutoff, p_limit;

  return v_deleted_count;
end;
$_$;

CREATE FUNCTION absurd.cleanup_tasks(p_queue_name text, p_ttl_seconds integer, p_limit integer DEFAULT 1000) RETURNS integer
    LANGUAGE plpgsql
    AS $_$
declare
  v_now timestamptz := absurd.current_time();
  v_cutoff timestamptz;
  v_deleted_count integer;
  v_storage_mode text := 'unpartitioned';
begin
  if p_ttl_seconds is null or p_ttl_seconds < 0 then
    raise exception 'TTL must be a non-negative number of seconds';
  end if;

  v_cutoff := v_now - (p_ttl_seconds * interval '1 second');

  select storage_mode into v_storage_mode
  from absurd.queues
  where queue_name = p_queue_name;

  v_storage_mode := coalesce(v_storage_mode, 'unpartitioned');

  if v_storage_mode = 'partitioned' then
    -- Delete in order: wait registrations, checkpoints, runs, idempotency keys,
    -- then tasks.
    execute format(
      'with eligible_tasks as (
          select t.task_id,
                 case
                   when t.state = ''completed'' then r.completed_at
                   when t.state = ''failed'' then r.failed_at
                   when t.state = ''cancelled'' then t.cancelled_at
                   else null
                 end as terminal_at
            from absurd.%1$I t
            left join absurd.%2$I r on r.run_id = t.last_attempt_run
           where t.state in (''completed'', ''failed'', ''cancelled'')
       ),
       to_delete as (
          select task_id
            from eligible_tasks
           where terminal_at is not null
             and terminal_at < $1
           order by terminal_at
           limit $2
       ),
       del_waits as (
          delete from absurd.%3$I w
           where w.task_id in (select task_id from to_delete)
       ),
       del_checkpoints as (
          delete from absurd.%4$I c
           where c.task_id in (select task_id from to_delete)
       ),
       del_runs as (
          delete from absurd.%2$I r
           where r.task_id in (select task_id from to_delete)
       ),
       del_idempotency as (
          delete from absurd.%5$I i
           where i.task_id in (select task_id from to_delete)
       ),
       del_tasks as (
          delete from absurd.%1$I t
           where t.task_id in (select task_id from to_delete)
           returning 1
       )
       select count(*) from del_tasks',
      't_' || p_queue_name,
      'r_' || p_queue_name,
      'w_' || p_queue_name,
      'c_' || p_queue_name,
      'i_' || p_queue_name
    )
    into v_deleted_count
    using v_cutoff, p_limit;
  else
    -- Unpartitioned queues keep idempotency key ownership on the task row,
    -- so no side-table cleanup is needed.
    execute format(
      'with eligible_tasks as (
          select t.task_id,
                 case
                   when t.state = ''completed'' then r.completed_at
                   when t.state = ''failed'' then r.failed_at
                   when t.state = ''cancelled'' then t.cancelled_at
                   else null
                 end as terminal_at
            from absurd.%1$I t
            left join absurd.%2$I r on r.run_id = t.last_attempt_run
           where t.state in (''completed'', ''failed'', ''cancelled'')
       ),
       to_delete as (
          select task_id
            from eligible_tasks
           where terminal_at is not null
             and terminal_at < $1
           order by terminal_at
           limit $2
       ),
       del_waits as (
          delete from absurd.%3$I w
           where w.task_id in (select task_id from to_delete)
       ),
       del_checkpoints as (
          delete from absurd.%4$I c
           where c.task_id in (select task_id from to_delete)
       ),
       del_runs as (
          delete from absurd.%2$I r
           where r.task_id in (select task_id from to_delete)
       ),
       del_tasks as (
          delete from absurd.%1$I t
           where t.task_id in (select task_id from to_delete)
           returning 1
       )
       select count(*) from del_tasks',
      't_' || p_queue_name,
      'r_' || p_queue_name,
      'w_' || p_queue_name,
      'c_' || p_queue_name
    )
    into v_deleted_count
    using v_cutoff, p_limit;
  end if;

  return v_deleted_count;
end;
$_$;

CREATE FUNCTION absurd.complete_run(p_queue_name text, p_run_id uuid, p_state jsonb DEFAULT NULL::jsonb) RETURNS void
    LANGUAGE plpgsql
    AS $_$
declare
  v_task_id uuid;
  v_state text;
  v_now timestamptz := absurd.current_time();
begin
  execute format(
    'select task_id, state
       from absurd.%I
      where run_id = $1
      for update',
    'r_' || p_queue_name
  )
  into v_task_id, v_state
  using p_run_id;

  if v_task_id is null then
    raise exception 'Run "%" not found in queue "%"', p_run_id, p_queue_name;
  end if;

  if v_state <> 'running' then
    if v_state = 'cancelled' then
      raise exception sqlstate 'AB001' using message = 'Task has been cancelled';
    end if;
    if v_state = 'failed' then
      raise exception sqlstate 'AB002' using message = format('Run "%s" has already failed in queue "%s"', p_run_id, p_queue_name);
    end if;
    raise exception 'Run "%" is not currently running in queue "%"', p_run_id, p_queue_name;
  end if;

  execute format(
    'update absurd.%I
        set state = ''completed'',
            completed_at = $2,
            result = $3
      where run_id = $1',
    'r_' || p_queue_name
  ) using p_run_id, v_now, p_state;

  execute format(
    'update absurd.%I
        set state = ''completed'',
            completed_payload = $2,
            last_attempt_run = $3
      where task_id = $1',
    't_' || p_queue_name
  ) using v_task_id, p_state, p_run_id;

  execute format(
    'delete from absurd.%I where run_id = $1',
    'w_' || p_queue_name
  ) using p_run_id;
end;
$_$;

CREATE FUNCTION absurd.create_queue(p_queue_name text) RETURNS void
    LANGUAGE plpgsql
    AS $$
begin
  perform absurd.create_queue(p_queue_name, 'unpartitioned');
end;
$$;

CREATE FUNCTION absurd.create_queue(p_queue_name text, p_storage_mode text) RETURNS void
    LANGUAGE plpgsql
    AS $$
declare
  v_storage_mode text;
  v_existing_mode text;
begin
  p_queue_name := absurd.validate_queue_name(p_queue_name);

  v_storage_mode := lower(trim(coalesce(p_storage_mode, '')));
  if v_storage_mode not in ('unpartitioned', 'partitioned') then
    raise exception 'Unsupported queue storage mode "%"', p_storage_mode;
  end if;

  insert into absurd.queues (queue_name, storage_mode)
  values (p_queue_name, v_storage_mode)
  on conflict (queue_name) do nothing;

  select storage_mode into v_existing_mode
  from absurd.queues
  where queue_name = p_queue_name;

  if v_existing_mode is null then
    raise exception 'Queue "%" was not found after create attempt', p_queue_name;
  end if;

  if v_existing_mode <> v_storage_mode then
    raise exception 'Queue "%" already exists with storage mode "%"', p_queue_name, v_existing_mode;
  end if;

  perform absurd.ensure_queue_tables(p_queue_name);
end;
$$;

CREATE FUNCTION absurd."current_time"() RETURNS timestamp with time zone
    LANGUAGE plpgsql
    AS $$
declare
  v_fake text;
begin
  v_fake := current_setting('absurd.fake_now', true);
  if v_fake is not null and length(trim(v_fake)) > 0 then
    return v_fake::timestamptz;
  end if;

  return clock_timestamp();
end;
$$;

CREATE FUNCTION absurd.disable_cron(p_queue_name text DEFAULT NULL::text) RETURNS TABLE(job_name text, job_id bigint)
    LANGUAGE plpgsql
    AS $_$
declare
  v_job_suffix text;
  v_partition_job_name text;
  v_cleanup_job_name text;
  v_detach_plan_job_name text;
  v_detach_run_pattern text;
  v_drop_run_pattern text;
  v_existing_job record;
begin
  if p_queue_name is not null then
    p_queue_name := absurd.validate_queue_name(p_queue_name);
  end if;

  if to_regclass('cron.job') is null then
    raise exception 'pg_cron is not available (missing cron.job)';
  end if;

  if not exists (
    select 1
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'cron'
      and p.proname = 'unschedule'
  ) then
    raise exception 'pg_cron is not available (missing cron.unschedule)';
  end if;

  v_job_suffix := case
    when p_queue_name is null then 'all'
    else substr(md5(p_queue_name), 1, 12)
  end;

  v_partition_job_name := 'absurd_partitions_' || v_job_suffix;
  v_cleanup_job_name := 'absurd_cleanup_' || v_job_suffix;
  v_detach_plan_job_name := 'absurd_detach_plan_' || v_job_suffix;
  v_detach_run_pattern := 'absurd_detach_run_' || v_job_suffix || '_%';
  v_drop_run_pattern := 'absurd_drop_run_' || v_job_suffix || '_%';

  for v_existing_job in
    execute 'select jobid, jobname
               from cron.job
              where jobname = $1
                 or jobname = $2
                 or jobname = $3
                 or jobname like $4
                 or jobname like $5
              order by jobname, jobid'
    using v_partition_job_name,
          v_cleanup_job_name,
          v_detach_plan_job_name,
          v_detach_run_pattern,
          v_drop_run_pattern
  loop
    execute 'select cron.unschedule($1)' using v_existing_job.jobid;

    job_name := v_existing_job.jobname;
    job_id := v_existing_job.jobid;
    return next;
  end loop;
end;
$_$;

CREATE FUNCTION absurd.drop_detached_partition(p_partition_table text, p_unschedule_job_name text DEFAULT NULL::text) RETURNS boolean
    LANGUAGE plpgsql
    AS $$
declare
  v_partition_table text := nullif(trim(coalesce(p_partition_table, '')), '');
  v_partition_oid oid;
  v_is_attached boolean := false;
  v_detach_job_name text;
begin
  if p_unschedule_job_name like 'absurd_drop_run_%' then
    v_detach_job_name :=
      'absurd_detach_run_' || substr(p_unschedule_job_name, length('absurd_drop_run_') + 1);
  end if;

  if v_partition_table is null then
    raise exception 'partition table must be provided';
  end if;

  select c.oid
    into v_partition_oid
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'absurd'
     and c.relname = v_partition_table;

  if v_partition_oid is null then
    if p_unschedule_job_name is not null and to_regclass('cron.job') is not null then
      perform cron.unschedule(jobid)
        from cron.job
       where jobname in (p_unschedule_job_name, coalesce(v_detach_job_name, ''));
    end if;
    return false;
  end if;

  select exists (
    select 1
    from pg_inherits
    where inhrelid = v_partition_oid
  )
  into v_is_attached;

  if v_is_attached then
    return false;
  end if;

  -- Once detached, stop retrying detach runs immediately. Keep drop
  -- scheduled until the table is actually dropped.
  if v_detach_job_name is not null and to_regclass('cron.job') is not null then
    perform cron.unschedule(jobid)
      from cron.job
     where jobname = v_detach_job_name;
  end if;

  execute format('drop table if exists absurd.%I', v_partition_table);

  if p_unschedule_job_name is not null and to_regclass('cron.job') is not null then
    perform cron.unschedule(jobid)
      from cron.job
     where jobname = p_unschedule_job_name;
  end if;

  return true;
end;
$$;

CREATE FUNCTION absurd.drop_queue(p_queue_name text) RETURNS void
    LANGUAGE plpgsql
    AS $$
declare
  v_existing_queue text;
begin
  select queue_name into v_existing_queue
  from absurd.queues
  where queue_name = p_queue_name;

  if v_existing_queue is null then
    return;
  end if;

  -- Remove queue-scoped maintenance jobs only when pg_cron is available.
  if to_regclass('cron.job') is not null and exists (
    select 1
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'cron'
      and p.proname = 'unschedule'
  ) then
    perform absurd.disable_cron(p_queue_name);
  end if;

  execute format('drop table if exists absurd.%I cascade', 'i_' || p_queue_name);
  execute format('drop table if exists absurd.%I cascade', 'w_' || p_queue_name);
  execute format('drop table if exists absurd.%I cascade', 'e_' || p_queue_name);
  execute format('drop table if exists absurd.%I cascade', 'c_' || p_queue_name);
  execute format('drop table if exists absurd.%I cascade', 'r_' || p_queue_name);
  execute format('drop table if exists absurd.%I cascade', 't_' || p_queue_name);

  delete from absurd.queues where queue_name = p_queue_name;
end;
$$;

CREATE FUNCTION absurd.emit_event(p_queue_name text, p_event_name text, p_payload jsonb DEFAULT NULL::jsonb) RETURNS void
    LANGUAGE plpgsql
    AS $_$
declare
  v_now timestamptz := absurd.current_time();
  v_payload jsonb := coalesce(p_payload, 'null'::jsonb);
  v_emit_applied integer;
begin
  if p_event_name is null or length(trim(p_event_name)) = 0 then
    raise exception 'event_name must be provided';
  end if;

  -- Events are immutable once emitted: first write wins.
  --
  -- await_event() may pre-create a row with payload=NULL as a "not emitted"
  -- sentinel. We allow exactly one transition NULL -> JSON payload.
  execute format(
    'insert into absurd.%1$I as e (event_name, payload, emitted_at)
     values ($1, $2, $3)
     on conflict (event_name)
     do update set payload = excluded.payload,
                   emitted_at = excluded.emitted_at
      where e.payload is null',
    'e_' || p_queue_name
  ) using p_event_name, v_payload, v_now;

  get diagnostics v_emit_applied = row_count;

  -- Event was already emitted earlier; do not overwrite cached payload or
  -- re-run wakeup side effects.
  if v_emit_applied = 0 then
    return;
  end if;

  execute format(
    'with expired_waits as (
        delete from absurd.%1$I w
         where w.event_name = $1
           and w.timeout_at is not null
           and w.timeout_at <= $2
         returning w.run_id
     ),
     affected as (
        select run_id, task_id, step_name
          from absurd.%1$I
         where event_name = $1
           and (timeout_at is null or timeout_at > $2)
     ),
     updated_runs as (
        update absurd.%2$I r
           set state = ''pending'',
               available_at = $2,
               wake_event = null,
               event_payload = $3,
               claimed_by = null,
               claim_expires_at = null
         where r.run_id in (select run_id from affected)
           and r.state = ''sleeping''
         returning r.run_id, r.task_id
     ),
     checkpoint_upd as (
        insert into absurd.%3$I (task_id, checkpoint_name, state, status, owner_run_id, updated_at)
        select a.task_id, a.step_name, $3, ''committed'', a.run_id, $2
          from affected a
          join updated_runs ur on ur.run_id = a.run_id
        on conflict (task_id, checkpoint_name)
        do update set state = excluded.state,
                      status = excluded.status,
                      owner_run_id = excluded.owner_run_id,
                      updated_at = excluded.updated_at
     ),
     updated_tasks as (
        update absurd.%4$I t
           set state = ''pending''
         where t.task_id in (select task_id from updated_runs)
         returning task_id
     )
     delete from absurd.%5$I w
      where w.event_name = $1
        and w.run_id in (select run_id from updated_runs)',
    'w_' || p_queue_name,
    'r_' || p_queue_name,
    'c_' || p_queue_name,
    't_' || p_queue_name,
    'w_' || p_queue_name
  ) using p_event_name, v_now, v_payload;
end;
$_$;

CREATE FUNCTION absurd.enable_cron(p_queue_name text DEFAULT NULL::text, p_partition_schedule text DEFAULT '5 * * * *'::text, p_cleanup_schedule text DEFAULT '17 * * * *'::text, p_detach_schedule text DEFAULT '29 * * * *'::text) RETURNS TABLE(job_name text, job_id bigint)
    LANGUAGE plpgsql
    AS $_$
declare
  v_queue_exists boolean := false;
  v_queue_literal text;
  v_partition_job_name text;
  v_cleanup_job_name text;
  v_detach_plan_job_name text;
  v_partition_command text;
  v_cleanup_command text;
  v_detach_plan_command text;
  v_partitions_job_id bigint;
  v_cleanup_job_id bigint;
  v_detach_plan_job_id bigint;
  v_existing_job_id bigint;
  v_job_suffix text;
begin
  if p_queue_name is not null then
    p_queue_name := absurd.validate_queue_name(p_queue_name);

    select exists (
      select 1
      from absurd.queues
      where queue_name = p_queue_name
    )
    into v_queue_exists;

    if not v_queue_exists then
      raise exception 'Queue "%" does not exist', p_queue_name;
    end if;
  end if;

  if p_partition_schedule is null or length(trim(p_partition_schedule)) = 0 then
    raise exception 'Partition schedule must be provided';
  end if;

  if p_cleanup_schedule is null or length(trim(p_cleanup_schedule)) = 0 then
    raise exception 'Cleanup schedule must be provided';
  end if;

  if p_detach_schedule is null or length(trim(p_detach_schedule)) = 0 then
    raise exception 'Detach schedule must be provided';
  end if;

  if to_regclass('cron.job') is null then
    raise exception 'pg_cron is not available (missing cron.job)';
  end if;

  if not exists (
    select 1
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'cron'
      and p.proname = 'schedule'
  ) then
    raise exception 'pg_cron is not available (missing cron.schedule)';
  end if;

  if not exists (
    select 1
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'cron'
      and p.proname = 'unschedule'
  ) then
    raise exception 'pg_cron is not available (missing cron.unschedule)';
  end if;

  v_queue_literal := case
    when p_queue_name is null then 'null::text'
    else quote_literal(p_queue_name)
  end;

  v_partition_command := format(
    'select absurd.ensure_partitions(%s);',
    v_queue_literal
  );

  v_cleanup_command := format(
    'select * from absurd.cleanup_all_queues(%s);',
    v_queue_literal
  );

  v_job_suffix := case
    when p_queue_name is null then 'all'
    else substr(md5(p_queue_name), 1, 12)
  end;

  v_partition_job_name := 'absurd_partitions_' || v_job_suffix;
  v_cleanup_job_name := 'absurd_cleanup_' || v_job_suffix;
  v_detach_plan_job_name := 'absurd_detach_plan_' || v_job_suffix;

  v_detach_plan_command := format(
    'select * from absurd.schedule_detach_jobs(%s);',
    v_queue_literal
  );

  for v_existing_job_id in
    execute 'select jobid from cron.job where jobname = $1'
    using v_partition_job_name
  loop
    execute 'select cron.unschedule($1)' using v_existing_job_id;
  end loop;

  for v_existing_job_id in
    execute 'select jobid from cron.job where jobname = $1'
    using v_cleanup_job_name
  loop
    execute 'select cron.unschedule($1)' using v_existing_job_id;
  end loop;

  for v_existing_job_id in
    execute 'select jobid from cron.job where jobname = $1'
    using v_detach_plan_job_name
  loop
    execute 'select cron.unschedule($1)' using v_existing_job_id;
  end loop;

  execute 'select cron.schedule($1, $2, $3)'
    into v_partitions_job_id
    using v_partition_job_name, p_partition_schedule, v_partition_command;

  execute 'select cron.schedule($1, $2, $3)'
    into v_cleanup_job_id
    using v_cleanup_job_name, p_cleanup_schedule, v_cleanup_command;

  execute 'select cron.schedule($1, $2, $3)'
    into v_detach_plan_job_id
    using v_detach_plan_job_name, p_detach_schedule, v_detach_plan_command;

  job_name := v_partition_job_name;
  job_id := v_partitions_job_id;
  return next;

  job_name := v_cleanup_job_name;
  job_id := v_cleanup_job_id;
  return next;

  job_name := v_detach_plan_job_name;
  job_id := v_detach_plan_job_id;
  return next;
end;
$_$;

CREATE FUNCTION absurd.ensure_partitions(p_queue_name text DEFAULT NULL::text) RETURNS void
    LANGUAGE plpgsql
    AS $$
declare
  v_now timestamptz := absurd.current_time();
  v_window_start timestamptz;
  v_window_end timestamptz;
  v_week_start timestamptz;
  v_week_end timestamptz;
  v_partition_tag text;
  v_uuid_from uuid;
  v_uuid_to uuid;
  v_queue record;
begin
  if p_queue_name is not null then
    p_queue_name := absurd.validate_queue_name(p_queue_name);

    if not exists (
      select 1
      from absurd.queues q
      where q.queue_name = p_queue_name
    ) then
      raise exception 'Queue "%" does not exist', p_queue_name;
    end if;
  end if;

  for v_queue in
    select
      queue_name,
      default_partition,
      partition_lookahead,
      partition_lookback
    from absurd.queues
    where storage_mode = 'partitioned'
      and (p_queue_name is null or queue_name = p_queue_name)
    order by queue_name
  loop
    v_window_start := absurd.week_bucket_utc(v_now - v_queue.partition_lookback);
    v_window_end := absurd.week_bucket_utc(v_now + v_queue.partition_lookahead);

    if v_queue.default_partition = 'enabled' then
      execute format(
        'create table if not exists absurd.%I partition of absurd.%I default',
        't_' || v_queue.queue_name || '_d',
        't_' || v_queue.queue_name
      );
      execute format(
        'create table if not exists absurd.%I partition of absurd.%I default',
        'r_' || v_queue.queue_name || '_d',
        'r_' || v_queue.queue_name
      );
      execute format(
        'create table if not exists absurd.%I partition of absurd.%I default',
        'c_' || v_queue.queue_name || '_d',
        'c_' || v_queue.queue_name
      );
      execute format(
        'create table if not exists absurd.%I partition of absurd.%I default',
        'w_' || v_queue.queue_name || '_d',
        'w_' || v_queue.queue_name
      );
    end if;

    v_week_start := v_window_start;
    while v_week_start <= v_window_end loop
      v_week_end := v_week_start + interval '7 days';
      v_partition_tag := absurd.partition_week_tag(v_week_start);
      v_uuid_from := absurd.uuidv7_floor(v_week_start);
      v_uuid_to := absurd.uuidv7_floor(v_week_end);

      execute format(
        'create table if not exists absurd.%I partition of absurd.%I
         for values from (%L::uuid) to (%L::uuid)',
        't_' || v_queue.queue_name || '_' || v_partition_tag,
        't_' || v_queue.queue_name,
        v_uuid_from,
        v_uuid_to
      );
      execute format(
        'create table if not exists absurd.%I partition of absurd.%I
         for values from (%L::uuid) to (%L::uuid)',
        'r_' || v_queue.queue_name || '_' || v_partition_tag,
        'r_' || v_queue.queue_name,
        v_uuid_from,
        v_uuid_to
      );
      execute format(
        'create table if not exists absurd.%I partition of absurd.%I
         for values from (%L::uuid) to (%L::uuid)',
        'c_' || v_queue.queue_name || '_' || v_partition_tag,
        'c_' || v_queue.queue_name,
        v_uuid_from,
        v_uuid_to
      );
      execute format(
        'create table if not exists absurd.%I partition of absurd.%I
         for values from (%L::uuid) to (%L::uuid)',
        'w_' || v_queue.queue_name || '_' || v_partition_tag,
        'w_' || v_queue.queue_name,
        v_uuid_from,
        v_uuid_to
      );

      v_week_start := v_week_end;
    end loop;
  end loop;
end;
$$;

CREATE FUNCTION absurd.ensure_queue_tables(p_queue_name text) RETURNS void
    LANGUAGE plpgsql
    AS $$
declare
  v_storage_mode text := 'unpartitioned';
  v_t_suffix text;
  v_r_suffix text;
  v_c_suffix text;
  v_w_suffix text;
  v_t_idempotency_def text;
begin
  perform absurd.validate_queue_name(p_queue_name);

  select storage_mode into v_storage_mode
  from absurd.queues
  where queue_name = p_queue_name;

  v_storage_mode := coalesce(v_storage_mode, 'unpartitioned');

  if v_storage_mode not in ('unpartitioned', 'partitioned') then
    raise exception 'Unsupported queue storage mode "%"', v_storage_mode;
  end if;

  if v_storage_mode = 'partitioned' then
    v_t_suffix := 'partition by range (task_id)';
    v_r_suffix := 'partition by range (run_id)';
    v_c_suffix := 'partition by range (task_id)';
    v_w_suffix := 'partition by range (run_id)';
    v_t_idempotency_def := 'idempotency_key text';
  else
    v_t_suffix := 'with (fillfactor=70)';
    v_r_suffix := 'with (fillfactor=70)';
    v_c_suffix := 'with (fillfactor=70)';
    v_w_suffix := '';
    v_t_idempotency_def := 'idempotency_key text unique';
  end if;

  execute format(
    'create table if not exists absurd.%I (
        task_id uuid primary key,
        task_name text not null,
        params jsonb not null,
        headers jsonb,
        retry_strategy jsonb,
        max_attempts integer,
        cancellation jsonb,
        enqueue_at timestamptz not null default absurd.current_time(),
        first_started_at timestamptz,
        state text not null check (state in (''pending'', ''running'', ''sleeping'', ''completed'', ''failed'', ''cancelled'')),
        attempts integer not null default 0,
        last_attempt_run uuid,
        completed_payload jsonb,
        cancelled_at timestamptz,
        %s
     ) %s',
    't_' || p_queue_name,
    v_t_idempotency_def,
    v_t_suffix
  );

  execute format(
    'create table if not exists absurd.%I (
        run_id uuid primary key,
        task_id uuid not null,
        attempt integer not null,
        state text not null check (state in (''pending'', ''running'', ''sleeping'', ''completed'', ''failed'', ''cancelled'')),
        claimed_by text,
        claim_expires_at timestamptz,
        available_at timestamptz not null,
        wake_event text,
        event_payload jsonb,
        started_at timestamptz,
        completed_at timestamptz,
        failed_at timestamptz,
        result jsonb,
        failure_reason jsonb,
        created_at timestamptz not null default absurd.current_time()
     ) %s',
    'r_' || p_queue_name,
    v_r_suffix
  );

  execute format(
    'create table if not exists absurd.%I (
        task_id uuid not null,
        checkpoint_name text not null,
        state jsonb,
        status text not null default ''committed'',
        owner_run_id uuid,
        updated_at timestamptz not null default absurd.current_time(),
        primary key (task_id, checkpoint_name)
     ) %s',
    'c_' || p_queue_name,
    v_c_suffix
  );

  execute format(
    'create table if not exists absurd.%I (
        event_name text primary key,
        payload jsonb,
        emitted_at timestamptz not null default absurd.current_time()
     )',
    'e_' || p_queue_name
  );

  execute format(
    'create table if not exists absurd.%I (
        task_id uuid not null,
        run_id uuid not null,
        step_name text not null,
        event_name text not null,
        timeout_at timestamptz,
        created_at timestamptz not null default absurd.current_time(),
        primary key (run_id, step_name)
     ) %s',
    'w_' || p_queue_name,
    v_w_suffix
  );

  if v_storage_mode = 'partitioned' then
    execute format(
      'create table if not exists absurd.%I (
          idempotency_key text primary key,
          task_id uuid not null
       )',
      'i_' || p_queue_name
    );
  end if;

  execute format(
    'create index if not exists %I on absurd.%I (state, available_at)',
    ('r_' || p_queue_name) || '_sai',
    'r_' || p_queue_name
  );

  execute format(
    'create index if not exists %I on absurd.%I (task_id)',
    ('r_' || p_queue_name) || '_ti',
    'r_' || p_queue_name
  );

  execute format(
    'create index if not exists %I on absurd.%I (claim_expires_at)
      where state = ''running''
        and claim_expires_at is not null',
    ('r_' || p_queue_name) || '_cei',
    'r_' || p_queue_name
  );

  execute format(
    'create index if not exists %I on absurd.%I (task_id)
      where cancellation is not null',
    ('t_' || p_queue_name) || '_ci',
    't_' || p_queue_name
  );

  execute format(
    'create index if not exists %I on absurd.%I (event_name)',
    ('w_' || p_queue_name) || '_eni',
    'w_' || p_queue_name
  );

  execute format(
    'create index if not exists %I on absurd.%I (task_id)',
    ('w_' || p_queue_name) || '_ti',
    'w_' || p_queue_name
  );

  execute format(
    'create index if not exists %I on absurd.%I (emitted_at)',
    ('e_' || p_queue_name) || '_eai',
    'e_' || p_queue_name
  );

  if v_storage_mode = 'partitioned' then
    execute format(
      'create index if not exists %I on absurd.%I (task_id)',
      ('i_' || p_queue_name) || '_ti',
      'i_' || p_queue_name
    );

    perform absurd.ensure_partitions(p_queue_name);
  end if;
end;
$$;

CREATE FUNCTION absurd.extend_claim(p_queue_name text, p_run_id uuid, p_extend_by integer) RETURNS void
    LANGUAGE plpgsql
    AS $_$
declare
  v_now timestamptz := absurd.current_time();
  v_task_state text;
  v_run_state text;
  v_claim_expires_at timestamptz;
begin
  if p_extend_by is null or p_extend_by <= 0 then
    raise exception 'extend_by must be > 0';
  end if;

  execute format(
    'select r.state,
            r.claim_expires_at,
            t.state
       from absurd.%I r
       join absurd.%I t on t.task_id = r.task_id
      where r.run_id = $1
      for update',
    'r_' || p_queue_name,
    't_' || p_queue_name
  )
  into v_run_state, v_claim_expires_at, v_task_state
  using p_run_id;

  if v_run_state is null then
    raise exception 'Run "%" not found in queue "%"', p_run_id, p_queue_name;
  end if;

  if v_task_state = 'cancelled' then
    raise exception sqlstate 'AB001' using message = 'Task has been cancelled';
  end if;

  if v_run_state <> 'running' then
    if v_run_state = 'failed' then
      raise exception sqlstate 'AB002' using message = format('Run "%s" has already failed in queue "%s"', p_run_id, p_queue_name);
    end if;
    raise exception 'Run "%" is not currently running in queue "%"', p_run_id, p_queue_name;
  end if;

  if v_claim_expires_at is null then
    raise exception 'Run "%" does not have an active claim in queue "%"', p_run_id, p_queue_name;
  end if;

  execute format(
    'update absurd.%I
        set claim_expires_at = $2 + make_interval(secs => $3)
      where run_id = $1',
    'r_' || p_queue_name
  )
  using p_run_id, v_now, p_extend_by;
end;
$_$;

CREATE FUNCTION absurd.fail_run(p_queue_name text, p_run_id uuid, p_reason jsonb, p_retry_at timestamp with time zone DEFAULT NULL::timestamp with time zone) RETURNS void
    LANGUAGE plpgsql
    AS $_$
declare
  v_task_id uuid;
  v_attempt integer;
  v_run_state text;
  v_retry_strategy jsonb;
  v_max_attempts integer;
  v_now timestamptz := absurd.current_time();
  v_next_attempt integer;
  v_delay_seconds double precision := 0;
  v_next_available timestamptz;
  v_first_started timestamptz;
  v_cancellation jsonb;
  v_max_duration bigint;
  v_task_cancel boolean := false;
  v_new_run_id uuid;
  v_task_state_after text;
  v_recorded_attempt integer;
  v_last_attempt_run uuid := p_run_id;
  v_cancelled_at timestamptz := null;
begin
  execute format(
    'select r.task_id, r.attempt, r.state
       from absurd.%I r
      where r.run_id = $1
      for update',
    'r_' || p_queue_name
  )
  into v_task_id, v_attempt, v_run_state
  using p_run_id;

  if v_task_id is null then
    raise exception 'Run "%" cannot be failed in queue "%"', p_run_id, p_queue_name;
  end if;

  if v_run_state = 'cancelled' then
    raise exception sqlstate 'AB001' using message = 'Task has been cancelled';
  end if;

  if v_run_state = 'failed' then
    raise exception sqlstate 'AB002' using message = format('Run "%s" has already failed in queue "%s"', p_run_id, p_queue_name);
  end if;

  if v_run_state not in ('running', 'sleeping') then
    raise exception 'Run "%" cannot be failed in queue "%"', p_run_id, p_queue_name;
  end if;

  execute format(
    'select retry_strategy, max_attempts, first_started_at, cancellation
       from absurd.%I
      where task_id = $1
      for update',
    't_' || p_queue_name
  )
  into v_retry_strategy, v_max_attempts, v_first_started, v_cancellation
  using v_task_id;

  execute format(
    'update absurd.%I
        set state = ''failed'',
            wake_event = null,
            failed_at = $2,
            failure_reason = $3
      where run_id = $1',
    'r_' || p_queue_name
  ) using p_run_id, v_now, p_reason;

  v_next_attempt := v_attempt + 1;
  v_task_state_after := 'failed';
  v_recorded_attempt := v_attempt;

  if v_max_attempts is null or v_next_attempt <= v_max_attempts then
    if p_retry_at is not null then
      v_next_available := p_retry_at;
    else
      -- Legacy tasks may contain retry strategies that predate validation. If
      -- one is invalid, fail the task permanently rather than wedging the queue.
      begin
        v_delay_seconds := absurd.retry_delay_seconds(v_retry_strategy, v_attempt);
        v_next_available := v_now + (v_delay_seconds * interval '1 second');
      exception
        when sqlstate 'AB003' then
          v_next_available := null;
      end;
    end if;

    if v_next_available < v_now then
      v_next_available := v_now;
    end if;

    if v_cancellation is not null then
      v_max_duration := (v_cancellation->>'max_duration')::bigint;
      if v_max_duration is not null and v_first_started is not null then
        if extract(epoch from (v_next_available - v_first_started)) >= v_max_duration then
          v_task_cancel := true;
        end if;
      end if;
    end if;

    if not v_task_cancel and v_next_available is not null then
      v_task_state_after := case when v_next_available > v_now then 'sleeping' else 'pending' end;
      v_new_run_id := absurd.portable_uuidv7();
      v_recorded_attempt := v_next_attempt;
      v_last_attempt_run := v_new_run_id;
      execute format(
        'insert into absurd.%I (run_id, task_id, attempt, state, available_at, wake_event, event_payload, result, failure_reason)
         values ($1, $2, $3, $4, $5, null, null, null, null)',
        'r_' || p_queue_name
      )
      using v_new_run_id, v_task_id, v_next_attempt, v_task_state_after, v_next_available;
    end if;
  end if;

  if v_task_cancel then
    v_task_state_after := 'cancelled';
    v_cancelled_at := v_now;
    v_recorded_attempt := greatest(v_recorded_attempt, v_attempt);
    v_last_attempt_run := p_run_id;
  end if;

  execute format(
    'update absurd.%I
        set state = $2,
            attempts = greatest(attempts, $3),
            last_attempt_run = $4,
            cancelled_at = coalesce(cancelled_at, $5)
      where task_id = $1',
    't_' || p_queue_name
  ) using v_task_id, v_task_state_after, v_recorded_attempt, v_last_attempt_run, v_cancelled_at;

  execute format(
    'delete from absurd.%I where run_id = $1',
    'w_' || p_queue_name
  ) using p_run_id;
end;
$_$;

CREATE FUNCTION absurd.get_queue_policy(p_queue_name text) RETURNS TABLE(queue_name text, storage_mode text, default_partition text, partition_lookahead interval, partition_lookback interval, cleanup_ttl interval, cleanup_limit integer, detach_mode text, detach_min_age interval)
    LANGUAGE sql
    AS $$
  select
    q.queue_name,
    q.storage_mode,
    q.default_partition,
    q.partition_lookahead,
    q.partition_lookback,
    q.cleanup_ttl,
    q.cleanup_limit,
    q.detach_mode,
    q.detach_min_age
  from absurd.queues q
  where q.queue_name = p_queue_name;
$$;

CREATE FUNCTION absurd.get_schema_version() RETURNS text
    LANGUAGE sql
    AS $$
  select '0.5.1'::text;
$$;

CREATE FUNCTION absurd.get_task_checkpoint_state(p_queue_name text, p_task_id uuid, p_step_name text, p_include_pending boolean DEFAULT false) RETURNS TABLE(checkpoint_name text, state jsonb, status text, owner_run_id uuid, updated_at timestamp with time zone)
    LANGUAGE plpgsql
    AS $_$
begin
  return query execute format(
    'select checkpoint_name, state, status, owner_run_id, updated_at
       from absurd.%I
      where task_id = $1
        and checkpoint_name = $2
        and ($3 or status = ''committed'')',
    'c_' || p_queue_name
  ) using p_task_id, p_step_name, coalesce(p_include_pending, false);
end;
$_$;

CREATE FUNCTION absurd.get_task_checkpoint_states(p_queue_name text, p_task_id uuid, p_run_id uuid) RETURNS TABLE(checkpoint_name text, state jsonb, status text, owner_run_id uuid, updated_at timestamp with time zone)
    LANGUAGE plpgsql
    AS $_$
declare
  v_run_task_id uuid;
  v_run_attempt integer;
begin
  execute format(
    'select task_id, attempt
       from absurd.%I
      where run_id = $1',
    'r_' || p_queue_name
  )
  into v_run_task_id, v_run_attempt
  using p_run_id;

  if v_run_task_id is null then
    raise exception 'Run "%" not found in queue "%"', p_run_id, p_queue_name;
  end if;

  if v_run_task_id <> p_task_id then
    raise exception 'Run "%" does not belong to task "%" in queue "%"', p_run_id, p_task_id, p_queue_name;
  end if;

  return query execute format(
    'select c.checkpoint_name,
            c.state,
            c.status,
            c.owner_run_id,
            c.updated_at
       from absurd.%1$I c
       left join absurd.%2$I owner_run on owner_run.run_id = c.owner_run_id
      where c.task_id = $1
        and c.status = ''committed''
        and (owner_run.attempt is null or owner_run.attempt <= $2)
      order by c.updated_at asc',
    'c_' || p_queue_name,
    'r_' || p_queue_name
  ) using p_task_id, v_run_attempt;
end;
$_$;

CREATE FUNCTION absurd.get_task_result(p_queue_name text, p_task_id uuid) RETURNS TABLE(task_id uuid, state text, result jsonb, failure_reason jsonb)
    LANGUAGE plpgsql
    AS $_$
begin
  p_queue_name := absurd.validate_queue_name(p_queue_name);

  return query execute format(
    'select t.task_id,
            t.state,
            case when t.state = ''completed'' then t.completed_payload else null end as result,
            case when t.state = ''failed'' then r.failure_reason else null end as failure_reason
       from absurd.%I t
       left join absurd.%I r on r.run_id = t.last_attempt_run
      where t.task_id = $1',
    't_' || p_queue_name,
    'r_' || p_queue_name
  ) using p_task_id;
end;
$_$;

CREATE FUNCTION absurd.list_detach_candidates(p_queue_name text DEFAULT NULL::text) RETURNS TABLE(queue_name text, parent_table text, partition_table text)
    LANGUAGE plpgsql
    AS $$
declare
  v_now timestamptz := absurd.current_time();
  v_queue record;
  v_parent_prefix text;
  v_parent_table text;
  v_parent_oid oid;
  v_part record;
  v_upper_uuid uuid;
  v_upper_ts timestamptz;
  v_has_rows boolean;
begin
  if p_queue_name is not null then
    p_queue_name := absurd.validate_queue_name(p_queue_name);

    if not exists (
      select 1
      from absurd.queues q
      where q.queue_name = p_queue_name
    ) then
      raise exception 'Queue "%" does not exist', p_queue_name;
    end if;
  end if;

  for v_queue in
    select
      q.queue_name,
      q.detach_mode,
      q.detach_min_age
    from absurd.queues q
    where q.storage_mode = 'partitioned'
      and q.detach_mode = 'empty'
      and (p_queue_name is null or q.queue_name = p_queue_name)
    order by q.queue_name
  loop
    foreach v_parent_prefix in array array['t', 'r', 'c', 'w'] loop
      v_parent_table := v_parent_prefix || '_' || v_queue.queue_name;

      select c.oid
        into v_parent_oid
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'absurd'
         and c.relname = v_parent_table;

      if v_parent_oid is null then
        continue;
      end if;

      for v_part in
        select
          child.relname as partition_name,
          pg_get_expr(child.relpartbound, child.oid) as part_bound
        from pg_inherits inh
        join pg_class child on child.oid = inh.inhrelid
        where inh.inhparent = v_parent_oid
      loop
        if v_part.part_bound = 'DEFAULT' then
          continue;
        end if;

        select
          (regexp_match(v_part.part_bound, 'TO \(''([^'']+)''(::uuid)?\)'))[1]::uuid
          into v_upper_uuid;

        if v_upper_uuid is null then
          continue;
        end if;

        v_upper_ts := absurd.uuidv7_timestamp(v_upper_uuid);

        if v_upper_ts is null then
          continue;
        end if;

        if v_upper_ts >= (v_now - v_queue.detach_min_age) then
          continue;
        end if;

        execute format(
          'select exists (select 1 from absurd.%I limit 1)',
          v_part.partition_name
        )
        into v_has_rows;

        if coalesce(v_has_rows, false) then
          continue;
        end if;

        queue_name := v_queue.queue_name;
        parent_table := v_parent_table;
        partition_table := v_part.partition_name;
        return next;
      end loop;
    end loop;
  end loop;
end;
$$;

CREATE FUNCTION absurd.list_queues() RETURNS TABLE(queue_name text)
    LANGUAGE sql
    AS $$
  select queue_name from absurd.queues order by queue_name;
$$;

CREATE FUNCTION absurd.partition_week_tag(p_ts timestamp with time zone) RETURNS text
    LANGUAGE sql IMMUTABLE STRICT
    AS $$
  with bucket as (
    select absurd.week_bucket_utc(p_ts) at time zone 'UTC' as ts
  )
  select
    ((extract(isoyear from ts)::int % 10)::text) ||
    lpad((extract(week from ts)::int)::text, 2, '0')
  from bucket;
$$;

CREATE FUNCTION absurd.portable_uuidv7() RETURNS uuid
    LANGUAGE plpgsql
    AS $$
declare
  ts_ms bigint;
  b bytea;
  rnd bytea;
  i int;
begin
  if to_regprocedure('pg_catalog.uuidv7()') is not null then
    return pg_catalog.uuidv7 ();
  end if;
  ts_ms := floor(extract(epoch from absurd.current_time()) * 1000)::bigint;
  rnd := uuid_send(pg_catalog.gen_random_uuid ());
  b := repeat(E'\\000', 16)::bytea;
  for i in 0..5 loop
    b := set_byte(b, i, ((ts_ms >> ((5 - i) * 8)) & 255)::int);
  end loop;
  for i in 6..15 loop
    b := set_byte(b, i, get_byte(rnd, i));
  end loop;
  b := set_byte(b, 6, ((get_byte(b, 6) & 15) | (7 << 4)));
  b := set_byte(b, 8, ((get_byte(b, 8) & 63) | 128));
  return encode(b, 'hex')::uuid;
end;
$$;

CREATE FUNCTION absurd.retry_delay_seconds(p_strategy jsonb, p_attempt integer) RETURNS double precision
    LANGUAGE plpgsql IMMUTABLE
    AS $$
declare
  v_limit constant double precision := 86400;
  v_kind text;
  v_base double precision;
  v_factor double precision;
  v_max_seconds double precision;
  v_exponent integer := greatest(coalesce(p_attempt, 1) - 1, 0);
begin
  if p_strategy is null then
    return 0;
  end if;
  if jsonb_typeof(p_strategy) <> 'object' then
    raise exception sqlstate 'AB003'
      using message = 'retry_strategy must be a JSON object';
  end if;

  v_kind := coalesce(p_strategy->>'kind', 'none');
  if v_kind not in ('none', 'fixed', 'exponential') then
    raise exception sqlstate 'AB003'
      using message = format('Unsupported retry strategy kind "%s"', v_kind);
  end if;
  if v_kind = 'none' then
    return 0;
  end if;

  v_base := coalesce(
    (p_strategy->>'base_seconds')::double precision,
    case when v_kind = 'fixed' then 60 else 30 end
  );
  if v_base not between 0 and v_limit then
    raise exception sqlstate 'AB003'
      using message = 'retry_strategy.base_seconds must be between 0 and 86400';
  end if;
  if v_kind = 'fixed' then
    return v_base;
  end if;

  v_factor := coalesce((p_strategy->>'factor')::double precision, 2);
  v_max_seconds := coalesce(
    (p_strategy->>'max_seconds')::double precision,
    v_limit
  );
  if v_factor < 0 or v_factor::text in ('NaN', 'Infinity', '-Infinity') then
    raise exception sqlstate 'AB003'
      using message = 'retry_strategy.factor must be a finite non-negative number';
  end if;
  if v_max_seconds not between 0 and v_limit then
    raise exception sqlstate 'AB003'
      using message = 'retry_strategy.max_seconds must be between 0 and 86400';
  end if;
  if v_base = 0 then
    return 0;
  end if;

  begin
    return least(v_base * power(v_factor, v_exponent), v_max_seconds);
  exception
    when numeric_value_out_of_range then
      return case when v_factor < 1 then 0 else v_max_seconds end;
  end;
exception
  when invalid_text_representation or numeric_value_out_of_range then
    raise exception sqlstate 'AB003'
      using message = 'retry_strategy contains an invalid number';
end;
$$;

CREATE FUNCTION absurd.retry_task(p_queue_name text, p_task_id uuid, p_options jsonb DEFAULT '{}'::jsonb) RETURNS TABLE(task_id uuid, run_id uuid, attempt integer, created boolean)
    LANGUAGE plpgsql
    AS $_$
declare
  v_now timestamptz := absurd.current_time();
  v_spawn_new boolean := false;
  v_requested_max_attempts integer;

  v_task_name text;
  v_params jsonb;
  v_headers jsonb;
  v_retry_strategy jsonb;
  v_task_max_attempts integer;
  v_cancellation jsonb;
  v_task_attempts integer;
  v_task_state text;

  v_new_run_id uuid;
  v_new_attempt integer;
  v_spawn_options jsonb;
begin
  if p_options is not null then
    if p_options ? 'spawn_new' then
      v_spawn_new := coalesce((p_options->>'spawn_new')::boolean, false);
    end if;
    if p_options ? 'max_attempts' then
      v_requested_max_attempts := (p_options->>'max_attempts')::int;
      if v_requested_max_attempts is not null and v_requested_max_attempts < 1 then
        raise exception 'max_attempts must be >= 1';
      end if;
    end if;
  end if;

  execute format(
    'select task_name,
            params,
            headers,
            retry_strategy,
            max_attempts,
            cancellation,
            attempts,
            state
       from absurd.%I
      where task_id = $1
      for update',
    't_' || p_queue_name
  )
  into v_task_name,
       v_params,
       v_headers,
       v_retry_strategy,
       v_task_max_attempts,
       v_cancellation,
       v_task_attempts,
       v_task_state
  using p_task_id;

  if v_task_state is null then
    raise exception 'Task "%" not found in queue "%"', p_task_id, p_queue_name;
  end if;

  if v_task_state <> 'failed' then
    raise exception 'Task "%" is not currently failed in queue "%"', p_task_id, p_queue_name;
  end if;

  if v_spawn_new then
    v_spawn_options := jsonb_strip_nulls(jsonb_build_object(
      'headers', v_headers,
      'retry_strategy', v_retry_strategy,
      'max_attempts', coalesce(v_requested_max_attempts, v_task_max_attempts),
      'cancellation', v_cancellation
    ));

    return query
      select s.task_id, s.run_id, s.attempt, s.created
        from absurd.spawn_task(p_queue_name, v_task_name, v_params, v_spawn_options) s;
    return;
  end if;

  if v_requested_max_attempts is null then
    v_requested_max_attempts := coalesce(v_task_max_attempts, v_task_attempts) + 1;
  end if;

  if v_requested_max_attempts <= v_task_attempts then
    raise exception 'max_attempts (%) must be greater than current attempts (%)',
      v_requested_max_attempts,
      v_task_attempts;
  end if;

  v_new_run_id := absurd.portable_uuidv7();
  v_new_attempt := v_task_attempts + 1;

  execute format(
    'insert into absurd.%I (run_id, task_id, attempt, state, available_at, wake_event, event_payload, result, failure_reason)
     values ($1, $2, $3, ''pending'', $4, null, null, null, null)',
    'r_' || p_queue_name
  )
  using v_new_run_id, p_task_id, v_new_attempt, v_now;

  execute format(
    'update absurd.%I
        set state = ''pending'',
            attempts = greatest(attempts, $2),
            max_attempts = $3,
            last_attempt_run = $4,
            cancelled_at = null
      where task_id = $1',
    't_' || p_queue_name
  )
  using p_task_id, v_new_attempt, v_requested_max_attempts, v_new_run_id;

  return query select p_task_id, v_new_run_id, v_new_attempt, false;
end;
$_$;

CREATE FUNCTION absurd.schedule_detach_jobs(p_queue_name text DEFAULT NULL::text) RETURNS TABLE(job_name text, job_id bigint, queue_name text, partition_table text, job_kind text)
    LANGUAGE plpgsql
    AS $_$
declare
  v_scope text;
  v_candidate record;
  v_parent_key text;
  v_candidate_key text;
  v_detach_job_name text;
  v_drop_job_name text;
  v_detach_command text;
  v_drop_command text;
  v_parent_has_default_partition boolean;
  v_job_id bigint;
begin
  if p_queue_name is not null then
    p_queue_name := absurd.validate_queue_name(p_queue_name);
  end if;

  if to_regclass('cron.job') is null then
    raise exception 'pg_cron is not available (missing cron.job)';
  end if;

  if not exists (
    select 1
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'cron'
      and p.proname = 'schedule'
  ) then
    raise exception 'pg_cron is not available (missing cron.schedule)';
  end if;

  if not exists (
    select 1
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'cron'
      and p.proname = 'unschedule'
  ) then
    raise exception 'pg_cron is not available (missing cron.unschedule)';
  end if;

  v_scope := case
    when p_queue_name is null then 'all'
    else substr(md5(p_queue_name), 1, 12)
  end;

  for v_candidate in
    with candidates as (
      select
        c.*,
        absurd.uuidv7_timestamp(
          (regexp_match(
            pg_get_expr(child.relpartbound, child.oid),
            'TO \(''([^'']+)''(::uuid)?\)'
          ))[1]::uuid
        ) as upper_ts
      from absurd.list_detach_candidates(p_queue_name) c
      join pg_class child on child.relname = c.partition_table
      join pg_namespace n on n.oid = child.relnamespace
      where n.nspname = 'absurd'
    ),
    ranked as (
      select
        candidates.*,
        row_number() over (
          partition by candidates.parent_table
          order by candidates.upper_ts asc nulls last, candidates.partition_table asc
        ) as rn
      from candidates
    )
    select
      ranked.queue_name,
      ranked.parent_table,
      ranked.partition_table
    from ranked
    where ranked.rn = 1
    order by ranked.queue_name, ranked.parent_table, ranked.partition_table
  loop
    v_parent_key := substr(md5(v_candidate.parent_table), 1, 8);

    -- Only one active detach pipeline per parent table.
    if exists (
      select 1
      from cron.job
      where jobname like ('absurd_detach_run_%_' || v_parent_key || '_%')
         or jobname like ('absurd_drop_run_%_' || v_parent_key || '_%')
    ) then
      continue;
    end if;

    v_candidate_key := substr(
      md5(v_candidate.parent_table || ':' || v_candidate.partition_table),
      1,
      12
    );

    v_detach_job_name := format(
      'absurd_detach_run_%s_%s_%s',
      v_scope,
      v_parent_key,
      v_candidate_key
    );
    v_drop_job_name := format(
      'absurd_drop_run_%s_%s_%s',
      v_scope,
      v_parent_key,
      v_candidate_key
    );

    if not exists (
      select 1
      from cron.job
      where jobname = v_detach_job_name
         or jobname like ('absurd_detach_run_%_' || v_candidate_key)
    ) then
      select exists (
        select 1
        from pg_class parent
        join pg_namespace pn on pn.oid = parent.relnamespace
        join pg_inherits inh on inh.inhparent = parent.oid
        join pg_class child on child.oid = inh.inhrelid
        where pn.nspname = 'absurd'
          and parent.relname = v_candidate.parent_table
          and pg_get_expr(child.relpartbound, child.oid) = 'DEFAULT'
      )
      into v_parent_has_default_partition;

      v_detach_command := format(
        'alter table absurd.%I detach partition absurd.%I',
        v_candidate.parent_table,
        v_candidate.partition_table
      );

      if not coalesce(v_parent_has_default_partition, false) then
        v_detach_command := v_detach_command || ' concurrently';
      end if;

      execute 'select cron.schedule($1, $2, $3)'
        into v_job_id
        using v_detach_job_name, '* * * * *', v_detach_command;

      job_name := v_detach_job_name;
      job_id := v_job_id;
      queue_name := v_candidate.queue_name;
      partition_table := v_candidate.partition_table;
      job_kind := 'detach';
      return next;
    end if;

    if not exists (
      select 1
      from cron.job
      where jobname = v_drop_job_name
         or jobname like ('absurd_drop_run_%_' || v_candidate_key)
    ) then
      v_drop_command := format(
        'select absurd.drop_detached_partition(%L, %L);',
        v_candidate.partition_table,
        v_drop_job_name
      );

      execute 'select cron.schedule($1, $2, $3)'
        into v_job_id
        using v_drop_job_name, '* * * * *', v_drop_command;

      job_name := v_drop_job_name;
      job_id := v_job_id;
      queue_name := v_candidate.queue_name;
      partition_table := v_candidate.partition_table;
      job_kind := 'drop';
      return next;
    end if;
  end loop;
end;
$_$;

CREATE FUNCTION absurd.schedule_run(p_queue_name text, p_run_id uuid, p_wake_at timestamp with time zone) RETURNS void
    LANGUAGE plpgsql
    AS $_$
declare
  v_task_id uuid;
begin
  execute format(
    'select task_id
       from absurd.%I
      where run_id = $1
        and state = ''running''
      for update',
    'r_' || p_queue_name
  )
  into v_task_id
  using p_run_id;

  if v_task_id is null then
    raise exception 'Run "%" is not currently running in queue "%"', p_run_id, p_queue_name;
  end if;

  execute format(
    'update absurd.%I
        set state = ''sleeping'',
            claimed_by = null,
            claim_expires_at = null,
            available_at = $2,
            wake_event = null
      where run_id = $1',
    'r_' || p_queue_name
  ) using p_run_id, p_wake_at;

  execute format(
    'update absurd.%I
        set state = ''sleeping''
      where task_id = $1',
    't_' || p_queue_name
  ) using v_task_id;
end;
$_$;

CREATE FUNCTION absurd.set_queue_policy(p_queue_name text, p_policy jsonb) RETURNS void
    LANGUAGE plpgsql
    AS $$
declare
  v_policy jsonb := coalesce(p_policy, '{}'::jsonb);
  v_unknown_key text;
  v_exists boolean := false;
  v_storage_mode text;
  v_default_partition text;
  v_previous_default_partition text;
  v_parent_prefix text;
  v_parent_table text;
  v_default_table text;
  v_default_attached boolean;
  v_default_has_rows boolean;

  v_partition_lookahead interval;
  v_partition_lookback interval;
  v_cleanup_ttl interval;
  v_cleanup_limit integer;
  v_detach_mode text;
  v_detach_min_age interval;
begin
  p_queue_name := absurd.validate_queue_name(p_queue_name);

  if jsonb_typeof(v_policy) <> 'object' then
    raise exception 'Queue policy must be a JSON object';
  end if;

  select k.key
    into v_unknown_key
    from jsonb_object_keys(v_policy) as k(key)
   where k.key not in (
      'partition_lookahead',
      'partition_lookback',
      'cleanup_ttl',
      'cleanup_limit',
      'detach_mode',
      'detach_min_age',
      'default_partition'
   )
   limit 1;

  if v_unknown_key is not null then
    raise exception 'Unsupported queue policy key "%"', v_unknown_key;
  end if;

  select exists (
    select 1
    from absurd.queues
    where queue_name = p_queue_name
  )
  into v_exists;

  if not v_exists then
    raise exception 'Queue "%" does not exist', p_queue_name;
  end if;

  select
    storage_mode,
    default_partition,
    partition_lookahead,
    partition_lookback,
    cleanup_ttl,
    cleanup_limit,
    detach_mode,
    detach_min_age
  into
    v_storage_mode,
    v_default_partition,
    v_partition_lookahead,
    v_partition_lookback,
    v_cleanup_ttl,
    v_cleanup_limit,
    v_detach_mode,
    v_detach_min_age
  from absurd.queues
  where queue_name = p_queue_name
  for update;

  if v_policy ? 'partition_lookahead' then
    v_partition_lookahead := (v_policy->>'partition_lookahead')::interval;
  end if;

  if v_policy ? 'partition_lookback' then
    v_partition_lookback := (v_policy->>'partition_lookback')::interval;
  end if;

  if v_policy ? 'cleanup_ttl' then
    v_cleanup_ttl := (v_policy->>'cleanup_ttl')::interval;
  end if;

  if v_policy ? 'cleanup_limit' then
    v_cleanup_limit := (v_policy->>'cleanup_limit')::integer;
  end if;

  if v_policy ? 'detach_mode' then
    v_detach_mode := lower(trim(coalesce(v_policy->>'detach_mode', '')));
  end if;

  if v_policy ? 'detach_min_age' then
    v_detach_min_age := (v_policy->>'detach_min_age')::interval;
  end if;

  v_previous_default_partition := v_default_partition;

  if v_policy ? 'default_partition' then
    v_default_partition := lower(trim(coalesce(v_policy->>'default_partition', '')));
  end if;

  if v_partition_lookahead < interval '0 seconds' then
    raise exception 'partition_lookahead must be non-negative';
  end if;

  if v_partition_lookback < interval '0 seconds' then
    raise exception 'partition_lookback must be non-negative';
  end if;

  if v_cleanup_ttl < interval '0 seconds' then
    raise exception 'cleanup_ttl must be non-negative';
  end if;

  if v_cleanup_limit < 1 then
    raise exception 'cleanup_limit must be at least 1';
  end if;

  if v_detach_mode not in ('none', 'empty') then
    raise exception 'Unsupported detach mode "%"', v_detach_mode;
  end if;

  if v_detach_min_age < interval '0 seconds' then
    raise exception 'detach_min_age must be non-negative';
  end if;

  if v_default_partition not in ('enabled', 'disabled') then
    raise exception 'Unsupported default_partition mode "%"', v_default_partition;
  end if;

  if v_storage_mode <> 'partitioned' and v_policy ? 'default_partition' then
    raise exception 'default_partition policy is only supported for partitioned queues';
  end if;

  update absurd.queues
     set default_partition = v_default_partition,
         partition_lookahead = v_partition_lookahead,
         partition_lookback = v_partition_lookback,
         cleanup_ttl = v_cleanup_ttl,
         cleanup_limit = v_cleanup_limit,
         detach_mode = v_detach_mode,
         detach_min_age = v_detach_min_age
   where queue_name = p_queue_name;

  if v_storage_mode = 'partitioned'
     and v_previous_default_partition <> v_default_partition then
    if v_default_partition = 'enabled' then
      perform absurd.ensure_partitions(p_queue_name);
    else
      foreach v_parent_prefix in array array['t', 'r', 'c', 'w'] loop
        v_parent_table := v_parent_prefix || '_' || p_queue_name;
        v_default_table := v_parent_table || '_d';

        select exists (
          select 1
          from pg_inherits inh
          join pg_class parent on parent.oid = inh.inhparent
          join pg_class child on child.oid = inh.inhrelid
          join pg_namespace n on n.oid = parent.relnamespace
          where n.nspname = 'absurd'
            and parent.relname = v_parent_table
            and child.relname = v_default_table
        )
        into v_default_attached;

        if not coalesce(v_default_attached, false) then
          continue;
        end if;

        -- Block out-of-window writes into the default partition while we
        -- validate emptiness and detach/drop it.
        execute format(
          'lock table absurd.%I in access exclusive mode',
          v_default_table
        );

        execute format(
          'select exists (select 1 from absurd.%I limit 1)',
          v_default_table
        )
        into v_default_has_rows;

        if coalesce(v_default_has_rows, false) then
          raise exception
            'Cannot disable default_partition for queue "%": default partition "%" is not empty',
            p_queue_name,
            v_default_table;
        end if;

        execute format(
          'alter table absurd.%I detach partition absurd.%I',
          v_parent_table,
          v_default_table
        );
        execute format('drop table if exists absurd.%I', v_default_table);
      end loop;
    end if;
  end if;
end;
$$;

CREATE FUNCTION absurd.set_task_checkpoint_state(p_queue_name text, p_task_id uuid, p_step_name text, p_state jsonb, p_owner_run uuid, p_extend_claim_by integer DEFAULT NULL::integer) RETURNS void
    LANGUAGE plpgsql
    AS $_$
declare
  v_now timestamptz := absurd.current_time();
  v_new_attempt integer;
  v_existing_attempt integer;
  v_existing_owner uuid;
  v_task_state text;
  v_run_state text;
begin
  if p_step_name is null or length(trim(p_step_name)) = 0 then
    raise exception 'step_name must be provided';
  end if;

  execute format(
    'select r.attempt, r.state, t.state
       from absurd.%I r
       join absurd.%I t on t.task_id = r.task_id
      where r.run_id = $1',
    'r_' || p_queue_name,
    't_' || p_queue_name
  )
  into v_new_attempt, v_run_state, v_task_state
  using p_owner_run;

  if v_new_attempt is null then
    raise exception 'Run "%" not found for checkpoint', p_owner_run;
  end if;

  if v_task_state = 'cancelled' then
    raise exception sqlstate 'AB001' using message = 'Task has been cancelled';
  end if;

  if v_run_state = 'failed' then
    raise exception sqlstate 'AB002' using message = format('Run "%s" has already failed in queue "%s"', p_owner_run, p_queue_name);
  end if;

  -- Extend the claim if requested
  if p_extend_claim_by is not null and p_extend_claim_by > 0 then
    execute format(
      'update absurd.%I
          set claim_expires_at = $2 + make_interval(secs => $3)
        where run_id = $1
          and state = ''running''
          and claim_expires_at is not null',
      'r_' || p_queue_name
    )
    using p_owner_run, v_now, p_extend_claim_by;
  end if;

  execute format(
    'select c.owner_run_id,
            r.attempt
       from absurd.%I c
       left join absurd.%I r on r.run_id = c.owner_run_id
      where c.task_id = $1
        and c.checkpoint_name = $2',
    'c_' || p_queue_name,
    'r_' || p_queue_name
  )
  into v_existing_owner, v_existing_attempt
  using p_task_id, p_step_name;

  if v_existing_owner is null or v_existing_attempt is null or v_new_attempt >= v_existing_attempt then
    execute format(
      'insert into absurd.%I (task_id, checkpoint_name, state, status, owner_run_id, updated_at)
       values ($1, $2, $3, ''committed'', $4, $5)
       on conflict (task_id, checkpoint_name)
       do update set state = excluded.state,
                     status = excluded.status,
                     owner_run_id = excluded.owner_run_id,
                     updated_at = excluded.updated_at',
      'c_' || p_queue_name
    ) using p_task_id, p_step_name, p_state, p_owner_run, v_now;
  end if;
end;
$_$;

CREATE FUNCTION absurd.spawn_task(p_queue_name text, p_task_name text, p_params jsonb, p_options jsonb DEFAULT '{}'::jsonb) RETURNS TABLE(task_id uuid, run_id uuid, attempt integer, created boolean)
    LANGUAGE plpgsql
    AS $_$
declare
  v_task_id uuid := absurd.portable_uuidv7();
  v_run_id uuid := absurd.portable_uuidv7();
  v_attempt integer := 1;
  v_headers jsonb;
  v_retry_strategy jsonb;
  v_max_attempts integer;
  v_cancellation jsonb;
  v_idempotency_key text;
  v_existing_task_id uuid;
  v_existing_run_id uuid;
  v_existing_attempt integer;
  v_row_count integer;
  v_storage_mode text := 'unpartitioned';
  v_task_inserted boolean := false;
  v_now timestamptz := absurd.current_time();
  v_params jsonb := coalesce(p_params, 'null'::jsonb);
begin
  if p_task_name is null or length(trim(p_task_name)) = 0 then
    raise exception 'task_name must be provided';
  end if;

  if p_options is not null then
    v_headers := p_options->'headers';
    v_retry_strategy := p_options->'retry_strategy';
    perform absurd.retry_delay_seconds(v_retry_strategy, 1);
    if p_options ? 'max_attempts' then
      v_max_attempts := (p_options->>'max_attempts')::int;
      if v_max_attempts is not null and v_max_attempts < 1 then
        raise exception 'max_attempts must be >= 1';
      end if;
    end if;
    v_cancellation := p_options->'cancellation';
    v_idempotency_key := p_options->>'idempotency_key';
  end if;

  if v_idempotency_key is not null then
    select storage_mode into v_storage_mode
    from absurd.queues
    where queue_name = p_queue_name;

    v_storage_mode := coalesce(v_storage_mode, 'unpartitioned');
    if v_storage_mode not in ('unpartitioned', 'partitioned') then
      raise exception 'Unsupported queue storage mode "%"', v_storage_mode;
    end if;

    if v_storage_mode = 'partitioned' then
      -- Reserve idempotency key via dedicated side table.
      execute format(
        'insert into absurd.%I (idempotency_key, task_id)
         values ($1, $2)
         on conflict (idempotency_key) do nothing',
        'i_' || p_queue_name
      )
      using v_idempotency_key, v_task_id;

      get diagnostics v_row_count = row_count;

      if v_row_count = 0 then
        execute format(
          'select i.task_id, t.last_attempt_run, t.attempts
             from absurd.%I i
             join absurd.%I t on t.task_id = i.task_id
            where i.idempotency_key = $1
              for key share of i',
          'i_' || p_queue_name,
          't_' || p_queue_name
        )
        into v_existing_task_id, v_existing_run_id, v_existing_attempt
        using v_idempotency_key;

        if v_existing_task_id is null then
          raise exception 'Idempotency key "%" in queue "%" was concurrently cleaned up', v_idempotency_key, p_queue_name
            using errcode = '40001',
                  hint = 'Retry spawn_task with the same idempotency key.';
        end if;

        if v_existing_run_id is null then
          raise exception 'Idempotency key "%" in queue "%" resolved to task "%" without a run', v_idempotency_key, p_queue_name, v_existing_task_id;
        end if;

        return query select v_existing_task_id, v_existing_run_id, v_existing_attempt, false;
        return;
      end if;
    else
      -- Unpartitioned queues keep the original unique(idempotency_key)
      -- behavior directly on t_<queue>.
      execute format(
        'insert into absurd.%I (task_id, task_name, params, headers, retry_strategy, max_attempts, cancellation, enqueue_at, first_started_at, state, attempts, last_attempt_run, completed_payload, cancelled_at, idempotency_key)
         values ($1, $2, $3, $4, $5, $6, $7, $8, null, ''pending'', $9, $10, null, null, $11)
         on conflict (idempotency_key) do nothing',
        't_' || p_queue_name
      )
      using v_task_id, p_task_name, v_params, v_headers, v_retry_strategy, v_max_attempts, v_cancellation, v_now, v_attempt, v_run_id, v_idempotency_key;

      get diagnostics v_row_count = row_count;

      if v_row_count = 0 then
        execute format(
          'select task_id, last_attempt_run, attempts
             from absurd.%I
            where idempotency_key = $1',
          't_' || p_queue_name
        )
        into v_existing_task_id, v_existing_run_id, v_existing_attempt
        using v_idempotency_key;

        return query select v_existing_task_id, v_existing_run_id, v_existing_attempt, false;
        return;
      end if;

      v_task_inserted := true;
    end if;
  end if;

  if not v_task_inserted then
    execute format(
      'insert into absurd.%I (task_id, task_name, params, headers, retry_strategy, max_attempts, cancellation, enqueue_at, first_started_at, state, attempts, last_attempt_run, completed_payload, cancelled_at, idempotency_key)
       values ($1, $2, $3, $4, $5, $6, $7, $8, null, ''pending'', $9, $10, null, null, $11)',
      't_' || p_queue_name
    )
    using v_task_id, p_task_name, v_params, v_headers, v_retry_strategy, v_max_attempts, v_cancellation, v_now, v_attempt, v_run_id, v_idempotency_key;
  end if;

  execute format(
    'insert into absurd.%I (run_id, task_id, attempt, state, available_at, wake_event, event_payload, result, failure_reason)
     values ($1, $2, $3, ''pending'', $4, null, null, null, null)',
    'r_' || p_queue_name
  )
  using v_run_id, v_task_id, v_attempt, v_now;

  return query select v_task_id, v_run_id, v_attempt, true;
end;
$_$;

CREATE FUNCTION absurd.uuidv7_floor(p_ts timestamp with time zone) RETURNS uuid
    LANGUAGE plpgsql IMMUTABLE STRICT
    AS $$
declare
  ts_ms bigint := floor(extract(epoch from p_ts) * 1000)::bigint;
  b bytea;
  i int;
begin
  if ts_ms < 0 or ts_ms > 281474976710655 then
    raise exception 'Timestamp "%" is outside UUIDv7 supported range', p_ts;
  end if;

  b := repeat(E'\\000', 16)::bytea;
  for i in 0..5 loop
    b := set_byte(b, i, ((ts_ms >> ((5 - i) * 8)) & 255)::int);
  end loop;

  -- Set UUIDv7 version and RFC4122 variant; keep all randomness bits at 0.
  b := set_byte(b, 6, (7 << 4));
  b := set_byte(b, 8, 128);

  return encode(b, 'hex')::uuid;
end;
$$;

CREATE FUNCTION absurd.uuidv7_timestamp(p_id uuid) RETURNS timestamp with time zone
    LANGUAGE sql IMMUTABLE STRICT
    AS $$
  with bytes as (
    select uuid_send(p_id) as b
  ),
  decoded as (
    select
      (get_byte(b, 6) >> 4) as version,
      ((get_byte(b, 0)::bigint << 40) |
       (get_byte(b, 1)::bigint << 32) |
       (get_byte(b, 2)::bigint << 24) |
       (get_byte(b, 3)::bigint << 16) |
       (get_byte(b, 4)::bigint << 8)  |
        get_byte(b, 5)::bigint) as ts_ms
    from bytes
  )
  select case
           when version = 7 then 'epoch'::timestamptz + (ts_ms * interval '1 millisecond')
           else null
         end
  from decoded;
$$;

CREATE FUNCTION absurd.validate_queue_name(p_queue_name text) RETURNS text
    LANGUAGE plpgsql
    AS $$
begin
  if p_queue_name is null or p_queue_name = '' then
    raise exception 'Queue name must be provided';
  end if;

  if octet_length(p_queue_name) > 57 then
    raise exception 'Queue name "%" is too long (max 57 bytes).', p_queue_name;
  end if;

  return p_queue_name;
end;
$$;

CREATE FUNCTION absurd.week_bucket_utc(p_ts timestamp with time zone) RETURNS timestamp with time zone
    LANGUAGE sql IMMUTABLE STRICT
    AS $$
  select date_trunc('week', p_ts at time zone 'UTC') at time zone 'UTC';
$$;

CREATE FUNCTION core.forget_revoked_push_device() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
  delete from core.push_subscriptions where workspace_id = new.workspace_id and device_id = new.id;
  return null;
end $$;

CREATE FUNCTION core.remember_publish_scope_holder() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
  insert into core.publish_scope_holders (workspace_id, holder_tool, agent_id)
  select new.workspace_id, s.holder_tool, new.agent_id from core.publish_scopes s
  where s.workspace_id = new.workspace_id and s.holder_tool = new.connection || '.' || new.tool
  on conflict do nothing;
  return new;
end $$;

CREATE FUNCTION core.revoke_push_device() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
  update core.devices set revoked_at = now() where workspace_id = old.workspace_id and id = old.device_id and revoked_at is null;
  return null;
end $$;

CREATE TABLE absurd.c_runs (
    task_id uuid NOT NULL,
    checkpoint_name text NOT NULL,
    state jsonb,
    status text DEFAULT 'committed'::text NOT NULL,
    owner_run_id uuid,
    updated_at timestamp with time zone DEFAULT absurd."current_time"() NOT NULL
)
WITH (fillfactor='70');

CREATE TABLE absurd.e_runs (
    event_name text NOT NULL,
    payload jsonb,
    emitted_at timestamp with time zone DEFAULT absurd."current_time"() NOT NULL
);

CREATE TABLE absurd.queues (
    queue_name text NOT NULL,
    created_at timestamp with time zone DEFAULT absurd."current_time"() NOT NULL,
    storage_mode text DEFAULT 'unpartitioned'::text NOT NULL,
    default_partition text DEFAULT 'enabled'::text NOT NULL,
    partition_lookahead interval DEFAULT '28 days'::interval NOT NULL,
    partition_lookback interval DEFAULT '1 day'::interval NOT NULL,
    cleanup_ttl interval DEFAULT '30 days'::interval NOT NULL,
    cleanup_limit integer DEFAULT 1000 NOT NULL,
    detach_mode text DEFAULT 'none'::text NOT NULL,
    detach_min_age interval DEFAULT '30 days'::interval NOT NULL,
    CONSTRAINT queues_cleanup_limit_check CHECK ((cleanup_limit >= 1)),
    CONSTRAINT queues_cleanup_ttl_check CHECK ((cleanup_ttl >= '00:00:00'::interval)),
    CONSTRAINT queues_default_partition_check CHECK ((default_partition = ANY (ARRAY['enabled'::text, 'disabled'::text]))),
    CONSTRAINT queues_detach_min_age_check CHECK ((detach_min_age >= '00:00:00'::interval)),
    CONSTRAINT queues_detach_mode_check CHECK ((detach_mode = ANY (ARRAY['none'::text, 'empty'::text]))),
    CONSTRAINT queues_partition_lookahead_check CHECK ((partition_lookahead >= '00:00:00'::interval)),
    CONSTRAINT queues_partition_lookback_check CHECK ((partition_lookback >= '00:00:00'::interval)),
    CONSTRAINT queues_storage_mode_check CHECK ((storage_mode = ANY (ARRAY['unpartitioned'::text, 'partitioned'::text])))
);

CREATE TABLE absurd.r_runs (
    run_id uuid NOT NULL,
    task_id uuid NOT NULL,
    attempt integer NOT NULL,
    state text NOT NULL,
    claimed_by text,
    claim_expires_at timestamp with time zone,
    available_at timestamp with time zone NOT NULL,
    wake_event text,
    event_payload jsonb,
    started_at timestamp with time zone,
    completed_at timestamp with time zone,
    failed_at timestamp with time zone,
    result jsonb,
    failure_reason jsonb,
    created_at timestamp with time zone DEFAULT absurd."current_time"() NOT NULL,
    CONSTRAINT r_runs_state_check CHECK ((state = ANY (ARRAY['pending'::text, 'running'::text, 'sleeping'::text, 'completed'::text, 'failed'::text, 'cancelled'::text])))
)
WITH (fillfactor='70');

CREATE TABLE absurd.t_runs (
    task_id uuid NOT NULL,
    task_name text NOT NULL,
    params jsonb NOT NULL,
    headers jsonb,
    retry_strategy jsonb,
    max_attempts integer,
    cancellation jsonb,
    enqueue_at timestamp with time zone DEFAULT absurd."current_time"() NOT NULL,
    first_started_at timestamp with time zone,
    state text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    last_attempt_run uuid,
    completed_payload jsonb,
    cancelled_at timestamp with time zone,
    idempotency_key text,
    CONSTRAINT t_runs_state_check CHECK ((state = ANY (ARRAY['pending'::text, 'running'::text, 'sleeping'::text, 'completed'::text, 'failed'::text, 'cancelled'::text])))
)
WITH (fillfactor='70');

CREATE TABLE absurd.w_runs (
    task_id uuid NOT NULL,
    run_id uuid NOT NULL,
    step_name text NOT NULL,
    event_name text NOT NULL,
    timeout_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT absurd."current_time"() NOT NULL
);

CREATE TABLE auth.account (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "accountId" text NOT NULL,
    "providerId" text NOT NULL,
    "userId" uuid NOT NULL,
    "accessToken" text,
    "refreshToken" text,
    "idToken" text,
    "accessTokenExpiresAt" timestamp with time zone,
    "refreshTokenExpiresAt" timestamp with time zone,
    scope text,
    password text,
    "createdAt" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp with time zone NOT NULL
);

CREATE TABLE auth.oauth_access_token (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    token text NOT NULL,
    "clientId" text NOT NULL,
    "sessionId" uuid,
    "userId" uuid,
    "referenceId" text,
    "authorizationCodeId" text,
    resources jsonb,
    "requestedUserInfoClaims" jsonb,
    "refreshId" uuid,
    "expiresAt" timestamp with time zone NOT NULL,
    "createdAt" timestamp with time zone NOT NULL,
    revoked timestamp with time zone,
    confirmation jsonb,
    scopes jsonb NOT NULL
);

CREATE TABLE auth.oauth_client (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "clientId" text NOT NULL,
    "clientSecret" text,
    "clientDiscoveryId" text,
    disabled boolean,
    "skipConsent" boolean,
    "enableEndSession" boolean,
    "subjectType" text,
    scopes jsonb,
    "clientCredentialsScopes" jsonb,
    "userId" uuid,
    "createdAt" timestamp with time zone,
    "updatedAt" timestamp with time zone,
    name text,
    uri text,
    icon text,
    contacts jsonb,
    tos text,
    policy text,
    "softwareId" text,
    "softwareVersion" text,
    "softwareStatement" text,
    "redirectUris" jsonb NOT NULL,
    "postLogoutRedirectUris" jsonb,
    "backchannelLogoutUri" text,
    "backchannelLogoutSessionRequired" boolean,
    "tokenEndpointAuthMethod" text,
    "applicationType" text,
    jwks text,
    "jwksUri" text,
    "grantTypes" jsonb,
    "responseTypes" jsonb,
    "requirePKCE" boolean,
    "dpopBoundAccessTokens" boolean,
    "referenceId" text,
    metadata jsonb
);

CREATE TABLE auth.oauth_client_assertion (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "expiresAt" timestamp with time zone NOT NULL
);

CREATE TABLE auth.oauth_client_resource (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "clientId" text NOT NULL,
    "resourceId" text NOT NULL,
    metadata jsonb,
    "createdAt" timestamp with time zone
);

CREATE TABLE auth.oauth_consent (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "clientId" text NOT NULL,
    "userId" uuid,
    "referenceId" text,
    resources jsonb,
    "requestedUserInfoClaims" jsonb,
    scopes jsonb NOT NULL,
    "createdAt" timestamp with time zone NOT NULL,
    "updatedAt" timestamp with time zone NOT NULL
);

CREATE TABLE auth.oauth_refresh_token (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    token text NOT NULL,
    "clientId" text NOT NULL,
    "sessionId" uuid,
    "userId" uuid NOT NULL,
    "referenceId" text,
    "authorizationCodeId" text,
    resources jsonb,
    "requestedUserInfoClaims" jsonb,
    "expiresAt" timestamp with time zone NOT NULL,
    "createdAt" timestamp with time zone NOT NULL,
    revoked timestamp with time zone,
    "rotatedAt" timestamp with time zone,
    "rotationReplayResponse" text,
    "rotationReplayExpiresAt" timestamp with time zone,
    "authTime" timestamp with time zone,
    confirmation jsonb,
    scopes jsonb NOT NULL
);

CREATE TABLE auth.oauth_resource (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    identifier text NOT NULL,
    name text NOT NULL,
    "accessTokenTtl" integer,
    "refreshTokenTtl" integer,
    "signingAlgorithm" text,
    "signingKeyId" text,
    "allowedScopes" jsonb,
    "customClaims" jsonb,
    "dpopBoundAccessTokensRequired" boolean,
    disabled boolean,
    "createdAt" timestamp with time zone,
    "updatedAt" timestamp with time zone,
    "policyVersion" integer,
    metadata jsonb
);

CREATE TABLE auth.session (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    "expiresAt" timestamp with time zone NOT NULL,
    token text NOT NULL,
    "createdAt" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp with time zone NOT NULL,
    "ipAddress" text,
    "userAgent" text,
    "userId" uuid NOT NULL
);

CREATE TABLE auth.two_factor (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    secret text NOT NULL,
    "backupCodes" text NOT NULL,
    "userId" uuid NOT NULL,
    verified boolean,
    "failedVerificationCount" integer,
    "lockedUntil" timestamp with time zone
);

CREATE TABLE auth.verification (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    identifier text NOT NULL,
    value text NOT NULL,
    "expiresAt" timestamp with time zone NOT NULL,
    "createdAt" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE SEQUENCE core.added_connection_revisions
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

CREATE TABLE core.added_connections (
    workspace_id uuid NOT NULL,
    name text NOT NULL,
    def jsonb NOT NULL,
    revision bigint DEFAULT nextval('core.added_connection_revisions'::regclass) NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT added_connections_name_check CHECK ((name ~ '^[a-z][a-z0-9_]{1,30}$'::text))
);

CREATE TABLE core.agent_reviews (
    workspace_id uuid NOT NULL,
    agent_id uuid NOT NULL,
    attempt_id text NOT NULL,
    by_agent uuid NOT NULL,
    outcome text NOT NULL,
    findings integer NOT NULL,
    filed text[] DEFAULT '{}'::text[] NOT NULL,
    window_from timestamp with time zone,
    window_to timestamp with time zone,
    note text,
    at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT agent_reviews_filed_check CHECK ((cardinality(filed) <= 20)),
    CONSTRAINT agent_reviews_findings_check CHECK ((findings >= 0)),
    CONSTRAINT agent_reviews_note_check CHECK ((char_length(note) <= 300)),
    CONSTRAINT agent_reviews_outcome_check CHECK ((outcome = ANY (ARRAY['reviewed'::text, 'inconclusive'::text])))
);

CREATE TABLE core.agents (
    workspace_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    key text NOT NULL,
    name text NOT NULL,
    model text NOT NULL,
    reports_to uuid,
    enabled boolean DEFAULT true NOT NULL,
    settler boolean DEFAULT false NOT NULL,
    handbook text DEFAULT ''::text NOT NULL,
    skills text[] DEFAULT '{}'::text[] NOT NULL,
    effort text,
    models jsonb DEFAULT '{}'::jsonb NOT NULL,
    max_parallel integer DEFAULT 1 NOT NULL,
    chat_task uuid,
    module text,
    rules text,
    description text DEFAULT ''::text NOT NULL,
    template text,
    title text DEFAULT ''::text NOT NULL,
    internal boolean DEFAULT false NOT NULL,
    CONSTRAINT agents_max_parallel_check CHECK (((max_parallel >= 1) AND (max_parallel <= 10)))
);

CREATE TABLE core.app_access (
    workspace_id uuid NOT NULL,
    app text NOT NULL,
    host text,
    aud text,
    default_role text DEFAULT 'blocked'::text NOT NULL,
    CONSTRAINT app_access_default_role_check CHECK (((default_role ~ '^[a-z][a-z0-9-]{1,30}$'::text) AND (default_role <> 'admin'::text))),
    CONSTRAINT app_access_host_check CHECK ((host ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'::text))
);

CREATE TABLE core.app_access_log (
    id bigint NOT NULL,
    workspace_id uuid NOT NULL,
    app text NOT NULL,
    subject text NOT NULL,
    before text,
    after text,
    by text NOT NULL,
    asked_by text,
    request_id text,
    at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE core.app_access_log ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME core.app_access_log_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE core.app_previews (
    workspace_id uuid NOT NULL,
    name text NOT NULL,
    app text NOT NULL,
    pr integer NOT NULL,
    sha text NOT NULL,
    state text NOT NULL,
    reason text,
    gen integer DEFAULT 0 NOT NULL,
    address text,
    secrets jsonb DEFAULT '{}'::jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT app_previews_name_check CHECK (((name ~ '^[a-z][a-z0-9-]*-pr-[1-9][0-9]*$'::text) AND (length(name) <= 40))),
    CONSTRAINT app_previews_pr_check CHECK ((pr > 0)),
    CONSTRAINT app_previews_sha_check CHECK ((sha ~ '^[0-9a-f]{40}$'::text)),
    CONSTRAINT app_previews_state_check CHECK ((state = ANY (ARRAY['deploying'::text, 'healthy'::text, 'failed'::text, 'unknown'::text, 'removing'::text])))
);

CREATE TABLE core.app_roles (
    workspace_id uuid NOT NULL,
    app text NOT NULL,
    email text NOT NULL,
    role text NOT NULL,
    CONSTRAINT app_roles_email_check CHECK (((email = lower(email)) AND (email ~~ '%@%'::text))),
    CONSTRAINT app_roles_role_check CHECK ((role ~ '^[a-z][a-z0-9-]{1,30}$'::text))
);

CREATE TABLE core.app_tokens (
    workspace_id uuid NOT NULL,
    app text NOT NULL,
    hash text,
    minted_at timestamp with time zone DEFAULT now() NOT NULL,
    hash_gen integer,
    next text,
    next_gen integer,
    next_until timestamp with time zone
);

CREATE TABLE core.apps (
    workspace_id uuid NOT NULL,
    name text NOT NULL,
    module text NOT NULL,
    owner text NOT NULL,
    decl jsonb NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    task_id uuid,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    address text,
    gen integer
);

CREATE TABLE core.attachments (
    workspace_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    task_id uuid NOT NULL,
    comment_id uuid,
    name text NOT NULL,
    mime text NOT NULL,
    bytes bytea NOT NULL,
    sha256 text NOT NULL,
    CONSTRAINT attachments_bytes_check CHECK ((octet_length(bytes) <= 26214400))
);

CREATE TABLE core.attempts (
    workspace_id uuid NOT NULL,
    id text NOT NULL,
    agent_id uuid NOT NULL,
    task_id uuid NOT NULL,
    spawn_key text NOT NULL,
    work_item text NOT NULL,
    revision bigint,
    handled bigint,
    authority text NOT NULL,
    state text DEFAULT 'running'::text NOT NULL,
    fence integer DEFAULT 0 NOT NULL,
    waiting jsonb,
    outcome jsonb,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    ended_at timestamp with time zone,
    why text,
    woke_at timestamp with time zone,
    CONSTRAINT attempts_authority_check CHECK ((authority = ANY (ARRAY['owner'::text, 'external'::text]))),
    CONSTRAINT attempts_check CHECK (((waiting IS NULL) OR (state = 'running'::text))),
    CONSTRAINT attempts_state_check CHECK ((state = ANY (ARRAY['running'::text, 'done'::text, 'refused'::text, 'failed'::text, 'superseded'::text])))
);

CREATE TABLE core.code_untrusted (
    workspace_id uuid NOT NULL,
    task_id uuid NOT NULL,
    why text NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE core.comments (
    workspace_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    task_id uuid NOT NULL,
    author jsonb NOT NULL,
    authority text NOT NULL,
    body text NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL,
    kind text DEFAULT 'comment'::text NOT NULL,
    operator boolean DEFAULT false NOT NULL,
    CONSTRAINT comments_authority_check CHECK ((authority = ANY (ARRAY['owner'::text, 'external'::text]))),
    CONSTRAINT comments_kind_check CHECK ((kind = ANY (ARRAY['comment'::text, 'notice'::text])))
);

CREATE TABLE core.connection_accounts (
    workspace_id uuid NOT NULL,
    connection text NOT NULL,
    account text NOT NULL,
    is_default boolean DEFAULT false NOT NULL,
    connected_at timestamp with time zone DEFAULT now() NOT NULL,
    identity text,
    link_hosts jsonb,
    CONSTRAINT connection_accounts_account_check CHECK ((account ~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$'::text)),
    CONSTRAINT connection_accounts_identity_check CHECK (((identity IS NULL) OR ((char_length(identity) >= 1) AND (char_length(identity) <= 200)))),
    CONSTRAINT connection_accounts_link_hosts_check CHECK (((link_hosts IS NULL) OR (jsonb_typeof(link_hosts) = 'object'::text)))
);

CREATE TABLE core.connection_owners (
    workspace_id uuid NOT NULL,
    connection text NOT NULL,
    identity text NOT NULL,
    paired_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT connection_owners_identity_check CHECK (((char_length(identity) >= 1) AND (char_length(identity) <= 200)))
);

CREATE TABLE core.connections (
    workspace_id uuid NOT NULL,
    name text NOT NULL,
    module text NOT NULL,
    transport jsonb NOT NULL,
    status text NOT NULL,
    problem text,
    tools_seen jsonb DEFAULT '[]'::jsonb NOT NULL,
    checked_at timestamp with time zone,
    account text,
    lines jsonb,
    accounts jsonb,
    connected_at timestamp with time zone,
    last_ok_at timestamp with time zone,
    bulk_ingest boolean DEFAULT false NOT NULL,
    unbound boolean DEFAULT false NOT NULL,
    dismissed text[] DEFAULT '{}'::text[] NOT NULL,
    setup_skipped boolean DEFAULT false NOT NULL,
    optional boolean DEFAULT false NOT NULL,
    CONSTRAINT connections_problem CHECK (((status <> 'problem'::text) OR (problem IS NOT NULL))),
    CONSTRAINT connections_status_check CHECK ((status = ANY (ARRAY['connected'::text, 'needs_connect'::text, 'problem'::text, 'disabled'::text])))
);

CREATE TABLE core.context_prefixes (
    workspace_id uuid NOT NULL,
    rev text NOT NULL,
    instructions text NOT NULL,
    tools jsonb NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE core.contexts (
    workspace_id uuid NOT NULL,
    work_item text NOT NULL,
    prefix_rev text NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE core.corrections (
    workspace_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    task_id uuid NOT NULL,
    reply_id uuid,
    comment_id uuid NOT NULL,
    body text NOT NULL,
    by_user uuid NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT corrections_body_check CHECK (((char_length(body) >= 1) AND (char_length(body) <= 500)))
);

CREATE TABLE core.decisions (
    workspace_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    task_id uuid NOT NULL,
    write_id uuid NOT NULL,
    origin_key text CONSTRAINT decisions_wait_key_not_null NOT NULL,
    digest text NOT NULL,
    state text DEFAULT 'pending'::text NOT NULL,
    decided_by jsonb,
    via text,
    reason text,
    expires_at timestamp with time zone NOT NULL,
    stale boolean DEFAULT false NOT NULL,
    CONSTRAINT decisions_state_check CHECK ((state = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text, 'expired'::text, 'cancelled'::text])))
);

CREATE TABLE core.devices (
    workspace_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    name text NOT NULL,
    key_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_used_at timestamp with time zone,
    revoked_at timestamp with time zone
);

CREATE TABLE core.dispositions (
    workspace_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL,
    subject_kind text NOT NULL,
    subject text NOT NULL,
    "position" bigint,
    source_id text,
    outcome text NOT NULL,
    why text NOT NULL,
    detail jsonb DEFAULT '{}'::jsonb NOT NULL,
    resolved_at timestamp with time zone,
    tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple'::regconfig, ((((((subject || ' '::text) || outcome) || ' '::text) || why) || ' '::text) || COALESCE(source_id, ''::text)))) STORED,
    source text,
    account text,
    scope text,
    CONSTRAINT dispositions_outcome_check CHECK ((outcome = ANY (ARRAY['refused'::text, 'held'::text, 'released'::text, 'echo'::text, 'poison'::text, 'window_expired'::text, 'resynced'::text, 'replayed'::text, 'repaired'::text, 'retired'::text, 'too_large'::text, 'invalid_item'::text]))),
    CONSTRAINT dispositions_subject_kind_check CHECK ((subject_kind = ANY (ARRAY['source'::text, 'subscription'::text, 'event'::text])))
);

CREATE TABLE core.effects (
    workspace_id uuid NOT NULL,
    effect_key text NOT NULL,
    work_item text NOT NULL,
    kind text NOT NULL,
    ref_id text,
    result jsonb,
    at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE VIEW core.engine_run_liveness AS
 SELECT (t.task_id)::text AS run,
    COALESCE(((r.run_id IS NOT NULL) AND ((r.state = ANY (ARRAY['pending'::text, 'sleeping'::text])) OR ((r.state = 'running'::text) AND (r.claim_expires_at IS NOT NULL) AND (r.claim_expires_at > absurd."current_time"())))), false) AS alive
   FROM (absurd.t_runs t
     LEFT JOIN absurd.r_runs r ON ((r.run_id = t.last_attempt_run)));

CREATE VIEW core.engine_runs AS
 SELECT (task_id)::text AS run,
    (state = ANY (ARRAY['pending'::text, 'running'::text])) AS holds_slot,
        CASE
            WHEN (state = ANY (ARRAY['completed'::text, 'failed'::text, 'cancelled'::text])) THEN state
            ELSE NULL::text
        END AS outcome
   FROM absurd.t_runs;

CREATE TABLE core.event_routes (
    workspace_id uuid NOT NULL,
    "position" bigint NOT NULL,
    route text NOT NULL,
    task_id uuid,
    CONSTRAINT event_routes_route_check CHECK ((route = ANY (ARRAY['deliver'::text, 'held'::text, 'pending'::text, 'released'::text])))
);

CREATE TABLE core.flow_churn (
    workspace_id uuid NOT NULL,
    key text NOT NULL,
    kind text NOT NULL,
    pr text NOT NULL,
    by_pr text,
    lines integer NOT NULL,
    days integer,
    merged_at timestamp with time zone NOT NULL,
    CONSTRAINT flow_churn_kind_check CHECK ((kind = ANY (ARRAY['added'::text, 'rewritten'::text]))),
    CONSTRAINT flow_churn_lines_check CHECK ((lines >= 0))
);

CREATE TABLE core.gate_handoffs (
    code_hash text NOT NULL,
    workspace_id uuid NOT NULL,
    user_id uuid NOT NULL,
    board_session uuid NOT NULL,
    host text NOT NULL,
    state text NOT NULL,
    expires_at timestamp with time zone NOT NULL
);

CREATE TABLE core.gate_sessions (
    token_hash text NOT NULL,
    workspace_id uuid NOT NULL,
    user_id uuid NOT NULL,
    board_session uuid NOT NULL,
    host text NOT NULL,
    expires_at timestamp with time zone NOT NULL
);

CREATE TABLE core.get_started (
    workspace_id uuid NOT NULL,
    user_id uuid NOT NULL,
    skipped text[] DEFAULT '{}'::text[] NOT NULL,
    tips_hidden boolean DEFAULT false NOT NULL,
    tips_dismissed text[] DEFAULT '{}'::text[] NOT NULL,
    CONSTRAINT get_started_skipped_check CHECK ((skipped <@ ARRAY['teammate'::text, 'reach'::text]))
);

CREATE TABLE core.grant_seeds (
    workspace_id uuid NOT NULL,
    agent_id uuid NOT NULL,
    connection text NOT NULL,
    tools text[] NOT NULL
);

CREATE TABLE core.grants (
    workspace_id uuid NOT NULL,
    agent_id uuid NOT NULL,
    connection text NOT NULL,
    tool text NOT NULL
);

CREATE TABLE core.inputs (
    workspace_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    agent_id uuid NOT NULL,
    task_id uuid NOT NULL,
    revision bigint NOT NULL,
    key text,
    sender jsonb NOT NULL,
    authority text NOT NULL,
    body jsonb NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL,
    comment_id uuid,
    tools text[],
    CONSTRAINT inputs_authority_check CHECK ((authority = ANY (ARRAY['owner'::text, 'external'::text])))
);

CREATE TABLE core.invites (
    workspace_id uuid NOT NULL,
    email text NOT NULL,
    issued bigint NOT NULL,
    CONSTRAINT invites_email_check CHECK ((email = lower(email)))
);

CREATE TABLE core.kernel_heartbeat (
    workspace_id uuid NOT NULL,
    at timestamp with time zone NOT NULL,
    boot timestamp with time zone NOT NULL,
    uptime_ms bigint NOT NULL,
    events jsonb DEFAULT '[]'::jsonb NOT NULL,
    CONSTRAINT kernel_heartbeat_uptime_ms_check CHECK ((uptime_ms >= 0))
);

CREATE TABLE core.labels (
    workspace_id uuid NOT NULL,
    name text NOT NULL,
    color text DEFAULT 'gray'::text NOT NULL,
    CONSTRAINT labels_name_check CHECK (((length(name) >= 1) AND (length(name) <= 60)))
);

CREATE TABLE core.spend (
    workspace_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    attempt_id text,
    effect_key text NOT NULL,
    step text NOT NULL,
    try integer DEFAULT 0 NOT NULL,
    status text NOT NULL,
    reserved_usd numeric DEFAULT 0 NOT NULL,
    cost_usd numeric,
    generation_id text,
    model text,
    tokens jsonb,
    at timestamp with time zone DEFAULT now() NOT NULL,
    day date DEFAULT CURRENT_DATE NOT NULL,
    component text,
    parent_id uuid,
    since timestamp with time zone,
    CONSTRAINT spend_amounts CHECK (((reserved_usd >= (0)::numeric) AND ((cost_usd IS NULL) OR (cost_usd >= (0)::numeric)))),
    CONSTRAINT spend_status_check CHECK ((status = ANY (ARRAY['reserved'::text, 'settled'::text, 'interrupted'::text, 'estimated'::text])))
);

CREATE TABLE core.spend_imported (
    workspace_id uuid NOT NULL,
    day date NOT NULL,
    agent_id uuid,
    task_id uuid,
    usd numeric NOT NULL,
    CONSTRAINT spend_imported_usd_check CHECK ((usd >= (0)::numeric))
);

CREATE VIEW core.ledger AS
 SELECT s.workspace_id,
    s.id,
    s.attempt_id,
    s.step,
    s.try,
    s.status,
    s.day,
    s.model,
    s.generation_id,
    s.at,
        CASE
            WHEN (s.status <> 'reserved'::text) THEN s.cost_usd
            WHEN (s.parent_id IS NOT NULL) THEN s.reserved_usd
            ELSE GREATEST((0)::numeric, (s.reserved_usd - COALESCE(( SELECT sum(COALESCE(c.cost_usd, c.reserved_usd)) AS sum
               FROM core.spend c
              WHERE ((c.workspace_id = s.workspace_id) AND (c.parent_id = s.id))), (0)::numeric)))
        END AS usd
   FROM core.spend s
UNION ALL
 SELECT i.workspace_id,
    NULL::uuid AS id,
    NULL::text AS attempt_id,
    'imported'::text AS step,
    0 AS try,
    'settled'::text AS status,
    i.day,
    NULL::text AS model,
    NULL::text AS generation_id,
    (i.day)::timestamp with time zone AS at,
    i.usd
   FROM core.spend_imported i
  WHERE (i.task_id IS NULL);

CREATE TABLE core.marketplaces (
    workspace_id uuid NOT NULL,
    name text NOT NULL,
    url text NOT NULL,
    sha text NOT NULL,
    CONSTRAINT marketplaces_name_check CHECK ((name ~ '^[a-z0-9][a-z0-9_-]{0,62}$'::text)),
    CONSTRAINT marketplaces_sha_check CHECK ((sha ~ '^[0-9a-f]{40}$'::text)),
    CONSTRAINT marketplaces_url_check CHECK (((url ~ '^https://'::text) AND (char_length(url) <= 300)))
);

CREATE TABLE core.memory (
    workspace_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    agent_id uuid NOT NULL,
    fact text NOT NULL,
    src text NOT NULL,
    day date DEFAULT CURRENT_DATE NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL,
    forgotten_at timestamp with time zone,
    ends_at timestamp with time zone,
    ends_task uuid,
    CONSTRAINT memory_check CHECK (((char_length(fact) <= 500) AND (char_length(src) <= 300))),
    CONSTRAINT memory_check1 CHECK (((ends_at IS NULL) OR (ends_task IS NULL)))
);

CREATE TABLE core.memory_tombstones (
    workspace_id uuid NOT NULL,
    agent_id uuid NOT NULL,
    mark text NOT NULL
);

CREATE TABLE core.model_outputs (
    workspace_id uuid NOT NULL,
    work_item text NOT NULL,
    step text NOT NULL,
    output jsonb NOT NULL,
    generation_id text,
    at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE core.module_contributions (
    workspace_id uuid NOT NULL,
    point text NOT NULL,
    contributor text NOT NULL,
    id text NOT NULL,
    entry jsonb NOT NULL
);

CREATE TABLE core.module_health (
    workspace_id uuid NOT NULL,
    module text NOT NULL,
    detail text NOT NULL,
    since timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE core.module_labels (
    workspace_id uuid NOT NULL,
    name text NOT NULL,
    module text NOT NULL,
    color text NOT NULL
);

CREATE TABLE core.module_migrations (
    workspace_id uuid NOT NULL,
    module text NOT NULL,
    file text NOT NULL,
    sha256 text NOT NULL,
    applied_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE core.module_prompts (
    workspace_id uuid NOT NULL,
    module text NOT NULL,
    id text NOT NULL,
    text text NOT NULL,
    rev text NOT NULL,
    applies jsonb DEFAULT '{}'::jsonb NOT NULL,
    first boolean DEFAULT false NOT NULL
);

CREATE TABLE core.module_receipts (
    workspace_id uuid NOT NULL,
    effect_key text NOT NULL,
    result jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE core.module_schemas (
    workspace_id uuid NOT NULL,
    module text NOT NULL,
    schema text NOT NULL
);

CREATE TABLE core.module_ticks (
    workspace_id uuid NOT NULL,
    module text NOT NULL,
    name text NOT NULL,
    cron text NOT NULL,
    tz text NOT NULL,
    next_at timestamp with time zone NOT NULL
);

CREATE TABLE core.modules (
    workspace_id uuid NOT NULL,
    name text NOT NULL,
    tier text NOT NULL,
    version text,
    digest text NOT NULL,
    state text NOT NULL,
    why text,
    loaded_at timestamp with time zone DEFAULT now() NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    source jsonb,
    services jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT modules_check CHECK (((state = 'refused'::text) = (why IS NOT NULL))),
    CONSTRAINT modules_state_check CHECK ((state = ANY (ARRAY['loaded'::text, 'refused'::text]))),
    CONSTRAINT modules_tier_check CHECK ((tier = ANY (ARRAY['official'::text, 'local'::text, 'third-party'::text])))
);

CREATE TABLE core.notice_cursor (
    workspace_id uuid NOT NULL,
    "position" bigint DEFAULT 0 NOT NULL,
    last_channel text,
    digest_date text
);

CREATE TABLE core.notices (
    workspace_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    source text NOT NULL,
    task_id uuid,
    kind text NOT NULL,
    text text NOT NULL,
    questions jsonb,
    dedupe_key text NOT NULL,
    state text NOT NULL,
    channels text[] DEFAULT '{}'::text[] NOT NULL,
    at integer DEFAULT 0 NOT NULL,
    channel text,
    write_id uuid,
    attempts integer DEFAULT 0 NOT NULL,
    next_at timestamp with time zone DEFAULT now() NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    prefer text,
    decision_id uuid,
    to_channel text,
    to_thread text,
    to_entry text,
    subject text,
    CONSTRAINT notices_kind_check CHECK ((kind = ANY (ARRAY['decision'::text, 'done'::text, 'info'::text, 'alert'::text, 'report'::text, 'reply'::text]))),
    CONSTRAINT notices_state_check CHECK ((state = ANY (ARRAY['queued'::text, 'delivered'::text, 'unknown'::text, 'muted'::text, 'duplicate'::text, 'digest'::text, 'digested'::text])))
);

CREATE TABLE events.log (
    workspace_id uuid NOT NULL,
    "position" bigint NOT NULL,
    source text NOT NULL,
    source_id text NOT NULL,
    kind text NOT NULL,
    actor jsonb NOT NULL,
    task_id uuid,
    body jsonb NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE VIEW core.owner_disruptions AS
 SELECT workspace_id,
    date_trunc('week'::text, at, 'UTC'::text) AS week,
    kind,
    task_id
   FROM events.log
  WHERE (kind = ANY (ARRAY['task.waiting_owner'::text, 'decision.opened'::text, 'notice.owner'::text]));

CREATE TABLE core.owner_rechecks (
    workspace_id uuid NOT NULL,
    task_id uuid NOT NULL,
    checked_at timestamp with time zone NOT NULL
);

CREATE TABLE core.pair_codes (
    workspace_id uuid NOT NULL,
    code_hash text NOT NULL,
    user_id uuid NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone
);

CREATE TABLE core.pairing_codes (
    workspace_id uuid NOT NULL,
    hash text NOT NULL,
    connection text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone,
    CONSTRAINT pairing_codes_hash_check CHECK ((hash ~ '^[0-9a-f]{64}$'::text))
);

CREATE TABLE core.parked_cursors (
    workspace_id uuid NOT NULL,
    key text NOT NULL,
    "position" bigint NOT NULL,
    sub_id uuid,
    parked_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE core.pending (
    workspace_id uuid NOT NULL,
    agent_id uuid NOT NULL,
    task_id uuid NOT NULL,
    due_at timestamp with time zone DEFAULT now() NOT NULL,
    revision bigint DEFAULT 0 NOT NULL,
    acked bigint DEFAULT 0 NOT NULL,
    live_run text,
    item text,
    seq integer DEFAULT 0 NOT NULL,
    fails integer DEFAULT 0 NOT NULL,
    failed_rev bigint,
    CONSTRAINT pending_check CHECK ((acked <= revision)),
    CONSTRAINT pending_check1 CHECK (((failed_rev IS NULL) OR (failed_rev <= revision)))
);

CREATE TABLE core.projects (
    workspace_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    repos text[] DEFAULT '{}'::text[] NOT NULL
);

CREATE TABLE core.publish_scope_holders (
    workspace_id uuid NOT NULL,
    holder_tool text NOT NULL,
    agent_id uuid NOT NULL
);

CREATE TABLE core.publish_scopes (
    workspace_id uuid NOT NULL,
    module text NOT NULL,
    holder_tool text NOT NULL
);

CREATE TABLE core.push_subscriptions (
    workspace_id uuid NOT NULL,
    id text NOT NULL,
    endpoint text NOT NULL,
    p256dh text NOT NULL,
    auth text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    label text DEFAULT ''::text NOT NULL,
    last_ok timestamp with time zone,
    device_id uuid
);

CREATE TABLE core.repo_images (
    workspace_id uuid NOT NULL,
    repo text NOT NULL,
    cache_key text NOT NULL,
    image text,
    base_image text NOT NULL,
    state text NOT NULL,
    build_id text,
    built_at timestamp with time zone,
    why text,
    CONSTRAINT repo_images_check CHECK (((state = 'ready'::text) = ((image IS NOT NULL) AND (built_at IS NOT NULL)))),
    CONSTRAINT repo_images_state_check CHECK ((state = ANY (ARRAY['building'::text, 'ready'::text, 'failed'::text])))
);

CREATE TABLE core.revision_changes (
    workspace_id uuid NOT NULL,
    revision_id uuid NOT NULL,
    subject_key text NOT NULL,
    subject jsonb NOT NULL,
    before jsonb,
    before_inherited boolean NOT NULL,
    after jsonb,
    rev integer NOT NULL,
    CONSTRAINT revision_changes_rev_check CHECK ((rev > 0))
);

CREATE TABLE core.revisions (
    workspace_id uuid NOT NULL,
    id uuid NOT NULL,
    seq bigint NOT NULL,
    by jsonb NOT NULL,
    authority text NOT NULL,
    via text NOT NULL,
    undoes uuid,
    effect_key text,
    host_state text,
    host_detail text,
    at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT revisions_authority_check CHECK ((authority = ANY (ARRAY['owner'::text, 'external'::text]))),
    CONSTRAINT revisions_host_state_check CHECK ((host_state = ANY (ARRAY['pending'::text, 'applied'::text, 'superseded'::text, 'failed'::text]))),
    CONSTRAINT revisions_via_check CHECK ((via = ANY (ARRAY['board'::text, 'mcp'::text, 'page'::text, 'agent'::text, 'module'::text, 'import'::text, 'updater'::text])))
);

ALTER TABLE core.revisions ALTER COLUMN seq ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME core.revisions_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE core.sandbox_inputs (
    workspace_id uuid NOT NULL,
    sandbox text NOT NULL,
    input_id uuid NOT NULL,
    delivered_at timestamp with time zone DEFAULT now() NOT NULL,
    acked_at timestamp with time zone
);

CREATE TABLE core.sandboxes (
    workspace_id uuid NOT NULL,
    id text NOT NULL,
    kind text NOT NULL,
    work_item text,
    launched_by text,
    agent_id uuid,
    task_id uuid,
    wait text,
    volume text,
    gen integer DEFAULT 1 NOT NULL,
    state text DEFAULT 'launching'::text NOT NULL,
    stop_reason text,
    spec jsonb NOT NULL,
    envelope uuid,
    untrusted boolean DEFAULT false NOT NULL,
    image text,
    deadline_at timestamp with time zone,
    queued_at timestamp with time zone DEFAULT now() NOT NULL,
    started_at timestamp with time zone,
    ended_at timestamp with time zone,
    relaunches integer DEFAULT 0 NOT NULL,
    result jsonb,
    status text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    provider text DEFAULT 'openrouter'::text NOT NULL,
    code_result jsonb,
    removed_at timestamp with time zone,
    receipt jsonb,
    judge bytea,
    run_state jsonb,
    volume_trimmed_at timestamp with time zone,
    kept bytea,
    purged_at timestamp with time zone,
    purged_done_at timestamp with time zone,
    CONSTRAINT sandboxes_check CHECK (((kind = 'session'::text) = (work_item IS NOT NULL))),
    CONSTRAINT sandboxes_gen_check CHECK ((gen >= 1)),
    CONSTRAINT sandboxes_kind_check CHECK ((kind = ANY (ARRAY['session'::text, 'check'::text, 'build'::text, 'claude'::text]))),
    CONSTRAINT sandboxes_relaunches_check CHECK (((relaunches >= 0) AND (relaunches <= 3))),
    CONSTRAINT sandboxes_state_check CHECK ((state = ANY (ARRAY['launching'::text, 'running'::text, 'stopping'::text, 'exited'::text, 'collected'::text]))),
    CONSTRAINT sandboxes_stop_reason_check CHECK ((stop_reason = ANY (ARRAY['deadline'::text, 'stopped'::text, 'superseded'::text, 'reassigned'::text, 'disabled'::text, 'closed'::text, 'progress'::text])))
);

CREATE TABLE core.schedules (
    workspace_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    agent_id uuid NOT NULL,
    task_template jsonb NOT NULL,
    cron text,
    tz text,
    next_at timestamp with time zone NOT NULL,
    last_slot timestamp with time zone,
    module text,
    key text,
    needs text[] DEFAULT '{}'::text[] NOT NULL,
    after_connect text,
    after_setup boolean DEFAULT false NOT NULL,
    trial boolean DEFAULT false NOT NULL,
    owed text[] DEFAULT '{}'::text[] NOT NULL,
    paused boolean DEFAULT false NOT NULL,
    model text,
    CONSTRAINT schedules_module_key CHECK (((module IS NULL) = (key IS NULL)))
);

CREATE TABLE core.secrets (
    workspace_id uuid NOT NULL,
    name text NOT NULL,
    key_version smallint NOT NULL,
    box bytea NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT secrets_box_check CHECK ((length(box) >= 28)),
    CONSTRAINT secrets_key_version_check CHECK ((key_version > 0)),
    CONSTRAINT secrets_name_check CHECK (((name ~ '^[A-Za-z0-9_][A-Za-z0-9_./-]*$'::text) AND (name !~ '(^|/)\.\.(/|$)'::text)))
);

CREATE TABLE core.settings (
    workspace_id uuid NOT NULL,
    key text NOT NULL,
    value jsonb NOT NULL
);

CREATE TABLE core.setup_tokens (
    workspace_id uuid NOT NULL,
    hash text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    email text,
    pending_user uuid,
    recovery boolean DEFAULT false NOT NULL,
    consumed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    name text
);

CREATE TABLE core.signin_redirects (
    workspace_id uuid NOT NULL,
    connection text NOT NULL,
    client_id text NOT NULL,
    origin text NOT NULL,
    landed_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE core.signin_states (
    workspace_id uuid NOT NULL,
    state_hash text NOT NULL,
    connection text NOT NULL,
    account text NOT NULL,
    callback_path text NOT NULL,
    redirect_uri text NOT NULL,
    verifier text NOT NULL,
    client_id text NOT NULL,
    token_endpoint text NOT NULL,
    issuer text NOT NULL,
    binding text NOT NULL,
    return_to text,
    used_at timestamp with time zone,
    expires_at timestamp with time zone NOT NULL
);

CREATE TABLE core.snoozes (
    workspace_id uuid NOT NULL,
    user_id uuid NOT NULL,
    ref text NOT NULL,
    until timestamp with time zone NOT NULL
);

CREATE TABLE core.source_accounts (
    workspace_id uuid NOT NULL,
    source text NOT NULL,
    account text NOT NULL,
    live boolean DEFAULT true NOT NULL,
    live_since timestamp with time zone NOT NULL,
    approved text[],
    "position" text,
    lease_holder text,
    lease_until timestamp with time zone,
    disconnected_at timestamp with time zone,
    paused_until timestamp with time zone,
    limited_until timestamp with time zone,
    limits integer DEFAULT 0 NOT NULL,
    max_passes integer,
    CONSTRAINT source_accounts_check CHECK (((lease_holder IS NULL) = (lease_until IS NULL))),
    CONSTRAINT source_accounts_limits_check CHECK ((limits >= 0)),
    CONSTRAINT source_accounts_max_passes_check CHECK ((max_passes >= 1))
);

CREATE TABLE core.source_schemas (
    workspace_id uuid NOT NULL,
    source text NOT NULL,
    module text NOT NULL,
    schema text NOT NULL,
    ddl_sha256 text,
    views text[] DEFAULT '{}'::text[] NOT NULL,
    applied_at timestamp with time zone
);

CREATE TABLE core.source_scopes (
    workspace_id uuid NOT NULL,
    source text NOT NULL,
    account text NOT NULL,
    scope text NOT NULL,
    state text NOT NULL,
    retire text NOT NULL,
    live_since timestamp with time zone,
    live jsonb,
    history jsonb,
    high_committed timestamp with time zone,
    polled_at timestamp with time zone,
    repaired_from jsonb,
    module_state jsonb DEFAULT '{}'::jsonb NOT NULL,
    history_days integer NOT NULL,
    every_ms bigint NOT NULL,
    resync jsonb,
    next_at timestamp with time zone,
    live_run text,
    runs integer DEFAULT 0 NOT NULL,
    fails integer DEFAULT 0 NOT NULL,
    last_error text,
    repairs integer DEFAULT 0 NOT NULL,
    retired_at timestamp with time zone,
    auth jsonb,
    CONSTRAINT source_scopes_check CHECK (((state = 'retired'::text) = (retired_at IS NOT NULL))),
    CONSTRAINT source_scopes_check1 CHECK (((state = 'starting'::text) OR (state = 'retired'::text) OR ((live IS NOT NULL) AND (live_since IS NOT NULL)))),
    CONSTRAINT source_scopes_check2 CHECK (((state = 'history'::text) = (history IS NOT NULL))),
    CONSTRAINT source_scopes_check3 CHECK (((state <> 'retired'::text) OR (live_run IS NULL))),
    CONSTRAINT source_scopes_every_ms_check CHECK ((every_ms >= 0)),
    CONSTRAINT source_scopes_history_days_check CHECK ((history_days >= 0)),
    CONSTRAINT source_scopes_retire_check CHECK ((retire = ANY (ARRAY['keep'::text, 'purge'::text]))),
    CONSTRAINT source_scopes_state_check CHECK ((state = ANY (ARRAY['starting'::text, 'history'::text, 'live'::text, 'needs_resync'::text, 'needs_authorization'::text, 'retired'::text])))
);

CREATE TABLE core.staged_files (
    workspace_id uuid NOT NULL,
    module text NOT NULL,
    key text NOT NULL,
    name text NOT NULL,
    mime text NOT NULL,
    bytes bytea NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT staged_files_bytes_check CHECK ((octet_length(bytes) <= 10485760))
);

CREATE TABLE core.subject_revs (
    workspace_id uuid NOT NULL,
    subject_key text NOT NULL,
    rev integer DEFAULT 0 NOT NULL,
    overridden boolean DEFAULT false NOT NULL,
    seeded jsonb,
    CONSTRAINT subject_revs_rev_check CHECK ((rev >= 0))
);

CREATE TABLE core.subscriptions (
    workspace_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    agent_id uuid,
    task_id uuid,
    kinds text[] DEFAULT '{}'::text[] NOT NULL,
    sources text[] DEFAULT '{}'::text[] NOT NULL,
    "position" bigint DEFAULT 0 NOT NULL,
    owner_kind text DEFAULT 'agent'::text NOT NULL,
    module text,
    handler text,
    filter jsonb,
    tries integer DEFAULT 0 NOT NULL,
    state text DEFAULT 'active'::text NOT NULL,
    routine text,
    schedule_id uuid,
    history boolean DEFAULT false NOT NULL,
    CONSTRAINT subscriptions_owner CHECK ((((owner_kind = 'agent'::text) AND (agent_id IS NOT NULL) AND (module IS NULL)) OR ((owner_kind = 'module'::text) AND (module IS NOT NULL) AND (handler IS NOT NULL) AND (agent_id IS NULL)) OR ((owner_kind = 'router'::text) AND (agent_id IS NULL) AND (module IS NULL)))),
    CONSTRAINT subscriptions_owner_kind_check CHECK ((owner_kind = ANY (ARRAY['agent'::text, 'module'::text, 'router'::text]))),
    CONSTRAINT subscriptions_state_check CHECK ((state = ANY (ARRAY['active'::text, 'behind'::text])))
);

CREATE TABLE core.summon_claims (
    workspace_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    connection text NOT NULL,
    conversation text NOT NULL,
    message text NOT NULL,
    agent_id uuid NOT NULL,
    state text NOT NULL,
    events bigint[] DEFAULT '{}'::bigint[] NOT NULL,
    task_id uuid,
    reacted_at timestamp with time zone,
    react_result jsonb,
    opened_at timestamp with time zone DEFAULT now() NOT NULL,
    released_at timestamp with time zone,
    account text DEFAULT ''::text NOT NULL,
    CONSTRAINT summon_claims_state_check CHECK ((state = ANY (ARRAY['pending'::text, 'filed'::text, 'released'::text, 'closed'::text])))
);

CREATE TABLE core.summon_releases (
    workspace_id uuid NOT NULL,
    claim_id uuid NOT NULL,
    original_position bigint NOT NULL,
    copy_position bigint NOT NULL
);

CREATE TABLE core.task_blockers (
    workspace_id uuid NOT NULL,
    task_id uuid NOT NULL,
    blocker_id uuid NOT NULL,
    authority text NOT NULL,
    since timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT task_blockers_authority_check CHECK ((authority = ANY (ARRAY['owner'::text, 'external'::text]))),
    CONSTRAINT task_blockers_check CHECK ((task_id <> blocker_id))
);

CREATE TABLE core.task_markers (
    workspace_id uuid NOT NULL,
    marker text NOT NULL,
    task_id uuid NOT NULL
);

CREATE TABLE core.task_reads (
    workspace_id uuid NOT NULL,
    user_id uuid NOT NULL,
    task_id uuid NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE core.task_search (
    workspace_id uuid NOT NULL,
    task_id uuid NOT NULL,
    doc text NOT NULL,
    tsv tsvector NOT NULL,
    summary text,
    tags text[],
    content_hash text NOT NULL,
    embed_hash text,
    embed_tries integer DEFAULT 0 NOT NULL,
    embed_after timestamp with time zone,
    model text,
    embedding public.vector(3072),
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    base_hash text,
    summary_of text,
    summary_tries integer DEFAULT 0 NOT NULL,
    summary_after timestamp with time zone
);

CREATE TABLE core.task_search_cursor (
    workspace_id uuid NOT NULL,
    "position" bigint DEFAULT 0 NOT NULL
);

CREATE TABLE core.task_spend_pruned (
    workspace_id uuid NOT NULL,
    task_id uuid NOT NULL,
    usd numeric DEFAULT 0 NOT NULL,
    CONSTRAINT task_spend_pruned_usd_check CHECK ((usd >= (0)::numeric))
);

CREATE TABLE core.tasks (
    workspace_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    number bigint NOT NULL,
    title text NOT NULL,
    body text DEFAULT ''::text NOT NULL,
    project_id uuid,
    parent_id uuid,
    assignee_agent_id uuid,
    assignee_user_id uuid,
    status text DEFAULT 'open'::text NOT NULL,
    waiting_on jsonb,
    created_by jsonb NOT NULL,
    created_authority text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    tools text[],
    labels text[] DEFAULT '{}'::text[] NOT NULL,
    priority text DEFAULT 'none'::text NOT NULL,
    bucket text,
    bucket_rank double precision,
    plan_on date,
    bucket_since date,
    schedule_id uuid,
    executor jsonb,
    merged_into uuid,
    stale_at timestamp with time zone,
    chat_agent uuid,
    aside_of uuid,
    settled_at timestamp with time zone,
    conversation text,
    conversation_channel text,
    conversation_thread text,
    conversation_url text,
    CONSTRAINT tasks_bucket_check CHECK ((bucket = ANY (ARRAY['triage'::text, 'today'::text, 'tomorrow'::text, 'later'::text, 'backlog'::text]))),
    CONSTRAINT tasks_bucket_owner CHECK (((bucket IS NULL) OR (assignee_user_id IS NOT NULL))),
    CONSTRAINT tasks_check CHECK (((assignee_agent_id IS NULL) <> (assignee_user_id IS NULL))),
    CONSTRAINT tasks_check1 CHECK (((waiting_on IS NOT NULL) = (status = 'waiting_owner'::text))),
    CONSTRAINT tasks_check2 CHECK (((settled_at IS NULL) OR (chat_agent IS NOT NULL))),
    CONSTRAINT tasks_check3 CHECK (((aside_of IS NULL) OR (chat_agent IS NOT NULL))),
    CONSTRAINT tasks_created_authority_check CHECK ((created_authority = ANY (ARRAY['owner'::text, 'external'::text]))),
    CONSTRAINT tasks_merged_self CHECK (((merged_into IS NULL) OR (merged_into <> id))),
    CONSTRAINT tasks_priority_check CHECK ((priority = ANY (ARRAY['none'::text, 'low'::text, 'medium'::text, 'high'::text, 'urgent'::text]))),
    CONSTRAINT tasks_status_check CHECK ((status = ANY (ARRAY['open'::text, 'waiting_owner'::text, 'done'::text, 'cancelled'::text])))
);

CREATE TABLE core.team_routes (
    workspace_id uuid NOT NULL,
    task_id uuid NOT NULL,
    member uuid NOT NULL,
    blocked boolean DEFAULT false NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL,
    checked timestamp with time zone
);

CREATE TABLE core.test_sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    token_hash text,
    code_hash text,
    state text,
    code_expires_at timestamp with time zone,
    agent_id uuid NOT NULL,
    task_id uuid NOT NULL,
    app text NOT NULL,
    host text NOT NULL,
    email text NOT NULL,
    mode text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    revoked_at timestamp with time zone,
    revoke_reason text,
    CONSTRAINT test_sessions_check CHECK ((((code_hash IS NULL) = (state IS NULL)) AND ((code_hash IS NULL) = (code_expires_at IS NULL)))),
    CONSTRAINT test_sessions_check1 CHECK (((token_hash IS NULL) OR (code_hash IS NULL))),
    CONSTRAINT test_sessions_email_check CHECK (((email = lower(email)) AND (email ~~ '%@%'::text))),
    CONSTRAINT test_sessions_mode_check CHECK ((mode = ANY (ARRAY['read'::text, 'test-write'::text]))),
    CONSTRAINT test_sessions_state_check CHECK ((state ~ '^[0-9a-f]{64}$'::text))
);

CREATE TABLE core.tool_use (
    workspace_id uuid NOT NULL,
    agent_id uuid NOT NULL,
    connection text NOT NULL,
    tool text NOT NULL,
    day date NOT NULL,
    calls integer NOT NULL,
    CONSTRAINT tool_use_calls_check CHECK ((calls > 0))
);

CREATE TABLE core.tools (
    workspace_id uuid NOT NULL,
    connection text NOT NULL,
    tool text NOT NULL,
    access text NOT NULL,
    signs text,
    needs_owner boolean DEFAULT false NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    input_schema jsonb DEFAULT '{"type": "object"}'::jsonb NOT NULL,
    fenced boolean DEFAULT true NOT NULL,
    review text DEFAULT 'ai'::text NOT NULL,
    sends jsonb,
    drift text,
    owner_actions jsonb DEFAULT '[]'::jsonb NOT NULL,
    CONSTRAINT tools_access_check CHECK ((access = ANY (ARRAY['read'::text, 'write'::text, 'destructive'::text]))),
    CONSTRAINT tools_review_check CHECK ((review = ANY (ARRAY['ai'::text, 'owner'::text, 'none'::text])))
);

CREATE TABLE core.totp_spent (
    workspace_id uuid NOT NULL,
    user_id uuid NOT NULL,
    code text NOT NULL,
    until timestamp with time zone NOT NULL
);

CREATE TABLE core.update_refusals (
    workspace_id uuid NOT NULL,
    manifest_sha256 text NOT NULL,
    release text NOT NULL,
    reason text NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL,
    kernel text,
    manifest jsonb
);

CREATE TABLE core.upgrade_baseline (
    workspace_id uuid NOT NULL,
    release text NOT NULL,
    connected text[] NOT NULL,
    before text[] DEFAULT '{}'::text[] NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE core.upgrade_problems (
    workspace_id uuid NOT NULL,
    scope text NOT NULL,
    fingerprint text NOT NULL,
    body jsonb NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL,
    "position" bigint,
    told boolean DEFAULT false NOT NULL
);

CREATE TABLE core.user_seen (
    workspace_id uuid NOT NULL,
    user_id uuid NOT NULL,
    "position" bigint DEFAULT 0 NOT NULL
);

CREATE TABLE core.users (
    workspace_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    email text NOT NULL,
    name text NOT NULL,
    role text NOT NULL,
    email_verified boolean DEFAULT false NOT NULL,
    image text,
    two_factor_enabled boolean DEFAULT false NOT NULL,
    disabled_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT users_role_check CHECK ((role = ANY (ARRAY['owner'::text, 'member'::text])))
);

CREATE TABLE core.wait_results (
    workspace_id uuid NOT NULL,
    wait text NOT NULL,
    payload jsonb NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE VIEW core.wake_overhead AS
 SELECT a.workspace_id,
    a.id AS attempt_id,
    a.woke_at AS input_at,
    a.started_at,
    s.first_call_at,
    ((EXTRACT(epoch FROM (a.started_at - a.woke_at)) * (1000)::numeric))::bigint AS start_ms,
    ((EXTRACT(epoch FROM (s.first_call_at - a.woke_at)) * (1000)::numeric))::bigint AS ms
   FROM (core.attempts a
     LEFT JOIN LATERAL ( SELECT min(sp.at) AS first_call_at
           FROM core.spend sp
          WHERE ((sp.workspace_id = a.workspace_id) AND (sp.attempt_id = a.id) AND (NOT ((sp.parent_id IS NULL) AND (NOT (sp.component IS DISTINCT FROM 'sandbox'::text)) AND (sp.effect_key !~~ '%:call'::text))) AND (sp.effect_key !~~ '%:plan'::text))) s ON (true))
  WHERE (a.woke_at IS NOT NULL);

CREATE TABLE core.wakes (
    workspace_id uuid NOT NULL,
    key text NOT NULL,
    agent_id uuid NOT NULL,
    task_id uuid NOT NULL,
    due_at timestamp with time zone NOT NULL,
    sender jsonb NOT NULL,
    authority text NOT NULL,
    note text NOT NULL,
    tools text[],
    chat boolean DEFAULT false NOT NULL,
    kind text DEFAULT 'reminder'::text NOT NULL,
    CONSTRAINT wakes_kind_check CHECK ((kind = ANY (ARRAY['reminder'::text, 'retry'::text])))
);

CREATE TABLE core.work_items (
    workspace_id uuid NOT NULL,
    id text NOT NULL,
    agent_id uuid NOT NULL,
    task_id uuid NOT NULL,
    from_rev bigint NOT NULL,
    to_rev bigint NOT NULL,
    origin_key text NOT NULL,
    state text DEFAULT 'open'::text NOT NULL,
    ended_at timestamp with time zone,
    CONSTRAINT work_items_check CHECK ((from_rev < to_rev)),
    CONSTRAINT work_items_state_check CHECK ((state = ANY (ARRAY['open'::text, 'done'::text, 'abandoned'::text])))
);

CREATE TABLE core.workspaces (
    id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    onboarded_at timestamp with time zone
);

CREATE TABLE core.writes (
    workspace_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    attempt_id text,
    task_id uuid,
    agent_id uuid,
    connection text NOT NULL,
    tool text NOT NULL,
    args jsonb NOT NULL,
    digest text NOT NULL,
    effect_key text NOT NULL,
    authority text NOT NULL,
    state text DEFAULT 'intent'::text NOT NULL,
    outcome jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    account text,
    rendered jsonb,
    origin jsonb,
    claimed_by text,
    rules jsonb,
    wait_task uuid,
    signed jsonb,
    CONSTRAINT writes_authority_check CHECK ((authority = ANY (ARRAY['owner'::text, 'external'::text]))),
    CONSTRAINT writes_origin CHECK (COALESCE((((origin IS NULL) AND (attempt_id IS NOT NULL) AND (task_id IS NOT NULL) AND (agent_id IS NOT NULL)) OR (((origin ->> 'kind'::text) = ANY (ARRAY['system'::text, 'owner'::text, 'module'::text])) AND (attempt_id IS NULL) AND (task_id IS NULL) AND (agent_id IS NULL)) OR (((origin ->> 'kind'::text) = 'import'::text) AND (attempt_id IS NULL) AND (task_id IS NOT NULL) AND (agent_id IS NOT NULL))), false)),
    CONSTRAINT writes_state_check CHECK ((state = ANY (ARRAY['intent'::text, 'awaiting_decision'::text, 'sending'::text, 'delivered'::text, 'failed'::text, 'unknown'::text, 'refused'::text, 'cancelled'::text])))
);

CREATE TABLE core_meta.reopened (
    release text NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE cutover.deferred_fks (
    workspace_id uuid NOT NULL,
    schema text NOT NULL,
    tbl text NOT NULL,
    name text NOT NULL,
    def text NOT NULL
);

CREATE TABLE cutover.idmap (
    workspace_id uuid NOT NULL,
    kind text NOT NULL,
    legacy_id text NOT NULL,
    new_id text NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE cutover.obligations (
    workspace_id uuid NOT NULL,
    key text NOT NULL,
    store text NOT NULL,
    legacy_state text NOT NULL,
    disposition text NOT NULL,
    task_id uuid,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT obligations_disposition_check CHECK ((disposition = ANY (ARRAY['imported'::text, 'history'::text, 'reconcile'::text, 'redelivered'::text, 'module'::text])))
);

CREATE TABLE cutover.report (
    workspace_id uuid NOT NULL,
    kind text NOT NULL,
    ref text NOT NULL,
    why text NOT NULL,
    stage text NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT report_stage_check CHECK ((stage = ANY (ARRAY['pre'::text, 'final'::text, 'tail'::text])))
);

CREATE TABLE cutover.runs (
    workspace_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    stage text NOT NULL,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    ended_at timestamp with time zone,
    counts jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT runs_stage_check CHECK ((stage = ANY (ARRAY['pre'::text, 'final'::text, 'tail'::text])))
);

CREATE TABLE cutover.seqmap (
    workspace_id uuid NOT NULL,
    legacy_seq bigint NOT NULL,
    "position" bigint NOT NULL
);

CREATE TABLE events.heads (
    workspace_id uuid NOT NULL,
    "position" bigint DEFAULT 0 NOT NULL,
    pruned_through bigint DEFAULT 0 NOT NULL
);

CREATE TABLE src_meta.ingest_run (
    id bigint NOT NULL,
    workspace_id uuid NOT NULL,
    source text NOT NULL,
    scope text NOT NULL,
    started_at timestamp with time zone NOT NULL,
    finished_at timestamp with time zone,
    rows integer DEFAULT 0 NOT NULL,
    error text,
    commit text,
    status text,
    total integer,
    fetched integer,
    finished boolean,
    detail text,
    next_at timestamp with time zone,
    CONSTRAINT ingest_run_status_check CHECK ((status = ANY (ARRAY['gap'::text, 'retired'::text, 'running'::text])))
);

ALTER TABLE src_meta.ingest_run ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME src_meta.ingest_run_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE VIEW src_meta.scopes AS
 SELECT workspace_id,
    source,
    account,
    scope,
    state,
    live AS cursor,
    live_since,
    high_committed,
    polled_at,
    (history IS NOT NULL) AS history_pending,
    next_at,
    last_error,
    auth
   FROM core.source_scopes;

COMMENT ON VIEW src_meta.scopes IS 'Each source scope''s cursor and state, one row per account and scope; auth is set while it waits on the owner to authorize.';

CREATE SEQUENCE src_meta.seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER TABLE ONLY absurd.c_runs
    ADD CONSTRAINT c_runs_pkey PRIMARY KEY (task_id, checkpoint_name);

ALTER TABLE ONLY absurd.e_runs
    ADD CONSTRAINT e_runs_pkey PRIMARY KEY (event_name);

ALTER TABLE ONLY absurd.queues
    ADD CONSTRAINT queues_pkey PRIMARY KEY (queue_name);

ALTER TABLE ONLY absurd.r_runs
    ADD CONSTRAINT r_runs_pkey PRIMARY KEY (run_id);

ALTER TABLE ONLY absurd.t_runs
    ADD CONSTRAINT t_runs_idempotency_key_key UNIQUE (idempotency_key);

ALTER TABLE ONLY absurd.t_runs
    ADD CONSTRAINT t_runs_pkey PRIMARY KEY (task_id);

ALTER TABLE ONLY absurd.w_runs
    ADD CONSTRAINT w_runs_pkey PRIMARY KEY (run_id, step_name);

ALTER TABLE ONLY auth.account
    ADD CONSTRAINT account_pkey PRIMARY KEY (id);

ALTER TABLE ONLY auth.oauth_access_token
    ADD CONSTRAINT oauth_access_token_pkey PRIMARY KEY (id);

ALTER TABLE ONLY auth.oauth_access_token
    ADD CONSTRAINT oauth_access_token_token_key UNIQUE (token);

ALTER TABLE ONLY auth.oauth_client_assertion
    ADD CONSTRAINT oauth_client_assertion_pkey PRIMARY KEY (id);

ALTER TABLE ONLY auth.oauth_client
    ADD CONSTRAINT "oauth_client_clientId_key" UNIQUE ("clientId");

ALTER TABLE ONLY auth.oauth_client
    ADD CONSTRAINT oauth_client_pkey PRIMARY KEY (id);

ALTER TABLE ONLY auth.oauth_client_resource
    ADD CONSTRAINT oauth_client_resource_pkey PRIMARY KEY (id);

ALTER TABLE ONLY auth.oauth_consent
    ADD CONSTRAINT oauth_consent_pkey PRIMARY KEY (id);

ALTER TABLE ONLY auth.oauth_refresh_token
    ADD CONSTRAINT oauth_refresh_token_pkey PRIMARY KEY (id);

ALTER TABLE ONLY auth.oauth_refresh_token
    ADD CONSTRAINT oauth_refresh_token_token_key UNIQUE (token);

ALTER TABLE ONLY auth.oauth_resource
    ADD CONSTRAINT oauth_resource_identifier_key UNIQUE (identifier);

ALTER TABLE ONLY auth.oauth_resource
    ADD CONSTRAINT oauth_resource_pkey PRIMARY KEY (id);

ALTER TABLE ONLY auth.session
    ADD CONSTRAINT session_pkey PRIMARY KEY (id);

ALTER TABLE ONLY auth.session
    ADD CONSTRAINT session_token_key UNIQUE (token);

ALTER TABLE ONLY auth.two_factor
    ADD CONSTRAINT two_factor_pkey PRIMARY KEY (id);

ALTER TABLE ONLY auth.verification
    ADD CONSTRAINT verification_pkey PRIMARY KEY (id);

ALTER TABLE ONLY core.added_connections
    ADD CONSTRAINT added_connections_pkey PRIMARY KEY (workspace_id, name);

ALTER TABLE ONLY core.agent_reviews
    ADD CONSTRAINT agent_reviews_pkey PRIMARY KEY (workspace_id, attempt_id, agent_id);

ALTER TABLE ONLY core.agents
    ADD CONSTRAINT agents_pkey PRIMARY KEY (workspace_id, id);

ALTER TABLE ONLY core.agents
    ADD CONSTRAINT agents_workspace_id_key_key UNIQUE (workspace_id, key);

ALTER TABLE ONLY core.app_access
    ADD CONSTRAINT app_access_host_key UNIQUE (host);

ALTER TABLE ONLY core.app_access_log
    ADD CONSTRAINT app_access_log_pkey PRIMARY KEY (id);

ALTER TABLE ONLY core.app_access
    ADD CONSTRAINT app_access_pkey PRIMARY KEY (workspace_id, app);

ALTER TABLE ONLY core.app_previews
    ADD CONSTRAINT app_previews_pkey PRIMARY KEY (workspace_id, name);

ALTER TABLE ONLY core.app_previews
    ADD CONSTRAINT app_previews_workspace_id_app_pr_key UNIQUE (workspace_id, app, pr);

ALTER TABLE ONLY core.app_roles
    ADD CONSTRAINT app_roles_pkey PRIMARY KEY (workspace_id, app, email);

ALTER TABLE ONLY core.app_tokens
    ADD CONSTRAINT app_tokens_hash_key UNIQUE (hash);

ALTER TABLE ONLY core.app_tokens
    ADD CONSTRAINT app_tokens_next_key UNIQUE (next);

ALTER TABLE ONLY core.app_tokens
    ADD CONSTRAINT app_tokens_pkey PRIMARY KEY (workspace_id, app);

ALTER TABLE ONLY core.apps
    ADD CONSTRAINT apps_pkey PRIMARY KEY (workspace_id, name);

ALTER TABLE ONLY core.attachments
    ADD CONSTRAINT attachments_pkey PRIMARY KEY (workspace_id, id);

ALTER TABLE ONLY core.attempts
    ADD CONSTRAINT attempts_id_key UNIQUE (id);

ALTER TABLE ONLY core.attempts
    ADD CONSTRAINT attempts_pkey PRIMARY KEY (workspace_id, id);

ALTER TABLE ONLY core.code_untrusted
    ADD CONSTRAINT code_untrusted_pkey PRIMARY KEY (workspace_id, task_id);

ALTER TABLE ONLY core.comments
    ADD CONSTRAINT comments_pkey PRIMARY KEY (workspace_id, id);

ALTER TABLE ONLY core.connection_accounts
    ADD CONSTRAINT connection_accounts_pkey PRIMARY KEY (workspace_id, connection, account);

ALTER TABLE ONLY core.connection_owners
    ADD CONSTRAINT connection_owners_pkey PRIMARY KEY (workspace_id, connection);

ALTER TABLE ONLY core.connections
    ADD CONSTRAINT connections_pkey PRIMARY KEY (workspace_id, name);

ALTER TABLE ONLY core.context_prefixes
    ADD CONSTRAINT context_prefixes_pkey PRIMARY KEY (workspace_id, rev);

ALTER TABLE ONLY core.contexts
    ADD CONSTRAINT contexts_pkey PRIMARY KEY (workspace_id, work_item);

ALTER TABLE ONLY core.corrections
    ADD CONSTRAINT corrections_pkey PRIMARY KEY (workspace_id, id);

ALTER TABLE ONLY core.decisions
    ADD CONSTRAINT decisions_pkey PRIMARY KEY (workspace_id, id);

ALTER TABLE ONLY core.decisions
    ADD CONSTRAINT decisions_workspace_id_write_id_key UNIQUE (workspace_id, write_id);

ALTER TABLE ONLY core.devices
    ADD CONSTRAINT devices_key_hash_key UNIQUE (key_hash);

ALTER TABLE ONLY core.devices
    ADD CONSTRAINT devices_pkey PRIMARY KEY (workspace_id, id);

ALTER TABLE ONLY core.dispositions
    ADD CONSTRAINT dispositions_pkey PRIMARY KEY (workspace_id, id);

ALTER TABLE ONLY core.effects
    ADD CONSTRAINT effects_pkey PRIMARY KEY (workspace_id, effect_key);

ALTER TABLE ONLY core.event_routes
    ADD CONSTRAINT event_routes_pkey PRIMARY KEY (workspace_id, "position");

ALTER TABLE ONLY core.flow_churn
    ADD CONSTRAINT flow_churn_pkey PRIMARY KEY (workspace_id, key);

ALTER TABLE ONLY core.gate_handoffs
    ADD CONSTRAINT gate_handoffs_pkey PRIMARY KEY (code_hash);

ALTER TABLE ONLY core.gate_sessions
    ADD CONSTRAINT gate_sessions_pkey PRIMARY KEY (token_hash);

ALTER TABLE ONLY core.get_started
    ADD CONSTRAINT get_started_pkey PRIMARY KEY (workspace_id, user_id);

ALTER TABLE ONLY core.grant_seeds
    ADD CONSTRAINT grant_seeds_pkey PRIMARY KEY (workspace_id, agent_id, connection);

ALTER TABLE ONLY core.grants
    ADD CONSTRAINT grants_pkey PRIMARY KEY (workspace_id, agent_id, connection, tool);

ALTER TABLE ONLY core.inputs
    ADD CONSTRAINT inputs_pkey PRIMARY KEY (workspace_id, id);

ALTER TABLE ONLY core.inputs
    ADD CONSTRAINT inputs_workspace_id_agent_id_task_id_key_key UNIQUE (workspace_id, agent_id, task_id, key);

ALTER TABLE ONLY core.invites
    ADD CONSTRAINT invites_pkey PRIMARY KEY (workspace_id, email);

ALTER TABLE ONLY core.kernel_heartbeat
    ADD CONSTRAINT kernel_heartbeat_pkey PRIMARY KEY (workspace_id);

ALTER TABLE ONLY core.labels
    ADD CONSTRAINT labels_pkey PRIMARY KEY (workspace_id, name);

ALTER TABLE ONLY core.marketplaces
    ADD CONSTRAINT marketplaces_pkey PRIMARY KEY (workspace_id, name);

ALTER TABLE ONLY core.memory
    ADD CONSTRAINT memory_pkey PRIMARY KEY (workspace_id, id);

ALTER TABLE ONLY core.memory_tombstones
    ADD CONSTRAINT memory_tombstones_pkey PRIMARY KEY (workspace_id, agent_id, mark);

ALTER TABLE ONLY core.model_outputs
    ADD CONSTRAINT model_outputs_pkey PRIMARY KEY (workspace_id, work_item, step);

ALTER TABLE ONLY core.module_contributions
    ADD CONSTRAINT module_contributions_pkey PRIMARY KEY (workspace_id, point, id);

ALTER TABLE ONLY core.module_health
    ADD CONSTRAINT module_health_pkey PRIMARY KEY (workspace_id, module);

ALTER TABLE ONLY core.module_labels
    ADD CONSTRAINT module_labels_pkey PRIMARY KEY (workspace_id, name);

ALTER TABLE ONLY core.module_migrations
    ADD CONSTRAINT module_migrations_pkey PRIMARY KEY (workspace_id, module, file);

ALTER TABLE ONLY core.module_prompts
    ADD CONSTRAINT module_prompts_pkey PRIMARY KEY (workspace_id, module, id);

ALTER TABLE ONLY core.module_receipts
    ADD CONSTRAINT module_receipts_pkey PRIMARY KEY (workspace_id, effect_key);

ALTER TABLE ONLY core.module_schemas
    ADD CONSTRAINT module_schemas_pkey PRIMARY KEY (workspace_id, module);

ALTER TABLE ONLY core.module_schemas
    ADD CONSTRAINT module_schemas_schema_key UNIQUE (schema);

ALTER TABLE ONLY core.module_ticks
    ADD CONSTRAINT module_ticks_pkey PRIMARY KEY (workspace_id, module, name);

ALTER TABLE ONLY core.modules
    ADD CONSTRAINT modules_pkey PRIMARY KEY (workspace_id, name);

ALTER TABLE ONLY core.notice_cursor
    ADD CONSTRAINT notice_cursor_pkey PRIMARY KEY (workspace_id);

ALTER TABLE ONLY core.notices
    ADD CONSTRAINT notices_pkey PRIMARY KEY (workspace_id, id);

ALTER TABLE ONLY core.notices
    ADD CONSTRAINT notices_workspace_id_source_key UNIQUE (workspace_id, source);

ALTER TABLE ONLY core.owner_rechecks
    ADD CONSTRAINT owner_rechecks_pkey PRIMARY KEY (workspace_id, task_id);

ALTER TABLE ONLY core.pair_codes
    ADD CONSTRAINT pair_codes_pkey PRIMARY KEY (code_hash);

ALTER TABLE ONLY core.pairing_codes
    ADD CONSTRAINT pairing_codes_pkey PRIMARY KEY (workspace_id, hash);

ALTER TABLE ONLY core.parked_cursors
    ADD CONSTRAINT parked_cursors_pkey PRIMARY KEY (workspace_id, key);

ALTER TABLE ONLY core.pending
    ADD CONSTRAINT pending_pkey PRIMARY KEY (workspace_id, agent_id, task_id);

ALTER TABLE ONLY core.projects
    ADD CONSTRAINT projects_pkey PRIMARY KEY (workspace_id, id);

ALTER TABLE ONLY core.projects
    ADD CONSTRAINT projects_workspace_id_name_key UNIQUE (workspace_id, name);

ALTER TABLE ONLY core.publish_scope_holders
    ADD CONSTRAINT publish_scope_holders_pkey PRIMARY KEY (workspace_id, holder_tool, agent_id);

ALTER TABLE ONLY core.publish_scopes
    ADD CONSTRAINT publish_scopes_pkey PRIMARY KEY (workspace_id, module, holder_tool);

ALTER TABLE ONLY core.push_subscriptions
    ADD CONSTRAINT push_subscriptions_pkey PRIMARY KEY (workspace_id, id);

ALTER TABLE ONLY core.repo_images
    ADD CONSTRAINT repo_images_pkey PRIMARY KEY (workspace_id, repo, cache_key);

ALTER TABLE ONLY core.revision_changes
    ADD CONSTRAINT revision_changes_pkey PRIMARY KEY (workspace_id, revision_id, subject_key);

ALTER TABLE ONLY core.revisions
    ADD CONSTRAINT revisions_pkey PRIMARY KEY (workspace_id, id);

ALTER TABLE ONLY core.revisions
    ADD CONSTRAINT revisions_workspace_id_effect_key_key UNIQUE (workspace_id, effect_key);

ALTER TABLE ONLY core.sandbox_inputs
    ADD CONSTRAINT sandbox_inputs_pkey PRIMARY KEY (workspace_id, sandbox, input_id);

ALTER TABLE ONLY core.sandboxes
    ADD CONSTRAINT sandboxes_id_key UNIQUE (id);

ALTER TABLE ONLY core.sandboxes
    ADD CONSTRAINT sandboxes_pkey PRIMARY KEY (workspace_id, id);

ALTER TABLE ONLY core.schedules
    ADD CONSTRAINT schedules_key UNIQUE (workspace_id, key);

ALTER TABLE ONLY core.schedules
    ADD CONSTRAINT schedules_pkey PRIMARY KEY (workspace_id, id);

ALTER TABLE ONLY core.secrets
    ADD CONSTRAINT secrets_pkey PRIMARY KEY (workspace_id, name);

ALTER TABLE ONLY core.settings
    ADD CONSTRAINT settings_pkey PRIMARY KEY (workspace_id, key);

ALTER TABLE ONLY core.setup_tokens
    ADD CONSTRAINT setup_tokens_pkey PRIMARY KEY (hash);

ALTER TABLE ONLY core.signin_redirects
    ADD CONSTRAINT signin_redirects_pkey PRIMARY KEY (workspace_id, connection, client_id);

ALTER TABLE ONLY core.signin_states
    ADD CONSTRAINT signin_states_pkey PRIMARY KEY (state_hash);

ALTER TABLE ONLY core.snoozes
    ADD CONSTRAINT snoozes_pkey PRIMARY KEY (workspace_id, user_id, ref);

ALTER TABLE ONLY core.source_accounts
    ADD CONSTRAINT source_accounts_pkey PRIMARY KEY (workspace_id, source, account);

ALTER TABLE ONLY core.source_schemas
    ADD CONSTRAINT source_schemas_pkey PRIMARY KEY (workspace_id, source);

ALTER TABLE ONLY core.source_schemas
    ADD CONSTRAINT source_schemas_schema_key UNIQUE (schema);

ALTER TABLE ONLY core.source_scopes
    ADD CONSTRAINT source_scopes_pkey PRIMARY KEY (workspace_id, source, account, scope);

ALTER TABLE ONLY core.spend_imported
    ADD CONSTRAINT spend_imported_workspace_id_day_agent_id_task_id_key UNIQUE NULLS NOT DISTINCT (workspace_id, day, agent_id, task_id);

ALTER TABLE ONLY core.spend
    ADD CONSTRAINT spend_pkey PRIMARY KEY (workspace_id, id);

ALTER TABLE ONLY core.staged_files
    ADD CONSTRAINT staged_files_pkey PRIMARY KEY (workspace_id, module, key);

ALTER TABLE ONLY core.subject_revs
    ADD CONSTRAINT subject_revs_pkey PRIMARY KEY (workspace_id, subject_key);

ALTER TABLE ONLY core.subscriptions
    ADD CONSTRAINT subscriptions_pkey PRIMARY KEY (workspace_id, id);

ALTER TABLE ONLY core.summon_claims
    ADD CONSTRAINT summon_claims_pkey PRIMARY KEY (workspace_id, id);

ALTER TABLE ONLY core.summon_releases
    ADD CONSTRAINT summon_releases_pkey PRIMARY KEY (workspace_id, copy_position);

ALTER TABLE ONLY core.task_blockers
    ADD CONSTRAINT task_blockers_pkey PRIMARY KEY (workspace_id, task_id, blocker_id);

ALTER TABLE ONLY core.task_markers
    ADD CONSTRAINT task_markers_pkey PRIMARY KEY (workspace_id, marker, task_id);

ALTER TABLE ONLY core.task_reads
    ADD CONSTRAINT task_reads_pkey PRIMARY KEY (workspace_id, user_id, task_id);

ALTER TABLE ONLY core.task_search_cursor
    ADD CONSTRAINT task_search_cursor_pkey PRIMARY KEY (workspace_id);

ALTER TABLE ONLY core.task_search
    ADD CONSTRAINT task_search_pkey PRIMARY KEY (workspace_id, task_id);

ALTER TABLE ONLY core.task_spend_pruned
    ADD CONSTRAINT task_spend_pruned_pkey PRIMARY KEY (workspace_id, task_id);

ALTER TABLE ONLY core.tasks
    ADD CONSTRAINT tasks_pkey PRIMARY KEY (workspace_id, id);

ALTER TABLE ONLY core.tasks
    ADD CONSTRAINT tasks_workspace_id_number_key UNIQUE (workspace_id, number);

ALTER TABLE ONLY core.team_routes
    ADD CONSTRAINT team_routes_pkey PRIMARY KEY (workspace_id, task_id);

ALTER TABLE ONLY core.test_sessions
    ADD CONSTRAINT test_sessions_code_hash_key UNIQUE (code_hash);

ALTER TABLE ONLY core.test_sessions
    ADD CONSTRAINT test_sessions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY core.test_sessions
    ADD CONSTRAINT test_sessions_token_hash_key UNIQUE (token_hash);

ALTER TABLE ONLY core.tool_use
    ADD CONSTRAINT tool_use_pkey PRIMARY KEY (workspace_id, agent_id, connection, tool, day);

ALTER TABLE ONLY core.tools
    ADD CONSTRAINT tools_pkey PRIMARY KEY (workspace_id, connection, tool);

ALTER TABLE ONLY core.totp_spent
    ADD CONSTRAINT totp_spent_pkey PRIMARY KEY (user_id, code);

ALTER TABLE ONLY core.update_refusals
    ADD CONSTRAINT update_refusals_pkey PRIMARY KEY (workspace_id, manifest_sha256);

ALTER TABLE ONLY core.upgrade_baseline
    ADD CONSTRAINT upgrade_baseline_pkey PRIMARY KEY (workspace_id);

ALTER TABLE ONLY core.upgrade_problems
    ADD CONSTRAINT upgrade_problems_pkey PRIMARY KEY (workspace_id, scope, fingerprint);

ALTER TABLE ONLY core.user_seen
    ADD CONSTRAINT user_seen_pkey PRIMARY KEY (workspace_id, user_id);

ALTER TABLE ONLY core.users
    ADD CONSTRAINT users_email_key UNIQUE (email);

ALTER TABLE ONLY core.users
    ADD CONSTRAINT users_id_key UNIQUE (id);

ALTER TABLE ONLY core.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (workspace_id, id);

ALTER TABLE ONLY core.wait_results
    ADD CONSTRAINT wait_results_pkey PRIMARY KEY (workspace_id, wait);

ALTER TABLE ONLY core.wakes
    ADD CONSTRAINT wakes_pkey PRIMARY KEY (workspace_id, key);

ALTER TABLE ONLY core.work_items
    ADD CONSTRAINT work_items_pkey PRIMARY KEY (workspace_id, id);

ALTER TABLE ONLY core.workspaces
    ADD CONSTRAINT workspaces_pkey PRIMARY KEY (id);

ALTER TABLE ONLY core.writes
    ADD CONSTRAINT writes_pkey PRIMARY KEY (workspace_id, id);

ALTER TABLE ONLY core.writes
    ADD CONSTRAINT writes_workspace_id_effect_key_key UNIQUE (workspace_id, effect_key);

ALTER TABLE ONLY core_meta.reopened
    ADD CONSTRAINT reopened_pkey PRIMARY KEY (release);

ALTER TABLE ONLY cutover.deferred_fks
    ADD CONSTRAINT deferred_fks_pkey PRIMARY KEY (workspace_id, tbl, name);

ALTER TABLE ONLY cutover.idmap
    ADD CONSTRAINT idmap_pkey PRIMARY KEY (workspace_id, kind, legacy_id);

ALTER TABLE ONLY cutover.idmap
    ADD CONSTRAINT idmap_workspace_id_kind_new_id_key UNIQUE (workspace_id, kind, new_id);

ALTER TABLE ONLY cutover.obligations
    ADD CONSTRAINT obligations_pkey PRIMARY KEY (workspace_id, key);

ALTER TABLE ONLY cutover.report
    ADD CONSTRAINT report_pkey PRIMARY KEY (workspace_id, kind, ref);

ALTER TABLE ONLY cutover.runs
    ADD CONSTRAINT runs_pkey PRIMARY KEY (workspace_id, id);

ALTER TABLE ONLY cutover.seqmap
    ADD CONSTRAINT seqmap_pkey PRIMARY KEY (workspace_id, legacy_seq);

ALTER TABLE ONLY events.heads
    ADD CONSTRAINT heads_pkey PRIMARY KEY (workspace_id);

ALTER TABLE ONLY events.log
    ADD CONSTRAINT log_pkey PRIMARY KEY (workspace_id, "position");

ALTER TABLE ONLY events.log
    ADD CONSTRAINT log_workspace_id_source_source_id_key UNIQUE (workspace_id, source, source_id);

ALTER TABLE ONLY src_meta.ingest_run
    ADD CONSTRAINT ingest_run_pkey PRIMARY KEY (id);

CREATE INDEX e_runs_eai ON absurd.e_runs USING btree (emitted_at);

CREATE INDEX r_runs_cei ON absurd.r_runs USING btree (claim_expires_at) WHERE ((state = 'running'::text) AND (claim_expires_at IS NOT NULL));

CREATE INDEX r_runs_sai ON absurd.r_runs USING btree (state, available_at);

CREATE INDEX r_runs_ti ON absurd.r_runs USING btree (task_id);

CREATE INDEX t_runs_ci ON absurd.t_runs USING btree (task_id) WHERE (cancellation IS NOT NULL);

CREATE INDEX w_runs_eni ON absurd.w_runs USING btree (event_name);

CREATE INDEX w_runs_ti ON absurd.w_runs USING btree (task_id);

CREATE INDEX account_user_idx ON auth.account USING btree ("userId");

CREATE INDEX oauth_access_token_client_idx ON auth.oauth_access_token USING btree ("clientId");

CREATE INDEX oauth_access_token_code_idx ON auth.oauth_access_token USING btree ("authorizationCodeId");

CREATE INDEX oauth_access_token_refresh_idx ON auth.oauth_access_token USING btree ("refreshId");

CREATE INDEX oauth_access_token_session_idx ON auth.oauth_access_token USING btree ("sessionId");

CREATE INDEX oauth_access_token_user_idx ON auth.oauth_access_token USING btree ("userId");

CREATE INDEX oauth_client_resource_client_idx ON auth.oauth_client_resource USING btree ("clientId");

CREATE UNIQUE INDEX oauth_client_resource_pair_key ON auth.oauth_client_resource USING btree ("clientId", "resourceId");

CREATE INDEX oauth_client_resource_resource_idx ON auth.oauth_client_resource USING btree ("resourceId");

CREATE INDEX oauth_client_user_idx ON auth.oauth_client USING btree ("userId");

CREATE INDEX oauth_consent_client_idx ON auth.oauth_consent USING btree ("clientId");

CREATE INDEX oauth_consent_user_idx ON auth.oauth_consent USING btree ("userId");

CREATE INDEX oauth_refresh_token_client_idx ON auth.oauth_refresh_token USING btree ("clientId");

CREATE INDEX oauth_refresh_token_code_idx ON auth.oauth_refresh_token USING btree ("authorizationCodeId");

CREATE INDEX oauth_refresh_token_session_idx ON auth.oauth_refresh_token USING btree ("sessionId");

CREATE INDEX oauth_refresh_token_user_idx ON auth.oauth_refresh_token USING btree ("userId");

CREATE INDEX session_user_idx ON auth.session USING btree ("userId");

CREATE INDEX two_factor_user_idx ON auth.two_factor USING btree ("userId");

CREATE INDEX verification_identifier_idx ON auth.verification USING btree (identifier);

CREATE INDEX agent_reviews_agent ON core.agent_reviews USING btree (workspace_id, agent_id, at DESC);

CREATE UNIQUE INDEX agents_one_settler ON core.agents USING btree (workspace_id) WHERE (settler AND enabled);

CREATE INDEX agents_template ON core.agents USING btree (workspace_id, template) WHERE (template IS NOT NULL);

CREATE INDEX app_access_log_app ON core.app_access_log USING btree (workspace_id, app, id DESC);

CREATE UNIQUE INDEX apps_name ON core.apps USING btree (name);

CREATE UNIQUE INDEX connection_accounts_one_default ON core.connection_accounts USING btree (workspace_id, connection) WHERE is_default;

CREATE INDEX corrections_task ON core.corrections USING btree (workspace_id, task_id);

CREATE INDEX dispositions_at ON core.dispositions USING btree (workspace_id, at);

CREATE INDEX dispositions_open ON core.dispositions USING btree (workspace_id, subject) WHERE ((outcome = 'window_expired'::text) AND (resolved_at IS NULL));

CREATE INDEX dispositions_open_scope ON core.dispositions USING btree (workspace_id, source, account, scope) WHERE ((outcome = 'window_expired'::text) AND (resolved_at IS NULL));

CREATE INDEX dispositions_tsv ON core.dispositions USING gin (tsv);

CREATE INDEX flow_churn_merged ON core.flow_churn USING btree (workspace_id, merged_at);

CREATE INDEX gate_sessions_expiry ON core.gate_sessions USING btree (expires_at);

CREATE INDEX memory_live ON core.memory USING btree (workspace_id, agent_id) WHERE (forgotten_at IS NULL);

CREATE INDEX notices_decision ON core.notices USING btree (workspace_id, decision_id) WHERE (decision_id IS NOT NULL);

CREATE INDEX notices_dedupe ON core.notices USING btree (workspace_id, dedupe_key, created_at);

CREATE INDEX notices_due ON core.notices USING btree (workspace_id, next_at) WHERE (state = 'queued'::text);

CREATE UNIQUE INDEX pairing_codes_live ON core.pairing_codes USING btree (workspace_id, connection) WHERE (used_at IS NULL);

CREATE INDEX pending_due ON core.pending USING btree (due_at) WHERE (live_run IS NULL);

CREATE UNIQUE INDEX push_subscriptions_endpoint ON core.push_subscriptions USING btree (workspace_id, endpoint);

CREATE INDEX revision_changes_subject ON core.revision_changes USING btree (workspace_id, subject_key, rev);

CREATE INDEX revisions_host_pending ON core.revisions USING btree (workspace_id, seq) WHERE (host_state = 'pending'::text);

CREATE INDEX sandboxes_live ON core.sandboxes USING btree (state) WHERE (state = ANY (ARRAY['launching'::text, 'running'::text, 'stopping'::text, 'exited'::text]));

CREATE INDEX sandboxes_unpurged ON core.sandboxes USING btree (removed_at) WHERE (purged_done_at IS NULL);

CREATE INDEX sandboxes_unremoved ON core.sandboxes USING btree (state) WHERE ((state = ANY (ARRAY['exited'::text, 'collected'::text])) AND (removed_at IS NULL));

CREATE UNIQUE INDEX setup_tokens_one_open_idx ON core.setup_tokens USING btree (workspace_id) WHERE (consumed_at IS NULL);

CREATE INDEX setup_tokens_workspace_idx ON core.setup_tokens USING btree (workspace_id);

CREATE INDEX source_scopes_due ON core.source_scopes USING btree (next_at) WHERE ((live_run IS NULL) AND (state = ANY (ARRAY['starting'::text, 'history'::text, 'live'::text, 'needs_authorization'::text])));

CREATE INDEX spend_attempt ON core.spend USING btree (workspace_id, attempt_id) WHERE (attempt_id IS NOT NULL);

CREATE INDEX spend_children ON core.spend USING btree (workspace_id, parent_id) WHERE (parent_id IS NOT NULL);

CREATE INDEX spend_reserved ON core.spend USING btree (status) WHERE (status = 'reserved'::text);

CREATE UNIQUE INDEX subscriptions_module_handler ON core.subscriptions USING btree (workspace_id, module, handler) WHERE (owner_kind = 'module'::text);

CREATE UNIQUE INDEX subscriptions_one_router ON core.subscriptions USING btree (workspace_id) WHERE (owner_kind = 'router'::text);

CREATE UNIQUE INDEX subscriptions_routine ON core.subscriptions USING btree (workspace_id, routine) WHERE (routine IS NOT NULL);

CREATE INDEX summon_claims_events ON core.summon_claims USING gin (events) WHERE (state = ANY (ARRAY['pending'::text, 'filed'::text]));

CREATE UNIQUE INDEX summon_claims_open ON core.summon_claims USING btree (workspace_id, connection, conversation, agent_id) WHERE (state = ANY (ARRAY['pending'::text, 'filed'::text]));

CREATE INDEX summon_releases_original ON core.summon_releases USING btree (workspace_id, original_position);

CREATE INDEX task_blockers_blocker ON core.task_blockers USING btree (workspace_id, blocker_id);

CREATE INDEX task_markers_marker ON core.task_markers USING btree (workspace_id, marker);

CREATE INDEX task_markers_task ON core.task_markers USING btree (workspace_id, task_id);

CREATE INDEX task_search_stale ON core.task_search USING btree (workspace_id) WHERE (embed_hash IS DISTINCT FROM content_hash);

CREATE INDEX task_search_tsv ON core.task_search USING gin (tsv);

CREATE INDEX tasks_bucket ON core.tasks USING btree (workspace_id, assignee_user_id, bucket) WHERE (bucket IS NOT NULL);

CREATE INDEX tasks_chats ON core.tasks USING btree (workspace_id, chat_agent, updated_at DESC) WHERE (chat_agent IS NOT NULL);

CREATE UNIQUE INDEX tasks_one_aside ON core.tasks USING btree (workspace_id, aside_of) WHERE (aside_of IS NOT NULL);

CREATE UNIQUE INDEX tasks_one_conversation ON core.tasks USING btree (workspace_id, chat_agent, conversation) WHERE (conversation IS NOT NULL);

CREATE INDEX team_routes_member ON core.team_routes USING btree (workspace_id, member);

CREATE INDEX test_sessions_live ON core.test_sessions USING btree (workspace_id, app) WHERE (revoked_at IS NULL);

CREATE INDEX tool_use_day ON core.tool_use USING btree (workspace_id, day);

CREATE UNIQUE INDEX users_one_owner ON core.users USING btree (workspace_id) WHERE (role = 'owner'::text);

CREATE INDEX wakes_due ON core.wakes USING btree (due_at);

CREATE INDEX writes_app ON core.writes USING btree (workspace_id, ((origin ->> 'app'::text))) WHERE ((origin ->> 'app'::text) IS NOT NULL);

CREATE INDEX writes_legacy ON core.writes USING btree (workspace_id, ((origin ->> 'legacy'::text))) WHERE ((origin ->> 'legacy'::text) IS NOT NULL);

CREATE INDEX writes_open ON core.writes USING btree (state) WHERE (state = ANY (ARRAY['intent'::text, 'sending'::text, 'unknown'::text]));

CREATE INDEX log_at ON events.log USING btree (workspace_id, at);

CREATE INDEX ingest_run_source ON src_meta.ingest_run USING btree (workspace_id, source, finished_at DESC);

CREATE TRIGGER grants_publish_scope_holders AFTER INSERT ON core.grants FOR EACH ROW EXECUTE FUNCTION core.remember_publish_scope_holder();

CREATE TRIGGER push_device_rekeyed AFTER UPDATE OF device_id ON core.push_subscriptions FOR EACH ROW WHEN (((old.device_id IS NOT NULL) AND (old.device_id IS DISTINCT FROM new.device_id))) EXECUTE FUNCTION core.revoke_push_device();

CREATE TRIGGER push_device_removed AFTER DELETE ON core.push_subscriptions FOR EACH ROW WHEN ((old.device_id IS NOT NULL)) EXECUTE FUNCTION core.revoke_push_device();

CREATE TRIGGER push_device_revoked AFTER UPDATE OF revoked_at ON core.devices FOR EACH ROW WHEN (((old.revoked_at IS NULL) AND (new.revoked_at IS NOT NULL))) EXECUTE FUNCTION core.forget_revoked_push_device();

ALTER TABLE ONLY auth.account
    ADD CONSTRAINT "account_userId_fkey" FOREIGN KEY ("userId") REFERENCES core.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY auth.oauth_access_token
    ADD CONSTRAINT "oauth_access_token_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES auth.oauth_client("clientId") ON DELETE CASCADE;

ALTER TABLE ONLY auth.oauth_access_token
    ADD CONSTRAINT "oauth_access_token_refreshId_fkey" FOREIGN KEY ("refreshId") REFERENCES auth.oauth_refresh_token(id) ON DELETE CASCADE;

ALTER TABLE ONLY auth.oauth_access_token
    ADD CONSTRAINT "oauth_access_token_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES auth.session(id) ON DELETE SET NULL;

ALTER TABLE ONLY auth.oauth_access_token
    ADD CONSTRAINT "oauth_access_token_userId_fkey" FOREIGN KEY ("userId") REFERENCES core.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY auth.oauth_client_resource
    ADD CONSTRAINT "oauth_client_resource_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES auth.oauth_client("clientId") ON DELETE CASCADE;

ALTER TABLE ONLY auth.oauth_client_resource
    ADD CONSTRAINT "oauth_client_resource_resourceId_fkey" FOREIGN KEY ("resourceId") REFERENCES auth.oauth_resource(identifier) ON DELETE CASCADE;

ALTER TABLE ONLY auth.oauth_client
    ADD CONSTRAINT "oauth_client_userId_fkey" FOREIGN KEY ("userId") REFERENCES core.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY auth.oauth_consent
    ADD CONSTRAINT "oauth_consent_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES auth.oauth_client("clientId") ON DELETE CASCADE;

ALTER TABLE ONLY auth.oauth_consent
    ADD CONSTRAINT "oauth_consent_userId_fkey" FOREIGN KEY ("userId") REFERENCES core.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY auth.oauth_refresh_token
    ADD CONSTRAINT "oauth_refresh_token_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES auth.oauth_client("clientId") ON DELETE CASCADE;

ALTER TABLE ONLY auth.oauth_refresh_token
    ADD CONSTRAINT "oauth_refresh_token_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES auth.session(id) ON DELETE SET NULL;

ALTER TABLE ONLY auth.oauth_refresh_token
    ADD CONSTRAINT "oauth_refresh_token_userId_fkey" FOREIGN KEY ("userId") REFERENCES core.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY auth.session
    ADD CONSTRAINT "session_userId_fkey" FOREIGN KEY ("userId") REFERENCES core.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY auth.two_factor
    ADD CONSTRAINT "two_factor_userId_fkey" FOREIGN KEY ("userId") REFERENCES core.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY core.added_connections
    ADD CONSTRAINT added_connections_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.agent_reviews
    ADD CONSTRAINT agent_reviews_workspace_id_agent_id_fkey FOREIGN KEY (workspace_id, agent_id) REFERENCES core.agents(workspace_id, id);

ALTER TABLE ONLY core.agent_reviews
    ADD CONSTRAINT agent_reviews_workspace_id_by_agent_fkey FOREIGN KEY (workspace_id, by_agent) REFERENCES core.agents(workspace_id, id);

ALTER TABLE ONLY core.agent_reviews
    ADD CONSTRAINT agent_reviews_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.agents
    ADD CONSTRAINT agents_workspace_id_chat_task_fkey FOREIGN KEY (workspace_id, chat_task) REFERENCES core.tasks(workspace_id, id);

ALTER TABLE ONLY core.agents
    ADD CONSTRAINT agents_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.agents
    ADD CONSTRAINT agents_workspace_id_reports_to_fkey FOREIGN KEY (workspace_id, reports_to) REFERENCES core.agents(workspace_id, id);

ALTER TABLE ONLY core.app_access_log
    ADD CONSTRAINT app_access_log_workspace_id_app_fkey FOREIGN KEY (workspace_id, app) REFERENCES core.apps(workspace_id, name) ON DELETE CASCADE;

ALTER TABLE ONLY core.app_access
    ADD CONSTRAINT app_access_workspace_id_app_fkey FOREIGN KEY (workspace_id, app) REFERENCES core.apps(workspace_id, name) ON DELETE CASCADE;

ALTER TABLE ONLY core.app_previews
    ADD CONSTRAINT app_previews_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.app_roles
    ADD CONSTRAINT app_roles_workspace_id_app_fkey FOREIGN KEY (workspace_id, app) REFERENCES core.apps(workspace_id, name) ON DELETE CASCADE;

ALTER TABLE ONLY core.app_tokens
    ADD CONSTRAINT app_tokens_workspace_id_app_fkey FOREIGN KEY (workspace_id, app) REFERENCES core.apps(workspace_id, name) ON DELETE CASCADE;

ALTER TABLE ONLY core.apps
    ADD CONSTRAINT apps_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.attachments
    ADD CONSTRAINT attachments_workspace_id_comment_id_fkey FOREIGN KEY (workspace_id, comment_id) REFERENCES core.comments(workspace_id, id);

ALTER TABLE ONLY core.attachments
    ADD CONSTRAINT attachments_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.attachments
    ADD CONSTRAINT attachments_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES core.tasks(workspace_id, id);

ALTER TABLE ONLY core.attempts
    ADD CONSTRAINT attempts_workspace_id_agent_id_fkey FOREIGN KEY (workspace_id, agent_id) REFERENCES core.agents(workspace_id, id);

ALTER TABLE ONLY core.attempts
    ADD CONSTRAINT attempts_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.attempts
    ADD CONSTRAINT attempts_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES core.tasks(workspace_id, id);

ALTER TABLE ONLY core.attempts
    ADD CONSTRAINT attempts_workspace_id_work_item_fkey FOREIGN KEY (workspace_id, work_item) REFERENCES core.work_items(workspace_id, id);

ALTER TABLE ONLY core.code_untrusted
    ADD CONSTRAINT code_untrusted_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.code_untrusted
    ADD CONSTRAINT code_untrusted_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES core.tasks(workspace_id, id);

ALTER TABLE ONLY core.comments
    ADD CONSTRAINT comments_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.comments
    ADD CONSTRAINT comments_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES core.tasks(workspace_id, id);

ALTER TABLE ONLY core.connection_accounts
    ADD CONSTRAINT connection_accounts_workspace_id_connection_fkey FOREIGN KEY (workspace_id, connection) REFERENCES core.connections(workspace_id, name) ON DELETE CASCADE;

ALTER TABLE ONLY core.connection_accounts
    ADD CONSTRAINT connection_accounts_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.connection_owners
    ADD CONSTRAINT connection_owners_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.connections
    ADD CONSTRAINT connections_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.connections
    ADD CONSTRAINT connections_workspace_id_module_fkey FOREIGN KEY (workspace_id, module) REFERENCES core.modules(workspace_id, name) ON DELETE CASCADE;

ALTER TABLE ONLY core.context_prefixes
    ADD CONSTRAINT context_prefixes_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.contexts
    ADD CONSTRAINT contexts_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.contexts
    ADD CONSTRAINT contexts_workspace_id_prefix_rev_fkey FOREIGN KEY (workspace_id, prefix_rev) REFERENCES core.context_prefixes(workspace_id, rev);

ALTER TABLE ONLY core.contexts
    ADD CONSTRAINT contexts_workspace_id_work_item_fkey FOREIGN KEY (workspace_id, work_item) REFERENCES core.work_items(workspace_id, id);

ALTER TABLE ONLY core.corrections
    ADD CONSTRAINT corrections_workspace_id_by_user_fkey FOREIGN KEY (workspace_id, by_user) REFERENCES core.users(workspace_id, id);

ALTER TABLE ONLY core.corrections
    ADD CONSTRAINT corrections_workspace_id_comment_id_fkey FOREIGN KEY (workspace_id, comment_id) REFERENCES core.comments(workspace_id, id);

ALTER TABLE ONLY core.corrections
    ADD CONSTRAINT corrections_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.corrections
    ADD CONSTRAINT corrections_workspace_id_reply_id_fkey FOREIGN KEY (workspace_id, reply_id) REFERENCES core.comments(workspace_id, id);

ALTER TABLE ONLY core.corrections
    ADD CONSTRAINT corrections_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES core.tasks(workspace_id, id);

ALTER TABLE ONLY core.decisions
    ADD CONSTRAINT decisions_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.decisions
    ADD CONSTRAINT decisions_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES core.tasks(workspace_id, id);

ALTER TABLE ONLY core.decisions
    ADD CONSTRAINT decisions_workspace_id_write_id_fkey FOREIGN KEY (workspace_id, write_id) REFERENCES core.writes(workspace_id, id);

ALTER TABLE ONLY core.devices
    ADD CONSTRAINT devices_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.devices
    ADD CONSTRAINT devices_workspace_id_user_id_fkey FOREIGN KEY (workspace_id, user_id) REFERENCES core.users(workspace_id, id);

ALTER TABLE ONLY core.dispositions
    ADD CONSTRAINT dispositions_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.effects
    ADD CONSTRAINT effects_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.event_routes
    ADD CONSTRAINT event_routes_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.event_routes
    ADD CONSTRAINT event_routes_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES core.tasks(workspace_id, id);

ALTER TABLE ONLY core.flow_churn
    ADD CONSTRAINT flow_churn_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.gate_handoffs
    ADD CONSTRAINT gate_handoffs_board_session_fkey FOREIGN KEY (board_session) REFERENCES auth.session(id) ON DELETE CASCADE;

ALTER TABLE ONLY core.gate_handoffs
    ADD CONSTRAINT gate_handoffs_user_id_fkey FOREIGN KEY (user_id) REFERENCES core.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY core.gate_sessions
    ADD CONSTRAINT gate_sessions_board_session_fkey FOREIGN KEY (board_session) REFERENCES auth.session(id) ON DELETE CASCADE;

ALTER TABLE ONLY core.gate_sessions
    ADD CONSTRAINT gate_sessions_user_id_fkey FOREIGN KEY (user_id) REFERENCES core.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY core.get_started
    ADD CONSTRAINT get_started_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.get_started
    ADD CONSTRAINT get_started_workspace_id_user_id_fkey FOREIGN KEY (workspace_id, user_id) REFERENCES core.users(workspace_id, id);

ALTER TABLE ONLY core.grant_seeds
    ADD CONSTRAINT grant_seeds_workspace_id_agent_id_fkey FOREIGN KEY (workspace_id, agent_id) REFERENCES core.agents(workspace_id, id);

ALTER TABLE ONLY core.grant_seeds
    ADD CONSTRAINT grant_seeds_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.grants
    ADD CONSTRAINT grants_workspace_id_agent_id_fkey FOREIGN KEY (workspace_id, agent_id) REFERENCES core.agents(workspace_id, id);

ALTER TABLE ONLY core.grants
    ADD CONSTRAINT grants_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.inputs
    ADD CONSTRAINT inputs_workspace_id_agent_id_task_id_fkey FOREIGN KEY (workspace_id, agent_id, task_id) REFERENCES core.pending(workspace_id, agent_id, task_id);

ALTER TABLE ONLY core.inputs
    ADD CONSTRAINT inputs_workspace_id_comment_id_fkey FOREIGN KEY (workspace_id, comment_id) REFERENCES core.comments(workspace_id, id);

ALTER TABLE ONLY core.inputs
    ADD CONSTRAINT inputs_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.invites
    ADD CONSTRAINT invites_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id) ON DELETE CASCADE;

ALTER TABLE ONLY core.kernel_heartbeat
    ADD CONSTRAINT kernel_heartbeat_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.labels
    ADD CONSTRAINT labels_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.marketplaces
    ADD CONSTRAINT marketplaces_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.memory_tombstones
    ADD CONSTRAINT memory_tombstones_workspace_id_agent_id_fkey FOREIGN KEY (workspace_id, agent_id) REFERENCES core.agents(workspace_id, id);

ALTER TABLE ONLY core.memory_tombstones
    ADD CONSTRAINT memory_tombstones_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.memory
    ADD CONSTRAINT memory_workspace_id_agent_id_fkey FOREIGN KEY (workspace_id, agent_id) REFERENCES core.agents(workspace_id, id);

ALTER TABLE ONLY core.memory
    ADD CONSTRAINT memory_workspace_id_ends_task_fkey FOREIGN KEY (workspace_id, ends_task) REFERENCES core.tasks(workspace_id, id);

ALTER TABLE ONLY core.memory
    ADD CONSTRAINT memory_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.model_outputs
    ADD CONSTRAINT model_outputs_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.module_contributions
    ADD CONSTRAINT module_contributions_workspace_id_contributor_fkey FOREIGN KEY (workspace_id, contributor) REFERENCES core.modules(workspace_id, name) ON DELETE CASCADE;

ALTER TABLE ONLY core.module_contributions
    ADD CONSTRAINT module_contributions_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.module_health
    ADD CONSTRAINT module_health_workspace_id_module_fkey FOREIGN KEY (workspace_id, module) REFERENCES core.modules(workspace_id, name) ON DELETE CASCADE;

ALTER TABLE ONLY core.module_labels
    ADD CONSTRAINT module_labels_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.module_labels
    ADD CONSTRAINT module_labels_workspace_id_module_fkey FOREIGN KEY (workspace_id, module) REFERENCES core.modules(workspace_id, name) ON DELETE CASCADE;

ALTER TABLE ONLY core.module_migrations
    ADD CONSTRAINT module_migrations_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.module_migrations
    ADD CONSTRAINT module_migrations_workspace_id_module_fkey FOREIGN KEY (workspace_id, module) REFERENCES core.modules(workspace_id, name) ON DELETE CASCADE;

ALTER TABLE ONLY core.module_prompts
    ADD CONSTRAINT module_prompts_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.module_receipts
    ADD CONSTRAINT module_receipts_workspace_id_effect_key_fkey FOREIGN KEY (workspace_id, effect_key) REFERENCES core.writes(workspace_id, effect_key) ON DELETE CASCADE;

ALTER TABLE ONLY core.module_receipts
    ADD CONSTRAINT module_receipts_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.module_schemas
    ADD CONSTRAINT module_schemas_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.module_ticks
    ADD CONSTRAINT module_ticks_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.modules
    ADD CONSTRAINT modules_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.notice_cursor
    ADD CONSTRAINT notice_cursor_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.notices
    ADD CONSTRAINT notices_workspace_id_decision_id_fkey FOREIGN KEY (workspace_id, decision_id) REFERENCES core.decisions(workspace_id, id) ON DELETE SET NULL (decision_id);

ALTER TABLE ONLY core.notices
    ADD CONSTRAINT notices_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.owner_rechecks
    ADD CONSTRAINT owner_rechecks_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.owner_rechecks
    ADD CONSTRAINT owner_rechecks_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES core.tasks(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY core.pair_codes
    ADD CONSTRAINT pair_codes_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.pair_codes
    ADD CONSTRAINT pair_codes_workspace_id_user_id_fkey FOREIGN KEY (workspace_id, user_id) REFERENCES core.users(workspace_id, id);

ALTER TABLE ONLY core.pairing_codes
    ADD CONSTRAINT pairing_codes_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.parked_cursors
    ADD CONSTRAINT parked_cursors_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.pending
    ADD CONSTRAINT pending_workspace_id_agent_id_fkey FOREIGN KEY (workspace_id, agent_id) REFERENCES core.agents(workspace_id, id);

ALTER TABLE ONLY core.pending
    ADD CONSTRAINT pending_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.pending
    ADD CONSTRAINT pending_workspace_id_item_fkey FOREIGN KEY (workspace_id, item) REFERENCES core.work_items(workspace_id, id);

ALTER TABLE ONLY core.pending
    ADD CONSTRAINT pending_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES core.tasks(workspace_id, id);

ALTER TABLE ONLY core.projects
    ADD CONSTRAINT projects_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.publish_scope_holders
    ADD CONSTRAINT publish_scope_holders_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.publish_scopes
    ADD CONSTRAINT publish_scopes_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.push_subscriptions
    ADD CONSTRAINT push_subscriptions_workspace_id_device_id_fkey FOREIGN KEY (workspace_id, device_id) REFERENCES core.devices(workspace_id, id);

ALTER TABLE ONLY core.push_subscriptions
    ADD CONSTRAINT push_subscriptions_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.repo_images
    ADD CONSTRAINT repo_images_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.revision_changes
    ADD CONSTRAINT revision_changes_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.revision_changes
    ADD CONSTRAINT revision_changes_workspace_id_revision_id_fkey FOREIGN KEY (workspace_id, revision_id) REFERENCES core.revisions(workspace_id, id);

ALTER TABLE ONLY core.revisions
    ADD CONSTRAINT revisions_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.revisions
    ADD CONSTRAINT revisions_workspace_id_undoes_fkey FOREIGN KEY (workspace_id, undoes) REFERENCES core.revisions(workspace_id, id);

ALTER TABLE ONLY core.sandbox_inputs
    ADD CONSTRAINT sandbox_inputs_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.sandbox_inputs
    ADD CONSTRAINT sandbox_inputs_workspace_id_sandbox_fkey FOREIGN KEY (workspace_id, sandbox) REFERENCES core.sandboxes(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY core.sandboxes
    ADD CONSTRAINT sandboxes_workspace_id_agent_id_fkey FOREIGN KEY (workspace_id, agent_id) REFERENCES core.agents(workspace_id, id);

ALTER TABLE ONLY core.sandboxes
    ADD CONSTRAINT sandboxes_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.sandboxes
    ADD CONSTRAINT sandboxes_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES core.tasks(workspace_id, id);

ALTER TABLE ONLY core.sandboxes
    ADD CONSTRAINT sandboxes_workspace_id_work_item_fkey FOREIGN KEY (workspace_id, work_item) REFERENCES core.work_items(workspace_id, id);

ALTER TABLE ONLY core.schedules
    ADD CONSTRAINT schedules_workspace_id_agent_id_fkey FOREIGN KEY (workspace_id, agent_id) REFERENCES core.agents(workspace_id, id);

ALTER TABLE ONLY core.schedules
    ADD CONSTRAINT schedules_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.secrets
    ADD CONSTRAINT secrets_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.settings
    ADD CONSTRAINT settings_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.setup_tokens
    ADD CONSTRAINT setup_tokens_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.setup_tokens
    ADD CONSTRAINT setup_tokens_workspace_id_pending_user_fkey FOREIGN KEY (workspace_id, pending_user) REFERENCES core.users(workspace_id, id) ON DELETE SET NULL (pending_user);

ALTER TABLE ONLY core.signin_redirects
    ADD CONSTRAINT signin_redirects_workspace_id_connection_fkey FOREIGN KEY (workspace_id, connection) REFERENCES core.connections(workspace_id, name) ON DELETE CASCADE;

ALTER TABLE ONLY core.signin_redirects
    ADD CONSTRAINT signin_redirects_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.signin_states
    ADD CONSTRAINT signin_states_workspace_id_connection_fkey FOREIGN KEY (workspace_id, connection) REFERENCES core.connections(workspace_id, name) ON DELETE CASCADE;

ALTER TABLE ONLY core.signin_states
    ADD CONSTRAINT signin_states_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.snoozes
    ADD CONSTRAINT snoozes_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.snoozes
    ADD CONSTRAINT snoozes_workspace_id_user_id_fkey FOREIGN KEY (workspace_id, user_id) REFERENCES core.users(workspace_id, id);

ALTER TABLE ONLY core.source_accounts
    ADD CONSTRAINT source_accounts_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.source_accounts
    ADD CONSTRAINT source_accounts_workspace_id_source_fkey FOREIGN KEY (workspace_id, source) REFERENCES core.source_schemas(workspace_id, source);

ALTER TABLE ONLY core.source_schemas
    ADD CONSTRAINT source_schemas_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.source_scopes
    ADD CONSTRAINT source_scopes_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.source_scopes
    ADD CONSTRAINT source_scopes_workspace_id_source_account_fkey FOREIGN KEY (workspace_id, source, account) REFERENCES core.source_accounts(workspace_id, source, account);

ALTER TABLE ONLY core.spend_imported
    ADD CONSTRAINT spend_imported_workspace_id_agent_id_fkey FOREIGN KEY (workspace_id, agent_id) REFERENCES core.agents(workspace_id, id);

ALTER TABLE ONLY core.spend_imported
    ADD CONSTRAINT spend_imported_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.spend_imported
    ADD CONSTRAINT spend_imported_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES core.tasks(workspace_id, id);

ALTER TABLE ONLY core.spend
    ADD CONSTRAINT spend_parent FOREIGN KEY (workspace_id, parent_id) REFERENCES core.spend(workspace_id, id) ON DELETE SET NULL (parent_id);

ALTER TABLE ONLY core.spend
    ADD CONSTRAINT spend_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.staged_files
    ADD CONSTRAINT staged_files_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id) ON DELETE CASCADE;

ALTER TABLE ONLY core.subject_revs
    ADD CONSTRAINT subject_revs_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.subscriptions
    ADD CONSTRAINT subscriptions_schedule FOREIGN KEY (workspace_id, schedule_id) REFERENCES core.schedules(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY core.subscriptions
    ADD CONSTRAINT subscriptions_workspace_id_agent_id_fkey FOREIGN KEY (workspace_id, agent_id) REFERENCES core.agents(workspace_id, id);

ALTER TABLE ONLY core.subscriptions
    ADD CONSTRAINT subscriptions_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.subscriptions
    ADD CONSTRAINT subscriptions_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES core.tasks(workspace_id, id);

ALTER TABLE ONLY core.summon_claims
    ADD CONSTRAINT summon_claims_workspace_id_agent_id_fkey FOREIGN KEY (workspace_id, agent_id) REFERENCES core.agents(workspace_id, id);

ALTER TABLE ONLY core.summon_claims
    ADD CONSTRAINT summon_claims_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.summon_claims
    ADD CONSTRAINT summon_claims_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES core.tasks(workspace_id, id);

ALTER TABLE ONLY core.summon_releases
    ADD CONSTRAINT summon_releases_workspace_id_claim_id_fkey FOREIGN KEY (workspace_id, claim_id) REFERENCES core.summon_claims(workspace_id, id);

ALTER TABLE ONLY core.summon_releases
    ADD CONSTRAINT summon_releases_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.task_blockers
    ADD CONSTRAINT task_blockers_workspace_id_blocker_id_fkey FOREIGN KEY (workspace_id, blocker_id) REFERENCES core.tasks(workspace_id, id);

ALTER TABLE ONLY core.task_blockers
    ADD CONSTRAINT task_blockers_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.task_blockers
    ADD CONSTRAINT task_blockers_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES core.tasks(workspace_id, id);

ALTER TABLE ONLY core.task_markers
    ADD CONSTRAINT task_markers_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.task_markers
    ADD CONSTRAINT task_markers_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES core.tasks(workspace_id, id);

ALTER TABLE ONLY core.task_reads
    ADD CONSTRAINT task_reads_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.task_reads
    ADD CONSTRAINT task_reads_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES core.tasks(workspace_id, id);

ALTER TABLE ONLY core.task_reads
    ADD CONSTRAINT task_reads_workspace_id_user_id_fkey FOREIGN KEY (workspace_id, user_id) REFERENCES core.users(workspace_id, id);

ALTER TABLE ONLY core.task_search_cursor
    ADD CONSTRAINT task_search_cursor_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.task_search
    ADD CONSTRAINT task_search_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.task_search
    ADD CONSTRAINT task_search_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES core.tasks(workspace_id, id);

ALTER TABLE ONLY core.task_spend_pruned
    ADD CONSTRAINT task_spend_pruned_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.task_spend_pruned
    ADD CONSTRAINT task_spend_pruned_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES core.tasks(workspace_id, id);

ALTER TABLE ONLY core.tasks
    ADD CONSTRAINT tasks_merged_fk FOREIGN KEY (workspace_id, merged_into) REFERENCES core.tasks(workspace_id, id);

ALTER TABLE ONLY core.tasks
    ADD CONSTRAINT tasks_schedule_fk FOREIGN KEY (workspace_id, schedule_id) REFERENCES core.schedules(workspace_id, id) ON DELETE SET NULL (schedule_id);

ALTER TABLE ONLY core.tasks
    ADD CONSTRAINT tasks_workspace_id_aside_of_fkey FOREIGN KEY (workspace_id, aside_of) REFERENCES core.tasks(workspace_id, id);

ALTER TABLE ONLY core.tasks
    ADD CONSTRAINT tasks_workspace_id_assignee_agent_id_fkey FOREIGN KEY (workspace_id, assignee_agent_id) REFERENCES core.agents(workspace_id, id);

ALTER TABLE ONLY core.tasks
    ADD CONSTRAINT tasks_workspace_id_assignee_user_id_fkey FOREIGN KEY (workspace_id, assignee_user_id) REFERENCES core.users(workspace_id, id);

ALTER TABLE ONLY core.tasks
    ADD CONSTRAINT tasks_workspace_id_chat_agent_fkey FOREIGN KEY (workspace_id, chat_agent) REFERENCES core.agents(workspace_id, id);

ALTER TABLE ONLY core.tasks
    ADD CONSTRAINT tasks_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.tasks
    ADD CONSTRAINT tasks_workspace_id_parent_id_fkey FOREIGN KEY (workspace_id, parent_id) REFERENCES core.tasks(workspace_id, id);

ALTER TABLE ONLY core.tasks
    ADD CONSTRAINT tasks_workspace_id_project_id_fkey FOREIGN KEY (workspace_id, project_id) REFERENCES core.projects(workspace_id, id);

ALTER TABLE ONLY core.team_routes
    ADD CONSTRAINT team_routes_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.team_routes
    ADD CONSTRAINT team_routes_workspace_id_member_fkey FOREIGN KEY (workspace_id, member) REFERENCES core.agents(workspace_id, id);

ALTER TABLE ONLY core.team_routes
    ADD CONSTRAINT team_routes_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES core.tasks(workspace_id, id);

ALTER TABLE ONLY core.test_sessions
    ADD CONSTRAINT test_sessions_workspace_id_agent_id_fkey FOREIGN KEY (workspace_id, agent_id) REFERENCES core.agents(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY core.test_sessions
    ADD CONSTRAINT test_sessions_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id) ON DELETE CASCADE;

ALTER TABLE ONLY core.test_sessions
    ADD CONSTRAINT test_sessions_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES core.tasks(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY core.tool_use
    ADD CONSTRAINT tool_use_workspace_id_agent_id_fkey FOREIGN KEY (workspace_id, agent_id) REFERENCES core.agents(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY core.tool_use
    ADD CONSTRAINT tool_use_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.tools
    ADD CONSTRAINT tools_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.totp_spent
    ADD CONSTRAINT totp_spent_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.totp_spent
    ADD CONSTRAINT totp_spent_workspace_id_user_id_fkey FOREIGN KEY (workspace_id, user_id) REFERENCES core.users(workspace_id, id);

ALTER TABLE ONLY core.update_refusals
    ADD CONSTRAINT update_refusals_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.upgrade_baseline
    ADD CONSTRAINT upgrade_baseline_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.upgrade_problems
    ADD CONSTRAINT upgrade_problems_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.user_seen
    ADD CONSTRAINT user_seen_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.user_seen
    ADD CONSTRAINT user_seen_workspace_id_user_id_fkey FOREIGN KEY (workspace_id, user_id) REFERENCES core.users(workspace_id, id);

ALTER TABLE ONLY core.users
    ADD CONSTRAINT users_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.wait_results
    ADD CONSTRAINT wait_results_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.wakes
    ADD CONSTRAINT wakes_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.wakes
    ADD CONSTRAINT wakes_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES core.tasks(workspace_id, id);

ALTER TABLE ONLY core.work_items
    ADD CONSTRAINT work_items_workspace_id_agent_id_fkey FOREIGN KEY (workspace_id, agent_id) REFERENCES core.agents(workspace_id, id);

ALTER TABLE ONLY core.work_items
    ADD CONSTRAINT work_items_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.work_items
    ADD CONSTRAINT work_items_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES core.tasks(workspace_id, id);

ALTER TABLE ONLY core.writes
    ADD CONSTRAINT writes_workspace_id_agent_id_fkey FOREIGN KEY (workspace_id, agent_id) REFERENCES core.agents(workspace_id, id);

ALTER TABLE ONLY core.writes
    ADD CONSTRAINT writes_workspace_id_attempt_id_fkey FOREIGN KEY (workspace_id, attempt_id) REFERENCES core.attempts(workspace_id, id);

ALTER TABLE ONLY core.writes
    ADD CONSTRAINT writes_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY core.writes
    ADD CONSTRAINT writes_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES core.tasks(workspace_id, id);

ALTER TABLE ONLY core.writes
    ADD CONSTRAINT writes_workspace_id_wait_task_fkey FOREIGN KEY (workspace_id, wait_task) REFERENCES core.tasks(workspace_id, id);

ALTER TABLE ONLY cutover.deferred_fks
    ADD CONSTRAINT deferred_fks_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY cutover.idmap
    ADD CONSTRAINT idmap_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY cutover.obligations
    ADD CONSTRAINT obligations_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY cutover.obligations
    ADD CONSTRAINT obligations_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES core.tasks(workspace_id, id);

ALTER TABLE ONLY cutover.report
    ADD CONSTRAINT report_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY cutover.runs
    ADD CONSTRAINT runs_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY cutover.seqmap
    ADD CONSTRAINT seqmap_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY events.heads
    ADD CONSTRAINT heads_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY events.log
    ADD CONSTRAINT log_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

ALTER TABLE ONLY events.log
    ADD CONSTRAINT log_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES core.tasks(workspace_id, id);

ALTER TABLE ONLY src_meta.ingest_run
    ADD CONSTRAINT ingest_run_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES core.workspaces(id);

GRANT USAGE ON SCHEMA absurd TO aidenhq_app;

GRANT USAGE ON SCHEMA auth TO aidenhq_app;

GRANT USAGE ON SCHEMA core TO aidenhq_app;

GRANT USAGE ON SCHEMA core_meta TO aidenhq_app;

GRANT USAGE ON SCHEMA cutover TO aidenhq_app;

GRANT USAGE ON SCHEMA events TO aidenhq_app;

GRANT USAGE ON SCHEMA src_meta TO aidenhq_app;
GRANT USAGE ON SCHEMA src_meta TO agents_open;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE absurd.c_runs TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE absurd.e_runs TO aidenhq_app;

GRANT SELECT ON TABLE absurd.queues TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE absurd.r_runs TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE absurd.t_runs TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE absurd.w_runs TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE auth.account TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE auth.oauth_access_token TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE auth.oauth_client TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE auth.oauth_client_assertion TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE auth.oauth_client_resource TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE auth.oauth_consent TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE auth.oauth_refresh_token TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE auth.oauth_resource TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE auth.session TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE auth.two_factor TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE auth.verification TO aidenhq_app;

GRANT SELECT,USAGE ON SEQUENCE core.added_connection_revisions TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.added_connections TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.agent_reviews TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.agents TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.app_access TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.app_access_log TO aidenhq_app;

GRANT SELECT,USAGE ON SEQUENCE core.app_access_log_id_seq TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.app_previews TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.app_roles TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.app_tokens TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.apps TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.attachments TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.attempts TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.code_untrusted TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.comments TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.connection_accounts TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.connection_owners TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.connections TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.context_prefixes TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.contexts TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.corrections TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.decisions TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.devices TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.dispositions TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.effects TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.engine_run_liveness TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.engine_runs TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.event_routes TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.flow_churn TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.gate_handoffs TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.gate_sessions TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.get_started TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.grant_seeds TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.grants TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.inputs TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.invites TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.kernel_heartbeat TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.labels TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.spend TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.spend_imported TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.ledger TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.marketplaces TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.memory TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.memory_tombstones TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.model_outputs TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.module_contributions TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.module_health TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.module_labels TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.module_migrations TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.module_prompts TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.module_receipts TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.module_schemas TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.module_ticks TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.modules TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.notice_cursor TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.notices TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE events.log TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.owner_disruptions TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.owner_rechecks TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.pair_codes TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.pairing_codes TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.parked_cursors TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.pending TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.projects TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.publish_scope_holders TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.publish_scopes TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.push_subscriptions TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.repo_images TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.revision_changes TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.revisions TO aidenhq_app;

GRANT SELECT,USAGE ON SEQUENCE core.revisions_seq_seq TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.sandbox_inputs TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.sandboxes TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.schedules TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.secrets TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.settings TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.setup_tokens TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.signin_redirects TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.signin_states TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.snoozes TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.source_accounts TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.source_schemas TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.source_scopes TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.staged_files TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.subject_revs TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.subscriptions TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.summon_claims TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.summon_releases TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.task_blockers TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.task_markers TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.task_reads TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.task_search TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.task_search_cursor TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.task_spend_pruned TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.tasks TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.team_routes TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.test_sessions TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.tool_use TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.tools TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.totp_spent TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.update_refusals TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.upgrade_baseline TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.upgrade_problems TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.user_seen TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.users TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.wait_results TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.wake_overhead TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.wakes TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.work_items TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.workspaces TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE core.writes TO aidenhq_app;

GRANT SELECT ON TABLE core_meta.reopened TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE cutover.deferred_fks TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE cutover.idmap TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE cutover.obligations TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE cutover.report TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE cutover.runs TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE cutover.seqmap TO aidenhq_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE events.heads TO aidenhq_app;

GRANT SELECT,INSERT,UPDATE ON TABLE src_meta.ingest_run TO aidenhq_app;
GRANT SELECT ON TABLE src_meta.ingest_run TO agents_open;

GRANT SELECT ON TABLE src_meta.scopes TO aidenhq_app;

GRANT USAGE ON SEQUENCE src_meta.seq TO aidenhq_app;

ALTER DEFAULT PRIVILEGES IN SCHEMA auth GRANT SELECT,USAGE ON SEQUENCES TO aidenhq_app;

ALTER DEFAULT PRIVILEGES IN SCHEMA auth GRANT SELECT,INSERT,DELETE,UPDATE ON TABLES TO aidenhq_app;

ALTER DEFAULT PRIVILEGES IN SCHEMA core GRANT SELECT,USAGE ON SEQUENCES TO aidenhq_app;

ALTER DEFAULT PRIVILEGES IN SCHEMA core GRANT SELECT,INSERT,DELETE,UPDATE ON TABLES TO aidenhq_app;

ALTER DEFAULT PRIVILEGES IN SCHEMA events GRANT SELECT,USAGE ON SEQUENCES TO aidenhq_app;

ALTER DEFAULT PRIVILEGES IN SCHEMA events GRANT SELECT,INSERT,DELETE,UPDATE ON TABLES TO aidenhq_app;

-- The one engine queue (absurd.create_queue('runs') made its tables above), its cleanup after 14 days.
INSERT INTO absurd.queues (queue_name, created_at, storage_mode, default_partition, partition_lookahead, partition_lookback, cleanup_ttl, cleanup_limit, detach_mode, detach_min_age) VALUES ('runs', now(), 'unpartitioned', 'enabled', '28 days', '1 day', '14 days', 1000, 'none', '30 days');

set local check_function_bodies to default;
