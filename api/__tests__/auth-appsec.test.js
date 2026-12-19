// Security regression tests for LaunchGate PR-2A: DB-backed admin sessions, RBAC decoupling,
// atomic nonces/attempts, workspace-scoped ID checks, strict CORS/CSRF, rate limits + Retry-After,
// API key deprecation, SSRF host allowlists, timing-safe cron auth, and webhook idempotency.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function mockRes() {
  return {
    code: 200,
    headers: {},
    headersSent: false,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    status(c) { this.code = c; return this; },
    json(b) { this.body = b; this.headersSent = true; return this; },
    send(b) { this.body = b; this.headersSent = true; return this; },
    end() { this.headersSent = true; return this; },
  };
}

function withEnv(overrides, fn) {
  const saved = {};
  for (const k of Object.keys(overrides)) {
    saved[k] = process.env[k];
    if (overrides[k] === undefined || overrides[k] === null) delete process.env[k];
    else process.env[k] = overrides[k];
  }
  const restore = () => {
    for (const k of Object.keys(overrides)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') return out.finally(restore);
    restore();
    return out;
  } catch (e) {
    restore();
    throw e;
  }
}

function withMockedModules(mocks, fn) {
  const saved = {};
  for (const [modPath, exp] of Object.entries(mocks)) {
    const resolved = require.resolve(modPath);
    saved[resolved] = require.cache[resolved];
    require.cache[resolved] = {id: resolved, filename: resolved, loaded: true, exports: exp};
  }
  const restore = () => {
    for (const [resolved, orig] of Object.entries(saved)) {
      if (orig) require.cache[resolved] = orig;
      else delete require.cache[resolved];
    }
  };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') return out.finally(restore);
    restore();
    return out;
  } catch (e) {
    restore();
    throw e;
  }
}

function reload(modPath) {
  delete require.cache[require.resolve(modPath)];
  return require(modPath);
}

