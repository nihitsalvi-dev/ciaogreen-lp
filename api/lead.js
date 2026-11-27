// Vercel serverless function — POST /api/lead
// Handles: validation → ciaogreen CRM lead → Meta CAPI Lead → notification email → fallback Sheet
// Deploys automatically on Vercel when this folder is connected to GitHub.

import crypto from 'node:crypto';

// The in-house CRM (crm.ciaogreen.com) is the single place for all leads.
// CRM_WEBHOOK_URL is the private address of the "Website" lead source created in
// CRM → Integrations (it ends in a secret token, so it lives only in Vercel's
// environment variables). CRM_FORM_SECRET is optional: set it only if that lead
// source was given a shared secret.
const CRM_TIMEOUT_MS = 8000;

// Where the visitor came from, in plain words, worked out from the landing URL and
// the referrer. Google Ads adds gclid (or gbraid/wbraid on iPhones) to every ad click
// by itself; Meta adds fbclid. Anything else is only as good as the link's utm tags.
function leadSource(payload) {
  const utm = payload.utm || {};
  const src = String(utm.utm_source || '').toLowerCase();
  const medium = String(utm.utm_medium || '').toLowerCase();
  let refHost = '';
  try { refHost = new URL(payload.referrer).hostname.replace(/^www\./, ''); } catch { /* no referrer */ }
  if (utm.gclid || utm.gbraid || utm.wbraid || utm.gad_source || utm.gad_campaignid) return 'Google Ads';
  if (/^(fb|ig|facebook|instagram|meta)$/.test(src) || (utm.fbclid && /paid|cpc|ads?/.test(medium))) return 'Meta ads';
  if (src) return utm.utm_source + (utm.utm_medium ? ' / ' + utm.utm_medium : '');
  if (utm.fbclid) return 'Facebook / Instagram (link, not tagged as an ad)';
  if (/(^|\.)google\./.test(refHost)) return 'Google search (not an ad)';
  if (/(^|\.)(bing|duckduckgo|yahoo)\./.test(refHost)) return 'Search: ' + refHost;
  if (refHost && !/(^|\.)ciaogreen\.com$/.test(refHost)) return 'Link from ' + refHost;
  return 'Direct / unknown';
}

// Field names the CRM already understands (name, company, phone, email, city,
// sqft, message). Everything else is stored with the record as extra detail.
function crmPayload(payload, eventId) {
  const utm = payload.utm || {};
  const sqft = parseInt(String(payload.spaceSize || '').replace(/[^0-9]/g, ''), 10);
  const out = {
    id: eventId, // lets the CRM drop a retried copy of the same enquiry
    // Shown beside "Website" in the CRM's Data list, so the source is visible at a glance
    page: 'quote.ciaogreen.com · ' + leadSource(payload),
    created_time: new Date().toISOString(),
    name: payload.fullName,
    company: payload.company,
    phone: (payload.phone || '').replace(/\D/g, ''),
    email: payload.email || undefined,
    city: payload.city || undefined,
    sqft: Number.isFinite(sqft) ? sqft : undefined,
    message: payload.message || undefined,
    form_name: payload.source || undefined,
    platform: leadSource(payload),
    campaign_name: utm.utm_campaign || (utm.gad_campaignid ? 'Google Ads campaign ID ' + utm.gad_campaignid : undefined),
    keyword: utm.utm_term || undefined,
    page_url: payload.pageUrl || undefined,
    referrer: payload.referrer || undefined
  };
  // Ad source: utm_*, gclid, fbclid, gad_campaignid … exactly as they arrived on the URL
  for (const [k, v] of Object.entries(utm)) {
    if (typeof v === 'string' && v && !(k in out)) out[k] = v.slice(0, 500);
  }
  return out;
}

// Returns { id, status } where status is the CRM's own word: "created" or "merged".
async function createCrmLead(payload, eventId) {
  if (!process.env.CRM_WEBHOOK_URL) throw new Error('CRM_WEBHOOK_URL is not set');
  const headers = { 'Content-Type': 'application/json' };
  if (process.env.CRM_FORM_SECRET) headers['X-Form-Secret'] = process.env.CRM_FORM_SECRET;
  let r;
  try {
    r = await fetch(process.env.CRM_WEBHOOK_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(crmPayload(payload, eventId)),
      signal: AbortSignal.timeout(CRM_TIMEOUT_MS)
    });
  } catch (e) {
    // Never let the error text out: it can carry the private address.
    throw new Error('CRM not reachable (' + (e?.name || 'error') + ')');
  }
  const out = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('CRM refused the lead: HTTP ' + r.status);
  // "duplicate" = the CRM already holds this exact enquiry (a retry); that is a success.
  if (!['created', 'merged', 'duplicate'].includes(out.status) || !out.data_record_id) {
    throw new Error('CRM did not store the lead: status ' + (out.status || 'unknown'));
  }
  return { id: out.data_record_id, status: out.status };
}

