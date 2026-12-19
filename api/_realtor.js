// Realtor console accounts (/realtor): a saved branding profile and report history for agents.
//
// Sign-in is the site's one account sign-in (api/_account.js, the emailed 6-digit code). A realtor is an account whose
// email is on realtor.agents with status active, so a person signed in anywhere on BayCounty.me opens the console without
// signing in again, and signing out of either signs out of both. The older console-only cookie (bcm_agent, from the
// emailed link below) still works; the first time it is seen it is swapped for an account session.
// Served at /api/realtor?action=... (vercel.json rewrites it to api/manage.js, which hands the request here; that keeps
// the deployment's function count where it is).
//
//   POST login {email}        (older) email a one-time console sign-in link; the console now uses /api/account
//   GET  verify?t=            (older) a confirm page; only its button (a POST) signs in, because email scanners open links first
//   POST verify               (older) use the link once, create the agent if sign-up is open, sign in to the account
//   GET  me                   the agent, their branding and their last 25 reports. 401 says who is signed in, if anyone,
//                             and whether that account is an agent (account: {email, agent_status})
//   POST join                 the signed-in account becomes an agent: active when sign-up is open, else pending
//   POST brand {…}            save branding (names, contact, colors, logo and photo as small data: URLs)
//   POST report {address,…}   add a report to the agent's history (the report itself comes from /api/v1/address-report)
//   POST delete_report {id}   remove one report from history
//   POST email {to, pdf, …}   email the PDF (made in the browser) from hello@baycounty.me under the agent's name, with
//                             Reply-To set to the agent; up to 5 recipients, 3 MB, EMAILS_PER_DAY sends a day
//   POST delete_account       delete the agent, their branding and their history
//   POST logout
// Every POST except login/verify needs the X-BCM-Agent: 1 header and a same-site Origin. Sign-up: REALTOR_SIGNUP=open
// (default, anyone with an email address) or invite (new addresses are saved as pending until an admin turns them on).
const crypto = require('crypto');
const {q, hasDb} = require('./_db');
const {derive, ipOf, rateLimit, sha256} = require('./_gate');
const {FROM, resend, sameOrigin} = require('./_alerts');
const {realtorSignInEmail, realtorReportEmail} = require('./_emails');
const {admins} = require('./_session');

const SITE = 'https://baycounty.me';
const COOKIE = 'bcm_agent';
const LINK_MIN = 20;
const MAX_LOGO = 400000, MAX_PHOTO = 300000;
const MAX_PDF = 3 * 1024 * 1024, MAX_TO = 5, EMAILS_PER_DAY = 30;
const bad = (msg, status = 400) => Object.assign(new Error(msg), {status, expose: true});

/* ---------- signed login-link tokens (same shape as the admin login link, its own key) ---------- */
const b64 = s => Buffer.from(s).toString('base64url');
const sign = s => crypto.createHmac('sha256', derive('bcm-agent-v1')).update(s).digest('base64url');
function makeToken(obj) { const body = b64(JSON.stringify(obj)); return body + '.' + sign(body); }
function readToken(tok) {
  const parts = String(tok || '').split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  if (!body || !sig || !process.env.ALERTS_SECRET) return null;
  const want = sign(body);
  if (want.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig))) return null;
  try { const p = JSON.parse(Buffer.from(body, 'base64url').toString()); return p.exp > Date.now() ? p : null; } catch (e) { return null; }
}

