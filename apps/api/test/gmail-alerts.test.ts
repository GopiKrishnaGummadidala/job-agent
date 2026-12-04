import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { parseAlert, parseLinkedInAlert } from '../src/gmail-alerts';
import { publicAlertPostingUrl, rateLimitDelaySeconds, readPublicJobDescription } from '../src/gmail-job-descriptions';

test('job description retries respect Retry-After and back off when it is absent', () => {
  const now = Date.parse('2026-12-05T12:00:00Z');
  assert.equal(rateLimitDelaySeconds('120', 1, now), 120);
  assert.equal(rateLimitDelaySeconds('Sat, 05 Dec 2026 12:03:00 GMT', 1, now), 180);
  assert.equal(rateLimitDelaySeconds('0', 1, now), 30);
  assert.equal(rateLimitDelaySeconds(null, 1, now), 300);
  assert.equal(rateLimitDelaySeconds('invalid', 2, now), 900);
  assert.equal(rateLimitDelaySeconds(null, 3, now), 2700);
});

test('description fetch targets are built only from recognized public postings', () => {
  assert.equal(publicAlertPostingUrl('linkedin', '123', 'https://localhost/'),
    'https://www.linkedin.com/jobs/view/123/');
  assert.equal(publicAlertPostingUrl('indeed', 'ad-123', 'https://cts.indeed.com/'), null);
  assert.equal(publicAlertPostingUrl('stepstone', '12345678', 'https://stepstone.de.evil.test/stellenangebote--job--12345678.html'), null);
  assert.equal(publicAlertPostingUrl('stepstone', '12345678', 'https://www.stepstone.de/stellenangebote--job--12345678.html?tracking=1'),
    'https://www.stepstone.de/stellenangebote--job--12345678.html');
});

test('reads text and location from public job structured data, ignoring unrelated pages', () => {
  const html = '<script type="application/ld+json">' + JSON.stringify({
    '@graph': [{ '@type': 'WebPage' }, {
      '@type': 'JobPosting', description: '<p>Build APIs &amp; maintain services.</p>',
      jobLocation: { address: { addressLocality: 'Berlin', addressCountry: 'DE' } },
      jobLocationType: 'TELECOMMUTE',
    }],
  }) + '</script>';
  assert.deepEqual(readPublicJobDescription(html, 'indeed'),
    { description: 'Build APIs & maintain services.', location: 'Berlin, DE', remote: true });
  assert.equal(readPublicJobDescription('<h1>Please sign in to continue</h1>', 'linkedin'), null);
  assert.equal(readPublicJobDescription('<div class="show-more-less-html__markup"><p>Build APIs.</p></div>', 'linkedin')?.description,
    'Build APIs.');
});

test('StepStone extracts direct postings, strips tracking and ignores other hosts', () => {
  const url = 'https://www.stepstone.de/stellenangebote--Senior-Engineer-Hamburg-Example--12345678-inline.html';
  const html = `<a href="${url}?tracking=email">Senior Engineer</a>
    <span class="company-name">Example</span>
    <a href="https://notstepstone.de/stellenangebote--Job--78912345-inline.html">Other job</a>`;
  assert.deepEqual(parseAlert(html, url, 'stepstone'), [
    { externalId: '12345678', title: 'Senior Engineer', company: 'Example', url },
  ]);
});

test('Indeed Match cards decode a job destination and ignore preference links', () => {
  const wrap = (u: string, aggJobId: string) =>
    'https://cts.indeed.com/v3/' + gzipSync(JSON.stringify({ u, m: { aggJobId } })).toString('base64url') + '/signature';
  const target = wrap('https://de.indeed.com/pagead/clk?ad=example-token&rm=1&xkcb=tracking', '123456789');
  const html = `<a href="${target}"><img alt="View job"></a>
    <a href="${wrap('https://profile.indeed.com/?ad=x', '999')}">Change preferences</a>
    <a href="${wrap('https://example.test/pagead/clk?ad=x', '999')}">View job</a>`;
  assert.deepEqual(parseAlert(html, '', 'indeed', 'Engineer bei Example GmbH'), [{
    externalId: 'ad-123456789', url: 'https://de.indeed.com/pagead/clk?ad=example-token&rm=1',
    title: 'Engineer', company: 'Example GmbH',
  }]);
});