test('admin sessions are DB-backed bcma_ tokens, nonces are atomic, logout requires POST+CSRF and revokes token_hash', async () => {
  const sessions = new Map();
  const nonces = new Set();
  const fakeDb = {
    hasDb: () => true,
    q: async (sql, params = []) => {
      if (/insert into apiadmin\.login_nonces/.test(sql)) {
        if (nonces.has(params[0])) return [];
        nonces.add(params[0]);
        return [{nonce: params[0]}];
      }
      if (/insert into apiadmin\.sessions/.test(sql)) {
        sessions.set(params[0], {email: params[1], expires_at: params[3], revoked_at: null});
        return [];
      }
      if (/update apiadmin\.sessions set last_seen_at/.test(sql)) {
        const s = sessions.get(params[0]);
        if (!s || s.revoked_at || new Date(s.expires_at).getTime() <= Date.now()) return [];
        return [{email: s.email, expires_at: s.expires_at}];
      }
      if (/update apiadmin\.sessions set revoked_at/.test(sql)) {
        const s = sessions.get(params[0]);
        if (s && !s.revoked_at) s.revoked_at = new Date().toISOString();
        return [];
      }
      if (/select allowed, remaining, retry_after_s from apiadmin\.rate_limit/.test(sql)) {
        return [{allowed: true, remaining: 4, retry_after_s: 0}];
      }
      if (/from apiadmin\.requests/.test(sql)) return [];
      return [];
    },
  };

  await withEnv({
    ALERTS_SECRET: 'test-alerts-secret-for-ci-only-32ch',
    ADMIN_SESSION_SECRET: 'test-admin-secret-for-ci-only-32ch!',
    ADMIN_EMAILS: 'admin@baycounty.test',
  }, async () => {
    await withMockedModules({'../_db': fakeDb}, async () => {
      reload('../_gate');
      const sess = reload('../_session');
      const admin = reload('../admin');

      // Malformed JSON on login returns 400.
      const badJson = mockRes();
      await admin({method: 'POST', query: {action: 'login'}, headers: {'x-real-ip': '198.51.100.1'}, body: '{bad'}, badJson);
      assert.equal(badJson.code, 400);

      // Verify consumes nonce atomically and issues bcma_ DB session.
      const loginTok = sess.makeToken({kind: 'login', e: 'admin@baycounty.test', n: 'nonce-abc-123', exp: Date.now() + 60e3});
      const r1 = mockRes();
      await admin({method: 'POST', query: {action: 'verify'}, headers: {'user-agent': 'test'}, body: `t=${encodeURIComponent(loginTok)}`}, r1);
      assert.equal(r1.code, 303);
      const setCookie = String(r1.headers['set-cookie']);
      assert.match(setCookie, /^bcm_admin=bcma_/);
      assert.equal(sessions.size, 1);
      const cookie = setCookie.split(';')[0];
      const rawTok = cookie.slice('bcm_admin='.length);
      assert.ok(!sessions.has(rawTok), 'raw token must never be stored; only SHA-256 hash');
      assert.ok(sessions.has(crypto.createHash('sha256').update(rawTok).digest('hex')));

      // Reused nonce is rejected with 401.
      const rReplay = mockRes();
      await admin({method: 'POST', query: {action: 'verify'}, headers: {}, body: `t=${encodeURIComponent(loginTok)}`}, rReplay);
      assert.equal(rReplay.code, 401);

      // Forged legacy stateless cookie is rejected with 401.
      const forged = sess.makeToken({kind: 'session', e: 'admin@baycounty.test', exp: Date.now() + 3600e3});
      const rForged = mockRes();
      await admin({method: 'GET', query: {action: 'me'}, headers: {cookie: `bcm_admin=${forged}`}}, rForged);
      assert.equal(rForged.code, 401);

      // Valid DB session works.
      const rMe = mockRes();
      await admin({method: 'GET', query: {action: 'me'}, headers: {cookie}}, rMe);
      assert.equal(rMe.code, 200);
      assert.equal(rMe.body.email, 'admin@baycounty.test');

      // Invalid UUID / IDs rejected with 400.
      const rBadUpdate = mockRes();
      await admin({method: 'POST', query: {action: 'update'}, headers: {cookie, 'x-bcm-admin': '1'}, body: {id: 'not-a-uuid', name: 'X'}}, rBadUpdate);
      assert.equal(rBadUpdate.code, 400);
      const rBadUnblock = mockRes();
      await admin({method: 'POST', query: {action: 'unblock'}, headers: {cookie, 'x-bcm-admin': '1'}, body: {id: -1}}, rBadUnblock);
      assert.equal(rBadUnblock.code, 400);

      // Logout requires POST and X-BCM-Admin: 1.
      const rLogoutGet = mockRes();
      await admin({method: 'GET', query: {action: 'logout'}, headers: {cookie}}, rLogoutGet);
      assert.equal(rLogoutGet.code, 405);
      const rLogoutNoHdr = mockRes();
      await admin({method: 'POST', query: {action: 'logout'}, headers: {cookie}}, rLogoutNoHdr);
      assert.equal(rLogoutNoHdr.code, 403);

      // Valid logout revokes token_hash and blocks subsequent use.
      const rLogout = mockRes();
      await admin({method: 'POST', query: {action: 'logout'}, headers: {cookie, 'x-bcm-admin': '1'}}, rLogout);
      assert.equal(rLogout.code, 200);
      const rAfter = mockRes();
      await admin({method: 'GET', query: {action: 'me'}, headers: {cookie}}, rAfter);
      assert.equal(rAfter.code, 401);

      // Empty ADMIN_EMAILS fails closed.
      await withEnv({ADMIN_EMAILS: ''}, async () => {
        const rNoAdmins = mockRes();
        await admin({method: 'GET', query: {action: 'me'}, headers: {cookie}}, rNoAdmins);
        assert.equal(rNoAdmins.code, 500);
      });
    });
  });
  reload('../_gate');
  reload('../_session');
  reload('../admin');
});

