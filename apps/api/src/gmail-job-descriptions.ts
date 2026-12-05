import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { config } from './config';
import { Db } from './db';
import { jobLink } from './gmail-alerts';
import { htmlToText } from './sources/adapters';

type Claim = {
  owner_id: string;
  source_provider: string;
  job_external_id: string;
  posting_url: string | null;
  attempt: number;
};

export function publicAlertPostingUrl(provider: string, id: string, source: string | null): string | null {
  if (provider === 'linkedin' && /^\d{1,24}$/.test(id)) return jobLink(provider, id);
  if (provider === 'indeed' && /^[a-f0-9]{16}$/.test(id)) return jobLink(provider, id);
  if (provider === 'glassdoor' && /^\d{1,24}$/.test(id)) return jobLink(provider, id);
  if (provider !== 'stepstone' || !source || !/^\d{4,20}$/.test(id)) return null;
  const url = URL.parse(source);
  if (!url || !['https://www.stepstone.de', 'https://www.stepstone.at', 'https://stepstone.de', 'https://stepstone.at'].includes(url.origin)
    || url.username || url.password || !new RegExp(`^/stellenangebote--[^/]+--${id}(?:-inline)?\\.html$`, 'i').test(url.pathname)) return null;
  return url.origin + url.pathname;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function postings(value: unknown, depth = 0): Record<string, unknown>[] {
  if (depth > 8) return [];
  if (Array.isArray(value)) return value.flatMap((item) => postings(item, depth + 1));
  const item = object(value);
  if (!item) return [];
  const types = [item['@type']].flat();
  if (types.some((type) => typeof type === 'string' && /(?:^|[/#])JobPosting$/.test(type))) return [item];
  return postings(item['@graph'], depth + 1);
}

export function readPublicJobDescription(html: string, provider: string) {
  for (const [, json] of html.matchAll(/<script\b[^>]*\btype\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    let data: unknown;
    try { data = JSON.parse(json); } catch { continue; }
    const jobs = postings(data);
    if (jobs.length !== 1) continue;
    const job = jobs[0];
    if (typeof job.validThrough === 'string' && Date.parse(job.validThrough) < Date.now()) return null;
    const description = typeof job.description === 'string' ? htmlToText(job.description).slice(0, 30_000) : '';
    if (!description) continue;
    const place = object([job.jobLocation].flat()[0]);
    const address = object(place?.address);
    const location = [address?.addressLocality, address?.addressRegion, object(address?.addressCountry)?.name ?? address?.addressCountry]
      .filter((part): part is string => typeof part === 'string' && !!part.trim()).join(', ').slice(0, 300);
    return { description, location, remote: job.jobLocationType === 'TELECOMMUTE' };
  }
  if (provider !== 'linkedin') return null;
  const markup = html.match(/<div\b[^>]*\bclass=["'][^"']*\bshow-more-less-html__markup\b[^"']*["'][^>]*>([\s\S]*?)<\/div\s*>/i)?.[1];
  const description = markup ? htmlToText(markup).slice(0, 30_000) : '';
  return description ? { description, location: '', remote: false } : null;
}

export function rateLimitDelaySeconds(header: string | null, attempt: number, now = Date.now()): number {
  const value = header?.trim() ?? '';
  const requested = /^\d+$/.test(value) ? Number(value) : Math.ceil((Date.parse(value) - now) / 1000);
  if (Number.isSafeInteger(requested) && requested >= 0 && requested <= 365 * 86400) {
    return Math.max(30, requested);
  }
  return 300 * 3 ** (Math.max(1, Math.min(attempt, 4)) - 1);
}

type FetchResult = {
  posting: ReturnType<typeof readPublicJobDescription>;
  retry: boolean;
  rateLimit?: { retryAfter: string | null };
};

async function fetchDescription(url: string, provider: string): Promise<FetchResult> {
  const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(8_000), headers: { Accept: 'text/html' } });
  if (!response.ok || !response.headers.get('content-type')?.includes('text/html') || !response.body) {
    await response.body?.cancel();
    if (response.status === 429) return {
      posting: null, retry: true, rateLimit: { retryAfter: response.headers.get('retry-after') },
    };
    return { posting: null, retry: response.status >= 500 };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let html = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 1_500_000) return { posting: null, retry: false };
      html += decoder.decode(value, { stream: true });
    }
    return { posting: readPublicJobDescription(html + decoder.decode(), provider), retry: false };
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

@Injectable()
export class GmailJobDescriptions implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(GmailJobDescriptions.name);
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private stopped = false;

  constructor(private readonly db: Db) {}

  onModuleInit() {
    if (process.env.GMAIL_JOB_DESCRIPTIONS === 'off' ||
      (!config.scheduler && process.env.JOB_AGENT_HOSTED !== 'true')) return;
    this.timer = setInterval(() => this.wake(), 30_000);
    this.timer.unref();
  }

  onModuleDestroy() {
    this.stopped = true;
    clearInterval(this.timer);
  }

  wake() {
    if (!this.timer || this.running || this.stopped) return;
    this.running = true;
    void this.processBatch().catch(() => this.logger.warn('Could not process the email job description queue.'))
      .finally(() => { this.running = false; });
  }

  private async processBatch() {
    for (let count = 0; count < 4 && !this.stopped; count++) {
      const [claim] = await this.db.query<Claim>('select * from claim_gmail_job_description()');
      if (!claim) return;
      const url = publicAlertPostingUrl(claim.source_provider, claim.job_external_id, claim.posting_url);
      const result: FetchResult = url ? await fetchDescription(url, claim.source_provider).catch(() => ({ posting: null, retry: true }))
        : { posting: null, retry: false };
      const { posting } = result;
      const finished = !result.retry || claim.attempt >= 4;
      const delay = rateLimitDelaySeconds(result.rateLimit?.retryAfter ?? null, claim.attempt);
      await this.db.asUser(claim.owner_id, async (q) => {
        if (result.rateLimit) {
          await q(
            `insert into gmail_job_description_cooldowns (provider, retry_after)
             values ($1, now() + $2 * interval '1 second')
             on conflict (provider) do update set retry_after =
               greatest(gmail_job_description_cooldowns.retry_after, excluded.retry_after)`,
            [claim.source_provider, delay],
          );
        }
        await q(
          `update gmail_alert_jobs set posting_description = $4, posting_location = $5, posting_fetch_done = $6,
             posting_fetch_after = now() + $8 * interval '1 second'
           where user_id = $1 and provider = $2 and external_id = $3
             and posting_fetch_attempts = $7 and not posting_fetch_done`,
          [claim.owner_id, claim.source_provider, claim.job_external_id, posting?.description ?? null,
            posting?.remote ? [posting.location, 'Remote'].filter(Boolean).join(' · ') : posting?.location ?? null, finished, claim.attempt, delay],
        );
      });
    }
  }
}
