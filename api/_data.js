// Shared data access for the API and MCP server.
// Dataset rows come from the Supabase database (public read-only access, the same rows anyone can read),
// so records added there appear without a site rebuild. If the database can't be reached, falls back
// to the published /downloads/<id>.json file so the API stays up (except when preview/deploy isolation fails closed).
const {RESERVED, CSV_MAX, filterRows} = require('./_query');

const PAGE = 1000;
const TTL = 300e3;
const MAX_CACHE_ENTRIES = 24;
const MAX_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_ROWS = 50000;
// Published files are always fetched from this fixed origin, never from the request's Host or
// X-Forwarded-Host headers (which a caller controls; using them would let one request poison the cache).
const SITE_URL = String(process.env.SITE_URL || 'https://baycounty.me').replace(/\/+$/, '');
const siteUrl = () => String(process.env.SITE_URL || SITE_URL).replace(/\/+$/, '');
const bad = (msg, status = 400) => Object.assign(new Error(msg), {status, expose: true});

// Postgres columns whose catalog type is "string" in downloads/index.json (e.g. dates or null-inferred fields)
// but whose actual SQL column type is date/timestamptz/numeric/boolean/jsonb (so ILIKE cannot be applied).
const DATE_COL_RE = /^(date|.*_date|as_of|paid_on|published_at|fetched|first_obligated|last_obligated|term_start|term_end|flag_after|list_reviewed_through|reports_through)$/;
const NON_TEXT_TABLE_COLS = {
  emergency_purchases: new Set(['vote_ids']),
  fees_assessments: new Set(['residential_single_family_amount']),
  business_donor_sunbiz: new Set(['vendor_ids']),
  change_orders: new Set(['vendor_ids']),
  cra_payments: new Set(['vendor_ids']),
  vendor_payments: new Set(['vendor_ids']),
  campaign_contributions_2026: new Set(['vendor_ids']),
  planning_boards: new Set(['roster_as_of']),
  road_contracts: new Set(['vendor_ids']),
  weekly_roundup: new Set(['agenda_posted', 'new_total', 'people']),
  development_companies: new Set(['paid_by_this_government']),
  bid_trail: new Set(['amount']),
  chamber_overlaps: new Set(['year']),
  campaign_contributions_history: new Set(['vendor_ids']),
};
const isNonTextCol = (table, col, colType) =>
  colType !== 'string' || DATE_COL_RE.test(col) || Boolean(NON_TEXT_TABLE_COLS[table] && NON_TEXT_TABLE_COLS[table].has(col));

function estimateBytes(v) {
  if (v == null) return 4;
  if (typeof v === 'string') return Buffer.byteLength(v, 'utf8');
  if (Array.isArray(v)) {
    if (v.length <= 200) return Buffer.byteLength(JSON.stringify(v), 'utf8');
    const mid = Math.max(0, Math.floor(v.length / 2) - 32);
    const sample = [...v.slice(0, 64), ...v.slice(mid, mid + 64), ...v.slice(-64)];
    return Math.ceil(Buffer.byteLength(JSON.stringify(sample), 'utf8') * (v.length / sample.length));
  }
  if (typeof v === 'object' && Array.isArray(v.rows)) return estimateBytes(v.rows) + 64;
  return Buffer.byteLength(JSON.stringify(v) || '', 'utf8');
}

function createLruCache({maxEntries = MAX_CACHE_ENTRIES, maxBytes = MAX_CACHE_BYTES, ttlMs = TTL} = {}) {
  const map = new Map();
  let totalBytes = 0;

  const del = key => {
    const cur = map.get(key);
    if (!cur) return false;
    totalBytes -= cur.bytes;
    map.delete(key);
    return true;
  };

  const prune = now => {
    for (const [k, entry] of map) {
      if (now - entry.t >= ttlMs) del(k);
    }
  };

  return {
    get(key) {
      const entry = map.get(key);
      if (!entry) return undefined;
      if (Date.now() - entry.t >= ttlMs) {
        del(key);
        return undefined;
      }
      map.delete(key);
      map.set(key, entry);
      return entry.v;
    },
    set(key, value, bytes) {
      const now = Date.now();
      prune(now);
      if (map.has(key)) del(key);
      const b = typeof bytes === 'number' && bytes >= 0 ? bytes : estimateBytes(value);
      if (b > maxBytes) return false;
      while ((map.size >= maxEntries || totalBytes + b > maxBytes) && map.size > 0) {
        const oldest = map.keys().next().value;
        del(oldest);
      }
      map.set(key, {t: now, v: value, bytes: b});
      totalBytes += b;
      return true;
    },
    delete: del,
    clear() {
      map.clear();
      totalBytes = 0;
    },
    stats() {
      prune(Date.now());
      return {entries: map.size, bytes: totalBytes, maxEntries, maxBytes};
    },
  };
}

