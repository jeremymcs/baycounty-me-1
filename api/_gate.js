// API keys, throttles and request logging for /api/v1 and /api/mcp.
// Every request is checked by apiadmin.check_request (one database call) and logged to apiadmin.requests.
// Keys can be sent as `Authorization: Bearer <key>`, an `X-API-Key` header, or `?api_key=`.
// Logs keep the caller's IP address for 90 days (plus a salted hash used for per-connection limits).
// If the database can't be reached the API stays up with a per-instance limit and nothing is logged.
const crypto = require('crypto');
const db = require('./_db');
const {requireSecret} = require('./_env');

const derive = label => crypto.createHmac('sha256', requireSecret('ALERTS_SECRET')).update(label).digest();
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
// Caller IP. Prefer headers Vercel sets itself (x-real-ip, x-vercel-forwarded-for), which a client can't spoof.
// The first x-forwarded-for entry is whatever the client sent, so it's only a last resort (e.g. local dev).
function ipOf(req) {
  const h = (req && req.headers) || {};
  for (const v of [h['x-real-ip'], h['x-vercel-forwarded-for'], h['x-forwarded-for']]) {
    const ip = String(v || '').split(',')[0].trim();
    if (ip) return ip;
  }
  return 'unknown';
}
const ipHash = req => crypto.createHmac('sha256', derive('bcm-ip-v1')).update(ipOf(req)).digest('hex').slice(0, 24);

function isCronAuthorized(req) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const got = String((req && req.headers && req.headers.authorization) || '');
  const want = `Bearer ${secret}`;
  const gotBuf = Buffer.from(got, 'utf8');
  const wantBuf = Buffer.from(want, 'utf8');
  return gotBuf.length === wantBuf.length && crypto.timingSafeEqual(gotBuf, wantBuf);
}

function keyFrom(req, res) {
  const h = (req && req.headers) || {};
  let k = h['x-api-key'];
  const auth = String(h.authorization || '');
  if (!k && /^Bearer\s+/i.test(auth)) k = auth.replace(/^Bearer\s+/i, '');
  if (!k && req && req.query && req.query.api_key) {
    if (res && typeof res.setHeader === 'function') {
      res.setHeader('Deprecation', 'true');
      res.setHeader('Warning', '299 - "Query parameter api_key is deprecated; use X-API-Key header"');
    }
    if (process.env.ALLOW_QUERY_API_KEY !== '0') {
      k = Array.isArray(req.query.api_key) ? req.query.api_key[0] : req.query.api_key;
    }
  }
  k = String(k || '').trim();
  return k || null;
}

const MESSAGES = {
  invalid_key: 'That API key isn’t valid. Check it, or leave it off to use the free, keyless limits.',
  key_required: 'An API key is required. Request one at https://baycounty.me/about#contact.',
  key_disabled: 'This API key is paused. Contact BayCounty.me to turn it back on.',
  key_revoked: 'This API key has been revoked.',
  key_expired: 'This API key has expired.',
  rate_limited: 'Too many requests this minute. Slow down, or download /downloads/<id>.json for bulk use.',
  blocked: 'Requests from this address are blocked. Contact BayCounty.me if you think this is a mistake.',
  daily_quota: 'This key has used its daily request allowance. It resets at midnight Central time.',
};

const FALLBACK_MAX = 5000;
const fallback = new Map();
function memLimit(h) {
  const now = Date.now(), rec = (fallback.get(h) || []).filter(t => now - t < 60e3);
  rec.push(now);
  if (fallback.has(h)) fallback.delete(h);
  fallback.set(h, rec);
  while (fallback.size > FALLBACK_MAX) fallback.delete(fallback.keys().next().value);
  return rec.length > 120 ? {ok: false, status: 429, reason: 'rate_limited', retry_after: 60} : {ok: true};
}

const rlFallback = new Map();
function memRateLimit(key, windowS, limit) {
  const winMs = Math.max(1, Number(windowS) || 60) * 1000;
  const lim = Math.max(1, Number(limit) || 1);
  const now = Date.now();
  const rec = (rlFallback.get(key) || []).filter(t => now - t < winMs);
  if (rec.length >= lim) {
    if (rlFallback.has(key)) rlFallback.delete(key);
    rlFallback.set(key, rec);
    const oldest = rec[0] || now;
    const retryAfter = Math.max(1, Math.ceil((oldest + winMs - now) / 1000));
    return {allowed: false, remaining: 0, retryAfter};
  }
  rec.push(now);
  if (rlFallback.has(key)) rlFallback.delete(key);
  rlFallback.set(key, rec);
  while (rlFallback.size > FALLBACK_MAX) rlFallback.delete(rlFallback.keys().next().value);
  return {allowed: true, remaining: Math.max(0, lim - rec.length), retryAfter: 0};
}