test('LinkedIn alerts yield separate jobs with tracking stripped and repeated links merged', () => {
  const html = [
    '<a href="https://www.linkedin.com/comm/jobs/view/123/?trackingId=abc">View job</a>',
    '<a href="https://www.linkedin.com/jobs/view/software-engineer-123?refId=abc&amp;other=1"><span>Software Engineer</span></a>',
    "<a href='https://linkedin.com/jobs/view/456'>Frontend Engineer</a>",
    '<a href="https://linkedin.com.example.test/jobs/view/789">Unrelated site</a>',
  ].join('');
  const text = 'See https://www.linkedin.com/jobs/view/456 or https://www.linkedin.com/comm/jobs/view/999.';
  assert.deepEqual(parseLinkedInAlert(html, text), [
    { externalId: '123', url: 'https://www.linkedin.com/jobs/view/123/', title: 'Software Engineer' },
    { externalId: '456', url: 'https://www.linkedin.com/jobs/view/456/', title: 'Frontend Engineer' },
    { externalId: '999', url: 'https://www.linkedin.com/jobs/view/999/', title: null },
  ]);
});

test('Indeed and Glassdoor alerts extract provider-specific job IDs', () => {
  const indeed = '<a href="https://de.indeed.com/rc/clk/dl?jk=abcdef1234567890">Software Engineer</a>';
  const glassdoor = '<a href="https://www.glassdoor.com/partner/jobListing.htm?jobListingId=12345">Developer</a>';
  assert.deepEqual(parseAlert(indeed + glassdoor, '', 'indeed').map(job => job.externalId), ['abcdef1234567890']);
  assert.deepEqual(parseAlert(indeed + glassdoor, '', 'glassdoor').map(job => job.externalId), ['12345']);
  assert.deepEqual(parseAlert('<a href="https://glassdoor.com.example.org/partner/jobListing.htm?jobListingId=1">Fake</a>', '', 'glassdoor'), []);
});

test('Indeed digest reads the employer paragraph before the location', () => {
  const html = '<h2><a href="https://de.indeed.com/rc/clk/dl?jk=abcdef1234567890">Engineer</a></h2>'
    + '</td></tr><tr><td><table><tr><td><p>Acme &amp; Co</p></td></tr>'
    + '<tr><td><p>Hamburg</p></td></tr></table>';
  assert.equal(parseAlert(html, '', 'indeed')[0].company, 'Acme & Co');
});

test('Glassdoor digest separates the rated employer from the title', () => {
  const html = '<a href="https://www.glassdoor.com/partner/jobListing.htm?jobListingId=12345">'
    + '<p>Acme&nbsp;4.2 ★</p><p>Senior Engineer</p><p>Hamburg</p></a>';
  const [job] = parseAlert(html, '', 'glassdoor');
  assert.equal(job.company, 'Acme');
  assert.equal(job.title, 'Senior Engineer');
});

test('Glassdoor full cards can have an employer without a rating', () => {
  const html = '<a href="https://www.glassdoor.com/partner/jobListing.htm?jobListingId=12345">'
    + '<table><tr><td><p>Acme</p><p>Senior Engineer</p><p>Hamburg</p><p>6T</p></td></tr></table></a>';
  assert.equal(parseAlert(html, '', 'glassdoor')[0].company, 'Acme');
});

test('employer labels stay with the corresponding job', () => {
  const html = '<a href="https://www.linkedin.com/jobs/view/123">Engineer</a>'
    + '<span class="company-name">Acme &amp; Co</span>'
    + '<a href="https://www.linkedin.com/jobs/view/456">Developer</a>';
  const jobs = parseLinkedInAlert(html, '');
  assert.equal(jobs[0].company, 'Acme & Co');
  assert.equal(jobs[1].company, undefined);
});

test('LinkedIn alert company is the first part of the company and location line', () => {
  const html = '<a href="https://www.linkedin.com/comm/jobs/view/123">Engineer</a></td></tr>'
    + '<tr><td class="pb-0"><p class="text-xs line-clamp-1">Acme &amp; Co &middot; Berlin (Hybrid)</p>';
  assert.equal(parseLinkedInAlert(html, '')[0].company, 'Acme & Co');
});
