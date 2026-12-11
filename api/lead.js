/* /api/lead — Caliber Leads ingest proxy for the /qualify/2/ funnel.
 *
 * Receives an application/x-www-form-urlencoded POST from
 * /qualify/2/step-4-contact, builds the Caliber payload
 * (consent / contact / attribution / extended), HMAC-signs it, posts it,
 * then 302s to /qualify/thank-you/ with the case# for hydration.
 *
 * Secrets read from env vars — never hardcode:
 *   CALIBER_HMAC_SECRET   HMAC signing secret (from Caliber Partner Guide)
 *   CALIBER_ANON_KEY      Supabase anon key   (sent as `apikey` header)
 *   CALIBER_ENDPOINT      (optional) override the default ingest URL
 *   POSTBACKCALLS_ENRICHMENT_KEY  Dedicated 10DLC campaign enrichment key
 *   RESEND_API_KEY        Resend key for the failed-lead alert email
 *   LEAD_ALERT_EMAIL      Where the alert goes (this repo is public, so the
 *                         address is not hardcoded). Both are needed to alert.
 *
 * On any failure the user still gets redirected to the thank-you page so
 * the call-back experience isn't broken; the failure is logged for ops
 * and emailed as a "UB Lead Failed" alert so the lead can be added by hand.
 */

const crypto = require('crypto');

const DEFAULT_ENDPOINT = 'https://dblgxzhlxcviknamnskj.supabase.co/functions/v1/ingest/utility-benefits';

// ------------------------------- Mappers ------------------------------- //
function mapIncome(v) {
  if (!v) return null;
  const s = String(v).toLowerCase();
  if (s.indexOf('under $20') !== -1 || s.indexOf('under $25') !== -1 || s.indexOf('under $30') !== -1) return 'lt_25k';
  if (s.indexOf('$20') !== -1 && s.indexOf('35') !== -1) return '25_50k';
  if (s.indexOf('$25') !== -1 && s.indexOf('50') !== -1) return '25_50k';
  if (s.indexOf('$35') !== -1 && s.indexOf('55') !== -1) return '50_75k';
  if (s.indexOf('$50') !== -1 && s.indexOf('75') !== -1) return '50_75k';
  if (s.indexOf('$55') !== -1 && s.indexOf('80') !== -1) return '75_100k';
  if (s.indexOf('$75') !== -1 && s.indexOf('100') !== -1) return '75_100k';
  if (s.indexOf('$80') !== -1 || s.indexOf('over $80') !== -1) return 'gt_150k';
  if (s.indexOf('$100') !== -1 && s.indexOf('150') !== -1) return '100_150k';
  if (s.indexOf('over $100') !== -1 || s.indexOf('over $150') !== -1) return 'gt_150k';
  return null;
}

function mapEmployment(v) {
  if (!v) return null;
  const s = String(v).toLowerCase();
  if (s.indexOf('full') !== -1) return 'full_time';
  if (s.indexOf('part') !== -1) return 'part_time';
  if (s.indexOf('self') !== -1) return 'self_employed';
  if (s.indexOf('unemploy') !== -1) return 'unemployed';
  if (s.indexOf('retired') !== -1) return 'retired';
  if (s.indexOf('disab') !== -1) return 'unemployed';
  if (s.indexOf('student') !== -1) return 'unemployed';
  return null;
}

