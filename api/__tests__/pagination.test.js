// Tests for PR-1B: SQL/PostgREST pagination, query bounds, LRU cache, fail-closed preview isolation,
// location log redaction, single-section/gov overlaps short-circuiting, and COUNT(*) OVER() flag queries.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const DATA_PATH = require.resolve('../_data');
const V1_PATH = require.resolve('../v1');
const GATE_PATH = require.resolve('../_gate');
const CORR_PATH = require.resolve('../_correspondence');
const RR_PATH = require.resolve('../_records_requests');
const DB_PATH = require.resolve('../_db');

function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) {
    saved[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  const restore = () => {
    for (const k of Object.keys(vars)) {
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

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: undefined,
    locals: {},
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    removeHeader(k) { delete this.headers[k.toLowerCase()]; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    send(b) { this.body = b; return this; },
    end() { return this; },
  };
}

// ---------- 1. api/v1.js: limit clamping & location query redaction ----------

test('v1 clampLimit clamps negative, zero, NaN, and excessive values cleanly', () => {
  const {clampLimit} = require('../v1');
  assert.equal(clampLimit('-5', 20, 100), 1);
  assert.equal(clampLimit('-1', 20, 100), 1);
  assert.equal(clampLimit('0', 20, 100), 1);
  assert.equal(clampLimit('15', 20, 100), 15);
  assert.equal(clampLimit('500', 20, 100), 100);
  assert.equal(clampLimit('not-a-number', 20, 100), 20);
  assert.equal(clampLimit(undefined, 20, 100), 20);
  assert.equal(clampLimit('-99', 500, 1000), 1);
  assert.equal(clampLimit('2500', 500, 1000), 1000);
});

test('v1 redactLogQuery strips location parameters on schools and evacuation-zone (plus address-report, nearby, utilities)', () => {
  const {redactLogQuery} = require('../v1');
  const sensitive = {address: '825 Ohio Ave', lat: '30.24', lon: '-85.64', lng: '-85.64', parcel: '12345', zip: '32444', label: 'Home', radius_mi: '1', path: 'schools'};
  for (const route of ['schools', 'evacuation-zone', 'address-report', 'nearby', 'utilities']) {
    const out = redactLogQuery(route, sensitive);
    assert.deepEqual(out, {radius_mi: '1', path: 'schools'}, `route ${route} should keep only non-location params`);
    for (const k of ['address', 'lat', 'lon', 'lng', 'parcel', 'zip', 'label']) {
      assert.ok(!(k in out), `${route} must strip ${k}`);
    }
  }
  const untouched = redactLogQuery('datasets', {address: 'kept-on-dataset-filter', limit: '10'});
  assert.deepEqual(untouched, {address: 'kept-on-dataset-filter', limit: '10'});
});

test('v1 handler redacts schools & evacuation-zone request logs and clamps /search limit', async () => {
  const logged = [];
  const savedFetch = global.fetch;
  const savedGate = require.cache[GATE_PATH];
  const savedV1 = require.cache[V1_PATH];
  const savedData = require.cache[DATA_PATH];

  const catalog = {
    updated: '2026-12-16',
    license: 'Public records',
    datasets: [
      {id: 'schools', json: '/downloads/schools.json', columns: [{name: 'school_id', type: 'string'}, {name: 'name', type: 'string'}]},
      {id: 'school-zones', json: '/downloads/school-zones.json', columns: [{name: 'zone', type: 'string'}]},
      {id: 'evacuation-zones', json: '/downloads/evacuation-zones.json', columns: [{name: 'zone', type: 'string'}]},
      {id: 'emergency-notices', json: '/downloads/emergency-notices.json', columns: [{name: 'notice_id', type: 'string'}]},
      {id: 'emergency-shelters', json: '/downloads/emergency-shelters.json', columns: [{name: 'shelter_id', type: 'string'}]},
    ],
  };
  const searchItems = Array.from({length: 120}, (_, i) => ({k: 'page', t: `Budget record ${i}`, s: 'Bay County', u: `/p/${i}`}));

  try {
    global.fetch = async url => {
      const s = String(url);
      if (s.includes('gis.baycountyfl.gov')) return {ok: true, status: 200, json: async () => ({features: []})};
      const p = new URL(url).pathname;
      if (p === '/downloads/index.json') return {ok: true, status: 200, json: async () => catalog};
      if (p === '/data/search.json') return {ok: true, status: 200, json: async () => searchItems};
      if (p === '/downloads/schools.json') return {ok: true, status: 200, json: async () => []};
      if (p === '/downloads/school-zones.json') return {ok: true, status: 200, json: async () => []};
      if (p === '/downloads/evacuation-zones.json') return {ok: true, status: 200, json: async () => []};
      if (p === '/downloads/emergency-shelters.json') return {ok: true, status: 200, json: async () => []};
      if (p === '/downloads/emergency-notices.json') return {ok: true, status: 200, json: async () => []};
      return {ok: false, status: 404, json: async () => ({})};
    };

    const realGate = require('../_gate');
    require.cache[GATE_PATH] = {
      id: GATE_PATH,
      filename: GATE_PATH,
      loaded: true,
      exports: {
        ...realGate,
        gate: async () => ({ok: true, status: 200}),
        instrument: (res, ctx, info) => { logged.push(info); },
      },
    };
    delete require.cache[V1_PATH];
    delete require.cache[DATA_PATH];
    const v1 = require('../v1');

    await withEnv({API_SOURCE: 'files'}, async () => {
      // Negative, zero, and excessive limit clamping on /api/v1/search
      const rNeg = makeRes();
      await v1({method: 'GET', headers: {}, query: {path: 'search', q: 'budget', limit: '-5'}}, rNeg);
      assert.equal(rNeg.statusCode, 200);
      assert.equal(rNeg.body.data.length, 1);

      const rZero = makeRes();
      await v1({method: 'GET', headers: {}, query: {path: 'search', q: 'budget', limit: '0'}}, rZero);
      assert.equal(rZero.statusCode, 200);
      assert.equal(rZero.body.data.length, 1);

      const rMax = makeRes();
      await v1({method: 'GET', headers: {}, query: {path: 'search', q: 'budget', limit: '999'}}, rMax);
      assert.equal(rMax.statusCode, 200);
      assert.equal(rMax.body.data.length, 100);

      // /api/v1/schools strips location params from logged query
      const rSchools = makeRes();
      await v1({method: 'GET', headers: {}, query: {path: 'schools', address: '1200 Harrison Ave', lat: '30.16', lon: '-85.66', lng: '-85.66', parcel: 'P-1', zip: '32401', label: 'My house', level: 'elementary'}}, rSchools);
      assert.equal(rSchools.statusCode, 200);
      const schoolLog = logged.find(x => x.endpoint === 'schools');
      assert.ok(schoolLog);
      assert.equal(schoolLog.query, 'level=elementary');

      // /api/v1/evacuation-zone strips location params from logged query
      const rEvac = makeRes();
      await v1({method: 'GET', headers: {}, query: {path: 'evacuation-zone', address: '825 Ohio Ave', lat: '30.24', lon: '-85.64', lng: '-85.64', parcel: 'P-2', zip: '32444', label: 'Home'}}, rEvac);
      assert.equal(rEvac.statusCode, 200);
      const evacLog = logged.find(x => x.endpoint === 'evacuation-zone');
      assert.ok(evacLog);
      assert.equal(evacLog.query, '');
    });
  } finally {
    global.fetch = savedFetch;
    if (savedGate) require.cache[GATE_PATH] = savedGate;
    else delete require.cache[GATE_PATH];
    if (savedV1) require.cache[V1_PATH] = savedV1;
    else delete require.cache[V1_PATH];
    if (savedData) require.cache[DATA_PATH] = savedData;
    else delete require.cache[DATA_PATH];
  }
});

// ---------- 2. api/_data.js: LRU cache, fail-closed preview isolation, timeout, 50k cap, queryDataset ----------

test('createLruCache enforces maxEntries with LRU promotion and maxBytes ceiling', () => {
  const {createLruCache} = require('../_data');
  const c = createLruCache({maxEntries: 3, maxBytes: 100, ttlMs: 60000});
  assert.equal(c.set('a', 'x', 20), true);
  assert.equal(c.set('b', 'x', 20), true);
  assert.equal(c.set('c', 'x', 20), true);
  // Promote 'a' to most-recently-used; inserting 'd' must evict 'b' (LRU), keeping 'a'
  assert.equal(c.get('a'), 'x');
  assert.equal(c.set('d', 'x', 20), true);
  assert.equal(c.get('b'), undefined);
  assert.equal(c.get('a'), 'x');
  assert.equal(c.stats().entries, 3);

  // Byte budget eviction: total is 60 (c, d, a); adding 50 bytes must evict LRU ('c') to stay <= 100
  assert.equal(c.set('e', 'x', 50), true);
  assert.equal(c.get('c'), undefined);
  assert.ok(c.stats().bytes <= 100);

  // Oversized single entry (> maxBytes) is not cached
  assert.equal(c.set('too-big', 'x', 101), false);
  assert.equal(c.get('too-big'), undefined);
});

test('loadFile evicts beyond 24 entries and passes AbortSignal timeout to fetch()', async () => {
  const D = require('../_data');
  D.clearCache();
  const savedFetch = global.fetch;
  const seenSignals = [];
  let fetches = 0;
  try {
    global.fetch = async (url, opts = {}) => {
      fetches++;
      seenSignals.push(opts.signal);
      return {ok: true, status: 200, json: async () => ({path: new URL(url).pathname})};
    };
    for (let i = 0; i < 26; i++) {
      const v = await D.loadFile(null, `/downloads/f-${i}.json`);
      assert.equal(v.path, `/downloads/f-${i}.json`);
    }
    assert.equal(fetches, 26);
    assert.ok(seenSignals.every(s => s instanceof AbortSignal), 'every loadFile fetch receives an AbortSignal');
    assert.equal(D.cacheStats().entries, D.MAX_CACHE_ENTRIES);

    // Most recent entry is cached (no extra fetch); oldest entry (/downloads/f-0.json) was evicted
    await D.loadFile(null, '/downloads/f-25.json');
    assert.equal(fetches, 26);
    await D.loadFile(null, '/downloads/f-0.json');
    assert.equal(fetches, 27);
  } finally {
    D.clearCache();
    global.fetch = savedFetch;
  }
});

test('api/_data.js fails closed on Vercel preview/deployed without SUPABASE_URL, while preserving API_SOURCE=files', async () => {
  const D = require('../_data');
  D.clearCache();
  const savedFetch = global.fetch;
  let fetchCalled = false;
  const meta = {id: 'contracts', json: '/downloads/contracts.json', columns: [{name: 'government', type: 'string'}, {name: 'amount', type: 'number'}]};
  try {
    global.fetch = async () => {
      fetchCalled = true;
      return {ok: true, status: 200, json: async () => [{government: 'Bay County', amount: 100}]};
    };

    await withEnv({VERCEL_ENV: 'preview', VERCEL: '1', SUPABASE_URL: undefined, SUPABASE_PUBLISHABLE_KEY: undefined, SUPABASE_ANON_KEY: undefined, API_SOURCE: undefined}, async () => {
      await assert.rejects(D.queryDataset(null, meta, {}), e => e.status === 503 && /SUPABASE_URL/.test(e.message));
      await assert.rejects(D.datasetRows(null, meta), e => e.status === 503 && /SUPABASE_URL/.test(e.message));
      await assert.rejects(D.rest('ingest_runs?select=id'), e => e.status === 503 && /SUPABASE_URL/.test(e.message));
      assert.equal(fetchCalled, false, 'fail-closed preview must never fall back to production files');
    });

    await withEnv({VERCEL_ENV: 'production', VERCEL: undefined, SUPABASE_URL: undefined, SUPABASE_PUBLISHABLE_KEY: undefined, SUPABASE_ANON_KEY: undefined, API_SOURCE: undefined}, async () => {
      await assert.rejects(D.queryDataset(null, meta, {}), e => e.status === 503 && /SUPABASE_URL/.test(e.message));
      assert.equal(fetchCalled, false, 'fail-closed production must never fall back to production files');
    });

    await withEnv({VERCEL_ENV: undefined, VERCEL: undefined, SUPABASE_URL: undefined, SUPABASE_PUBLISHABLE_KEY: undefined, SUPABASE_ANON_KEY: undefined, API_SOURCE: undefined}, async () => {
      D.clearCache();
      const res = await D.queryDataset(null, meta, {government: 'Bay County'});
      assert.equal(res.source, 'file');
      assert.equal(res.rows.length, 1);
      assert.equal(fetchCalled, true);
    });

    await withEnv({VERCEL_ENV: 'preview', VERCEL: '1', SUPABASE_URL: undefined, SUPABASE_PUBLISHABLE_KEY: undefined, SUPABASE_ANON_KEY: undefined, API_SOURCE: 'files'}, async () => {
      D.clearCache();
      fetchCalled = false;
      const res = await D.queryDataset(null, meta, {government: 'Bay County'});
      assert.equal(res.source, 'file');
      assert.equal(res.rows.length, 1);
      assert.equal(fetchCalled, true);
    });
  } finally {
    D.clearCache();
    global.fetch = savedFetch;
  }
});

test('fromDb enforces 50,000-row hard safety cap via datasetRows()', async () => {
  const D = require('../_data');
  D.clearCache();
  const savedFetch = global.fetch;
  let calls = 0;
  const meta = {id: 'member-votes', json: '/downloads/member-votes.json', columns: [{name: 'id', type: 'number'}]};
  try {
    global.fetch = async () => {
      calls++;
      return {
        ok: true,
        status: 206,
        headers: new Headers({'content-range': '0-999/120000'}),
        json: async () => Array.from({length: 1000}, (_, i) => ({id: (calls - 1) * 1000 + i + 1})),
      };
    };
    await withEnv({SUPABASE_URL: 'https://staging.example.supabase.co', SUPABASE_ANON_KEY: 'anon-test-key', API_SOURCE: undefined}, async () => {
      const res = await D.datasetRows(null, meta);
      assert.equal(res.source, 'database');
      assert.equal(res.rows.length, 50000);
      assert.equal(calls, 50);
    });
  } finally {
    D.clearCache();
    global.fetch = savedFetch;
  }
});

test('queryDataset validates columns (400), translates filters/operators/sort/fields/Range to PostgREST, and handles 416', async () => {
  const D = require('../_data');
  D.clearCache();
  const savedFetch = global.fetch;
  const requests = [];
  const meta = {
    id: 'contracts',
    json: '/downloads/contracts.json',
    columns: [
      {name: 'government', type: 'string', values: ['Bay County', 'Lynn Haven']},
      {name: 'vendor', type: 'string'},
      {name: 'amount', type: 'number'},
      {name: 'date', type: 'string'},
      {name: 'status', type: 'string'},
      {name: 'pay_min', type: 'number'},
    ],
  };

  try {
    global.fetch = async (url, opts = {}) => {
      requests.push({url: String(url), headers: opts.headers || {}, signal: opts.signal});
      if (opts.headers && String(opts.headers.Range || '').startsWith('500-')) {
        return {ok: false, status: 416, headers: new Headers({'content-range': '*/250'}), json: async () => ({})};
      }
      return {
        ok: true,
        status: 206,
        headers: new Headers({'content-range': '10-14/250'}),
        json: async () => [{vendor: 'ACME', amount: 2500}],
      };
    };

    await withEnv({SUPABASE_URL: 'https://staging.example.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'pub-key', API_SOURCE: undefined}, async () => {
      // Invalid filter, sort, fields, and _contains on numeric/date reject with HTTP 400 without calling fetch
      await assert.rejects(D.queryDataset(null, meta, {bogus: 'x'}), e => e.status === 400);
      await assert.rejects(D.queryDataset(null, meta, {fields: 'vendor,bogus'}), e => e.status === 400);
      await assert.rejects(D.queryDataset(null, meta, {sort: '-bogus'}), e => e.status === 400);
      await assert.rejects(D.queryDataset(null, meta, {amount_contains: '10'}), e => e.status === 400);
      await assert.rejects(D.queryDataset(null, meta, {date_contains: '2026'}), e => e.status === 400);
      assert.equal(requests.length, 0);

      // Full operator translation + Range/Prefer headers + real column ending in _min
      const res = await D.queryDataset(null, meta, {
        government: 'bay county',
        pay_min: '50000',
        amount_min: '1000',
        amount_max: '9000',
        date_from: '2026-01-01',
        date_to: '2026-12-31',
        vendor_contains: 'ACME_100%',
        status_ne: 'void,draft',
        ignored_undef: undefined,
        q: 'paving',
        fields: 'vendor,amount',
        sort: '-amount,vendor',
        limit: '5',
        offset: '10',
      });
      assert.equal(requests.length, 1);
      const req0 = requests[0];
      const u = new URL(req0.url);
      assert.equal(u.pathname, '/rest/v1/contracts');
      const sp = u.searchParams;
      assert.equal(sp.get('select'), 'vendor,amount');
      assert.equal(sp.get('order'), 'amount.desc.nullslast,vendor.asc.nullslast,id.asc');
      assert.equal(sp.get('government'), 'eq.Bay County');
      assert.equal(sp.get('pay_min'), 'eq.50000');
      assert.deepEqual(sp.getAll('amount'), ['gte.1000', 'lte.9000']);
      assert.deepEqual(sp.getAll('date'), ['gte.2026-01-01', 'lte.2026-12-31']);
      assert.equal(sp.get('vendor'), 'ilike.*ACME\\_100\\%*');
      assert.ok(sp.get('and').includes('status.is.null,status.not.in.'));
      assert.ok(sp.get('and').includes('vendor.ilike.'));
      assert.ok(!sp.get('and').includes('date.ilike.'), 'date column must not receive ilike');
      assert.ok(!sp.get('and').includes('amount.ilike.'), 'numeric column must not receive ilike');
      assert.equal(req0.headers.Prefer, 'count=exact');
      assert.equal(req0.headers.Range, '10-14');
      assert.equal(req0.headers['Range-Unit'], 'items');
      assert.equal(res.total, 250);
      assert.equal(res.limit, 5);
      assert.equal(res.offset, 10);
      assert.equal(res.source, 'database');

      // Limit/offset clamping + 416 Range Not Satisfiable handling
      const r416 = await D.queryDataset(null, meta, {limit: '-10', offset: '500'});
      assert.equal(r416.limit, 1);
      assert.equal(r416.offset, 500);
      assert.deepEqual(r416.rows, []);
      assert.equal(r416.total, 250);
      assert.equal(requests[1].headers.Range, '500-500');

      const rNegOff = await D.queryDataset(null, meta, {limit: '0', offset: '-25'});
      assert.equal(rNegOff.limit, 1);
      assert.equal(rNegOff.offset, 0);
      assert.equal(requests[2].headers.Range, '0-0');

      const rMaxJson = await D.queryDataset(null, meta, {limit: '99999'});
      assert.equal(rMaxJson.limit, 1000);

      const rMaxCap = await D.queryDataset(null, meta, {limit: '99999'}, {maxRows: 100000});
      assert.equal(rMaxCap.limit, D.MAX_ROWS);

      const pbMeta = {
        id: 'planning-boards',
        json: '/downloads/planning-boards.json',
        columns: [{name: 'board_name', type: 'string'}, {name: 'roster_as_of', type: 'string'}],
      };
      await assert.rejects(D.queryDataset(null, pbMeta, {roster_as_of_contains: '2026'}), e => e.status === 400);
      await D.queryDataset(null, pbMeta, {q: 'zoning'});
      const pbSp = new URL(requests.at(-1).url).searchParams;
      assert.ok(pbSp.get('or').includes('board_name.ilike.'));
      assert.ok(!pbSp.get('or').includes('roster_as_of.ilike.'));

      const vpMeta = {
        id: 'vendor-payments',
        json: '/downloads/vendor-payments.json',
        columns: [{name: 'vendor', type: 'string'}, {name: 'vendor_ids', type: 'string'}],
      };
      await assert.rejects(D.queryDataset(null, vpMeta, {vendor_ids_contains: 'acme'}), e => e.status === 400);
      await D.queryDataset(null, vpMeta, {q: 'acme'});
      const vpSp = new URL(requests.at(-1).url).searchParams;
      assert.ok(vpSp.get('or').includes('vendor.ilike.'));
      assert.ok(!vpSp.get('or').includes('vendor_ids.ilike.'));
    });
  } finally {
    D.clearCache();
    global.fetch = savedFetch;
  }
});

test('v1 /datasets/{id} uses queryDataset for PostgREST JSON/CSV pagination and returns 400 on invalid fields', async () => {
  const savedFetch = global.fetch;
  const savedGate = require.cache[GATE_PATH];
  const savedV1 = require.cache[V1_PATH];
  const savedData = require.cache[DATA_PATH];

  const catalog = {
    updated: '2026-12-16',
    license: 'Public records',
    datasets: [
      {id: 'contracts', title: 'Contracts', json: '/downloads/contracts.json', columns: [{name: 'vendor', type: 'string'}, {name: 'amount', type: 'number'}]},
    ],
  };

  try {
    global.fetch = async (url, opts = {}) => {
      const s = String(url);
      if (s.includes('/downloads/index.json')) return {ok: true, status: 200, json: async () => catalog};
      if (s.includes('/rest/v1/contracts')) {
        assert.equal(opts.headers.Prefer, 'count=exact');
        return {
          ok: true,
          status: 206,
          headers: new Headers({'content-range': '0-1/5'}),
          json: async () => [{vendor: 'ACME', amount: 1000}, {vendor: 'Beta', amount: 2000}],
        };
      }
      return {ok: false, status: 404, json: async () => ({})};
    };

    const realGate = require('../_gate');
    require.cache[GATE_PATH] = {
      id: GATE_PATH,
      filename: GATE_PATH,
      loaded: true,
      exports: {...realGate, gate: async () => ({ok: true, status: 200}), instrument: () => {}},
    };
    delete require.cache[V1_PATH];
    delete require.cache[DATA_PATH];
    const v1 = require('../v1');

    await withEnv({SUPABASE_URL: 'https://staging.example.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'pub-key', API_SOURCE: undefined}, async () => {
      const rOk = makeRes();
      await v1({method: 'GET', headers: {}, query: {path: 'datasets/contracts', limit: '2', offset: '0', fields: 'vendor,amount'}}, rOk);
      assert.equal(rOk.statusCode, 200);
      assert.equal(rOk.body.data.length, 2);
      assert.equal(rOk.body.meta.total, 5);
      assert.equal(rOk.body.meta.data_source, 'database');
      assert.match(rOk.body.meta.next, /limit=2/);
      assert.match(rOk.body.meta.next, /offset=2/);

      const rCsv = makeRes();
      await v1({method: 'GET', headers: {}, query: {path: 'datasets/contracts', format: 'csv', limit: '2'}}, rCsv);
      assert.equal(rCsv.statusCode, 200);
      assert.equal(rCsv.headers['x-total-count'], '5');
      assert.equal(rCsv.headers['x-truncated'], 'true');
      assert.match(rCsv.body, /vendor,amount\nACME,1000/);

      const rBad = makeRes();
      await v1({method: 'GET', headers: {}, query: {path: 'datasets/contracts', fields: 'vendor,nonexistent'}}, rBad);
      assert.equal(rBad.statusCode, 400);
      assert.match(rBad.body.error, /Unknown column/);
    });
  } finally {
    global.fetch = savedFetch;
    if (savedGate) require.cache[GATE_PATH] = savedGate;
    else delete require.cache[GATE_PATH];
    if (savedV1) require.cache[V1_PATH] = savedV1;
    else delete require.cache[V1_PATH];
    if (savedData) require.cache[DATA_PATH] = savedData;
    else delete require.cache[DATA_PATH];
  }
});

// ---------- 3. api/_overlaps.js: section short-circuit, gov pushdown, 50k cap ----------

test('overlaps() short-circuits when section is requested and pushes ?gov= into PostgREST queries', async () => {
  const O = require('../_overlaps');
  O._clearCache();
  const savedFetch = global.fetch;
  const hitUrls = [];
  try {
    global.fetch = async url => {
      const s = String(url);
      hitUrls.push(s);
      if (s.includes('/rest/v1/checkbook_payments')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => [
            {gov_id: 'lh', government: 'Lynn Haven', payee: 'Acme Paving', payee_entity_id: null, amount: 24500, paid_on: '2026-01-02', doc_no: '1'},
            {gov_id: 'lh', government: 'Lynn Haven', payee: 'Acme Paving', payee_entity_id: null, amount: 24000, paid_on: '2026-01-15', doc_no: '2'},
          ],
        };
      }
      if (s.includes('/rest/v1/official_businesses')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => [{person_id: 'person:p1', official: 'Pat Doe', business: 'Doe LLC', sunbiz_doc_number: 'L1', gov_id: 'county'}],
        };
      }
      if (s.includes('/rest/v1/vote_mentions')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => [{vote_id: 'v1', date: '2026-02-01', gov_id: 'sheriff', board: 'Sheriff', entity_id: 'business:l1', entity_name: 'Doe LLC', headline: 'Award', roll_call: 'Pat Doe: yes', member_ids: 'p1', source_url: 'https://x'}],
        };
      }
      return {ok: true, status: 200, headers: new Headers(), json: async () => []};
    };

    await withEnv({SUPABASE_URL: 'https://staging.example.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'pub-key'}, async () => {
      const sp = await O.overlaps({section: 'split_purchases', gov: 'lh'});
      assert.deepEqual(Object.keys(sp.data), ['split_purchases']);
      assert.equal(sp.data.split_purchases.rows.length, 1);
      assert.equal(hitUrls.length, 1, 'must only query checkbook_payments for split_purchases');
      assert.match(hitUrls[0], /\/rest\/v1\/checkbook_payments\?/);
      assert.match(hitUrls[0], /gov_id=eq\.lh/);

      hitUrls.length = 0;
      const obv = await O.overlaps({section: 'official_business_votes', gov: 'county'});
      assert.deepEqual(Object.keys(obv.data), ['official_business_votes']);
      assert.equal(obv.data.official_business_votes.rows.length, 1);
      assert.ok(!hitUrls.some(u => u.includes('checkbook_payments') || u.includes('nonprofit_officials') || u.includes('school_spending')));
      const vmHit = hitUrls.find(u => u.includes('/rest/v1/vote_mentions'));
      assert.ok(vmHit);
      assert.match(decodeURIComponent(vmHit), /gov_id=in\.\("county".*"sheriff"/);
    });
  } finally {
    O._clearCache();
    global.fetch = savedFetch;
  }
});

test('overlaps rows() enforces maxRows ceiling (capped at 50,000)', async () => {
  const O = require('../_overlaps');
  const savedFetch = global.fetch;
  let calls = 0;
  try {
    global.fetch = async url => {
      calls++;
      const lim = Number(new URL(url).searchParams.get('limit')) || 1000;
      return {ok: true, status: 200, headers: new Headers(), json: async () => Array.from({length: lim}, (_, i) => ({id: i}))};
    };
    await withEnv({SUPABASE_URL: 'https://staging.example.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'pub-key'}, async () => {
      const r1 = await O.rows('checkbook_payments', 'select=id', 2500);
      assert.equal(r1.length, 2500);
      assert.equal(calls, 3);

      calls = 0;
      const r2 = await O.rows('checkbook_payments', 'select=id', 999999);
      assert.equal(r2.length, O.MAX_ROWS);
      assert.equal(O.MAX_ROWS, 50000);
      assert.equal(calls, 50);
    });
  } finally {
    global.fetch = savedFetch;
  }
});

// ---------- 4. api/_finance/store.js: COUNT(*) OVER(), limits, fiscal_year ----------

test('store.listFlags uses single COUNT(*) OVER() query, clamps limit/offset, and preserves {total, flags}', async () => {
  const store = require('../_finance/store');
  const calls = [];
  const mockQ = async (sql, params) => {
    calls.push({sql, params});
    if (/count\(\*\)\s+over\(\)::int\s+as\s+total_count/i.test(sql)) {
      return [{id: 1, rule: 'split_purchase', severity: 'review', title: 'Split', detail: 'd', amount_at_risk: 100, score: 50, status: 'open', first_seen_at: '2026-01-01', last_seen_at: '2026-01-02', facts: {}, total_count: 17}];
    }
    return [];
  };

  const r1 = await store.listFlags(mockQ, 'lh', {limit: -5, offset: -10});
  assert.equal(calls.length, 1, 'only one SQL query needed when rows are returned');
  assert.match(calls[0].sql, /count\(\*\) over\(\)::int as total_count/i);
  assert.deepEqual(calls[0].params.slice(-2), [1, 0]);
  assert.equal(r1.total, 17);
  assert.equal(r1.flags.length, 1);
  assert.ok(!('total_count' in r1.flags[0]), 'total_count must not leak into returned flag objects');

  calls.length = 0;
  await store.listFlags(mockQ, 'lh', {limit: 0});
  assert.deepEqual(calls[0].params.slice(-2), [1, 0]);

  calls.length = 0;
  await store.listFlags(mockQ, 'lh', {limit: 9999});
  assert.deepEqual(calls[0].params.slice(-2), [500, 0]);

  calls.length = 0;
  const emptyQ = async (sql, params) => { calls.push({sql, params}); return []; };
  const rEmpty = await store.listFlags(emptyQ, 'lh', {offset: 0});
  assert.equal(calls.length, 1, 'empty first page needs no fallback count query');
  assert.deepEqual(rEmpty, {total: 0, flags: []});
});

test('store.flagDetail bounds notes with LIMIT 500 and store.loadAll adds per-table LIMITs and fiscal_year scope', async () => {
  const store = require('../_finance/store');
  const calls = [];
  const mockQ = async (sql, params) => {
    calls.push({sql, params});
    if (/from finance\.flags/i.test(sql)) return [{id: 1, rule: 'x', refs: []}];
    if (/from finance\.workspaces/i.test(sql)) return [{id: 'lh', government_key: 'lh', name: 'Lynn Haven', fy_start_month: 10, settings: {}}];
    return [];
  };

  await store.flagDetail(mockQ, 'lh', 1);
  const notesCall = calls.find(c => /from finance\.flag_notes/i.test(c.sql));
  assert.ok(notesCall);
  assert.match(notesCall.sql, /\blimit 500\b/i);

  calls.length = 0;
  await store.loadAll(mockQ, 'lh', {fiscal_year: 2026});
  const tableCalls = calls.filter(c => /from finance\.(uploads|budget_lines|disbursements|bank_transactions|bank_recs|audit_findings)\b/i.test(c.sql));
  assert.equal(tableCalls.length, 6);
  for (const tc of tableCalls) {
    assert.match(tc.sql, /\blimit \$\d+\b/i, `missing LIMIT in: ${tc.sql}`);
  }
  const budgetCall = tableCalls.find(c => /finance\.budget_lines/i.test(c.sql));
  assert.match(budgetCall.sql, /fiscal_year = \$2/i);
  assert.equal(budgetCall.params[1], 2026);
  const disbCall = tableCalls.find(c => /finance\.disbursements/i.test(c.sql));
  assert.equal(disbCall.params[1], '2025-10-01');
  assert.equal(disbCall.params[2], '2026-10-01');
});

// ---------- 5. api/_mail.js, api/_records_requests.js, api/_correspondence.js SQL bounds ----------

test('mail.list pushes filters/counts/LIMIT 50 OFFSET into SQL and mail.thread uses LIMIT 1 neighbor queries', async () => {
  const M = require('../_mail');
  const calls = [];
  const mockQ = async (sql, params = []) => {
    calls.push({sql, params});
    if (/to_regclass/i.test(sql)) {
      return [{has_corr: true, has_rr: true, has_msg: true, has_intake: true, has_ws: true}];
    }
    if (/with dom as/i.test(sql) && /folder_counts/i.test(sql)) {
      return [{
        folder_counts: {letters: 12, requests: 3, sent_in: 2, other: 1},
        total_count: 18,
        governments: ['City of Lynn Haven'],
        matched_count: 12,
        page_rows: [{id: 'c5', folder: 'letters', subject: 'Bank recs', government: 'City of Lynn Haven', with: 'Mayor', started_at: '2026-10-01T00:00:00Z', last_at: '2026-10-02T00:00:00Z', messages: 2, replies: 1, files: 0, status: 'replied', hidden_reason: null, last_from: 'Mayor', raw_text: 'Attached.', from_addr: null, decision: null}],
      }];
    }
    if (/from corr\.threads t/i.test(sql)) {
      return [{id: 5, subject: 'Bank recs', official_name: 'Pat Mayor', official_seat: 'Mayor', government: 'City of Lynn Haven', email: 'mayor@lh.test', status: 'replied', published: true, hidden_reason: null, created_at: '2026-10-01T00:00:00Z', last_at: '2026-10-02T00:00:00Z', rr_status: null}];
    }
    if (/from corr\.messages where thread_id/i.test(sql)) return [];
    if (/limit 1\b/i.test(sql)) {
      if (/> \$1::timestamptz/i.test(sql) && /corr\.threads/i.test(sql)) return [{id: 'c6', last_at: '2026-10-03T00:00:00Z'}];
      if (/< \$1::timestamptz/i.test(sql) && /gov\.intake_emails/i.test(sql)) return [{id: 'e2', last_at: '2026-10-01T12:00:00Z'}];
      return [];
    }
    return [];
  };

  const res = await M.list(mockQ, {folder: 'letters', government: 'City of Lynn Haven', q: 'bank', page: 2});
  const listQ = calls.find(c => /folder_counts/i.test(c.sql));
  assert.ok(listQ);
  assert.match(listQ.sql, /limit \$5 offset \$6/i);
  assert.deepEqual(listQ.params.slice(1), ['letters', 'City of Lynn Haven', '%bank%', 50, 50]);
  assert.equal(res.total, 18);
  assert.equal(res.matched, 12);
  assert.equal(res.page, 2);
  assert.equal(res.threads[0].id, 'c5');

  const negPage = await M.list(mockQ, {page: -3});
  assert.equal(negPage.page, 1);
  assert.equal(calls.at(-1).params[5], 0);

  calls.length = 0;
  const th = await M.thread(mockQ, 'c5');
  assert.equal(th.newer, 'c6');
  assert.equal(th.older, 'e2');
  const neighborQueries = calls.filter(c => /limit 1\b/i.test(c.sql));
  assert.equal(neighborQueries.length, 6, 'should issue bounded LIMIT 1 neighbor queries instead of full allThreads scan');
});

test('records_requests.list() and correspondence contacts()/redactions() enforce SQL LIMIT/OFFSET bounds', async () => {
  const calls = [];
  const savedDb = require.cache[DB_PATH];
  const savedRr = require.cache[RR_PATH];
  const savedCorr = require.cache[CORR_PATH];

  try {
    const mockQ = async (sql, params = []) => {
      calls.push({sql, params});
      if (/from corr\.records_requests r/i.test(sql)) {
        return [{id: 42, status: 'draft', kind: 'budget', total_count: 1}];
      }
      if (/from corr\.contacts/i.test(sql)) return [{id: 1, government: 'Bay County'}];
      return [];
    };

    require.cache[DB_PATH] = {id: DB_PATH, filename: DB_PATH, loaded: true, exports: {q: mockQ, hasDb: () => true}};
    delete require.cache[RR_PATH];
    delete require.cache[CORR_PATH];

    const R = require('../_records_requests');
    const C = require('../_correspondence');

    const rNeg = await R.list({limit: -5, offset: -2});
    const rrCall = calls.find(c => /from corr\.records_requests r/i.test(c.sql));
    assert.match(rrCall.sql, /limit \$1 offset \$2/i);
    assert.deepEqual(rrCall.params, [1, 0]);
    assert.equal(rNeg.requests.length, 1);
    assert.equal(rNeg.total, 1);
    assert.equal(rNeg.limit, 1);
    assert.equal(rNeg.offset, 0);

    const logCall = calls.find(c => /from corr\.records_request_log/i.test(c.sql));
    assert.ok(logCall);
    assert.match(logCall.sql, /where request_id = any\(\$1::bigint\[\]\).*limit 2000/i);
    assert.deepEqual(logCall.params, [[42]]);

    calls.length = 0;
    await R.list({limit: 9999});
    assert.deepEqual(calls.find(c => /from corr\.records_requests r/i.test(c.sql)).params, [500, 0]);

    calls.length = 0;
    await C.contacts();
    assert.match(calls[0].sql, /\blimit 1000\b/i);

    calls.length = 0;
    await C.redactions({thread_key: 'c1'});
    assert.match(calls[0].sql, /\blimit 500\b/i);
  } finally {
    if (savedDb) require.cache[DB_PATH] = savedDb;
    else delete require.cache[DB_PATH];
    if (savedRr) require.cache[RR_PATH] = savedRr;
    else delete require.cache[RR_PATH];
    if (savedCorr) require.cache[CORR_PATH] = savedCorr;
    else delete require.cache[CORR_PATH];
  }
});

test('queryDataset pages multi-1000-row CSV exports cleanly up to limit', async () => {
  const D = require('../_data');
  D.clearCache();
  const savedFetch = global.fetch;
  const ranges = [];
  const meta = {id: 'contracts', json: '/downloads/contracts.json', columns: [{name: 'id', type: 'number'}]};
  try {
    global.fetch = async (url, opts = {}) => {
      const range = opts.headers && opts.headers.Range;
      ranges.push(range);
      const [from, to] = range.split('-').map(Number);
      const total = 2500;
      const n = Math.max(0, Math.min(to, total - 1) - from + 1);
      return {
        ok: true,
        status: 206,
        headers: new Headers({'content-range': `${from}-${from + n - 1}/${total}`}),
        json: async () => Array.from({length: n}, (_, i) => ({id: from + i + 1})),
      };
    };
    await withEnv({SUPABASE_URL: 'https://staging.example.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'pub-key', API_SOURCE: undefined}, async () => {
      const res = await D.queryDataset(null, meta, {format: 'csv'}, {csv: true, maxRows: 10000});
      assert.equal(res.rows.length, 2500);
      assert.equal(res.total, 2500);
      assert.deepEqual(ranges, ['0-999', '1000-1999', '2000-2999']);
    });
  } finally {
    D.clearCache();
    global.fetch = savedFetch;
  }
});

// ---------- 6. Postgres integration verification (runs when FINANCE_TEST_DATABASE_URL is set) ----------

const BASE_PG = process.env.FINANCE_TEST_DATABASE_URL;
test('Postgres integration: mail SQL filters/neighbors and finance COUNT(*) OVER() + loadAll fiscal_year', {skip: BASE_PG ? false : 'FINANCE_TEST_DATABASE_URL not set'}, async () => {
  const {Pool} = require('pg');
  const admin = new Pool({connectionString: BASE_PG, max: 1});
  await admin.query('drop database if exists paginationtest_1b with (force)').catch(() => admin.query('drop database if exists paginationtest_1b'));
  await admin.query('create database paginationtest_1b');
  const u = new URL(BASE_PG);
  u.pathname = '/paginationtest_1b';
  const pool = new Pool({connectionString: u.toString(), max: 2});
  pool.on('error', () => {});
  const q = async (sql, params = []) => (await pool.query(sql, params)).rows;

  try {
    await q('create table governments (key text primary key)');
    await q("insert into governments values ('lh'), ('pc')");
    await q('create schema ingest');
    await q('create table ingest.sources (id uuid primary key default gen_random_uuid(), gov_domain text, finance_workspace_id text)');
    for (const f of ['0015_finance.sql', '0020_correspondence.sql', '0046_records_requests.sql', '0088_gov_workspace.sql', '0094_public_mail.sql', '0098_stale_records_requests.sql']) {
      await pool.query(fs.readFileSync(path.join(__dirname, '../../db/migrations', f), 'utf8'));
    }
    await q(`create table if not exists gov.intake_emails (
      id bigint generated always as identity primary key,
      email_id text unique, message_id text, sent_at timestamptz, received_at timestamptz, webhook_at timestamptz,
      logged_at timestamptz not null default clock_timestamp(), finished_at timestamptz, sender text not null,
      recipients text[] not null default '{}', intake_address text, source_id uuid, workspace_id text,
      subject text, body_text text, decision text not null default 'received', reason text, auth_results text,
      notice_sent boolean not null default false, notice_text text, attachments jsonb not null default '[]', payload_sha256 text not null
    )`);

    // Seed mail threads + intake email + loose message
    const [t1] = await q(`insert into corr.threads (token, official_name, official_seat, government, email, subject, last_at)
      values ('TOK10001', 'Pat Mayor', 'Mayor', 'City of Lynn Haven', 'mayor@lh.test', 'FY2026 Audit', '2026-10-02T10:00:00Z') returning id`);
    const [t2] = await q(`insert into corr.threads (token, official_name, official_seat, government, email, subject, last_at)
      values ('TOK10002', 'Robin Cw', 'Mayor', 'City of Callaway', 'mayor@cw.test', 'Road paving', '2026-10-04T10:00:00Z') returning id`);
    await q(`insert into corr.messages (thread_id, direction, from_addr, to_addr, subject, body_text, at)
      values ($1, 'out', 'hello@baycounty.me', 'mayor@lh.test', 'FY2026 Audit', 'Please share audit.', '2026-10-02T10:00:00Z')`, [t1.id]);
    await q(`insert into gov.intake_emails (email_id, sender, workspace_id, subject, body_text, decision, payload_sha256, logged_at, finished_at)
      values ('em_pg1', 'clerk@lh.test', 'lh', 'Checkbook Q1', 'Attached CSV.', 'accepted', 'aa', '2026-10-03T10:00:00Z', '2026-10-03T10:00:00Z')`);

    const M = require('../_mail');
    const lhOnly = await M.list(q, {government: 'City of Lynn Haven', q: 'audit'});
    assert.equal(lhOnly.total, 3);
    assert.equal(lhOnly.matched, 1);
    assert.equal(lhOnly.threads[0].id, 'c' + t1.id);
    assert.equal(lhOnly.folders.find(f => f.id === 'letters').count, 2);
    assert.equal(lhOnly.folders.find(f => f.id === 'sent_in').count, 1);

    const mid = await M.thread(q, 'e1');
    assert.equal(mid.newer, 'c' + t2.id);
    assert.equal(mid.older, 'c' + t1.id);

    // Finance COUNT(*) OVER() + loadAll fiscal_year scoping
    await q(`insert into finance.flags (workspace_id, rule, fingerprint, severity, title, score, status) values
      ('lh', 'split_purchase', 'fp1', 'review', 'Flag 1', 90, 'open'),
      ('lh', 'duplicate_payment', 'fp2', 'urgent', 'Flag 2', 100, 'open'),
      ('lh', 'over_budget', 'fp3', 'info', 'Flag 3', 10, 'open')`);
    const store = require('../_finance/store');
    const page1 = await store.listFlags(q, 'lh', {limit: 2, offset: 0});
    assert.equal(page1.total, 3);
    assert.equal(page1.flags.length, 2);
    assert.equal(page1.flags[0].title, 'Flag 2');
    const outOfRange = await store.listFlags(q, 'lh', {limit: 2, offset: 50});
    assert.equal(outOfRange.total, 3);
    assert.equal(outOfRange.flags.length, 0);

    const [up] = await q(`insert into finance.uploads (workspace_id, shape, original_name, sha256, status) values ('lh', 'disbursements', 'd.csv', 'sha1', 'committed') returning id`);
    await q(`insert into finance.disbursements (upload_id, workspace_id, paid_on, payee, payee_key, amount) values
      ($1, 'lh', '2025-11-01', 'Vendor FY26', 'v26', 100),
      ($1, 'lh', '2024-11-01', 'Vendor FY25', 'v25', 200)`, [up.id]);
    const fy26 = await store.loadAll(q, 'lh', {fiscal_year: 2026});
    assert.equal(fy26.disbursements.length, 1);
    assert.equal(fy26.disbursements[0].payee, 'Vendor FY26');
  } finally {
    await pool.end();
    await admin.query('drop database if exists paginationtest_1b').catch(() => {});
    await admin.end();
  }
});

