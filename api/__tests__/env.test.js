// Tests for fail-closed env validation, dual-key rotation, preview isolation, DB TLS, and bounded fallbacks. Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const env = require('../_env');
const alerts = require('../_alerts');
const gate = require('../_gate');
const normalize = require('../_finance/normalize');
const db = require('../_db');

const ENV_KEYS = [
  'VERCEL_ENV',
  'ALERTS_SECRET',
  'ALERTS_SECRET_PREVIOUS',
  'ALERTS_SECRET_PREVIOUS_UNTIL',
  'FINANCE_HASH_SECRET',
  'FINANCE_HASH_SECRET_PREVIOUS',
  'DATABASE_URL',
  'POSTGRES_URL',
  'POSTGRES_URL_NON_POOLING',
  'SUPABASE_URL',
  'SUPABASE_CA_CERT',
  'SUPABASE_POOLER_HOST',
  'RESEND_FULL_KEY',
  'RESEND_API_KEY',
];

function withEnv(overrides, fn) {
  const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined || v === null) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = () => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };
  try {
    const res = fn();
    if (res && typeof res.then === 'function') return res.finally(restore);
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

test('reqEnv and requireSecret fail closed on missing, blank, and hardcoded fallback values', () => {
  withEnv({VERCEL_ENV: undefined, ALERTS_SECRET: undefined}, () => {
    assert.throws(() => env.reqEnv('ALERTS_SECRET'), /ALERTS_SECRET is required/);
    assert.throws(() => env.requireSecret('ALERTS_SECRET'), /ALERTS_SECRET is required/);
  });

  withEnv({VERCEL_ENV: undefined, ALERTS_SECRET: '   '}, () => {
    assert.throws(() => env.requireSecret('ALERTS_SECRET'), /ALERTS_SECRET is required/);
  });

  for (const bad of ['baycounty.me', 'baycounty.me-finance', 'baycounty.me-gov', 'replace-with-32-plus-char-random-secret']) {
    withEnv({VERCEL_ENV: undefined, ALERTS_SECRET: bad}, () => {
      assert.throws(() => env.requireSecret('ALERTS_SECRET'), /hardcoded fallback default/);
    });
  }
});

test('requireSecret allows short non-empty test secrets locally but requires >= 32 chars in production and preview', () => {
  withEnv({VERCEL_ENV: undefined, ALERTS_SECRET: 'test-secret'}, () => {
    assert.equal(env.requireSecret('ALERTS_SECRET'), 'test-secret');
  });

  withEnv({VERCEL_ENV: 'development', ALERTS_SECRET: 'test-secret'}, () => {
    assert.equal(env.requireSecret('ALERTS_SECRET'), 'test-secret');
  });

  for (const mode of ['production', 'preview']) {
    withEnv({VERCEL_ENV: mode, ALERTS_SECRET: 'test-secret'}, () => {
      assert.throws(() => env.requireSecret('ALERTS_SECRET'), /at least 32 characters/);
    });
    withEnv({VERCEL_ENV: mode, ALERTS_SECRET: 'a'.repeat(31)}, () => {
      assert.throws(() => env.requireSecret('ALERTS_SECRET'), /at least 32 characters/);
    });
    withEnv({VERCEL_ENV: mode, ALERTS_SECRET: 'a'.repeat(32)}, () => {
      assert.equal(env.requireSecret('ALERTS_SECRET'), 'a'.repeat(32));
    });
  }
});

test('resendKey prefers RESEND_FULL_KEY over RESEND_API_KEY and supports required mode', () => {
  withEnv({RESEND_FULL_KEY: undefined, RESEND_API_KEY: undefined}, () => {
    assert.equal(env.resendKey(), null);
    assert.throws(() => env.resendKey({required: true}), /RESEND_FULL_KEY/);
  });
  withEnv({RESEND_FULL_KEY: undefined, RESEND_API_KEY: 'api_only'}, () => {
    assert.equal(env.resendKey(), 'api_only');
  });
  withEnv({RESEND_FULL_KEY: 'full_key', RESEND_API_KEY: 'api_only'}, () => {
    assert.equal(env.resendKey(), 'full_key');
  });
});

test('assertPreviewIsolation blocks production Supabase targets on preview deployments', () => {
  withEnv({
    VERCEL_ENV: 'production',
    DATABASE_URL: 'postgresql://postgres:pw@db.azdgwljijievtsrydxsp.supabase.co:5432/postgres',
    SUPABASE_URL: 'https://azdgwljijievtsrydxsp.supabase.co',
  }, () => {
    assert.doesNotThrow(() => env.assertPreviewIsolation());
  });

  withEnv({
    VERCEL_ENV: 'preview',
    DATABASE_URL: 'postgresql://postgres:pw@db.azdgwljijievtsrydxsp.supabase.co:5432/postgres',
    SUPABASE_URL: 'https://stagingref.supabase.co',
  }, () => {
    assert.throws(() => env.assertPreviewIsolation(), /Preview deployment cannot target/);
  });

  withEnv({
    VERCEL_ENV: 'preview',
    DATABASE_URL: 'postgresql://postgres.azdgwljijievtsrydxsp:pw@aws-0-us-east-2.pooler.supabase.com:6543/postgres',
    SUPABASE_URL: 'https://stagingref.supabase.co',
  }, () => {
    assert.throws(() => env.assertPreviewIsolation(), /Preview deployment cannot target/);
  });

  withEnv({
    VERCEL_ENV: 'preview',
    DATABASE_URL: 'postgresql://postgres:pw@db.stagingref.supabase.co:5432/postgres',
    SUPABASE_URL: 'https://azdgwljijievtsrydxsp.supabase.co',
  }, () => {
    assert.throws(() => env.assertPreviewIsolation(), /Preview deployment cannot target/);
  });

  withEnv({
    VERCEL_ENV: 'preview',
    DATABASE_URL: 'postgresql://postgres:pw@db.stagingref.supabase.co:5432/postgres',
    SUPABASE_URL: 'https://stagingref.supabase.co',
  }, () => {
    assert.doesNotThrow(() => env.assertPreviewIsolation());
    assert.match(db.connectionString(), /postgres\.stagingref:pw@/);
  });
});

test('api/_db.js tlsOptions fails closed without SUPABASE_CA_CERT for non-local hosts and allows localhost', () => {
  withEnv({SUPABASE_CA_CERT: undefined}, () => {
    assert.equal(db.tlsOptions('postgresql://postgres:postgres@localhost:5432/financetest'), false);
    assert.equal(db.tlsOptions('postgresql://postgres:postgres@127.0.0.1:5432/financetest'), false);
    assert.throws(
      () => db.tlsOptions('postgresql://postgres.stagingref:pw@aws-0-us-east-2.pooler.supabase.com:6543/postgres'),
      /SUPABASE_CA_CERT is required/,
    );
  });

  withEnv({SUPABASE_CA_CERT: '-----BEGIN CERTIFICATE-----\\nTESTCERT\\n-----END CERTIFICATE-----'}, () => {
    const tls = db.tlsOptions('postgresql://postgres.stagingref:pw@aws-0-us-east-2.pooler.supabase.com:6543/postgres');
    assert.deepEqual(tls, {
      ca: '-----BEGIN CERTIFICATE-----\nTESTCERT\n-----END CERTIFICATE-----',
      rejectUnauthorized: true,
    });
  });
});

test('api/_db.js configures Pool timeouts and tx() commits or rolls back cleanly on one client', async () => {
  const dbPath = require.resolve('../_db');
  const pgPath = require.resolve('pg');
  const realDb = require.cache[dbPath];
  const realPg = require.cache[pgPath];
  const queries = [];
  let released = 0;
  let capturedPoolOpts = null;

  class FakePool {
    constructor(opts) { capturedPoolOpts = opts; }
    on() {}
    async query(sql, params) { queries.push({scope: 'pool', sql, params}); return {rows: [{ok: true}]}; }
    async connect() {
      return {
        async query(sql, params) {
          queries.push({scope: 'tx', sql, params});
          if (sql.includes('BOOM')) throw new Error('boom');
          return {rows: [{id: 42}]};
        },
        release() { released++; },
      };
    }
  }

  delete require.cache[dbPath];
  require.cache[pgPath] = {id: pgPath, filename: pgPath, loaded: true, exports: {Pool: FakePool}};

  try {
    await withEnv({
      VERCEL_ENV: undefined,
      DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/financetest',
    }, async () => {
      const freshDb = require('../_db');
      const rows = await freshDb.tx(async txq => txq('select 1 as id'));
      assert.deepEqual(rows, [{id: 42}]);
      assert.equal(capturedPoolOpts.statement_timeout, 10000);
      assert.equal(capturedPoolOpts.query_timeout, 12000);
      assert.equal(capturedPoolOpts.ssl, false);
      assert.deepEqual(queries.map(x => x.sql), ['BEGIN', 'select 1 as id', 'COMMIT']);
      assert.equal(released, 1);

      queries.length = 0;
      await assert.rejects(
        freshDb.tx(async txq => { await txq('BOOM'); }),
        /boom/,
      );
      assert.deepEqual(queries.map(x => x.sql), ['BEGIN', 'BOOM', 'ROLLBACK']);
      assert.equal(released, 2);
    });
  } finally {
    delete require.cache[dbPath];
    if (realDb) require.cache[dbPath] = realDb;
    if (realPg) require.cache[pgPath] = realPg;
    else delete require.cache[pgPath];
  }
});

test('api/_gate.js rejects missing/default secrets and caps fallback rate-limit Map at 5,000 entries', () => {
  withEnv({VERCEL_ENV: undefined, ALERTS_SECRET: undefined}, () => {
    assert.throws(() => gate.derive('bcm-ip-v1'), /ALERTS_SECRET is required/);
    assert.throws(() => gate.ipHash({headers: {'x-real-ip': '198.51.100.1'}}), /ALERTS_SECRET is required/);
  });

  withEnv({VERCEL_ENV: undefined, ALERTS_SECRET: 'baycounty.me'}, () => {
    assert.throws(() => gate.derive('bcm-ip-v1'), /hardcoded fallback default/);
  });

  withEnv({VERCEL_ENV: 'production', ALERTS_SECRET: 'short'}, () => {
    assert.throws(() => gate.derive('bcm-ip-v1'), /at least 32 characters/);
  });

  gate.fallback.clear();
  try {
    for (let i = 0; i < 5500; i++) {
      const res = gate.memLimit(`ip-${i}`);
      assert.equal(res.ok, true);
    }
    assert.equal(gate.fallback.size, 5000);
    assert.equal(gate.fallback.has('ip-0'), false, 'oldest entry evicted');
    assert.equal(gate.fallback.has('ip-5499'), true, 'newest entry retained');
  } finally {
    gate.fallback.clear();
  }
});

test('api/_finance/normalize.js requires dedicated FINANCE_HASH_SECRET and supports legacyAccountHashes()', () => {
  withEnv({VERCEL_ENV: undefined, FINANCE_HASH_SECRET: undefined, ALERTS_SECRET: 'alerts-secret-should-not-be-reused'}, () => {
    assert.throws(() => normalize.maskAccount('000123456789'), /FINANCE_HASH_SECRET is required/);
    assert.equal(normalize.maskAccount('').hash, null);
    assert.deepEqual(normalize.legacyAccountHashes('000123456789'), []);
  });

  withEnv({VERCEL_ENV: undefined, FINANCE_HASH_SECRET: 'baycounty.me-finance'}, () => {
    assert.throws(() => normalize.maskAccount('000123456789'), /hardcoded fallback default/);
  });

  withEnv({VERCEL_ENV: 'production', FINANCE_HASH_SECRET: 'short-fin'}, () => {
    assert.throws(() => normalize.maskAccount('000123456789'), /at least 32 characters/);
  });

  const oldSecret = 'old-finance-secret-for-rotation-32ch';
  const newSecret = 'new-finance-secret-for-rotation-32ch';
  const expectedOld = crypto.createHmac('sha256', oldSecret).update('000123456789').digest('hex').slice(0, 24);
  const expectedNew = crypto.createHmac('sha256', newSecret).update('000123456789').digest('hex').slice(0, 24);

  withEnv({VERCEL_ENV: 'production', FINANCE_HASH_SECRET: newSecret, FINANCE_HASH_SECRET_PREVIOUS: oldSecret}, () => {
    const masked = normalize.maskAccount('0001-2345-6789');
    assert.equal(masked.label, '…6789');
    assert.equal(masked.hash, expectedNew);
    assert.deepEqual(normalize.legacyAccountHashes('0001-2345-6789'), [expectedOld]);
    assert.deepEqual(normalize.legacyAccountHashes(''), []);
  });
});

test('api/_alerts.js requires ALERTS_SECRET, enforces bounded dual-key verification, and sets resend timeout', async () => {
  withEnv({VERCEL_ENV: undefined, ALERTS_SECRET: undefined}, () => {
    assert.throws(() => alerts.makeToken('resident@example.com', ['lh']), /ALERTS_SECRET is required/);
    assert.throws(() => alerts.prefsToken('resident@example.com'), /ALERTS_SECRET is required/);
    assert.throws(() => alerts.emailHash('resident@example.com'), /ALERTS_SECRET is required/);
    assert.equal(alerts.readToken(''), null);
    assert.throws(() => alerts.readToken('abc.def'), /ALERTS_SECRET is required/);
    assert.throws(() => alerts.readPrefsToken('abc.def'), /ALERTS_SECRET is required/);
  });

  const prevSecret = 'previous-alerts-secret-at-least-32-bytes';
  const currSecret = 'current-alerts-secret-at-least-32-bytes!';

  let legacyConfirmTok;
  let legacyPrefsTok;
  withEnv({VERCEL_ENV: 'production', ALERTS_SECRET: prevSecret, ALERTS_SECRET_PREVIOUS: undefined}, () => {
    legacyConfirmTok = alerts.makeToken('resident@example.com', ['lh']);
    legacyPrefsTok = alerts.prefsToken('resident@example.com');
  });

  const future = new Date(Date.now() + 3600e3).toISOString();
  const past = new Date(Date.now() - 3600e3).toISOString();

  // Active transition window: mints with current, accepts legacy with non-PII log.
  const logs = [];
  const origInfo = console.info;
  console.info = msg => logs.push(String(msg));
  try {
    withEnv({
      VERCEL_ENV: 'production',
      ALERTS_SECRET: currSecret,
      ALERTS_SECRET_PREVIOUS: prevSecret,
      ALERTS_SECRET_PREVIOUS_UNTIL: future,
    }, () => {
      const currentTok = alerts.makeToken('resident@example.com', ['pc']);
      const currentSig = currentTok.split('.')[1];
      const expectedSig = crypto.createHmac('sha256', currSecret).update(currentTok.split('.')[0]).digest('base64url');
      assert.equal(currentSig, expectedSig, 'sign() always mints with current ALERTS_SECRET');

      assert.equal(alerts.readToken(currentTok).e, 'resident@example.com');
      assert.equal(logs.length, 0);

      assert.equal(alerts.readToken(legacyConfirmTok).e, 'resident@example.com');
      assert.equal(alerts.readPrefsToken(legacyPrefsTok).e, 'resident@example.com');
      assert.equal(logs.length, 2);
      for (const line of logs) {
        assert.match(line, /secret_legacy_verify_hit/);
        assert.doesNotMatch(line, /resident@example\.com|previous-alerts-secret|current-alerts-secret/);
      }
    });
  } finally {
    console.info = origInfo;
  }

  // Expired transition window: rejects legacy tokens.
  withEnv({
    VERCEL_ENV: 'production',
    ALERTS_SECRET: currSecret,
    ALERTS_SECRET_PREVIOUS: prevSecret,
    ALERTS_SECRET_PREVIOUS_UNTIL: past,
  }, () => {
    assert.equal(alerts.readToken(legacyConfirmTok), null);
    assert.equal(alerts.readPrefsToken(legacyPrefsTok), null);
  });

  // Unbounded rotation (missing ALERTS_SECRET_PREVIOUS_UNTIL): rejects legacy tokens.
  withEnv({
    VERCEL_ENV: 'production',
    ALERTS_SECRET: currSecret,
    ALERTS_SECRET_PREVIOUS: prevSecret,
    ALERTS_SECRET_PREVIOUS_UNTIL: undefined,
  }, () => {
    assert.equal(alerts.readToken(legacyConfirmTok), null);
    assert.equal(alerts.readPrefsToken(legacyPrefsTok), null);
  });

  // resend() passes AbortSignal timeout to fetch().
  const origFetch = global.fetch;
  let capturedOpts = null;
  global.fetch = async (url, opts) => {
    capturedOpts = opts;
    return {ok: true, status: 200, json: async () => ({id: 're_ok'})};
  };
  try {
    const out = await alerts.resend('/contacts/test', 'GET', null, 're_key');
    assert.equal(out.ok, true);
    assert.ok(capturedOpts.signal instanceof AbortSignal);
  } finally {
    global.fetch = origFetch;
  }
});