// US state name → USPS 2-letter code. Caliber requires the abbreviation.
const STATE_CODES = {
  'alabama':'AL','alaska':'AK','arizona':'AZ','arkansas':'AR','california':'CA',
  'colorado':'CO','connecticut':'CT','delaware':'DE','florida':'FL','georgia':'GA',
  'hawaii':'HI','idaho':'ID','illinois':'IL','indiana':'IN','iowa':'IA',
  'kansas':'KS','kentucky':'KY','louisiana':'LA','maine':'ME','maryland':'MD',
  'massachusetts':'MA','michigan':'MI','minnesota':'MN','mississippi':'MS','missouri':'MO',
  'montana':'MT','nebraska':'NE','nevada':'NV','new hampshire':'NH','new jersey':'NJ',
  'new mexico':'NM','new york':'NY','north carolina':'NC','north dakota':'ND','ohio':'OH',
  'oklahoma':'OK','oregon':'OR','pennsylvania':'PA','rhode island':'RI','south carolina':'SC',
  'south dakota':'SD','tennessee':'TN','texas':'TX','utah':'UT','vermont':'VT',
  'virginia':'VA','washington':'WA','west virginia':'WV','wisconsin':'WI','wyoming':'WY',
  'district of columbia':'DC','puerto rico':'PR'
};
function mapState(v) {
  if (!v) return null;
  const s = String(v).trim();
  // Already a 2-letter code
  if (/^[A-Za-z]{2}$/.test(s)) return s.toUpperCase();
  const code = STATE_CODES[s.toLowerCase()];
  return code || null;
}

function mapCitizenship(v) {
  if (!v) return null;
  const s = String(v).toLowerCase();
  if (s.indexOf('u.s. citizen') !== -1 || s.indexOf('us citizen') !== -1 || s.indexOf('u.s. national') !== -1) return 'us_citizen';
  if (s.indexOf('lawful') !== -1 || s.indexOf('qualifying') !== -1 || s.indexOf('immigrant') !== -1 || s.indexOf('other') !== -1) return 'non_us_citizen';
  return null;
}

function mapIntentToUtilities(v, lp) {
  // qualify3 doesn't ask about intent — default to all major utility types so
  // the lead is well-tagged for routing.
  if (!v && lp === 'qualify3') return ['electric', 'gas', 'internet'];
  if (!v) return [];
  const arr = String(v).split(',').map(function (s) { return s.trim(); });
  const out = [];
  arr.forEach(function (i) {
    if (i === 'electric') out.push('electric');
    else if (i === 'gas') out.push('gas');
    else if (i === 'internet_phone') out.push('internet');
  });
  return out;
}

function mapIntentToPrimaryInterest(v) {
  if (!v) return [];
  const arr = String(v).split(',').map(function (s) { return s.trim(); });
  // The Caliber primary_interest enum doesn't have utility-specific values,
  // so any utility intent maps to "other"; gas/electric also fits "financial_help"
  // when paired with the household-income data.
  const out = [];
  let hasUtility = false;
  arr.forEach(function (i) {
    if (i === 'electric' || i === 'gas' || i === 'internet_phone') hasUtility = true;
    if (i === 'other') out.push('other');
  });
  if (hasUtility) out.unshift('financial_help');
  return Array.from(new Set(out));
}

// DOB safety net (server) — mirrors the client checks in step-1-dob: require a
// real calendar date (round-trip) and a plausible age (18–110). Returns the ISO
// date when valid, or null when invalid so we OMIT a bad DOB rather than forward
// garbage like "9999-13-45" to the CRM. Does not reject the lead — just the field.
function normalizeDob(v) {
  if (!v) return null;
  const s = String(v).replace(/[^0-9]/g, '');
  if (s.length !== 8) return null;
  const mm = parseInt(s.substring(0, 2), 10),
        dd = parseInt(s.substring(2, 4), 10),
        yyyy = parseInt(s.substring(4, 8), 10);
  const dt = new Date(yyyy, mm - 1, dd);
  if (dt.getFullYear() !== yyyy || dt.getMonth() !== mm - 1 || dt.getDate() !== dd) return null;
  const today = new Date();
  let age = today.getFullYear() - yyyy;
  const mDiff = today.getMonth() - (mm - 1);
  if (mDiff < 0 || (mDiff === 0 && today.getDate() < dd)) age--;
  if (age < 18 || age > 110) return null;
  return s.substring(4, 8) + '-' + s.substring(0, 2) + '-' + s.substring(2, 4);
}