async function sendMetaCAPI(payload, eventId, ip, ua) {
  if (!process.env.META_PIXEL_ID || !process.env.META_CAPI_ACCESS_TOKEN) return;
  const sha = (s) => crypto.createHash('sha256').update((s || '').toString().trim().toLowerCase()).digest('hex');
  const phoneE164 = '91' + (payload.phone || '').replace(/\D/g, '');
  const url = `https://graph.facebook.com/v19.0/${process.env.META_PIXEL_ID}/events?access_token=${process.env.META_CAPI_ACCESS_TOKEN}`;
  const body = {
    data: [{
      event_name: 'Lead',
      event_time: Math.floor(Date.now() / 1000),
      event_id: eventId,
      event_source_url: payload.pageUrl,
      action_source: 'website',
      user_data: {
        em: payload.email ? [sha(payload.email)] : undefined,
        ph: [sha(phoneE164)],
        client_ip_address: ip,
        client_user_agent: ua,
        fbc: payload.utm?.fbclid ? `fb.1.${Math.floor(Date.now() / 1000)}.${payload.utm.fbclid}` : undefined
      },
      custom_data: {
        currency: 'INR',
        value: 1,
        city: payload.city,
        space_size: payload.spaceSize
      }
    }],
    test_event_code: process.env.META_TEST_EVENT_CODE || undefined
  };
  await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  }).catch(() => {});
}