test('strict origin allowlist rejects *.vercel.app wildcard and prod localhost, allows exact origins', () => {
  const alerts = require('../_alerts');
  withEnv({VERCEL_ENV: 'production', VERCEL_URL: 'baycounty-me-abc123.vercel.app'}, () => {
    assert.equal(alerts.isAllowedOrigin('https://baycounty.me'), true);
    assert.equal(alerts.isAllowedOrigin('https://www.baycounty.me'), true);
    assert.equal(alerts.isAllowedOrigin('https://baycounty-me-abc123.vercel.app'), true);
    assert.equal(alerts.isAllowedOrigin('https://baycounty-evil.vercel.app'), false);
    assert.equal(alerts.isAllowedOrigin('http://localhost:3000', {allowLocal: true}), false);
    assert.equal(alerts.sameOrigin({headers: {origin: 'https://baycounty-evil.vercel.app'}}), false);
    assert.equal(alerts.sameOrigin({headers: {origin: 'https://baycounty.me'}}), true);
  });
  withEnv({VERCEL_ENV: 'preview', VERCEL_URL: 'preview-123.vercel.app'}, () => {
    assert.equal(alerts.isAllowedOrigin('https://preview-123.vercel.app'), true);
    assert.equal(alerts.isAllowedOrigin('https://baycounty-evil.vercel.app'), false);
    assert.equal(alerts.isAllowedOrigin('http://localhost:3000', {allowLocal: true}), true);
  });
});

test('chat returns 403 for untrusted vercel.app origin and Retry-After on 429', async () => {
  await withEnv({
    VERCEL_ENV: 'production',
    VERCEL_URL: 'real-deploy.vercel.app',
    ANTHROPIC_API_KEY: 'sk-ant-test',
    ALERTS_SECRET: 'test-alerts-secret-for-ci-only-32ch',
  }, async () => {
    const fakeDb = {
      hasDb: () => true,
      q: async sql => {
        if (/apiadmin\.chat_check/.test(sql)) return [{r: {ok: false, reason: 'hour', retry_after: 120}}];
        return [];
      },
    };
    const fakeGate = {
      gate: async () => ({ok: true, status: 200, log: async () => {}}),
      ipHash: () => 'iphash123',
    };
    await withMockedModules({'../_db': fakeDb, '../_gate': fakeGate}, async () => {
      const chat = reload('../chat');
      const rEvil = mockRes();
      await chat({method: 'POST', headers: {origin: 'https://baycounty-evil.vercel.app'}, body: {messages: [{role: 'user', content: 'hi'}]}}, rEvil);
      assert.equal(rEvil.code, 403);
      assert.equal(rEvil.headers['access-control-allow-origin'], undefined);

      const r429 = mockRes();
      await chat({method: 'POST', headers: {origin: 'https://baycounty.me'}, body: {messages: [{role: 'user', content: 'hi'}]}}, r429);
      assert.equal(r429.code, 429);
      assert.equal(r429.headers['retry-after'], '120');
    });
  });
  reload('../chat');
});

