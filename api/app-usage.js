// Anonymous daily check-in from the BayCounty.me apps.
//   POST /api/app-usage {platform: 'ios'|'android', version, new, month, week, opens, screens: {name: count}}
// The apps send this at most once a day, and not at all when the resident turns "Share anonymous usage counts" off.
// Only daily totals are kept (api/_app_usage.js): no device id, account, address or IP address is stored.
const {ipOf, rateLimit, sha256} = require('./_gate');
const db = require('./_db');
const U = require('./_app_usage');

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ok: false, error: 'Use POST.'});
  const ip = ipOf(req);
  const rl = await rateLimit('app_usage_ip', sha256('ip|' + ip).slice(0, 24), 3600, 30);
  if (!rl.allowed) {
    res.setHeader('Retry-After', String(Math.max(1, rl.retryAfter || 60)));
    return res.status(429).json({ok: false, error: 'Too many check-ins. Try again later.'});
  }
  let b = req.body; if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = null; } }
  const p = U.parse(b);
  if (!p) return res.status(400).json({ok: false, error: 'platform must be ios or android.'});
  if (!db.hasDb()) return res.status(202).json({ok: true, stored: false});
  try {
    await U.record(p);
    return res.status(200).json({ok: true});
  } catch (e) {
    console.error('app-usage', e.message);
    return res.status(500).json({ok: false, error: 'Couldn’t save the check-in.'});
  }
};