async function rateLimit(bucket, subject, windowS, limit, queryFn) {
  const win = Math.max(1, Math.floor(Number(windowS) || 60));
  const lim = Math.max(1, Math.floor(Number(limit) || 1));
  const b = String(bucket || 'default').slice(0, 60);
  const s = String(subject || 'unknown').slice(0, 128);
  const runQ = typeof queryFn === 'function' ? queryFn : (db.hasDb && db.hasDb() ? db.q : null);
  if (runQ) {
    try {
      const rows = await runQ('select allowed, remaining, retry_after_s from apiadmin.rate_limit($1, $2, $3, $4)', [b, s, win, lim]);
      const row = rows && rows[0];
      if (row && typeof row.allowed === 'boolean') {
        return {
          allowed: row.allowed,
          remaining: Math.max(0, Number(row.remaining) || 0),
          retryAfter: row.allowed ? 0 : Math.max(1, Number(row.retry_after_s) || win),
        };
      }
    } catch (e) {
      if (e && e.code !== '42883' && e.code !== '42P01') {
        console.error('rateLimit: database unavailable', e.message);
      }
    }
  }
  return memRateLimit(`${b}:${win}:${s}`, win, lim);
}

// Returns a context with .ok, .status, .message and .log(fields). Sets rate-limit headers on res.
async function gate(req, res, surface) {
  const t0 = Date.now(), key = keyFrom(req, res), ih = ipHash(req);
  const ip = /^[0-9a-fA-F:.]{3,45}$/.test(ipOf(req)) ? ipOf(req) : null;
  let r, offline = false;
  try {
    try {
      r = (await db.q('select apiadmin.check_request($1, $2, $3) as r', [key ? sha256(key) : null, ih, ip]))[0].r;
    } catch (e) {
      if (e.code !== '42883') throw e; // blocklist migration not applied yet
      r = (await db.q('select apiadmin.check_request($1, $2) as r', [key ? sha256(key) : null, ih]))[0].r;
    }
  } catch (e) {
    console.error('gate: database unavailable', e.message);
    offline = true;
    r = memLimit(ih);
  }
  if (r.limit != null) { res.setHeader('X-RateLimit-Limit', String(r.limit)); res.setHeader('X-RateLimit-Remaining', String(Math.max(0, r.remaining ?? 0))); }
  if (r.limit_day != null) { res.setHeader('X-RateLimit-Limit-Day', String(r.limit_day)); res.setHeader('X-RateLimit-Remaining-Day', String(Math.max(0, r.remaining_day ?? 0))); }
  if (r.retry_after) res.setHeader('Retry-After', String(Math.max(1, r.retry_after)));
  const ctx = {ok: !!r.ok, status: r.status || 200, reason: r.reason, message: MESSAGES[r.reason] || null, keyId: r.key_id || null, keyName: r.key_name || null};
  ctx.log = async (f = {}) => {
    if (offline) return;
    try {
      await db.q(`insert into apiadmin.requests (key_id, ip_hash, surface, endpoint, dataset, query, status, rows_returned, ms, user_agent, ip)
               values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [ctx.keyId, ih, surface, f.endpoint || null, f.dataset || null, f.query ? String(f.query).slice(0, 500) : null,
         f.status ?? null, f.rows ?? null, Date.now() - t0, String(req.headers['user-agent'] || '').slice(0, 200) || null, ip]);
    } catch (e) { console.error('gate: log failed', e.message); }
  };
  return ctx;
}

// Query string for the log, without the key.
function cleanQuery(query) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(query || {})) if (k !== 'path' && k !== 'api_key') p.set(k, Array.isArray(v) ? v[0] : String(v));
  return p.toString();
}

// Logs once, right before the response goes out (work after the response may never run on Vercel).
function instrument(res, ctx, info) {
  for (const m of ['json', 'send']) {
    const orig = res[m].bind(res);
    res[m] = body => {
      if (info.logged) return orig(body);
      info.logged = true;
      return ctx.log({...info, status: res.statusCode}).then(() => orig(body));
    };
  }
}

module.exports = {gate, instrument, cleanQuery, sha256, derive, MESSAGES, ipOf, ipHash, keyFrom, isCronAuthorized, rateLimit, memRateLimit, rlFallback, memLimit, fallback, FALLBACK_MAX};