test('/api/push unregister requires authenticated session and deletes only owned device', async () => {
  const deletes = [];
  const fakeDb = {
    hasDb: () => true,
    q: async (sql, params) => {
      if (/update account\.sessions/.test(sql)) {
        return params[0] === crypto.createHash('sha256').update('t'.repeat(32)).digest('hex')
          ? [{id: 'user-99', email: 'res@example.com', status: 'active', client: 'ios', token_hash: params[0]}]
          : [];
      }
      if (/delete from push\.devices/.test(sql)) { deletes.push([sql, params]); return []; }
      return [];
    },
  };
  await withMockedModules({'../_db': fakeDb}, async () => {
    const push = reload('../push');
    reload('../_account');
    const devTok = 'a'.repeat(64);
    const rUnauth = mockRes();
    await push({method: 'POST', headers: {'x-real-ip': '203.0.113.5'}, body: {action: 'unregister', platform: 'ios', token: devTok}}, rUnauth);
    assert.equal(rUnauth.code, 401);
    assert.equal(deletes.length, 0);

    const rBadTok = mockRes();
    await push({method: 'POST', headers: {'x-real-ip': '203.0.113.5', authorization: 'Bearer ' + 'z'.repeat(32)}, body: {action: 'unregister', platform: 'ios', token: devTok}}, rBadTok);
    assert.equal(rBadTok.code, 401);
    assert.equal(deletes.length, 0);

    const rOk = mockRes();
    await push({method: 'POST', headers: {'x-real-ip': '203.0.113.5', authorization: 'Bearer ' + 't'.repeat(32)}, body: {action: 'unregister', platform: 'ios', token: devTok}}, rOk);
    assert.equal(rOk.code, 200);
    assert.equal(deletes.length, 1);
    assert.match(deletes[0][0], /and user_id = \$2/);
    assert.deepEqual(deletes[0][1], [devTok, 'user-99']);
  });
  reload('../_account');
  reload('../push');
});

test('account enforces JSON Content-Type, 90d mobile/30d web sessions, token_epoch, and POST+CSRF logout', async () => {
  await withEnv({ALERTS_SECRET: 'test-alerts-secret-for-ci-only-32ch'}, async () => {
    const fakeDb = {
      hasDb: () => true,
      q: async (sql, params) => {
        if (/update account\.sessions/.test(sql)) {
          return [{id: 'u1', email: 'a@example.com', status: 'active', client: 'web', token_hash: params[0], token_epoch: 2}];
        }
        if (/select \* from account\.users where id/.test(sql)) {
          return [{id: 'u1', email: 'a@example.com', token_epoch: 2}];
        }
        return [];
      },
    };
    await withMockedModules({'../_db': fakeDb}, async () => {
      const A = reload('../_account');
      assert.deepEqual(A.SESSION_DAYS, {web: 30, ios: 90, android: 90});

      // Raw string POST without application/json fails with 415.
      const r415 = mockRes();
      await A({method: 'POST', query: {action: 'start'}, headers: {origin: 'https://baycounty.me'}, body: '{"email":"a@example.com"}'}, r415);
      assert.equal(r415.code, 415);

      // Logout requires POST + CSRF header for cookie sessions.
      const rGet = mockRes();
      await A({method: 'GET', query: {action: 'logout'}, headers: {cookie: 'bcm_user=' + 'b'.repeat(32)}}, rGet);
      assert.equal(rGet.code, 405);
      const rNoCsrf = mockRes();
      await A({method: 'POST', query: {action: 'logout'}, headers: {origin: 'https://baycounty.me', cookie: 'bcm_user=' + 'b'.repeat(32)}, body: {}}, rNoCsrf);
      assert.equal(rNoCsrf.code, 403);

      // Old token_epoch manageUrl link is rejected.
      const staleUrl = new URL(A.manageUrl('u1', 1));
      const rStale = mockRes();
      await A({method: 'GET', query: {action: 'emails', t: staleUrl.searchParams.get('t')}, headers: {}}, rStale);
      assert.equal(rStale.code, 200);
      assert.match(rStale.body, /isn’t valid any more/);

      const freshUrl = new URL(A.manageUrl('u1', 2));
      const rFresh = mockRes();
      await A({method: 'GET', query: {action: 'emails', t: freshUrl.searchParams.get('t')}, headers: {}}, rFresh);
      assert.equal(rFresh.code, 200);
      assert.match(rFresh.body, /a@example\.com/);
    });
  });
  reload('../_account');
});

