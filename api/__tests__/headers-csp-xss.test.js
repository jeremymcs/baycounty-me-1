// LaunchGate PR-2B: security headers, hash-pinned CSP, static caching, SRI, and URL scheme sanitization.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ui = require('../_email_ui');

const ROOT = path.join(__dirname, '..', '..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
const headerMap = rule => Object.fromEntries((rule.headers || []).map(h => [h.key, h.value]));

const PDFMAKE_SRI = 'sha384-vseuUuO/VRMn00lXYd5m/Pk4l/7RjMqhXGf6G0RALy+On0txYb39dQsUQDAd7q5L';
const VFS_SRI = 'sha384-nXUiXap6sIVQQCtbYdJPsTOTJwv3rZjOdv8Ckh+3udRCVp3YLpdgHnjpPHD/LaC0';

function extractFn(src, name) {
  const m = src.match(new RegExp(`const ${name} = u => \\{[^\\n]+\\};`));
  assert.ok(m, `expected ${name} helper definition`);
  return vm.runInNewContext(`(${m[0].slice(`const ${name} = `.length, -1)})`);
}

test('vercel.json sets global security headers first and tightens privileged/account/static routes', () => {
  const vercel = JSON.parse(read('vercel.json'));
  assert.ok(Array.isArray(vercel.headers) && vercel.headers.length >= 7);

  // Global rule must come first so route-specific rules override cleanly.
  assert.equal(vercel.headers[0].source, '/(.*)');
  const global = headerMap(vercel.headers[0]);
  assert.equal(global['Strict-Transport-Security'], 'max-age=63072000; includeSubDomains; preload');
  assert.equal(global['X-Content-Type-Options'], 'nosniff');
  assert.equal(global['X-Frame-Options'], 'SAMEORIGIN');
  assert.equal(global['Referrer-Policy'], 'strict-origin-when-cross-origin');
  assert.equal(global['Permissions-Policy'], 'camera=(), microphone=(), geolocation=(self)');
  assert.ok(global['Content-Security-Policy']);
  for (const directive of [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdnjs.cloudflare.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data: blob: https://tile.openstreetmap.org https://*.basemaps.cartocdn.com",
    "connect-src 'self' https://gis.baycountyfl.gov https://hazards.fema.gov https://services1.arcgis.com https://services3.arcgis.com https://api.weather.gov",
    "frame-src 'self'",
    "frame-ancestors 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ]) assert.ok(global['Content-Security-Policy'].includes(directive), `missing global CSP directive: ${directive}`);

  const bySource = new Map(vercel.headers.map(r => [r.source, headerMap(r)]));
  for (const old of ['/admin(.*)', '/finance(.*)', '/staff(.*)'])
    assert.ok(!bySource.has(old), `redundant header rule should be consolidated: ${old}`);

  const priv = bySource.get('/(admin|finance|staff)(.*)');
  assert.ok(priv, 'missing /(admin|finance|staff)(.*) rule');
  assert.equal(priv['X-Robots-Tag'], 'noindex, nofollow');
  assert.equal(priv['Cache-Control'], 'no-store');
  assert.equal(priv['X-Frame-Options'], 'DENY');
  assert.equal(priv['Referrer-Policy'], 'no-referrer');
  assert.equal(priv['Cross-Origin-Resource-Policy'], 'same-origin');

  const privCsp = priv['Content-Security-Policy'];
  assert.ok(privCsp, 'missing privileged CSP');
  assert.match(privCsp, /frame-ancestors 'none'/);
  const scriptSrc = privCsp.split(';').map(s => s.trim()).find(s => s.startsWith('script-src '));
  assert.ok(scriptSrc && !scriptSrc.includes("'unsafe-inline'"), 'privileged script-src must not allow unsafe-inline');

  // Verify the pinned SHA-256 matches every executable inline <script> in admin, finance, and staff.
  for (const page of ['admin', 'finance', 'staff']) {
    const html = read(`site/public/${page}/index.html`);
    const scripts = [...html.matchAll(/<script(\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
    const execInline = scripts.filter(m => {
      const attrs = m[1] || '';
      if (/\bsrc\s*=/i.test(attrs)) return false;
      if (/\btype\s*=\s*["']application\/json["']/i.test(attrs)) return false;
      return m[2].length > 0;
    });
    assert.equal(execInline.length, 1, `${page} expected exactly 1 executable inline script`);
    const hash = 'sha256-' + crypto.createHash('sha256').update(execInline[0][2]).digest('base64');
    assert.ok(scriptSrc.includes(`'${hash}'`), `${page} inline script hash ${hash} not pinned in ${scriptSrc}`);
  }

  const acct = bySource.get('/account(.*)');
  assert.ok(acct, 'missing /account(.*) rule');
  assert.equal(acct['Cache-Control'], 'no-store');
  assert.equal(acct['X-Robots-Tag'], 'noindex, follow');
  assert.equal(acct['X-Frame-Options'], 'DENY');
  assert.equal(acct['Referrer-Policy'], 'no-referrer');
  assert.equal(acct['Cross-Origin-Resource-Policy'], 'same-origin');

  assert.equal(bySource.get('/downloads/(.*)')?.['Access-Control-Allow-Origin'], '*');
  assert.equal(bySource.get('/(photos|og)/(.*)')?.['Cache-Control'], 'public, max-age=86400, stale-while-revalidate=604800');
  assert.equal(bySource.get('/assets/(.*)')?.['Cache-Control'], 'public, max-age=3600, stale-while-revalidate=86400');
  assert.equal(bySource.get('/data/(.*)')?.['Cache-Control'], 'public, max-age=300, stale-while-revalidate=3600');
});

test('client scripts match published assets byte-for-byte and pin pdfmake SRI hashes', () => {
  for (const name of ['realtor.js', 'report.js', 'profile.js', 'staff.js']) {
    const src = fs.readFileSync(path.join(ROOT, 'site', name));
    const pub = fs.readFileSync(path.join(ROOT, 'site', 'public', 'assets', name));
    assert.equal(Buffer.compare(src, pub), 0, `site/${name} and site/public/assets/${name} differ`);
  }

  for (const name of ['realtor.js', 'report.js']) {
    const js = read(`site/${name}`);
    assert.ok(js.includes(PDFMAKE_SRI), `${name} missing pdfmake.min.js SRI hash`);
    assert.ok(js.includes(VFS_SRI), `${name} missing vfs_fonts.min.js SRI hash`);
    assert.match(js, /s\.integrity = integrity; s\.crossOrigin = 'anonymous';/, `${name} load() must set integrity and crossOrigin`);
    assert.match(js, /load\(PDFMAKE,\s*PDFMAKE_SRI\)/, `${name} must pass PDFMAKE_SRI`);
    assert.match(js, /load\(VFS,\s*VFS_SRI\)/, `${name} must pass VFS_SRI`);
  }
});

test('client safeHref and safeImgSrc block dangerous URL schemes and protocol-relative URLs', () => {
  for (const name of ['realtor.js', 'report.js', 'profile.js', 'staff.js']) {
    const js = read(`site/${name}`);
    const safeHref = extractFn(js, 'safeHref');
    assert.equal(safeHref('https://example.gov/doc.pdf'), 'https://example.gov/doc.pdf', name);
    assert.equal(safeHref('http://example.gov/page'), 'http://example.gov/page', name);
    assert.equal(safeHref('/people/jane-doe'), '/people/jane-doe', name);
    for (const bad of [
      'javascript:alert(1)',
      '  JaVaScRiPt:alert(1)',
      'java\tscript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      '//evil.com/path',
      '/\\evil.com/path',
      'mailto:user@example.com',
      '',
      null,
    ]) assert.equal(safeHref(bad), '', `${name} safeHref should block ${JSON.stringify(bad)}`);

    if (name !== 'report.js') {
      const safeImgSrc = extractFn(js, 'safeImgSrc');
      assert.equal(safeImgSrc('https://baycounty.me/photos/a.jpg'), 'https://baycounty.me/photos/a.jpg', name);
      assert.equal(safeImgSrc('http://example.com/a.png'), 'http://example.com/a.png', name);
      assert.equal(safeImgSrc('/photos/a.webp'), '/photos/a.webp', name);
      assert.equal(safeImgSrc('data:image/png;base64,iVBORw0KGgo='), 'data:image/png;base64,iVBORw0KGgo=', name);
      assert.equal(safeImgSrc('data:image/jpeg;base64,/9j/4AAQ'), 'data:image/jpeg;base64,/9j/4AAQ', name);
      assert.equal(safeImgSrc('data:image/webp;base64,UklGRg=='), 'data:image/webp;base64,UklGRg==', name);
      for (const bad of [
        'javascript:alert(1)',
        'data:text/html,<script>alert(1)</script>',
        'data:image/svg+xml;base64,PHN2Zz4=',
        'vbscript:msgbox(1)',
        '//evil.com/x.png',
        '/\\evil.com/x.png',
        '',
        null,
      ]) assert.equal(safeImgSrc(bad), '', `${name} safeImgSrc should block ${JSON.stringify(bad)}`);
    }
  }
});

test('api/_email_ui.js sanitizes href across linkTo, link, footLink, and button while preserving valid links', () => {
  const valid = [
    'https://baycounty.me/admin',
    'http://example.gov/notice',
    'mailto:hello@baycounty.me',
    '/people/pat-perno',
    '#top',
    '{{{RESEND_UNSUBSCRIBE_URL}}}',
    'https://baycounty.me/alerts/manage?t={{{contact.prefs_token|none}}}',
  ];
  for (const u of valid) assert.equal(ui.safeHref(u), u, `valid URL rejected: ${u}`);

  const bad = [
    'javascript:alert(1)',
    '  JAVASCRIPT:alert(1)',
    'java\nscript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    '//evil.com/phish',
    '/\\evil.com/phish',
    '{{{bad}}}javascript:alert(1)',
    '',
    null,
  ];
  for (const u of bad) {
    assert.equal(ui.safeHref(u), '#', `bad URL not neutralized: ${JSON.stringify(u)}`);
    for (const html of [
      ui.a(u, 'Label'),
      ui.link(u, 'Label'),
      ui.footLink(u, 'Label'),
      ui.button(u, 'Label'),
    ]) assert.match(html, /href="#"/, `expected href="#" for ${JSON.stringify(u)} in ${html}`);
  }
});