async function sendNotificationEmail(payload, crmLead, crmFailed, ip) {
  if (!process.env.RESEND_API_KEY || !process.env.NOTIFICATION_EMAIL_TO) return;

  const utm = payload.utm || {};
  const fmt = (v) => v ? String(v) : '—';
  const phone = (payload.phone || '').replace(/\D/g, '');
  const subjectName = payload.fullName || 'Unknown';
  const subjectCompany = payload.company ? ' / ' + payload.company : '';
  const subject = `New lead: ${subjectName}${subjectCompany}${crmFailed ? ' (CRM FAILED — not in the CRM, add it by hand)' : ''}`;

  const row = (label, value) => `
    <tr>
      <td style="padding:6px 12px;color:#666;font-size:13px;border-bottom:1px solid #eee;white-space:nowrap;">${label}</td>
      <td style="padding:6px 12px;color:#111;font-size:14px;border-bottom:1px solid #eee;">${value}</td>
    </tr>`;

  const html = `
  <div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;max-width:620px;margin:0 auto;background:#fff;border:1px solid #e5e7eb;border-radius:12px;overflow:hidden;">
    <div style="background:#0f4d2e;color:#fff;padding:18px 24px;">
      <div style="font-size:13px;opacity:.8;letter-spacing:1px;">CIAO GREEN — NEW LEAD</div>
      <div style="font-size:22px;font-weight:700;margin-top:4px;">${subjectName}${subjectCompany}</div>
    </div>
    <table style="width:100%;border-collapse:collapse;">
      ${row('Phone', `<a href="tel:+91${phone}" style="color:#0f4d2e;font-weight:600;">+91 ${phone}</a>`)}
      ${row('Email', payload.email ? `<a href="mailto:${payload.email}" style="color:#0f4d2e;">${payload.email}</a>` : '—')}
      ${row('Company', fmt(payload.company))}
      ${row('City', fmt(payload.city))}
      ${row('Space size', fmt(payload.spaceSize))}
      ${row('Message', fmt(payload.message).replace(/\n/g, '<br>'))}
    </table>
    <div style="padding:14px 24px 6px;font-size:12px;color:#888;letter-spacing:.5px;">SOURCE</div>
    <table style="width:100%;border-collapse:collapse;">
      ${row('Came from', `<strong>${leadSource(payload)}</strong>`)}
      ${row('Google Ads campaign ID', fmt(utm.gad_campaignid))}
      ${row('UTM source', fmt(utm.utm_source))}
      ${row('UTM medium', fmt(utm.utm_medium))}
      ${row('UTM campaign', fmt(utm.utm_campaign))}
      ${row('UTM term', fmt(utm.utm_term))}
      ${row('UTM content', fmt(utm.utm_content))}
      ${row('Google click ID', fmt(utm.gclid))}
      ${row('Meta click ID', fmt(utm.fbclid))}
      ${row('Landing URL', fmt(payload.pageUrl))}
      ${row('Referrer', fmt(payload.referrer))}
    </table>
    <div style="padding:14px 24px 6px;font-size:12px;color:#888;letter-spacing:.5px;">SYSTEM</div>
    <table style="width:100%;border-collapse:collapse;">
      ${row('CRM record', crmLead ? `<a href="https://crm.ciaogreen.com/" style="color:#0f4d2e;">#${crmLead.id}</a>` : '— (not in the CRM)')}
      ${row('CRM status', crmFailed ? '<span style="color:#b00;">Failed — add this lead to the CRM by hand</span>' : `<span style="color:#0a0;">${crmLead.status === 'created' ? 'Added as a new record' : 'Merged into an existing record (same phone or email)'}</span>`)}
      ${row('IP', fmt(ip))}
      ${row('Submitted at', new Date().toISOString())}
    </table>
    <div style="padding:18px 24px;background:#f9fafb;color:#555;font-size:12px;text-align:center;">
      Sent automatically by quote.ciaogreen.com
    </div>
  </div>`;

  const to = process.env.NOTIFICATION_EMAIL_TO.split(',').map(s => s.trim()).filter(Boolean);

  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + process.env.RESEND_API_KEY,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: process.env.RESEND_FROM || 'Ciao Green LP <onboarding@resend.dev>',
        to,
        subject,
        html,
        reply_to: payload.email || undefined
      })
    });
    if (!r.ok) {
      console.error('Resend email failed', r.status, await r.text().catch(() => ''));
      return false;
    }
    return true;
  } catch (e) {
    console.error('Resend email failed', e);
    return false;
  }
}

async function sendFallbackSheet(payload, err) {
  if (!process.env.FALLBACK_SHEET_WEBHOOK_URL) return;
  await fetch(process.env.FALLBACK_SHEET_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, error: err?.message || String(err), at: new Date().toISOString() })
  }).catch(() => {});
}

function validate(p) {
  if (!p || typeof p !== 'object') return 'Invalid payload';
  if (!p.fullName || p.fullName.length < 2) return 'Name required';
  if (!p.company || p.company.length < 2) return 'Company required';
  if (!/^[6-9]\d{9}$/.test((p.phone || '').replace(/\D/g, ''))) return 'Valid Indian mobile required';
  if (p.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p.email)) return 'Invalid email';
  if (!p.consent) return 'Consent required';
  if (p.company_website) return 'Spam detected'; // honeypot
  return null;
}

export default async function handler(req, res) {
  // CORS — same-origin so this is mostly a no-op, but allows future subdomain hosting
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  let payload;
  try { payload = typeof req.body === 'string' ? JSON.parse(req.body) : req.body; }
  catch { return res.status(400).json({ error: 'Bad JSON' }); }

  const err = validate(payload);
  if (err) return res.status(400).json({ error: err });

  const eventId = payload.eventId || crypto.randomUUID();
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket?.remoteAddress;
  const ua = req.headers['user-agent'] || '';

  // Try the CRM first; if it fails we still report success to the visitor, flag it in
  // the notification email and queue the lead to the fallback sheet.
  let crmLead = null;
  let crmFailed = false;
  try {
    crmLead = await createCrmLead(payload, eventId);
  } catch (e) {
    crmFailed = true;
    console.error('CRM lead failed:', e.message);
    await sendFallbackSheet(payload, e);
  }

  // Fire Meta CAPI + notification email in parallel — never penalise ad spend for CRM downtime.
  // GA4 generate_lead is sent by the browser (GTM), which keeps the visitor's session and
  // ad source; no server copy is sent, because GA4 cannot de-duplicate
  // it and its made-up client_id gave every lead a second, source-less event.
  const [, emailSent] = await Promise.all([
    sendMetaCAPI(payload, eventId, ip, ua),
    sendNotificationEmail(payload, crmLead, crmFailed, ip)
  ]);

  // If the lead reached neither the CRM nor the inbox, tell the visitor so they can WhatsApp/call instead
  if (crmFailed && !emailSent) {
    console.error('LEAD NOT DELIVERED', JSON.stringify({ name: payload.fullName, company: payload.company, phone: payload.phone }));
    return res.status(502).json({ ok: false, error: 'Lead could not be delivered' });
  }

  return res.status(200).json({
    ok: true,
    leadId: crmLead ? String(crmLead.id) : ('fallback-' + eventId.slice(0, 8)),
    crmFailed
  });
}