test('realtor rejects legacy bcm_agent cookie, enforces sameOrigin on verify and JSON Content-Type, and POST+CSRF logout', async () => {
  await withEnv({ALERTS_SECRET: 'test-alerts-secret-for-ci-only-32ch'}, async () => {
    const fakeDb = {
      hasDb: () => true,
      q: async sql => {
        if (/update account\.sessions/.test(sql)) return [];
        return [];
      },
    };
    await withMockedModules({'../_db': fakeDb}, async () => {
      reload('../_account');
      const R = reload('../_realtor');
      const legacyCookie = 'bcm_agent=' + R.makeToken({kind: 'agent', id: 'a1', exp: Date.now() + 3600e3});
      const rLegacy = mockRes();
      await R({method: 'GET', query: {action: 'me'}, headers: {cookie: legacyCookie}}, rLegacy);
      assert.equal(rLegacy.code, 401);

      const rVerifyOrigin = mockRes();
      await R({method: 'POST', query: {action: 'verify'}, headers: {origin: 'https://baycounty-evil.vercel.app'}, body: 't=x'}, rVerifyOrigin);
      assert.equal(rVerifyOrigin.code, 403);

      const r415 = mockRes();
      await R({method: 'POST', query: {action: 'login'}, headers: {origin: 'https://baycounty.me'}, body: '{"email":"a@example.com"}'}, r415);
      assert.equal(r415.code, 415);

      const rLogoutGet = mockRes();
      await R({method: 'GET', query: {action: 'logout'}, headers: {}}, rLogoutGet);
      assert.equal(rLogoutGet.code, 405);
    });
  });
  reload('../_account');
  reload('../_realtor');
});

test('gov and finance secrets fail closed, supabaseUser requires email_confirmed_at, and records checks workspace before 409', async () => {
  await withEnv({FINANCE_HASH_SECRET: undefined, GOV_HASH_SECRET: undefined, ALERTS_SECRET: undefined}, async () => {
    const G = require('../_gov');
    const F = require('../_finance/auth');
    const fakeQ = async () => [{id: 1, code_hash: '0'.repeat(64), attempts: 1}];
    await assert.rejects(() => G.finishLogin(fakeQ, {headers: {'x-real-ip': '198.51.100.2'}}, mockRes(), {email: 'a@b.gov', code: '123456'}), /required/);
    await assert.rejects(() => F.finishLogin(fakeQ, {headers: {'x-real-ip': '198.51.100.2'}}, mockRes(), {email: 'a@b.gov', code: '123456'}), /required/);
  });

  // supabaseUser rejects unconfirmed email.
  const realFetch = global.fetch;
  await withEnv({SUPABASE_URL: 'https://supa.test', SUPABASE_ANON_KEY: 'anon-key'}, async () => {
    const F = require('../_finance/auth');
    global.fetch = async () => ({ok: true, json: async () => ({id: 'uuid-1', email: 'u@city.gov', email_confirmed_at: null})});
    assert.equal(await F.supabaseUser('tok-unconfirmed'), null);
    global.fetch = async () => ({ok: true, json: async () => ({id: 'uuid-1', email: 'u@city.gov', email_confirmed_at: '2026-01-01T00:00:00Z'})});
    assert.deepEqual(await F.supabaseUser('tok-confirmed'), {email: 'u@city.gov', userId: 'uuid-1', via: 'supabase'});
  });
  global.fetch = realFetch;

  // _records.confirm checks workspace ownership before gov.verifications so cross-workspace probes return 404.
  const R = require('../_records');
  const seenSql = [];
  const fakeQ = async sql => {
    seenSql.push(sql);
    if (/from finance\.uploads where id = \$1 and workspace_id = \$2/.test(sql)) return [];
    if (/from gov\.verifications/.test(sql)) return [{file_id: 'f99'}];
    return [];
  };
  await assert.rejects(
    () => R.confirm({q: fakeQ, storage: {}, ingest: async () => ({}), log: async () => {}}, {id: 'lh', name: 'Lynn Haven'}, {id: 'f99'}, {email: 'u@lh.gov'}),
    e => e.status === 404,
  );
  assert.match(seenSql[0], /from finance\.uploads where id = \$1 and workspace_id = \$2/);
});