function normalizePhone(v) {
  if (!v) return null;
  let d = String(v).replace(/[^0-9]/g, '');
  if (d.length === 11 && d[0] === '1') d = d.slice(1);
  if (d.length !== 10) return null;
  return '+1' + d;
}

// US area-code allowlist (50 states + DC only) — kept IN LOCKSTEP with the client
// copy in qualify/4/step-3-phone-tcpa.html and NBA's submit-lead function.
const VALID_NANP_AREA_CODES = new Set(['201','202','203','205','206','207','208','209','210','212','213','214','215','216','217','218','219','220','223','224','225','228','229','231','234','235','239','240','248','251','252','253','254','256','260','262','267','269','270','272','274','276','278','279','281','283','301','302','303','304','305','307','308','309','310','312','313','314','315','316','317','318','319','320','321','323','324','325','326','327','329','330','331','332','334','336','337','339','341','346','347','350','351','352','353','357','360','361','363','364','369','380','385','386','401','402','404','405','406','407','408','409','410','412','413','414','415','417','419','423','424','425','430','432','434','435','436','440','442','443','445','447','448','457','458','463','464','469','470','471','472','475','478','479','480','483','484','501','502','503','504','505','507','508','509','510','512','513','515','516','517','518','520','521','522','525','530','531','534','539','540','541','551','557','559','561','562','563','564','567','570','571','573','574','575','580','585','586','601','602','603','605','606','607','608','609','610','612','614','615','616','617','618','619','620','623','626','628','629','630','631','636','641','645','646','650','651','657','659','660','661','662','667','669','678','680','681','682','689','701','702','703','704','706','707','708','712','713','714','715','716','717','718','719','720','724','725','726','727','728','729','731','732','734','737','738','740','743','747','754','757','760','762','763','765','769','770','771','772','773','774','775','776','779','781','783','785','786','801','802','803','804','805','806','808','810','812','813','814','815','816','817','818','820','828','830','831','832','833','838','839','840','843','844','845','847','848','850','854','855','856','857','858','859','860','861','862','863','864','865','866','870','872','877','878','888','903','904','906','907','908','909','910','912','913','914','915','916','917','918','919','920','925','928','929','930','931','934','936','937','938','940','941','943','945','947','948','949','951','952','954','956','959','970','971','972','973','978','979','980','983','984','985','986','989']);

// Server-side phone validation (NANP + US-only area-code allowlist). Mirrors the
// client validator so direct-POSTs that bypass the form get the same rejection.
// Returns a reason string when invalid, or null when valid.
function validatePhone(v) {
  let d = String(v || '').replace(/[^0-9]/g, '');
  if (d.length === 11 && d[0] === '1') d = d.slice(1);
  if (d.length !== 10) return 'wrong_length';
  if (d[0] < '2' || d[3] < '2') return 'nanp_violation';
  if (/^(\d)\1{9}$/.test(d)) return 'all_same_digit';
  if (!VALID_NANP_AREA_CODES.has(d.slice(0, 3))) return 'bad_area_code';
  return null;
}

// Server-side email validation — mirrors the client check (strict pattern plus
// consecutive-dot / dot-adjacent-@ rejects). Returns a reason or null.
function validateEmail(v) {
  const e = String(v || '').trim();
  if (!/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(e)) return 'invalid_email';
  if (e.includes('..') || e.includes('.@') || e.includes('@.')) return 'invalid_email';
  return null;
}

function genCaseNumber() {
  const seed = Date.now() % 1000000;
  const rand = Math.floor(Math.random() * 9000) + 1000;
  const n = String(seed).padStart(4, '0') + String(rand).slice(-3);
  return 'UB-2026-' + n.slice(-7);
}

function bool(v) {
  if (v === true || v === 'true' || v === '1' || v === 1 || v === 'on') return true;
  if (v === false || v === 'false' || v === '0' || v === 0) return false;
  if (v === '' || v == null) return null;
  return null;
}

