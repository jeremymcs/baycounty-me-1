// Centralized, fail-closed environment validation, bounded dual-key rotation, and preview isolation.
const crypto = require('crypto');

const PROD_SUPABASE_REF = 'azdgwljijievtsrydxsp';
const PROD_REF_RE = new RegExp(`(?:^|[.@/:])${PROD_SUPABASE_REF}(?:[.:/?]|$)`, 'i');
const FORBIDDEN_SECRETS = new Set([
  'baycounty.me',
  'baycounty.me-finance',
  'baycounty.me-gov',
]);

const isDeployedEnv = () => process.env.VERCEL_ENV === 'production' || process.env.VERCEL_ENV === 'preview';

function configError(message, status = 500) {
  return Object.assign(new Error(message), {status, code: 'ENV_CONFIG_ERROR'});
}

function reqEnv(name, opts = {}) {
  const raw = process.env[name];
  const val = typeof raw === 'string' ? raw.trim() : '';
  if (!val) throw configError(`${name} is required`);
  if (opts.pattern && !opts.pattern.test(val)) throw configError(`${name} has an invalid format`);
  if (opts.minLength && val.length < opts.minLength) {
    throw configError(`${name} must be at least ${opts.minLength} characters`);
  }
  return val;
}

function isForbiddenSecret(val, extraForbidden) {
  const lower = val.toLowerCase();
  if (FORBIDDEN_SECRETS.has(lower) || /^replace-with-/i.test(val)) return true;
  if (Array.isArray(extraForbidden) && extraForbidden.includes(val)) return true;
  return false;
}

function requireSecret(name, opts = {}) {
  const val = reqEnv(name);
  if (isForbiddenSecret(val, opts.forbidden)) {
    throw configError(`${name} must not use a hardcoded fallback default`);
  }
  const requestedMin = Number(opts.minLength) || 0;
  const minLen = isDeployedEnv() ? Math.max(32, requestedMin) : (requestedMin || 1);
  if (val.length < minLen) {
    throw configError(`${name} must be at least ${minLen} characters`);
  }
  return val;
}

function parseCutoffMs(raw) {
  if (!raw) return NaN;
  return /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
}

function readKeyRing(primaryName, prevName, prevUntilName) {
  const current = requireSecret(primaryName);
  const entries = [{secret: current, isLegacy: false, name: primaryName}];
  const prevRaw = prevName ? String(process.env[prevName] ?? '').trim() : '';
  if (prevRaw) {
    if (isForbiddenSecret(prevRaw)) {
      throw configError(`${prevName} must not use a hardcoded fallback default`);
    }
    let active = true;
    if (prevUntilName) {
      const untilRaw = String(process.env[prevUntilName] ?? '').trim();
      const untilMs = parseCutoffMs(untilRaw);
      active = Number.isFinite(untilMs) && Date.now() <= untilMs;
    }
    if (active && prevRaw !== current) {
      entries.push({secret: prevRaw, isLegacy: true, name: prevName});
    }
  }
  const keys = entries.map(e => e.secret);

  function verifyHmac(payload, sig, encoding = 'base64url') {
    if (payload === null || payload === undefined || typeof sig !== 'string' || !sig) return false;
    const sigBuf = Buffer.from(sig, 'utf8');
    for (const entry of entries) {
      const want = crypto.createHmac('sha256', entry.secret).update(payload).digest(encoding);
      const wantBuf = Buffer.from(want, 'utf8');
      if (wantBuf.length === sigBuf.length && crypto.timingSafeEqual(wantBuf, sigBuf)) {
        if (entry.isLegacy) {
          console.info(JSON.stringify({event: 'secret_legacy_verify_hit', key: entry.name}));
        }
        return true;
      }
    }
    return false;
  }

  return {
    current,
    previous: entries[1] ? entries[1].secret : null,
    keys,
    verifyHmac,
  };
}

function resendKey(opts = {}) {
  const key = String(process.env.RESEND_FULL_KEY || process.env.RESEND_API_KEY || '').trim();
  if (!key && opts.required) {
    throw configError('RESEND_FULL_KEY or RESEND_API_KEY is required');
  }
  return key || null;
}

function targetsProdSupabase(raw) {
  if (!raw || typeof raw !== 'string') return false;
  const s = raw.trim();
  if (!s) return false;
  if (PROD_REF_RE.test(s)) return true;
  try {
    const u = new URL(s);
    const host = u.hostname.toLowerCase();
    const user = decodeURIComponent(u.username || '').toLowerCase();
    return host.includes(PROD_SUPABASE_REF) || user.includes(PROD_SUPABASE_REF);
  } catch (e) {
    return false;
  }
}

function assertPreviewIsolation(candidateUrl) {
  if (process.env.VERCEL_ENV !== 'preview') return;
  const urls = [
    candidateUrl,
    process.env.DATABASE_URL,
    process.env.POSTGRES_URL,
    process.env.POSTGRES_URL_NON_POOLING,
    process.env.SUPABASE_URL,
  ];
  for (const raw of urls) {
    if (targetsProdSupabase(raw)) {
      throw configError('Preview deployment cannot target the production Supabase project');
    }
  }
}

module.exports = {
  PROD_SUPABASE_REF,
  isDeployedEnv,
  reqEnv,
  requireSecret,
  readKeyRing,
  resendKey,
  assertPreviewIsolation,
};
