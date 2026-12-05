-- Leave completed descriptions intact and invalidate outstanding claims from the previous worker.
update gmail_alert_jobs
set posting_fetch_done = true,
    posting_fetch_attempts = case when posting_fetch_attempts > 0 then posting_fetch_attempts + 1
      else posting_fetch_attempts end
where provider <> 'manual' and not posting_fetch_done;