function nullable(v) {
  return v === undefined || v === null || v === '' ? null : v;
}

// Remove null / undefined / '' / empty-array leaves from the payload so we never
// send a blank that could OVERWRITE an existing CRM value on a repeat contact
// (Caliber upserts/merges on phone+email). Booleans (incl. false) and numbers
// (incl. 0) are preserved. Nested objects are pruned in place and kept even if
// they end up empty, so the payload keeps its consent/contact/attribution/extended
// shape. Full funnels (qualify2) populate every field, so nothing is stripped for
// them — this only drops the fields the reduced funnel (qualify4) no longer asks.
function pruneEmpty(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  const out = {};
  Object.keys(obj).forEach(function (k) {
    const v = obj[k];
    if (v === null || v === undefined || v === '') return;
    if (Array.isArray(v)) {
      if (v.length === 0) return;
      out[k] = v;
    } else if (typeof v === 'object') {
      out[k] = pruneEmpty(v);
    } else {
      out[k] = v;
    }
  });
  return out;
}

function maskCaseHash(s) {
  if (!s) return '';
  return String(s).slice(0, 4) + '…';
}

// -------------------------- Submit tracking ---------------------------- //
function callerEnrichmentPayload(b, payload) {
  // Match the existing DNI tag names. These 20 approved scalar fields are the
  // entire allowlist; never spread the form, CRM response, or attribution blob.
  const candidates = {
    click_id: b.postbackx_click_id,
    first_name: payload.contact.first_name,
    last_name: payload.contact.last_name,
    email: payload.contact.email,
    phone: payload.contact.phone,
    zip: payload.contact.zip,
    state: payload.contact.state,
    dob: payload.extended.date_of_birth,
    citizen: b.citizen,
    addr: payload.extended.address_line_1,
    city: payload.extended.city,
    income: b.income,
    employ: b.employ,
    intent: b.intent,
    lp: b.lp,
    tcpa_consent: payload.consent.given,
    consent_timestamp: payload.consent.timestamp,
    trusted_form: payload.consent.trustedform_cert_url,
    jornaya_lead_id: payload.consent.jornaya_leadid,
    case_number: payload.extended.case_number
  };
  const tags = {};
  Object.keys(candidates).forEach(function(k){
    const v = candidates[k];
    if (typeof v === 'boolean') tags[k] = v;
    else if (typeof v === 'string' && v.trim() && v.trim().length <= 255) {
      // Omit overlong values instead of silently corrupting IDs/cert URLs.
      tags[k] = v.trim();
    }
  });
  return Object.assign({
    callerid: payload.contact.phone
  }, tags);
}

async function sendCallerEnrichment(data) {
  // Both live forms deposit only into the configured 10DLC campaign.
  // Its key, not the page's DNI pool or lp value, selects the destination.
  const configuredKey = process.env.POSTBACKCALLS_ENRICHMENT_KEY;
  const key = typeof configuredKey === 'string' ? configuredKey.trim() : '';
  if (!/^enr_[a-f0-9]{64}$/.test(key)) {
    console.warn('postbackcalls-enrichment-skipped', {
      reason: key ? 'invalid_configuration' : 'not_configured'
    });
    return;
  }
  try {
    const response = await fetch('https://api.postbackcalls.com/api/enrich/' + key, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(2000)
    });
    if (!response.ok) {
      console.warn('postbackcalls-enrichment-failed', { status: response.status });
      return;
    }
    const result = await response.json();
    if (!result || result.ok !== true) {
      console.warn('postbackcalls-enrichment-failed', { reason: 'not_accepted' });
    }
  } catch (err) {
    // Never log the exception: fetch errors can include credentials or PII.
    console.warn('postbackcalls-enrichment-failed', { reason: 'request_failed' });
  }
}

