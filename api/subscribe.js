// POST /api/subscribe {email, govs:[...]} or {email, rule: {type, params}} -> sends a confirmation link (double opt-in).
// Guards: same-origin Origin (or Referer) required; honeypot + fill time; 5 sign-ups/hour per connection (per instance);
// at most one confirmation email per address every 10 minutes (database-backed, see _alerts.claimConfirmSend).
const {LISTS, FROM, SITE, makeToken, resend, sameOrigin, claimConfirmSend} = require('./_alerts');
const {ipOf, rateLimit, sha256} = require('./_gate');
module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'GET') return res.status(200).json({ready: !!(process.env.ALERTS_SECRET && process.env.RESEND_FULL_KEY)});
  if (req.method !== 'POST') return res.status(405).json({ok: false, error: 'Method not allowed'});
  if (!sameOrigin(req)) return res.status(403).json({ok: false, error: 'Forbidden'});
  const ip = ipOf(req), now = Date.now();
  const rl = await rateLimit('subscribe_ip', sha256('ip|' + ip).slice(0, 24), 3600, 5);
  if (!rl.allowed) {
    res.setHeader('Retry-After', String(Math.max(1, rl.retryAfter || 60)));
    return res.status(429).json({ok: false, error: 'Too many sign-ups from this connection. Try again later.'});
  }
  let b = req.body; if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = {}; } } b = b || {};
  if (b.website || !b.t || now - Number(b.t) < 2000) return res.status(200).json({ok: true});
  const email = String(b.email || '').trim().toLowerCase().slice(0, 200);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ok: false, error: 'Please enter a valid email address.'});
  // Two kinds of sign-up: weekly digests ({govs}) or one rule alert ({rule: {type, params}}, see _rules.js).
  let tok, what, govNames;
  if (b.rule) {
    const {validate, describe} = require('./_rules');
    const v = validate(b.rule.type, b.rule.params || {});
    if (!v.ok) return res.status(400).json({ok: false, error: v.error});
    if (!require('./_db').hasDb()) return res.status(500).json({ok: false, error: 'Alerts aren’t set up yet. Please try again soon.'});
    tok = () => makeToken(email, [], {kind: 'rule', r: v.type, p: v.params});
    what = describe(v.type, v.params);
  } else {
    // 'week' is the countywide weekly email; the other keys are governments (_alerts.LISTS)
    const govs = [...new Set((Array.isArray(b.govs) ? b.govs : []).filter(g => LISTS[g]))];
    if (!govs.length) return res.status(400).json({ok: false, error: 'Pick the weekly email or at least one government to follow.'});
    tok = () => makeToken(email, govs);
    govNames = govs.map(g => LISTS[g][0]);
    what = govs.length === 1 && govs[0] === 'week' ? 'the weekly email This week in Bay County' : 'weekly BayCounty.me updates for ' + govNames.join(', ');
  }
  if (!(process.env.RESEND_FULL_KEY || process.env.RESEND_API_KEY) || !process.env.ALERTS_SECRET) return res.status(500).json({ok: false, error: 'Alerts aren’t set up yet. Please try again soon.'});
  // Cooldown: answer the same way whether or not an email goes out, so the form can't be used to probe addresses.
  if (!(await claimConfirmSend(email))) { return res.status(200).json({ok: true}); }
  const link = `${SITE}/api/confirm?t=${tok()}`;
  const {subject, html, text} = require('./_emails').confirmEmail({what, isRule: !!b.rule, link, govs: govNames});
  const r = await resend('/emails', 'POST', {from: FROM, to: [email], subject, html, text}, (process.env.RESEND_FULL_KEY || process.env.RESEND_API_KEY));
  if (!r.ok) { console.error('confirm send', r.status, JSON.stringify(r.body)); return res.status(502).json({ok: false, error: 'We couldn’t send the confirmation email. Please try again.'}); }
  return res.status(200).json({ok: true});
};
