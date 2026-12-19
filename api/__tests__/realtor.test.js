// Realtor console accounts (api/_realtor.js): branding validation and sign-in tokens. Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
process.env.ALERTS_SECRET = process.env.ALERTS_SECRET || 'test-secret';
const R = require('../_realtor');

const PNG = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).toString('base64');
const JPG = 'data:image/jpeg;base64,' + Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]).toString('base64');

test('branding is cleaned: text trimmed, website normalized, colors checked, unknown fields dropped', () => {
  const b = R.cleanBrand({agent_name: '  Alex   Rivera ', website: 'samplerealty.example', color_primary: '#0F5E5C', email: 'Alex@Sample.example', logo: PNG, photo: JPG, is_admin: true});
  assert.equal(b.agent_name, 'Alex Rivera');
  assert.equal(b.website, 'https://samplerealty.example');
  assert.equal(b.color_primary, '#0f5e5c');
  assert.equal(b.email, 'alex@sample.example');
  assert.ok(!('is_admin' in b));
  assert.throws(() => R.cleanBrand({color_accent: 'red'}), /Colors/);
  assert.throws(() => R.cleanBrand({email: 'nope'}), /email/);
  assert.throws(() => R.cleanBrand({website: 'javascript:alert(1)'}), /web address/);
});

test('images must be real PNG or JPEG data, never SVG, and small', () => {
  assert.equal(R.image(PNG, 400000, 'Logo'), PNG);
  assert.throws(() => R.image('data:image/svg+xml;base64,PHN2Zz4=', 400000, 'Logo'), /PNG or JPEG/);
  assert.throws(() => R.image('data:image/png;base64,' + Buffer.from('<svg onload=x>').toString('base64'), 400000, 'Logo'), /doesn't look like/);
  assert.throws(() => R.image(PNG + 'A'.repeat(500000), 400000, 'Logo'), /too large/);
});

test('sign-in tokens are signed and expire', () => {
  const t = R.makeToken({kind: 'login', e: 'a@b.example', n: 'x', exp: Date.now() + 60e3});
  assert.equal(R.readToken(t).e, 'a@b.example');
  assert.equal(R.readToken(t.slice(0, -2) + 'xx'), null);
  assert.equal(R.readToken(R.makeToken({kind: 'login', exp: Date.now() - 1})), null);
});

test('sign-up is open unless REALTOR_SIGNUP=invite', () => {
  delete process.env.REALTOR_SIGNUP; assert.equal(R.signupMode(), 'open');
  process.env.REALTOR_SIGNUP = 'invite'; assert.equal(R.signupMode(), 'invite');
  delete process.env.REALTOR_SIGNUP;
});

test('emailed reports go out from hello@baycounty.me under the agent’s name, replies to the agent, PDF attached', () => {
  const pdf = Buffer.from('%PDF-1.3\n%test').toString('base64');
  const agent = {email: 'login@sample.example'};
  const m = R.reportEmail({to: 'Client@Buyer.example, second@buyer.example', pdf, address: '825 Ohio Ave', message: 'Hi Sam,\nhere it is', cc_me: true, filename: 'property-report-825-ohio-ave.pdf'},
    agent, {agent_name: 'Alex "Ace" Rivera', brokerage: 'Sample Realty', email: 'alex@sample.example'});
  assert.equal(m.from, '"Alex Ace Rivera via BayCounty.me" <hello@baycounty.me>');
  assert.equal(m.reply_to, 'alex@sample.example');
  assert.deepEqual(m.to, ['client@buyer.example', 'second@buyer.example']);
  assert.deepEqual(m.cc, ['alex@sample.example']);
  assert.equal(m.subject, 'Property report: 825 Ohio Ave');
  assert.equal(m.attachments[0].filename, 'property-report-825-ohio-ave.pdf');
  assert.match(m.text, /Hi Sam,\nhere it is/);
  assert.match(m.html, /Sample Realty/);
  // no branding: plain BayCounty.me name, replies to the sign-in address
  const plain = R.reportEmail({to: 'a@b.example', pdf, address: '1 Main St', filename: '../../x.pdf'}, agent, null);
  assert.equal(plain.from, '"BayCounty.me" <hello@baycounty.me>');
  assert.equal(plain.reply_to, 'login@sample.example');
  assert.equal(plain.attachments[0].filename, 'property-report.pdf');
  assert.equal(plain.cc, undefined);
});

test('emailed reports are checked: real addresses, at most 5, a real PDF under 3 MB', () => {
  const pdf = Buffer.from('%PDF-1.3\n').toString('base64'), a = {email: 'x@y.example'};
  assert.throws(() => R.reportEmail({to: '', pdf, address: 'x'}, a), /at least one/);
  assert.throws(() => R.reportEmail({to: 'nope', pdf, address: 'x'}, a), /isn’t a valid/);
  assert.throws(() => R.reportEmail({to: 'a@b.co,c@b.co,d@b.co,e@b.co,f@b.co,g@b.co', pdf, address: 'x'}, a), /5 people/);
  assert.throws(() => R.reportEmail({to: 'a@b.co', pdf: Buffer.from('<html>').toString('base64'), address: 'x'}, a), /didn’t come through/);
  assert.throws(() => R.reportEmail({to: 'a@b.co', pdf: Buffer.from('%PDF-' + 'x'.repeat(3.2e6)).toString('base64'), address: 'x'}, a), /too big/);
});

test('one sign-in: the console uses the account sign-in, and its link can come back to /realtor only', () => {
  const A = require('../_account');
  assert.equal(A.nextOf('/realtor'), '/realtor');
  assert.equal(A.nextOf('https://evil.example/'), '/account');
  assert.equal(A.nextOf(undefined), '/account');
  const [main, flag] = A.sessionCookies('tok');
  assert.match(main, /^bcm_user=tok; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000$/);
  assert.match(flag, /^bcm_in=1;/);
  assert.match(A.sessionCookies('')[0], /Max-Age=0$/);
});

test('a signed-in account that is not an agent is told why and offered the console', () => {
  assert.equal(R.joinState(null, null), null);
  assert.deepEqual(R.joinState({email: 'res@sample.example'}, null), {email: 'res@sample.example', agent_status: null, signup: 'open'});
  assert.equal(R.joinState({email: 'res@sample.example'}, {status: 'pending'}).agent_status, 'pending');
});

function mockRes() {
  return {
    code: 200,
    headers: {},
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    status(c) { this.code = c; return this; },
    json(b) { this.body = b; return this; },
    send(b) { this.body = b; return this; },
    end() { return this; },
  };
}

test('realtor join and delete_account record terms_accepted_at and erase realtor.logins + realtor.agents atomically', async () => {
  const dbPath = require.resolve('../_db'), accPath = require.resolve('../_account'), realPath = require.resolve('../_realtor');
  const realDb = require.cache[dbPath], realAcc = require.cache[accPath], realRealtor = require.cache[realPath];
  const queries = [];
  let agentRow = null;
  let missingFn = false;
  require.cache[dbPath] = {id: dbPath, filename: dbPath, loaded: true, exports: {
    hasDb: () => true,
    q: async (sql, params) => {
      queries.push([sql, params]);
      if (/update account\.sessions/.test(sql)) return [{id: 'u1', email: 'agent@sample.example', status: 'active', client: 'web', token_hash: 'th1'}];
      if (/select \* from realtor\.agents where email = \$1/.test(sql)) return agentRow ? [agentRow] : [];
      if (/insert into realtor\.agents/.test(sql)) {
        agentRow = {id: 'a1', email: params[0], status: params[1] || 'active', place_id: 'fl-bay', reports_run: 0, created_at: '2026-12-16'};
        return [agentRow];
      }
      if (/select realtor\.erase_agent/.test(sql) && missingFn) throw Object.assign(new Error('fn missing'), {code: '42883'});
      return [];
    },
  }};
  delete require.cache[accPath];
  delete require.cache[realPath];
  try {
    const R2 = require('../_realtor');
    const hdrs = {origin: 'https://baycounty.me', 'x-bcm-agent': '1', cookie: 'bcm_user=' + 'b'.repeat(32)};

    const resJoin = mockRes();
    await R2({method: 'POST', query: {action: 'join'}, headers: hdrs, body: {}}, resJoin);
    assert.equal(resJoin.code, 200);
    assert.equal(resJoin.body.agent.email, 'agent@sample.example');
    assert.ok(queries.some(([s]) => /insert into realtor\.agents \(email, status, terms_accepted_at\)/.test(s)));
    assert.ok(queries.some(([s]) => /update realtor\.agents set last_login_at = now\(\), login_count = login_count \+ 1, terms_accepted_at = coalesce\(terms_accepted_at, now\(\)\)/.test(s)));

    queries.length = 0;
    const resDel = mockRes();
    await R2({method: 'POST', query: {action: 'delete_account'}, headers: hdrs, body: {}}, resDel);
    assert.equal(resDel.code, 200);
    assert.deepEqual(resDel.body, {ok: true, deleted: true});
    assert.ok(queries.some(([s, p]) => /select realtor\.erase_agent\(\$1, \$2\)/.test(s) && p[0] === 'a1' && p[1] === 'agent@sample.example'));

    queries.length = 0; missingFn = true;
    const resDelFallback = mockRes();
    await R2({method: 'POST', query: {action: 'delete_account'}, headers: hdrs, body: {}}, resDelFallback);
    assert.equal(resDelFallback.code, 200);
    assert.ok(queries.some(([s]) => /delete from realtor\.logins where lower\(email\) = lower\(\$1\)/.test(s)));
    assert.ok(queries.some(([s]) => /delete from realtor\.agents where id = \$1/.test(s)));
  } finally {
    if (realDb) require.cache[dbPath] = realDb; else delete require.cache[dbPath];
    if (realAcc) require.cache[accPath] = realAcc; else delete require.cache[accPath];
    if (realRealtor) require.cache[realPath] = realRealtor; else delete require.cache[realPath];
  }
});

