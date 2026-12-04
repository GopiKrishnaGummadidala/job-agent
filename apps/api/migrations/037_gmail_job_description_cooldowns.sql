create table gmail_job_description_cooldowns (
  provider text primary key check (provider in ('linkedin', 'indeed', 'glassdoor', 'stepstone')),
  retry_after timestamptz not null
);
grant select, insert, update on gmail_job_description_cooldowns to jobagent_app;

create or replace function claim_gmail_job_description()
returns table (owner_id uuid, source_provider text, job_external_id text, posting_url text, attempt smallint)
language sql security definer set search_path = pg_catalog, pg_temp as $$
  with candidate as (
    select j.user_id, j.provider, j.external_id
    from public.gmail_alert_jobs j
    where j.provider <> 'manual' and not j.posting_fetch_done and j.posting_fetch_after <= now()
      and not exists (
        select 1 from public.gmail_job_description_cooldowns c
        where c.provider = j.provider and c.retry_after > now()
      )
    order by j.received_at desc, j.user_id, j.provider, j.external_id
    limit 1 for update skip locked
  )
  update public.gmail_alert_jobs j set
    posting_fetch_attempts = posting_fetch_attempts + 1,
    posting_fetch_after = now() + interval '10 minutes'
  from candidate c
  where (j.user_id, j.provider, j.external_id) = (c.user_id, c.provider, c.external_id)
  returning j.user_id, j.provider, j.external_id,
    case when j.provider = 'stepstone' then j.source_url end, j.posting_fetch_attempts
$$;
