// Admin sign-in session shared by /api/admin, /api/gov and /api/finance: a DB-backed bcma_ CSPRNG cookie
// stored only as SHA-256 token_hash in apiadmin.sessions, HttpOnly, SameSite=Strict, issued after an emailed
// link to an address in ADMIN_EMAILS (see api/admin.js).
const crypto = require('crypto');
const db = require('./_db');
const {requireSecret} = require('./_env');

const COOKIE = 'bcm_admin';
const SESSION_HOURS = 12;
const SESSION_PREFIX = 'bcma_';
const b64 = s => Buffer.from(s).toString('base64url');
const sha256 = s => crypto.createHash('sha256').update(String(s)).digest('hex');

function sessionSecret() {
  if (process.env.ADMIN_SESSION_SECRET) return requireSecret('ADMIN_SESSION_SECRET');
  return requireSecret('ALERTS_SECRET');
}
const sign = s => crypto.createHmac('sha256', crypto.createHmac('sha256', sessionSecret()).update('bcm-admin-v1').digest()).update(s).digest('base64url');
const admins = () => String(process.env.ADMIN_EMAILS || '').toLowerCase().split(/[\s,]+/).filter(Boolean);

function configured() {
  try {
    sessionSecret();
    return admins().length > 0 && db.hasDb();
  } catch (e) {
    return false;
  }
}

function makeToken(obj) { const body = b64(JSON.stringify(obj)); return body + '.' + sign(body); }
function readToken(tok) {
  const parts = String(tok || '').split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  if (!body || !sig) return null;
  let want;
  try { want = sign(body); } catch (e) { return null; }
  const wantBuf = Buffer.from(want), sigBuf = Buffer.from(sig);
  if (wantBuf.length !== sigBuf.length || !crypto.timingSafeEqual(wantBuf, sigBuf)) return null;
  try { const p = JSON.parse(Buffer.from(body, 'base64url').toString()); return p.exp > Date.now() ? p : null; } catch (e) { return null; }
}
function cookies(req) {
  const raw = String((req && req.headers && req.headers.cookie) || '');
  const out = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try { out[k] = decodeURIComponent(v); } catch (e) { out[k] = v; }
  }
  return out;
}

async function createSession(email, userAgent = null) {
  const norm = String(email || '').trim().toLowerCase();
  if (!norm || !admins().includes(norm)) return null;
  const token = SESSION_PREFIX + crypto.randomBytes(32).toString('base64url');
  const exp = new Date(Date.now() + SESSION_HOURS * 3600e3);
  await db.q(
    `insert into apiadmin.sessions (token_hash, email, user_agent, expires_at) values ($1, $2, $3, $4)`,
    [sha256(token), norm, userAgent ? String(userAgent).slice(0, 200) : null, exp.toISOString()],
  );
  await db.q(`delete from apiadmin.sessions where expires_at < now() - interval '30 days'`).catch(() => {});
  return {token, email: norm, exp: exp.getTime()};
}

async function session(req) {
  if (!req || !req.headers) return null;
  const allowList = admins();
  if (!allowList.length) return null;
  try { sessionSecret(); } catch (e) { return null; }
  const tok = cookies(req)[COOKIE];
  if (!tok || !tok.startsWith(SESSION_PREFIX) || tok.length < 20 || tok.length > 200) return null;
  if (!db.hasDb()) return null;
  try {
    const rows = await db.q(
      `update apiadmin.sessions set last_seen_at = now()
       where token_hash = $1 and revoked_at is null and expires_at > now()
       returning email, expires_at`,
      [sha256(tok)],
    );
    if (!rows || !rows.length) return null;
    const email = String(rows[0].email || '').trim().toLowerCase();
    if (!allowList.includes(email)) return null;
    return {kind: 'session', e: email, exp: new Date(rows[0].expires_at).getTime(), tokenHash: sha256(tok)};
  } catch (e) {
    console.error('admin session', e.message);
    return null;
  }
}

async function revokeSession(req) {
  const tok = cookies(req)[COOKIE];
  if (!tok || !tok.startsWith(SESSION_PREFIX) || !db.hasDb()) return false;
  await db.q(`update apiadmin.sessions set revoked_at = now() where token_hash = $1 and revoked_at is null`, [sha256(tok)]);
  return true;
}

const setCookie = (res, val, maxAge) => res.setHeader('Set-Cookie', `${COOKIE}=${val}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`);

module.exports = {COOKIE, SESSION_HOURS, SESSION_PREFIX, b64, sign, admins, configured, sessionSecret, makeToken, readToken, cookies, createSession, session, revokeSession, setCookie};