async function sendFormSubmitPostback(clickId) {
  if (typeof clickId !== 'string' || !clickId.trim()) return;
  try {
    const postback = await fetch('https://postbacks.postbackx.com/postback?click_id=' +
      encodeURIComponent(clickId.trim()) + '&event_name=form_submit', {
      method: 'GET',
      signal: AbortSignal.timeout(2000)
    });
    if (!postback.ok) console.warn('postbackx-form-submit-failed', { status: postback.status });
  } catch (err) {
    // No automatic retries: the receiver may already have counted it.
    console.warn('postbackx-form-submit-failed');
  }
}

// -------------------------- Failed-lead alert -------------------------- //
// Caliber's fetch has no timeout and Vercel kills this function at 10s, so a
// hung request would never reach the code after it. The alert goes out at this
// mark instead; with its own 2s cap it finishes before the kill.
const ALERT_WATCHDOG_MS = 6000;

function alertConfig() {
  const key = String(process.env.RESEND_API_KEY || '').trim();
  const to = String(process.env.LEAD_ALERT_EMAIL || '').trim();
  return key && to ? { key: key, to: to } : null;
}

function escapeHtml(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

// Emails the lead so it can be added to Caliber by hand. Never throws, and
// takes at most two seconds, so it cannot break the thank-you redirect.
async function sendLeadAlert(lead, failure) {
  try {
    const config = alertConfig();
    if (!config) {
      console.warn('lead-alert-skipped', { reason: 'not_configured', case: lead.case_number });
      return;
    }
    const status = failure.status ? 'HTTP ' + failure.status : 'no response';
    const env = process.env.VERCEL_ENV;
    const name = [lead.first, lead.last].filter(Boolean).join(' ');
    const subject = ('UB Lead Failed: ' + name + ' (' + status + ')' +
      (env && env !== 'production' ? ' [' + env + ']' : '')).replace(/[\r\n]+/g, ' ');
    const row = function (label, value) {
      return '<li><strong>' + label + ':</strong> ' + escapeHtml(value || 'Not given') + '</li>';
    };
    const html = '<h2>UB lead did not save to Caliber</h2>' +
      '<p><strong>What happened:</strong> ' + escapeHtml(failure.reason) + '</p>' +
      '<p><strong>Status:</strong> ' + escapeHtml(status) + '</p>' +
      (failure.detail ? '<p><strong>Caliber answer / error:</strong></p><pre>' +
        escapeHtml(String(failure.detail).slice(0, 1000)) + '</pre>' : '') +
      '<hr><h3>Lead details</h3><ul>' +
      row('Name', name) +
      row('Phone', lead.phone) +
      row('Email', lead.email) +
      row('State', lead.state) +
      row('Funnel', lead.lp) +
      row('Agreed to be contacted', lead.consent ? 'Yes' : 'No') +
      row('Case number', lead.case_number) +
      '</ul>';
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + config.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: 'onboarding@resend.dev', to: config.to, subject: subject, html: html
      }),
      signal: AbortSignal.timeout(2000)
    });
    if (!response.ok) console.warn('lead-alert-failed', { status: response.status, case: lead.case_number });
  } catch (err) {
    // Never log the exception: fetch errors can include credentials or PII.
    console.warn('lead-alert-failed', { reason: 'request_failed', case: lead.case_number });
  }
}

