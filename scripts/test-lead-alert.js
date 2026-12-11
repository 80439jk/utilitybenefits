/* Offline tests for the failed-lead alert email. Caliber and Resend are mocked. */
const test = require('node:test');
const assert = require('node:assert/strict');
const handler = require('../api/lead.js');

async function submit(t, o = {}) {
  const env = { CALIBER_HMAC_SECRET: 'x', CALIBER_ANON_KEY: 'x', RESEND_API_KEY: 'mock-key', LEAD_ALERT_EMAIL: 'alerts@example.com', ...o.env };
  const before = { ...process.env };
  for (const k of ['CALIBER_ENDPOINT', 'POSTBACKCALLS_ENRICHMENT_KEY', 'LEAD_DEBUG_SECRET', 'VERCEL_ENV']) delete process.env[k];
  Object.assign(process.env, env);
  t.after(() => { process.env = before; });
  const emails = [], logs = [];
  let crmCalls = 0;
  for (const m of ['log', 'warn', 'error']) t.mock.method(console, m, (...a) => logs.push(JSON.stringify(a)));
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === 'https://api.resend.com/emails') {
      emails.push(JSON.parse(init.body));
      if (o.emailThrows) throw new Error('private');
      if (o.emailHangs) await new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(init.signal.reason)));
      return { ok: !o.emailStatus, status: o.emailStatus || 200 };
    }
    assert(url.includes('/ingest/'), 'unexpected request: ' + url);
    crmCalls++;
    if (o.crmDelay) await new Promise(r => setTimeout(r, o.crmDelay));
    if (o.crmThrows) throw new Error('mock network failure');
    const status = o.crmRetry && crmCalls === 1 ? 500 : o.crmStatus || 200;
    return { status, text: async () => o.crmBody !== undefined ? o.crmBody : '{"lead_id":"mock"}' };
  });
  const out = {};
  const res = {
    setHeader() {}, status(c) { out.code = c; return this; }, send() { return this; },
    redirect(c, u) { out.code = c; out.url = u; }
  };
  const start = Date.now();
  // Keeps the loop alive: AbortSignal.timeout timers are unref'd, and a real
  // function has a server socket open that does the same job.
  const alive = setInterval(() => {}, 1000);
  try {
    await handler({ method: 'POST', headers: {}, body: {
      first: 'Jane', last: 'Test', phone: '8138204157', email: 'jane@example.com',
      state: 'Florida', lp: 'qualify4', dob: '12/25/1980', ...o.body
    } }, res);
  } finally { clearInterval(alive); }
  return { ...out, emails, logs, crmCalls, ms: Date.now() - start };
}
const redirected = r => { assert.equal(r.code, 302); assert.match(r.url, /^\/qualify\/thank-you/); };

for (const [label, o, want] of [
  ['network error', { crmThrows: true }, /mock network failure/],
  ['400', { crmStatus: 400, crmBody: 'bad field' }, /HTTP 400.*bad field/s],
  ['500 after retry', { crmStatus: 500 }, /HTTP 500/],
  ['error status even with a lead_id', { crmStatus: 409 }, /HTTP 409/],
  ['2xx with no lead_id', { crmBody: '{}' }, /no lead ID/],
  ['2xx non-JSON', { crmBody: '<html>' }, /&lt;html&gt;/],
  ['missing Caliber keys', { env: { CALIBER_HMAC_SECRET: '' } }, /keys are missing/]
]) test('one alert, still redirects: ' + label, async t => {
  const r = await submit(t, o);
  redirected(r);
  assert.equal(r.emails.length, 1);
  const e = r.emails[0];
  assert(e.subject.startsWith('UB Lead Failed'));
  assert.equal(e.to, 'alerts@example.com');
  assert.match(e.html, want);
  for (const v of ['Jane Test', '8138204157', 'jane@example.com', 'Florida', 'qualify4', 'UB-2026-']) assert(e.html.includes(v), v);
  assert(!/1980/.test(e.html), 'date of birth left out');
});

for (const [label, o] of [
  ['saved', {}], ['saved on retry', { crmRetry: true }],
  ['bad phone', { body: { phone: '123' } }], ['bad email', { body: { email: 'nope' } }]
]) test('no alert: ' + label, async t => {
  const r = await submit(t, o);
  redirected(r);
  assert.equal(r.emails.length, 0);
});

for (const missing of ['RESEND_API_KEY', 'LEAD_ALERT_EMAIL']) test('no alert and no break when unset: ' + missing, async t => {
  const r = await submit(t, { crmStatus: 500, env: { [missing]: '' } });
  redirected(r);
  assert.equal(r.emails.length, 0);
});

for (const o of [{ emailThrows: true }, { emailStatus: 500 }, { emailHangs: true }]) test('email trouble never blocks the redirect ' + JSON.stringify(o), async t => {
  const r = await submit(t, { crmStatus: 500, ...o });
  redirected(r);
  assert(r.ms < 2600, r.ms + 'ms');
  assert(!r.logs.join().match(/private|mock-key|jane@/));
});

test('form input is escaped, and cannot add lines to the subject', async t => {
  const r = await submit(t, { crmStatus: 500, body: { first: '<img src=x>\r\nBcc: a@b.co', last: ['a', 'b'] } });
  redirected(r);
  assert(!r.emails[0].html.includes('<img'));
  assert(!/[\r\n]/.test(r.emails[0].subject));
});

test('preview test leads are marked in the subject', async t => {
  const r = await submit(t, { crmStatus: 500, env: { VERCEL_ENV: 'preview' } });
  assert.match(r.emails[0].subject, /\[preview\]$/);
});

for (const o of [{}, { crmThrows: true }]) test('slow Caliber: exactly one alert at 6s, done before the 10s kill ' + JSON.stringify(o), async t => {
  const r = await submit(t, { crmDelay: 6400, emailHangs: true, ...o });
  redirected(r);
  assert.equal(r.emails.length, 1);
  assert.match(r.emails[0].html, /look up the case number/);
  assert(r.ms < 8800, r.ms + 'ms');
});