/* ---------- validation ---------- */
const EMAIL = /^[^\s@<>"]{1,64}@[^\s@<>"]{1,190}\.[a-z]{2,24}$/i;
const COLOR = /^#[0-9a-f]{6}$/i;
// Raster images only (SVG can carry script). The API checks the header bytes match the stated type.
const IMG = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/;
const MAGIC = {png: [0x89, 0x50, 0x4e, 0x47], jpeg: [0xff, 0xd8, 0xff]};
function image(v, max, label) {
  if (v == null || v === '') return null;
  const m = IMG.exec(String(v));
  if (!m) throw bad(`${label} must be a PNG or JPEG image.`);
  if (String(v).length > max) throw bad(`${label} is too large. Use an image under ${Math.round(max * 0.75 / 1000)} KB.`);
  const head = Buffer.from(m[2].slice(0, 16), 'base64');
  if (!MAGIC[m[1]].every((b, i) => head[i] === b)) throw bad(`${label} doesn't look like a ${m[1].toUpperCase()} file.`);
  return String(v);
}
const text = (v, n) => { const s = String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim(); return s ? s.slice(0, n) : null; };
const longText = (v, n) => { const s = String(v ?? '').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').trim(); return s ? s.slice(0, n) : null; };
function website(v) {
  const s = text(v, 200); if (!s) return null;
  const u = /^https?:\/\//i.test(s) ? s : 'https://' + s;
  try { const x = new URL(u); if (!/^https?:$/.test(x.protocol) || !x.hostname.includes('.')) throw 0; return x.toString().replace(/\/$/, ''); }
  catch (e) { throw bad('The website doesn’t look like a web address.'); }
}
// Turns a posted branding form into a clean row. Unknown fields are ignored.
function cleanBrand(b) {
  const email = text(b.email, 200);
  if (email && !EMAIL.test(email)) throw bad('The contact email doesn’t look right.');
  for (const k of ['color_primary', 'color_accent']) if (b[k] && !COLOR.test(String(b[k]))) throw bad('Colors must look like #1e3a76.');
  return {agent_name: text(b.agent_name, 120), title: text(b.title, 120), brokerage: text(b.brokerage, 160), license_no: text(b.license_no, 60),
    phone: text(b.phone, 40), email: email ? email.toLowerCase() : null, website: website(b.website), office_address: text(b.office_address, 200),
    tagline: text(b.tagline, 160), disclaimer: longText(b.disclaimer, 1200),
    color_primary: b.color_primary ? String(b.color_primary).toLowerCase() : null, color_accent: b.color_accent ? String(b.color_accent).toLowerCase() : null,
    logo: image(b.logo, MAX_LOGO, 'The logo'), photo: image(b.photo, MAX_PHOTO, 'The photo')};
}
const BRAND_COLS = ['agent_name', 'title', 'brokerage', 'license_no', 'phone', 'email', 'website', 'office_address', 'tagline', 'disclaimer', 'color_primary', 'color_accent', 'logo', 'photo'];

/* ---------- data ---------- */
const signupMode = () => (String(process.env.REALTOR_SIGNUP || 'open').toLowerCase() === 'invite' ? 'invite' : 'open');
async function agentByEmail(email) { return (await q('select * from realtor.agents where email = $1', [email]))[0] || null; }
const A = () => require('./_account');
// Who is asking: the signed-in DB-backed account session (if any) and the agent row with the same email (if any).
// Legacy stateless bcm_agent cookies are no longer accepted.
async function who(req) {
  const user = await A().session(req);
  const agent = user ? await agentByEmail(user.email) : null;
  return {user, agent, legacy: false, active: agent && agent.status === 'active' ? agent : null};
}
// Start a DB-backed account session for the agent's email and clear any stale legacy bcm_agent cookie.
async function upgrade(res, w) {
  const cs = [`${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`];
  try {
    const u = await A().signInUser(w.agent.email);
    cs.push(...A().sessionCookies(await A().startSession(u.id, 'web')));
  } catch (e) { return false; }
  res.setHeader('Set-Cookie', cs);
  return true;
}
async function session(req) { return (await who(req)).active; }
async function me(agent) {
  const [brand] = await q(`select ${BRAND_COLS.join(', ')}, updated_at from realtor.brands where agent_id = $1`, [agent.id]);
  const reports = await q('select id, address, city, zip, parcel_id, lat, lon, prepared_for, created_at from realtor.reports where agent_id = $1 order by created_at desc limit 25', [agent.id]);
  return {agent: {email: agent.email, status: agent.status, place_id: agent.place_id, created_at: agent.created_at, reports_run: agent.reports_run}, brand: brand || null, reports};
}
// What the console says to a signed-in account that isn't an active agent.
function joinState(user, agent) {
  if (!user) return null;
  return {email: user.email, agent_status: agent ? agent.status : null, signup: signupMode()};
}

/* ---------- pages ---------- */
const escH = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
function confirmPage(ok, email, tok) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>Sign in · Realtor console</title><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Poppins:wght@400;500;600&display=swap"><link rel="stylesheet" href="/assets/site.css">
<style>body{display:block}.b{max-width:420px;margin:14vh auto 0;padding:24px;background:var(--surface);border:1px solid var(--line);border-radius:16px}h1{font:600 1.2rem var(--f-display);margin:0 0 8px}p{color:var(--muted);margin:0 0 16px}button,a.btn{display:inline-flex;min-height:44px;align-items:center;padding:0 20px;border-radius:10px;border:0;background:var(--navy);color:#fff;font:500 .95rem var(--f-body);cursor:pointer;text-decoration:none}</style></head>
<body><div class="b">${ok ? `<h1>Sign in to the realtor console</h1><p>Signing in as ${escH(email)}.</p>
<form method="post" action="/api/realtor?action=verify"><input type="hidden" name="t" value="${escH(tok)}"><button type="submit" autofocus>Sign in</button></form>`
    : `<h1>This link has expired</h1><p>Sign-in links last ${LINK_MIN} minutes and work once.</p><a class="btn" href="/realtor">Get a new link</a>`}</div></body></html>`;
}

/* ---------- emailing a report ---------- */
// Checks an email request from the console and returns the Resend message: from hello@baycounty.me with the agent's
// name as the display name (the only address we can send from), Reply-To the agent's branding email or their sign-in
// email, the agent's note, and the PDF the browser made as the attachment.
function reportEmail(b, agent, brand) {
  const to = [...new Set(String(Array.isArray(b.to) ? b.to.join(',') : b.to || '').split(/[\s,;]+/).map(x => x.trim().toLowerCase()).filter(Boolean))];
  if (!to.length) throw bad('Add at least one email address.');
  if (to.length > MAX_TO) throw bad(`Send to ${MAX_TO} people or fewer at a time.`);
  const wrong = to.find(x => !EMAIL.test(x));
  if (wrong) throw bad(`“${wrong.slice(0, 80)}” isn’t a valid email address.`);
  const address = text(b.address, 160);
  if (!address) throw bad('Run a report first.');
  const pdf = String(b.pdf || '').replace(/^data:application\/pdf;base64,/, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(pdf)) throw bad('The PDF didn’t come through. Try again.');
  const bytes = Buffer.from(pdf, 'base64');
  if (bytes.length > MAX_PDF) throw bad('That PDF is too big to email. Try a smaller cover photo, or download it and attach it yourself.', 413);
  if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') throw bad('The PDF didn’t come through. Try again.');
  const br = brand || {};
  const replyTo = br.email && EMAIL.test(br.email) ? String(br.email).toLowerCase() : agent.email;
  const name = text(br.agent_name, 80);
  const message = String(b.message || '').replace(/\r/g, '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, 2000) || null;
  const m = realtorReportEmail({agent: {name, title: text(br.title, 80), brokerage: text(br.brokerage, 120), phone: text(br.phone, 40), email: replyTo},
    address, message, preparedFor: text(b.prepared_for, 120)});
  const fromName = (name ? `${name} via BayCounty.me` : 'BayCounty.me').replace(/["<>\\]/g, '');
  const fromAddr = (FROM.match(/<([^>]+)>/) || [, FROM])[1];
  const filename = typeof b.filename === 'string' && /^[\w.-]{1,120}\.pdf$/.test(b.filename) ? b.filename : 'property-report.pdf';
  const out = {from: `"${fromName}" <${fromAddr}>`, to, reply_to: replyTo, subject: text(b.subject, 160) || m.subject, html: m.html, text: m.text,
    attachments: [{filename, content: pdf}]};
  if (b.cc_me && !to.includes(replyTo)) out.cc = [replyTo];
  return out;
}

/* ---------- handler ---------- */
const formBody = req => (typeof req.body === 'string' ? Object.fromEntries(new URLSearchParams(req.body)) : req.body || {});
function jsonBody(req) {
  if (typeof req.body === 'string') {
    const ct = String((req.headers || {})['content-type'] || '').toLowerCase();
    if (!ct.includes('application/json')) throw bad('Content-Type must be application/json.', 415);
    try { return JSON.parse(req.body || '{}'); }
    catch (e) { throw bad('The request body isn’t valid JSON.', 400); }
  }
  return req.body || {};
}

async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  const action = String((req.query || {}).action || '');
  if (!process.env.ALERTS_SECRET || !hasDb()) return res.status(503).json({error: 'The realtor console isn’t set up on this deployment yet.'});
  try {
    if (action === 'login' && req.method === 'POST') {
      if (!sameOrigin(req)) throw bad('Sign in from baycounty.me.', 403);
      const ip = ipOf(req), now = Date.now();
      const ipRl = await rateLimit('realtor_login_ip', sha256('ip|' + ip).slice(0, 24), 600, 5, q);
      if (!ipRl.allowed) throw Object.assign(bad('Too many sign-in attempts. Try again in a few minutes.', 429), {retryAfter: ipRl.retryAfter});
      const email = String(jsonBody(req).email || '').trim().toLowerCase();
      if (!EMAIL.test(email)) throw bad('Enter a valid email address.');
      const sameResp = {ok: true, message: signupMode() === 'invite'
        ? 'If that address has access, a sign-in link is on its way. New addresses are added once BayCounty.me turns them on.'
        : 'Check your email for a sign-in link. It works once and lasts 20 minutes.'};
      const emailRl = await rateLimit('realtor_login_email', sha256('email|' + email).slice(0, 24), 900, 3, q);
      if (!emailRl.allowed) return res.status(200).json(sameResp);
      const existing = await agentByEmail(email);
      const isAdmin = admins().includes(email);
      const send = existing ? existing.status === 'active' : (signupMode() === 'open' || isAdmin);
      if (!existing && !send) await q(`insert into realtor.agents (email, status) values ($1, 'pending') on conflict (email) do nothing`, [email]);
      if (send) {
        const tok = makeToken({kind: 'login', e: email, n: crypto.randomBytes(16).toString('base64url'), exp: now + LINK_MIN * 60e3});
        const m = realtorSignInEmail(`${SITE}/api/realtor?action=verify&t=${encodeURIComponent(tok)}`, LINK_MIN);
        const r = await resend('/emails', 'POST', {from: FROM, to: [email], subject: m.subject, text: m.text, html: m.html}, process.env.RESEND_FULL_KEY || process.env.RESEND_API_KEY);
        if (!r.ok) console.error('realtor login email', r.status);
      }
      return res.status(200).json(sameResp);
    }
    if (action === 'verify' && req.method === 'GET') {
      if (!req.query.t && req.query['amp;t']) req.query.t = req.query['amp;t'];
      const t = readToken(req.query.t);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Referrer-Policy', 'no-referrer');
      return res.status(200).send(confirmPage(!!(t && t.kind === 'login'), t && t.e, String(req.query.t || '').replace(/[^A-Za-z0-9._-]/g, '')));
    }
    if (action === 'verify' && req.method === 'POST') {
      if (!sameOrigin(req)) throw bad('Sign in from baycounty.me.', 403);
      const t = readToken(formBody(req).t);
      const fail = () => { res.setHeader('Location', '/realtor?signin=expired'); return res.status(303).end(); };
      if (!t || t.kind !== 'login') return fail();
      const used = await q('insert into realtor.logins (nonce, email) values ($1, $2) on conflict (nonce) do nothing returning nonce', [t.n, t.e]);
      if (!used.length) return fail();
      let a = await agentByEmail(t.e);
      if (!a && (signupMode() === 'open' || admins().includes(t.e))) {
        try {
          a = (await q(`insert into realtor.agents (email, terms_accepted_at) values ($1, now()) on conflict (email) do update set terms_accepted_at = coalesce(realtor.agents.terms_accepted_at, now()) returning *`, [t.e]))[0];
        } catch (e) {
          if (e.code !== '42703') throw e;
          a = (await q(`insert into realtor.agents (email) values ($1) on conflict (email) do update set email = excluded.email returning *`, [t.e]))[0];
        }
      }
      if (!a || a.status !== 'active') return fail();
      try {
        await q('update realtor.agents set last_login_at = now(), login_count = login_count + 1, terms_accepted_at = coalesce(terms_accepted_at, now()) where id = $1', [a.id]);
      } catch (e) {
        if (e.code !== '42703') throw e;
        await q('update realtor.agents set last_login_at = now(), login_count = login_count + 1 where id = $1', [a.id]);
      }
      if (!(await upgrade(res, {agent: a}))) return fail();
      res.setHeader('Location', '/realtor'); return res.status(303).end();
    }
    if (action === 'logout') {
      if (req.method !== 'POST') throw bad('Use POST.', 405);
      // One sign-in, one sign-out: end the account session too, so the console and My home sign out together.
      const u = await A().session(req);
      if (u && u.via === 'cookie' && (req.headers['x-bcm-agent'] !== '1' || !sameOrigin(req))) {
        throw bad('That request didn’t come from the console.', 403);
      }
      if (u) await q('delete from account.sessions where token_hash = $1', [u.token_hash]);
      res.setHeader('Set-Cookie', [`${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`, ...A().sessionCookies('')]);
      return res.status(200).json({ok: true});
    }

    const w = await who(req);
    if (action === 'join' && req.method === 'POST') {
      if (!w.user) return res.status(401).json({error: 'Sign in first.', signup: signupMode()});
      if (req.headers['x-bcm-agent'] !== '1' || !sameOrigin(req)) throw bad('That request didn’t come from the console.', 403);
      jsonBody(req);
      let a = w.agent;
      if (!a) {
        const open = signupMode() === 'open' || admins().includes(w.user.email);
        try {
          a = (await q(`insert into realtor.agents (email, status, terms_accepted_at) values ($1, $2, now()) on conflict (email) do update set terms_accepted_at = coalesce(realtor.agents.terms_accepted_at, now()) returning *`, [w.user.email, open ? 'active' : 'pending']))[0];
        } catch (e) {
          if (e.code !== '42703') throw e;
          a = (await q(`insert into realtor.agents (email, status) values ($1, $2) on conflict (email) do update set email = excluded.email returning *`, [w.user.email, open ? 'active' : 'pending']))[0];
        }
      }
      if (a.status !== 'active') return res.status(403).json({error: a.status === 'paused' ? 'Realtor access is paused for this account. Write to hello@baycounty.me.' : 'Thanks. BayCounty.me will turn on the realtor console for this account soon.', account: joinState(w.user, a)});
      try {
        await q('update realtor.agents set last_login_at = now(), login_count = login_count + 1, terms_accepted_at = coalesce(terms_accepted_at, now()) where id = $1', [a.id]);
      } catch (e) {
        if (e.code !== '42703') throw e;
        await q('update realtor.agents set last_login_at = now(), login_count = login_count + 1 where id = $1', [a.id]);
      }
      return res.status(200).json(await me(a));
    }
    const agent = w.active;
    if (!agent) return res.status(401).json({error: 'Sign in first.', signup: signupMode(), account: joinState(w.user, w.agent)});
    if (action === 'me' && req.method === 'GET') return res.status(200).json(await me(agent));
    if (req.method !== 'POST') throw bad('Use POST.', 405);
    if (req.headers['x-bcm-agent'] !== '1' || !sameOrigin(req)) throw bad('That request didn’t come from the console.', 403);
    const b = jsonBody(req);
    if (action === 'brand') {
      const row = cleanBrand(b);
      await q(`insert into realtor.brands (agent_id, ${BRAND_COLS.join(', ')}, updated_at) values ($1, ${BRAND_COLS.map((_, i) => '$' + (i + 2)).join(', ')}, now())
               on conflict (agent_id) do update set ${BRAND_COLS.map(c => `${c} = excluded.${c}`).join(', ')}, updated_at = now()`, [agent.id, ...BRAND_COLS.map(c => row[c])]);
      return res.status(200).json(await me(agent));
    }
    if (action === 'report') {
      const address = text(b.address, 160);
      if (!address) throw bad('Missing the address.');
      const lat = Number(b.lat), lon = Number(b.lon);
      const [r] = await q(`insert into realtor.reports (agent_id, place_id, address, city, zip, parcel_id, lat, lon, prepared_for) values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id, created_at`,
        [agent.id, agent.place_id, address, text(b.city, 80), text(b.zip, 10), text(b.parcel_id, 30), Number.isFinite(lat) ? lat : null, Number.isFinite(lon) ? lon : null, text(b.prepared_for, 120)]);
      await q('update realtor.agents set reports_run = reports_run + 1 where id = $1', [agent.id]);
      return res.status(200).json({ok: true, id: r.id, created_at: r.created_at});
    }
    if (action === 'email') {
      const [{n}] = await q(`select count(*)::int as n from realtor.report_emails where agent_id = $1 and sent_at > now() - interval '1 day'`, [agent.id]);
      if (n >= EMAILS_PER_DAY) throw Object.assign(bad(`You’ve sent ${EMAILS_PER_DAY} reports in the last day. Try again tomorrow, or download the PDF.`, 429), {retryAfter: 3600});
      const [brand] = await q('select agent_name, title, brokerage, phone, email from realtor.brands where agent_id = $1', [agent.id]);
      const mail = reportEmail(b, agent, brand);
      const r = await resend('/emails', 'POST', mail, process.env.RESEND_FULL_KEY || process.env.RESEND_API_KEY);
      if (!r.ok) { console.error('realtor email', r.status, r.body && r.body.message); throw bad('The email couldn’t be sent. Try again in a minute.', 502); }
      await q(`insert into realtor.report_emails (agent_id, report_id, recipients, resend_id)
               values ($1, (select id from realtor.reports where id = $2 and agent_id = $1), $3, $4)`, [agent.id, Number(b.report_id) || null, mail.to.length, (r.body && r.body.id) || null]);
      await q('update realtor.agents set reports_emailed = reports_emailed + 1 where id = $1', [agent.id]);
      return res.status(200).json({ok: true, sent_to: mail.to, reply_to: mail.reply_to});
    }
    if (action === 'delete_report') {
      await q('delete from realtor.reports where id = $1 and agent_id = $2', [Number(b.id) || 0, agent.id]);
      return res.status(200).json({ok: true});
    }
    if (action === 'delete_account') {
      // Deletes the realtor profile and its login nonces; the person stays signed in to their BayCounty.me account.
      try {
        await q('select realtor.erase_agent($1, $2)', [agent.id, agent.email]);
      } catch (e) {
        if (e.code !== '42883') throw e;
        const ignoreMissing = err => { if (err.code !== '42P01') throw err; };
        await q('delete from realtor.logins where lower(email) = lower($1)', [agent.email]).catch(ignoreMissing);
        await q('delete from realtor.agents where id = $1', [agent.id]);
      }
      res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
      return res.status(200).json({ok: true, deleted: true});
    }
    throw bad('Unknown action.', 404);
  } catch (e) {
    if (e.status === 429) res.setHeader('Retry-After', String(Math.max(1, Number(e.retryAfter) || 60)));
    if (!e.expose) console.error('realtor', action, e);
    return res.status(e.status || 500).json({error: e.expose ? e.message : 'Something went wrong. Please try again.'});
  }
}

/* ---------- admin (api/admin.js tab "Realtor agents") ---------- */
async function adminList() {
  const rows = await q(`select a.email, a.status, a.created_at, a.last_login_at, a.login_count, a.reports_run, a.reports_emailed, b.agent_name, b.brokerage, b.phone
                        from realtor.agents a left join realtor.brands b on b.agent_id = a.id order by (a.status = 'pending') desc, a.created_at desc limit 500`);
  const n = s => rows.filter(r => r.status === s).length;
  return {signup: signupMode(), counts: {total: rows.length, active: n('active'), pending: n('pending'), paused: n('paused')}, rows};
}
// Add an agent by email, or change one's status (active, paused, pending).
async function adminSet(b) {
  const email = String(b.email || '').trim().toLowerCase(), status = String(b.status || 'active');
  if (!EMAIL.test(email)) throw bad('Enter a valid email address.');
  if (!['active', 'paused', 'pending'].includes(status)) throw bad('Unknown status.');
  const [r] = await q(`insert into realtor.agents (email, status) values ($1, $2) on conflict (email) do update set status = excluded.status returning email, status`, [email, status]);
  return r;
}

module.exports = handler;
module.exports.adminList = adminList;
module.exports.adminSet = adminSet;
Object.assign(module.exports, {who, joinState, cleanBrand, image, website, makeToken, readToken, signupMode, reportEmail, COOKIE});