const cache = createLruCache();

function dbConfig() {
  const url = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const key = String(process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY || '').trim();
  if (url && key) return {url, key};
  const deployed = process.env.VERCEL_ENV === 'preview' || process.env.VERCEL_ENV === 'production' || process.env.VERCEL === '1';
  const err = new Error('Supabase configuration missing: set SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY (or SUPABASE_ANON_KEY).');
  err.status = 503;
  err.failClosed = deployed;
  throw err;
}

async function loadFile(req, path) {
  const c = cache.get(path);
  if (c !== undefined) return c;
  const r = await fetch(`${siteUrl()}${path}`, {signal: AbortSignal.timeout(8000)});
  if (!r.ok) throw Object.assign(new Error(`Could not load ${path}`), {status: r.status === 404 ? 404 : 502});
  const v = await r.json();
  cache.set(path, v);
  return v;
}

async function fromDb(meta) {
  const {url, key} = dbConfig();
  const table = meta.id.replace(/-/g, '_');
  const select = meta.columns.map(c => c.name).join(',');
  const out = [];
  for (let from = 0; out.length < MAX_ROWS; from += PAGE) {
    const to = Math.min(from + PAGE - 1, MAX_ROWS - 1);
    const r = await fetch(`${url}/rest/v1/${table}?select=${select}&order=id`, {
      signal: AbortSignal.timeout(8000),
      headers: {apikey: key, Range: `${from}-${to}`, 'Range-Unit': 'items'},
    });
    if (r.status === 416) break;
    if (!r.ok && r.status !== 206) throw new Error(`database ${r.status}`);
    const page = await r.json();
    out.push(...page);
    if (page.length < (to - from + 1) || out.length >= MAX_ROWS) break;
  }
  if (out.length > MAX_ROWS) out.length = MAX_ROWS;
  return out;
}

// Rows for one catalog entry. Returns {rows, source: 'database' | 'file'}.
async function datasetRows(req, meta) {
  const key = 'db:' + meta.id;
  const c = cache.get(key);
  if (c !== undefined) return c;
  let v;
  if (process.env.API_SOURCE !== 'files') {
    try { v = {rows: await fromDb(meta), source: 'database'}; }
    catch (e) {
      if (e.failClosed) throw e;
      console.error('db read failed, using file', meta.id, e.message);
    }
  }
  if (!v) v = {rows: await loadFile(req, meta.json), source: 'file'};
  cache.set(key, v);
  return v;
}

const enc = s => encodeURIComponent(String(s));
const pgQuote = s => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
const likeEsc = s => String(s).replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_').replace(/\*/g, '');

function headerOf(r, name) {
  const h = r && r.headers;
  if (!h) return null;
  if (typeof h.get === 'function') return h.get(name);
  return h[name] ?? h[name.toLowerCase()] ?? null;
}

function parseContentRangeTotal(headerVal) {
  const m = String(headerVal || '').match(/\/(\d+)$/);
  return m ? Number(m[1]) : null;
}

