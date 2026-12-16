// Server-side Postgres connection (Supabase) for API keys, throttles, logs and the admin section.
// Uses DATABASE_URL from Vercel. Supabase's direct address is IPv6-only, which serverless functions can't
// reach, so it is rewritten to the IPv4 transaction pooler (port 6543), the mode meant for serverless.
const {assertPreviewIsolation} = require('./_env');
let pool = null;

function connectionString() {
  const raw = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  assertPreviewIsolation(raw);
  if (!raw) return null;
  const u = new URL(raw);
  const m = u.hostname.match(/^db\.([a-z0-9]+)\.supabase\.co$/);
  if (m) {
    u.hostname = process.env.SUPABASE_POOLER_HOST || 'aws-0-us-east-2.pooler.supabase.com';
    u.port = '6543';
    u.username = encodeURIComponent((decodeURIComponent(u.username) || 'postgres') + '.' + m[1]);
  }
  u.searchParams.delete('sslmode'); // TLS is set below
  return u.toString();
}

function isLocalConnection(cs) {
  try {
    const h = new URL(cs).hostname.toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
  } catch (e) {
    return /@(localhost|127\.0\.0\.1)[:/]/.test(String(cs || ''));
  }
}

// TLS settings. Supabase's certificate is signed by Supabase's own CA, which Node doesn't ship with.
// * localhost / 127.0.0.1: plaintext permitted for local and CI Postgres.
// * Non-local connections: SUPABASE_CA_CERT is required (PEM text, or single-line with literal \n) and verified.
function tlsOptions(cs) {
  if (isLocalConnection(cs)) return false;
  const ca = String(process.env.SUPABASE_CA_CERT || '').replace(/\\n/g, '\n').trim();
  if (!ca) {
    throw Object.assign(
      new Error('SUPABASE_CA_CERT is required for non-local PostgreSQL TLS connections'),
      {status: 500, code: 'ENV_CONFIG_ERROR'},
    );
  }
  return {ca, rejectUnauthorized: true};
}

function getPool() {
  if (pool) return pool;
  const cs = connectionString();
  if (!cs) return null;
  const {Pool} = require('pg'); // loaded on first use, so modules that never touch the database don't need it
  pool = new Pool({
    connectionString: cs,
    max: 3,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 4000,
    statement_timeout: 10000,
    query_timeout: 12000,
    ssl: tlsOptions(cs),
  });
  pool.on('error', e => console.error('pg pool', e.message));
  return pool;
}

async function q(text, params = []) {
  const p = getPool();
  if (!p) throw new Error('DATABASE_URL is not set');
  return (await p.query(text, params)).rows;
}

async function tx(fn) {
  const p = getPool();
  if (!p) throw new Error('DATABASE_URL is not set');
  const client = await p.connect();
  try {
    await client.query('BEGIN');
    const txq = async (text, params = []) => (await client.query(text, params)).rows;
    const out = await fn(txq, client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (rbErr) { console.error('pg rollback', rbErr.message); }
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  q,
  tx,
  hasDb: () => !!(process.env.DATABASE_URL || process.env.POSTGRES_URL),
  tlsOptions,
  connectionString,
};
