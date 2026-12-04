alter table gmail_alert_jobs
  add column posting_description text,
  add column posting_location text,
  add column posting_fetch_attempts smallint not null default 0,
  add column posting_fetch_after timestamptz not null default now(),
  add column posting_fetch_done boolean not null default false;

create index gmail_job_description_queue on gmail_alert_jobs (posting_fetch_after, received_at desc)
  where provider <> 'manual' and not posting_fetch_done;

create function claim_gmail_job_description()
returns table (owner_id uuid, source_provider text, job_external_id text, posting_url text, attempt smallint)
language sql security definer set search_path = pg_catalog, pg_temp as $$
  with candidate as (
    select j.user_id, j.provider, j.external_id
    from public.gmail_alert_jobs j
    where j.provider <> 'manual' and not j.posting_fetch_done and j.posting_fetch_after <= now()
    order by j.received_at desc, j.user_id, j.provider, j.external_id
    limit 1 for update skip locked
  )
  update public.gmail_alert_jobs j set
    posting_fetch_attempts = least(j.posting_fetch_attempts + 1, 2),
    posting_fetch_after = now() + interval '10 minutes'
  from candidate c
  where (j.user_id, j.provider, j.external_id) = (c.user_id, c.provider, c.external_id)
  returning j.user_id, j.provider, j.external_id,
    case when j.provider = 'stepstone' then j.source_url end, j.posting_fetch_attempts
$$;

revoke execute on function claim_gmail_job_description() from public;
grant execute on function claim_gmail_job_description() to jobagent_app;