// Pushes filtering, sorting, column projection, and bounded pagination directly to PostgREST.
// Validates every field, sort column, and filter column against meta.columns (HTTP 400 on unknown columns).
// Preserves API_SOURCE==='files' and non-failClosed file fallback cleanly.
async function queryDataset(req, meta, query = {}, {csv = false, maxRows} = {}) {
  const cols = (meta.columns || []).map(c => c.name);
  const colMap = new Map((meta.columns || []).map(c => [c.name, c]));
  const maxLim = Math.min(MAX_ROWS, Math.max(1, Number(maxRows) || (csv ? CSV_MAX : 1000)));
  const defLim = csv ? maxLim : Math.min(100, maxLim);
  const rawLim = parseInt(query.limit, 10);
  const limit = Number.isFinite(rawLim) ? Math.min(Math.max(rawLim, 1), maxLim) : defLim;
  const rawOff = parseInt(query.offset, 10);
  const offset = Number.isFinite(rawOff) ? Math.max(rawOff, 0) : 0;

  let reqFields = null;
  if (query.fields != null && String(query.fields).trim() !== '') {
    reqFields = String(query.fields).split(',').map(s => s.trim()).filter(Boolean);
    const unknown = reqFields.filter(f => !colMap.has(f));
    if (unknown.length) throw bad(`Unknown column(s): ${unknown.join(', ')}.`);
  }
  const selectCols = reqFields && reqFields.length ? reqFields : cols;

  const orderParts = [];
  if (query.sort != null && String(query.sort).trim() !== '') {
    for (const raw of String(query.sort).split(',').map(s => s.trim()).filter(Boolean)) {
      const desc = raw.startsWith('-');
      const col = raw.replace(/^[-+]/, '');
      if (!colMap.has(col)) throw bad(`Unknown sort column "${col}".`);
      orderParts.push(`${col}.${desc ? 'desc' : 'asc'}.nullslast`);
    }
  }
  if (!orderParts.some(p => p.startsWith('id.'))) orderParts.push('id.asc');

  const parsedFilters = [];
  for (const [k0, v0] of Object.entries(query)) {
    if (RESERVED.has(k0) || v0 === undefined) continue;
    const v = String(Array.isArray(v0) ? v0[0] : v0);
    if (colMap.has(k0)) {
      parsedFilters.push({col: k0, op: 'eq', val: v});
      continue;
    }
    const m = k0.match(/^(.+?)_(min|max|from|to|contains|ne|null)$/);
    if (m && colMap.has(m[1])) {
      parsedFilters.push({col: m[1], op: m[2], val: v});
      continue;
    }
    throw bad(`Unknown filter column "${k0}".`);
  }

  const fileFallback = async () => {
    const all = process.env.API_SOURCE === 'files'
      ? (await datasetRows(req, meta)).rows
      : await loadFile(req, meta.json);
    const filtered = filterRows(all, query);
    let page = filtered.slice(offset, offset + limit);
    if (reqFields && reqFields.length) {
      page = page.map(r => Object.fromEntries(reqFields.filter(k => k in r).map(k => [k, r[k]])));
    }
    return {rows: page, total: filtered.length, limit, offset, source: 'file'};
  };

  if (process.env.API_SOURCE === 'files') return fileFallback();

  let url, key;
  try {
    ({url, key} = dbConfig());
  } catch (e) {
    if (e.failClosed) throw e;
    console.error('db query failed, using file', meta.id, e.message);
    return fileFallback();
  }
  const table = meta.id.replace(/-/g, '_');
  const params = [`select=${selectCols.join(',')}`, `order=${orderParts.join(',')}`];
  const orGroups = [];
  let emptyResult = false;

  for (const {col, op, val} of parsedFilters) {
    const cm = colMap.get(col);
    const nonText = isNonTextCol(table, col, cm.type);
    if (op === 'eq') {
      const parts = val.split(',');
      if (cm.type === 'number') {
        const nums = parts.filter(x => x.trim() !== '' && Number.isFinite(Number(x)));
        if (!nums.length) { emptyResult = true; break; }
        params.push(nums.length === 1 ? `${col}=eq.${enc(nums[0].trim())}` : `${col}=in.(${nums.map(x => enc(x.trim())).join(',')})`);
      } else if (cm.type === 'boolean') {
        const bools = parts.map(x => x.trim().toLowerCase()).filter(x => x === 'true' || x === 'false');
        if (!bools.length) { emptyResult = true; break; }
        params.push(bools.length === 1 ? `${col}=eq.${bools[0]}` : `${col}=in.(${bools.join(',')})`);
      } else {
        const mapped = parts.map(p => {
          if (Array.isArray(cm.values)) {
            const hit = cm.values.find(ev => String(ev).toLowerCase() === p.toLowerCase());
            if (hit !== undefined) return String(hit);
          }
          return p;
        });
        params.push(mapped.length === 1 ? `${col}=eq.${enc(mapped[0])}` : `${col}=in.(${mapped.map(x => enc(pgQuote(x))).join(',')})`);
      }
    } else if (op === 'min' || op === 'max') {
      const trimmed = val.trim();
      const n = Number(trimmed);
      if (!trimmed || !Number.isFinite(n)) { emptyResult = true; break; }
      params.push(`${col}=${op === 'min' ? 'gte' : 'lte'}.${enc(n)}`);
    } else if (op === 'from' || op === 'to') {
      params.push(`${col}=${op === 'from' ? 'gte' : 'lte'}.${enc(val)}`);
    } else if (op === 'contains') {
      if (nonText) throw bad(`Column "${col}" does not support _contains.`);
      params.push(`${col}=ilike.${enc('*' + likeEsc(val) + '*')}`);
    } else if (op === 'ne') {
      const parts = val.split(',');
      orGroups.push(parts.length === 1
        ? `${col}.is.null,${col}.neq.${enc(pgQuote(parts[0]))}`
        : `${col}.is.null,${col}.not.in.(${parts.map(x => enc(pgQuote(x))).join(',')})`);
    } else if (op === 'null') {
      const want = val.toLowerCase();
      if (want === 'true') {
        if (nonText) params.push(`${col}=is.null`);
        else orGroups.push(`${col}.is.null,${col}.eq.%22%22`);
      } else if (want === 'false') {
        params.push(`${col}=not.is.null`);
        if (!nonText) params.push(`${col}=neq.`);
      }
    }
  }

  const needle = String(query.q || '').trim();
  if (needle && !emptyResult) {
    const textCols = cols.filter(c => !isNonTextCol(table, c, colMap.get(c).type));
    if (textCols.length) {
      const pat = enc(pgQuote('*' + likeEsc(needle) + '*'));
      orGroups.push(textCols.map(c => `${c}.ilike.${pat}`).join(','));
    }
  }

  if (emptyResult) return {rows: [], total: 0, limit, offset, source: 'database'};

  if (orGroups.length === 1) params.push(`or=(${orGroups[0]})`);
  else if (orGroups.length > 1) params.push(`and=(${orGroups.map(g => `or(${g})`).join(',')})`);

  const qs = params.join('&');
  const out = [];
  let total = null;
  const maxIters = Math.ceil(limit / PAGE);

  try {
    for (let i = 0; i < maxIters && out.length < limit; i++) {
      const curFrom = offset + out.length;
      const curTo = Math.min(offset + limit - 1, curFrom + PAGE - 1);
      const wantCount = curTo - curFrom + 1;
      const r = await fetch(`${url}/rest/v1/${table}?${qs}`, {
        signal: AbortSignal.timeout(8000),
        headers: {apikey: key, Prefer: 'count=exact', Range: `${curFrom}-${curTo}`, 'Range-Unit': 'items'},
      });
      const cr = parseContentRangeTotal(headerOf(r, 'content-range'));
      if (cr !== null) total = cr;
      if (r.status === 416) break;
      if (!r.ok && r.status !== 206) {
        if (r.status === 400) throw bad('Invalid dataset filter or query parameter.');
        throw Object.assign(new Error(`database ${r.status}`), {status: 502});
      }
      const page = await r.json();
      if (!Array.isArray(page) || !page.length) break;
      out.push(...page);
      if (total !== null && offset + out.length >= total) break;
      if (page.length < wantCount) break;
    }
    if (out.length > limit) out.length = limit;
    return {rows: out, total: total !== null ? total : offset + out.length, limit, offset, source: 'database'};
  } catch (e) {
    if (e.failClosed || e.status === 400) throw e;
    console.error('db query failed, using file', meta.id, e.message);
    return fileFallback();
  }
}

// One read from the database's public REST API (same read-only key as above). path is e.g. 'ingest_runs?select=...'.
// Returns {rows, total} (total from Content-Range when count is asked for).
async function rest(path, {count = false, timeout = 8000, headers = {}} = {}) {
  const {url, key} = dbConfig();
  const r = await fetch(`${url}/rest/v1/${path}`, {
    signal: AbortSignal.timeout(timeout),
    headers: {apikey: key, ...(count ? {Prefer: 'count=exact'} : {}), ...headers},
  });
  if (!r.ok && r.status !== 206) throw Object.assign(new Error(`database ${r.status}`), {status: r.status === 400 ? 400 : 502});
  const total = parseContentRangeTotal(headerOf(r, 'content-range'));
  return {rows: await r.json(), total};
}

module.exports = {
  loadFile,
  datasetRows,
  queryDataset,
  rest,
  SITE_URL,
  createLruCache,
  clearCache: () => cache.clear(),
  cacheStats: () => cache.stats(),
  MAX_CACHE_ENTRIES,
  MAX_CACHE_BYTES,
  MAX_ROWS,
};