test('gate emits Deprecation/Warning on ?api_key= and gates acceptance on ALLOW_QUERY_API_KEY', () => {
  const gate = require('../_gate');
  withEnv({ALLOW_QUERY_API_KEY: '1'}, () => {
    const res = mockRes();
    assert.equal(gate.keyFrom({headers: {}, query: {api_key: 'bcm_test123'}}, res), 'bcm_test123');
    assert.equal(res.headers.deprecation, 'true');
    assert.equal(res.headers.warning, '299 - "Query parameter api_key is deprecated; use X-API-Key header"');
  });
  withEnv({ALLOW_QUERY_API_KEY: '0'}, () => {
    const res = mockRes();
    assert.equal(gate.keyFrom({headers: {}, query: {api_key: 'bcm_test123'}}, res), null);
    assert.equal(res.headers.deprecation, 'true');
    assert.equal(gate.keyFrom({headers: {'x-api-key': 'bcm_hdr'}, query: {api_key: 'bcm_q'}}, mockRes()), 'bcm_hdr');
  });
});

test('entities allowlists kind and emergency IPAWS allowlists https://apps.fema.gov', async () => {
  const E = require('../_entities');
  await assert.rejects(() => E.searchEntities({}, {datasets: [{id: 'entity-profiles'}]}, {q: 'bay', kind: 'evil.eq.1'}), e => e.status === 400);

  const EM = require('../_emergency');
  assert.equal(EM.isAllowedIpawsUrl('https://apps.fema.gov/IPAWSOPEN_EAS_SERVICE/rest/alert/1'), true);
  assert.equal(EM.isAllowedIpawsUrl('http://apps.fema.gov/IPAWSOPEN_EAS_SERVICE/rest/alert/1'), false);
  assert.equal(EM.isAllowedIpawsUrl('https://apps.fema.gov.evil.example/alert/1'), false);
  assert.equal(EM.isAllowedIpawsUrl('https://169.254.169.254/latest/meta-data/'), false);
  assert.equal(EM.isAllowedIpawsUrl('not a url'), false);
});

test('CRON_SECRET timing-safe auth protects all cron endpoints and agenda-inbound deduplicates Svix IDs', async () => {
  const gate = require('../_gate');
  withEnv({CRON_SECRET: 'cron-secret-32-chars-minimum-ok!!'}, () => {
    assert.equal(gate.isCronAuthorized({headers: {authorization: 'Bearer cron-secret-32-chars-minimum-ok!!'}}), true);
    assert.equal(gate.isCronAuthorized({headers: {authorization: 'Bearer wrong'}}), false);
    assert.equal(gate.isCronAuthorized({headers: {}}), false);
  });
  withEnv({CRON_SECRET: undefined}, () => {
    assert.equal(gate.isCronAuthorized({headers: {authorization: 'Bearer undefined'}}), false);
  });

  // All 4 strict cron endpoints reject missing/wrong CRON_SECRET with 401.
  for (const mod of ['../alerts-run', '../refresh-kick', '../weekly', '../digest']) {
    const r = mockRes();
    await withEnv({CRON_SECRET: 'cron-secret-val'}, () => require(mod)({headers: {authorization: 'Bearer nope'}, query: {}}, r));
    assert.equal(r.code, 401, `${mod} should return 401`);
  }

  // agenda-inbound deduplicates Svix event IDs in apiadmin.webhook_events before dispatching.
  const seenEvents = new Set();
  let dispatches = 0;
  const fakeDb = {
    hasDb: () => true,
    q: async (sql, params) => {
      if (/insert into apiadmin\.webhook_events/.test(sql)) {
        const key = `${params[0]}:${params[1]}`;
        if (seenEvents.has(key)) return [];
        seenEvents.add(key);
        return [{event_id: params[1]}];
      }
      return [];
    },
  };
  const fakeAgendas = {runNow: async () => { dispatches++; }};
  const secret = 'whsec_' + Buffer.from('0123456789abcdef0123456789abcdef').toString('base64');
  const body = JSON.stringify({type: 'email.received', data: {email_id: 'em_1', to: ['ingest@baycounty.me']}});
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = 'v1,' + crypto.createHmac('sha256', Buffer.from(secret.slice(6), 'base64')).update(`msg_dup.${ts}.${body}`).digest('base64');
  const req = () => ({method: 'POST', headers: {'svix-id': 'msg_dup', 'svix-timestamp': ts, 'svix-signature': sig}, body, async *[Symbol.asyncIterator]() { yield Buffer.from(body); }});
  await withEnv({RESEND_WEBHOOK_SECRET: secret}, async () => {
    await withMockedModules({'../_db': fakeDb, '../_agendas': fakeAgendas}, async () => {
      const handler = reload('../agenda-inbound');
      const r1 = mockRes();
      await handler(req(), r1);
      assert.equal(r1.code, 200);
      assert.equal(r1.body.started, 'em_1');
      const r2 = mockRes();
      await handler(req(), r2);
      assert.equal(r2.code, 200);
      assert.equal(r2.body.duplicate, true);
      assert.equal(dispatches, 1);
    });
  });
  reload('../agenda-inbound');
});