// ------------------------------- Handler ------------------------------- //
module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).send('Method Not Allowed');
  }

  const b = req.body || {};
  const HMAC_SECRET = process.env.CALIBER_HMAC_SECRET || '';
  const ANON_KEY    = process.env.CALIBER_ANON_KEY    || '';
  const ENDPOINT    = process.env.CALIBER_ENDPOINT    || DEFAULT_ENDPOINT;

  // ---- Build the Caliber payload ----
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim()
    || (req.socket && req.socket.remoteAddress) || '';
  const ua = req.headers['user-agent'] || '';
  const referer = req.headers['referer'] || '';
  const consentTs = b.consent_timestamp || new Date().toISOString();

  // Generate case# up-front so it's available to both the payload (as
  // extended.case_number) and the request headers (as x-request-id).
  const caseNum = genCaseNumber();

  const payload = {
    consent: {
      given: bool(b.tcpa) === true,
      text: nullable(b.consent_text)
        || 'By submitting, I agree to be contacted by UtilityBenefits and partners at the phone number and email provided, including via autodialed calls and SMS. Consent is not a condition of any service.',
      timestamp: consentTs,
      ip: ip || null,
      user_agent: ua || null,
      url: nullable(b.landing_page) || referer || null,
      trustedform_cert_url: nullable(b.xxTrustedFormCertUrl),
      jornaya_leadid: nullable(b.leadid_token)
    },
    contact: {
      first_name: nullable(b.first),
      last_name:  nullable(b.last),
      email:      nullable(b.email),
      phone:      normalizePhone(b.phone),
      state:      mapState(b.state),
      zip:        nullable(b.zip)
    },
    attribution: {
      utm_source:   nullable(b.utm_source),
      utm_medium:   nullable(b.utm_medium),
      utm_campaign: nullable(b.utm_campaign),
      utm_term:     nullable(b.utm_term),
      utm_content:  nullable(b.utm_content),
      gclid:        nullable(b.gclid),
      gbraid:       nullable(b.gbraid),
      wbraid:       nullable(b.wbraid),
      fbclid:       nullable(b.fbclid),
      ttclid:       nullable(b.ttclid),
      msclkid:      nullable(b.msclkid),
      li_fat_id:    nullable(b.li_fat_id),
      twclid:       nullable(b.twclid),
      epik:         nullable(b.epik),
      click_timestamp:           nullable(b.click_timestamp),
      consent_ad_storage:         bool(b.consent_ad_storage),
      consent_ad_user_data:       bool(b.consent_ad_user_data),
      consent_ad_personalization: bool(b.consent_ad_personalization),
      referrer:     nullable(b.referrer),
      landing_page: nullable(b.landing_page)
    },
    extended: {
      // Demographics
      date_of_birth: normalizeDob(b.dob),
      citizenship:   mapCitizenship(b.citizen),

      // Income / employment
      annual_household_income_range: mapIncome(b.income),
      employment_status:             mapEmployment(b.employ),

      // Utilities / intent
      utility_behind_types:               mapIntentToUtilities(b.intent, b.lp),
      interested_in_assistance_programs:  true,

      // Intent (high-level)
      primary_interest: mapIntentToPrimaryInterest(b.intent),

      // Address detail (above what fits in contact.*)
      address_line_1: nullable(b.addr),
      city:           nullable(b.city),

      // Raw audit passthrough — what they actually selected
      raw_intent:     nullable(b.intent),
      raw_income:     nullable(b.income),
      raw_employment: nullable(b.employ),
      raw_citizen:    nullable(b.citizen),

      // Funnel identifiers + cross-system tracking
      lp:           nullable(b.lp) || 'qualify2',
      lp_variant:   nullable(b.v)  || 'A',
      case_number:  caseNum  // shown on our thank-you page; same as x-request-id
    }
  };

  // Use our case# (declared above) as Caliber's x-request-id so the lead is
  // searchable in their dashboard by the same number we display on the
  // thank-you page. Caliber uses x-request-id for idempotency + audit.
  const reqId = caseNum;

  // Build redirect URL first — we always redirect, even on Caliber failure.
  // A/B test: funnel 4 (lp='qualify4') gets the NBA-style thank-you page at
  // /qualify/thank-you-4/; every other funnel keeps the control /qualify/thank-you/.
  // Funnel 0 (lp='qualify0') is the 10DLC compliance funnel — a clone of funnel 4,
  // so it shares thank-you-4. Sharing keeps the existing GTM triggers and conversion
  // tracking untouched; the funnels stay separable in the CRM through the lp field.
  // /qualify/2/ and /qualify/5/ run PostbackCalls DNI. They send the normal lp
  // (qualify2 / qualify5) plus dni=1, which only picks the thank-you page: they
  // must land on their own thank-you pages, which carry the thank-you DNI pool.
  // /qualify/thank-you/ is shared with /3/, /4/ and the /lp/ pages, so funnel
  // 2 gets its own /qualify/thank-you-2/. dni is not forwarded to the CRM.
  // The pre-DNI versions of /2/ and /5/ are kept at /qualify/dni/ for
  // comparison and send dni=0, so /5/'s lands on its own pre-DNI thank-you.
  // 'qualify2dni'/'qualify5dni' are older DNI lp values, still routed for any
  // page loaded before the switch.
  function thankYou(extra) {
    var base = '/qualify/thank-you/';
    if (b.lp === 'qualify4' || b.lp === 'qualify0') base = '/qualify/thank-you-4/';
    else if (b.dni === '1') base = b.lp === 'qualify5' ? '/qualify/thank-you-5/' : '/qualify/thank-you-2/';
    else if (b.dni === '0' && b.lp === 'qualify5') base = '/qualify/dni/thank-you/5/';
    else if (b.lp === 'qualify5') base = '/qualify/thank-you-5/';  // lean phone-first variant
    else if (b.lp === 'qualify2dni') base = '/qualify/thank-you-2/';
    else if (b.lp === 'qualify5dni') base = '/qualify/thank-you-5/';
    let url = base + '?case=' + encodeURIComponent(caseNum)
      + '&zip=' + encodeURIComponent(b.zip || '')
      + '&state=' + encodeURIComponent(b.state || '')  // funnel 4 personalizes region from state (no zip collected)
      + '&lp='  + encodeURIComponent(b.lp || 'qualify2')
      + '&v='   + encodeURIComponent(b.v  || 'A');
    if (extra && extra.lead_id) url += '&lead_id=' + encodeURIComponent(extra.lead_id);
    return url;
  }

  // Server-side validation safety net (mirrors NBA). Catches direct-POSTs that
  // bypass the form's client validation. On invalid phone/email we skip the CRM
  // call entirely — no junk lead — but still redirect to thank-you so the flow
  // looks identical (same contract as the env-missing bail-out below).
  const phoneFail = validatePhone(b.phone);
  const emailFail = validateEmail(b.email);
  if (phoneFail || emailFail) {
    console.warn('caliber-skip', {
      reason: phoneFail ? ('invalid_phone:' + phoneFail) : emailFail,
      case: caseNum,
      x_request_id: reqId
    });
    return res.redirect(302, thankYou());
  }

  // One alert per submission, whichever failure is seen first.
  let alertSent = null;
  function alertFailure(failure) {
    if (!alertSent) {
      alertSent = sendLeadAlert({
        first: b.first, last: b.last, phone: b.phone, email: b.email, state: b.state,
        lp: payload.extended.lp, consent: payload.consent.given, case_number: caseNum
      }, failure);
    }
    return alertSent;
  }

  // Bail out early if env vars not configured — still redirect to thank-you
  if (!HMAC_SECRET || !ANON_KEY) {
    console.warn('caliber-skip', {
      reason: 'env vars not configured',
      has_secret: !!HMAC_SECRET,
      has_anon: !!ANON_KEY,
      case: caseNum,
      x_request_id: reqId
    });
    await alertFailure({ status: 0, reason: 'The Caliber keys are missing on the site, so the lead was never sent.' });
    return res.redirect(302, thankYou());
  }

  // Sign + POST. Prune empty leaves first so uncollected fields are omitted (not
  // sent as null/blank) and can't overwrite a repeat contact's existing CRM data.
  const body = JSON.stringify(pruneEmpty(payload));
  const ts = new Date().toISOString();
  const sig = 'sha256=' + crypto.createHmac('sha256', HMAC_SECRET).update(ts + '.' + body).digest('hex');

  async function post(attempt) {
    const r = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        'apikey': ANON_KEY,
        'Content-Type': 'application/json',
        'x-timestamp': ts,
        'x-signature': sig,
        'x-request-id': reqId
      },
      body: body
    });
    return r;
  }

  let leadId = null;
  let statusCode = 0;
  let rawBody = '';
  let errMsg = null;
  const watchdog = alertConfig() ? setTimeout(function () {
    alertFailure({
      status: 0,
      reason: 'Caliber had not answered after ' + (ALERT_WATCHDOG_MS / 1000) +
        ' seconds. It may still save: look up the case number in Caliber before adding the lead by hand.'
    });
  }, ALERT_WATCHDOG_MS) : null;
  try {
    let resp = await post(1);
    statusCode = resp.status;
    if (resp.status >= 500 && resp.status < 600) {
      resp = await post(2);
      statusCode = resp.status;
    }
    rawBody = await resp.text();
    let parsed = {};
    try { parsed = JSON.parse(rawBody); } catch (e) { /* non-JSON body */ }
    if (parsed && parsed.lead_id) leadId = parsed.lead_id;

    console.log('caliber-response', {
      status: statusCode,
      lead_id: leadId,
      x_request_id: reqId,
      case: caseNum,
      body_preview: rawBody.slice(0, 400)
    });
  } catch (err) {
    errMsg = err && err.message;
    console.error('caliber-error', { error: errMsg, x_request_id: reqId, case: caseNum });
  }

  if (watchdog) clearTimeout(watchdog);

  const saved = statusCode >= 200 && statusCode < 300 && leadId && !errMsg;
  if (!saved) {
    await alertFailure({
      status: statusCode,
      reason: errMsg ? 'The request to Caliber failed.'
        : statusCode >= 200 && statusCode < 300 ? 'Caliber answered but gave no lead ID.'
        : 'Caliber rejected the lead.',
      detail: errMsg || rawBody
    });
  }

  // Deposit before the thank-you page exposes its call button. Enrichment and
  // the PBX postback run concurrently, each bounded to two seconds, so the
  // 10DLC deposit does not add serial delay. A failure never blocks redirect.
  if (statusCode >= 200 && statusCode < 300 && leadId &&
      b.dni === '1' && (b.lp === 'qualify2' || b.lp === 'qualify5')) {
    await Promise.allSettled([
      sendFormSubmitPostback(b.postbackx_click_id),
      sendCallerEnrichment(callerEnrichmentPayload(b, payload))
    ]);
  }

  // A slow save can finish while the watchdog's email is still going out; let
  // it land, since Vercel may freeze the function after the response.
  if (alertSent) await alertSent;

  // Debug mode: gated by LEAD_DEBUG_SECRET env var + matching x-debug-secret
  // header. Returns the full Caliber response inline instead of redirecting,
  // for smoke-testing the integration end-to-end. The redirect path (normal
  // flow) NEVER exposes lead data — only goes to /qualify/thank-you/?case=…
  const debugSecret = process.env.LEAD_DEBUG_SECRET;
  const isDebug = debugSecret && req.headers['x-debug-secret'] === debugSecret;
  if (isDebug) {
    res.setHeader('Content-Type', 'application/json');
    return res.status(200).send(JSON.stringify({
      case: caseNum,
      caliber_status: statusCode,
      caliber_lead_id: leadId,
      caliber_body: rawBody,
      caliber_error: errMsg,
      x_request_id: reqId,
      thank_you_url: thankYou({ lead_id: leadId }),
      payload_preview: {
        consent_given: payload.consent.given,
        contact: payload.contact,
        attribution_keys_set: Object.keys(payload.attribution).filter(function(k){ return payload.attribution[k] != null; }),
        extended_keys_set: Object.keys(payload.extended).filter(function(k){ return payload.extended[k] != null && !(Array.isArray(payload.extended[k]) && payload.extended[k].length === 0); })
      }
    }, null, 2));
  }

  return res.redirect(302, thankYou({ lead_id: leadId }));
};

// Vercel function config
module.exports.config = {
  maxDuration: 10
};