test('manage.js rejects missing/mismatched CSRF tokens and rate limits send_link with Retry-After', async () => {
  await withEnv({ALERTS_SECRET: 'test-alerts-secret-for-ci-only-32ch', RESEND_FULL_KEY: 're_test'}, async () => {
    const fakeDb = {hasDb: () => false, q: async () => []};
    await withMockedModules({'../_db': fakeDb}, async () => {
      reload('../_gate');
      const manage = reload('../manage');
      const {prefsToken} = require('../_alerts');
      const tok = prefsToken('sub@example.com');

      const rNoCsrf = mockRes();
      await manage({method: 'POST', query: {}, headers: {origin: 'https://baycounty.me'}, body: `t=${encodeURIComponent(tok)}&action=unsubscribe`}, rNoCsrf);
      assert.equal(rNoCsrf.code, 403);

      const csrf1 = manage.makeCsrfToken();
      const csrf2 = manage.makeCsrfToken();
      const rMismatch = mockRes();
      await manage({method: 'POST', query: {}, headers: {origin: 'https://baycounty.me', cookie: `bcm_csrf=${csrf1}`}, body: `csrf=${encodeURIComponent(csrf2)}&t=${encodeURIComponent(tok)}&action=unsubscribe`}, rMismatch);
      assert.equal(rMismatch.code, 403);

      // Rate-limit send_link (10/hour per IP).
      const ip = '198.51.100.77';
      let last;
      for (let i = 0; i < 11; i++) {
        last = mockRes();
        await manage({
          method: 'POST',
          query: {},
          headers: {origin: 'https://baycounty.me', cookie: `bcm_csrf=${csrf1}`, 'x-real-ip': ip},
          body: `csrf=${encodeURIComponent(csrf1)}&action=send_link&email=bad`,
        }, last);
      }
      assert.equal(last.code, 429);
      assert.ok(Number(last.headers['retry-after']) >= 1);
    });
  });
  reload('../_gate');
  reload('../manage');
});

test('ingest-email fails closed without RESEND_WEBHOOK_SECRET and validates outermost trusted authserv-id', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../supabase/functions/ingest-email/index.ts'), 'utf8');
  assert.match(src, /if \(!WEBHOOK_SECRET\.trim\(\)\) return json\(\{ error: "webhook secret not configured" \}, 500\);/);
  assert.match(src, /function firstHeaderOf/);
  assert.match(src, /function isTrustedAuthserv/);
  assert.doesNotMatch(src, /v\.join\("; "\)/);

  const mig = fs.readFileSync(path.join(__dirname, '../../db/migrations/0115_auth_sessions_ratelimit_webhooks.sql'), 'utf8');
  assert.match(mig, /on conflict \(email_id\) do nothing/i);
  assert.match(mig, /create or replace function apiadmin\.rate_limit/);
});
