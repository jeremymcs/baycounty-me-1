// This week in Bay County: the countywide weekly email (Vercel cron, Mondays). Built from /data/weekly.json
// (site/weekly.py, rebuilt every morning) by weeklyEmail() in _emails.js, the same content as /this-week.
// Default: saves it as a Resend broadcast DRAFT to the weekly list and emails the reviewer. WEEKLY_AUTOSEND=1 sends it.
//   GET /api/weekly with Authorization: Bearer CRON_SECRET          the Monday run
//   ...?test=1                                                      sends one copy to the reviewer only (no draft)
//   ...?home=1                                                      "Your home this week" for residents with an account
// The edition must be this week's (week_of = this Monday). Three Monday runs (?try=1, 2, 3): while the list is stale an
// early run starts the morning refresh again and waits for the next one; only the last run tells the reviewer it failed.
// Each run first checks Resend for this week's broadcast, so the week goes out once however often the route runs.
//   ...?try=3                                                       the last try (a stale list emails the reviewer)
const {WEEKLY, FROM, resend, ensurePrefsProperty, prefsUrl} = require('./_alerts');
const {weeklyEmail} = require('./_emails');
const {SITE_URL} = require('./_data');
const ui = require('./_email_ui');
const LAST_TRY = 3;

// Monday of this week, in Bay County time, as YYYY-MM-DD.
function thisMonday(now = Date.now()) {
  const local = new Date(new Date(now).toLocaleString('en-US', {timeZone: 'America/Chicago'}));
  local.setDate(local.getDate() - ((local.getDay() + 6) % 7));
  return `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, '0')}-${String(local.getDate()).padStart(2, '0')}`;
}

function reviewEmail(kind, {why, id, subject, counts} = {}) {
  const esc = ui.esc;
  if (kind === 'failed') return ui.adminNotice({subject: 'BayCounty.me: This week in Bay County FAILED', kicker: 'Weekly email', tone: 'salmon', icon: 'alert',
    text: `The weekly email did not go out: ${why}.\n\nNothing was sent to subscribers. Check the latest deploy, then run the /api/weekly cron again from Vercel (Settings > Cron Jobs > Run).`,
    eyebrow: 'Weekly email', title: 'The weekly email didn’t run', preheader: why,
    body: ui.p(`This week in Bay County didn’t go out: ${esc(why)}. Nothing was sent to subscribers.`) +
      ui.p('Check the latest deploy, then run the /api/weekly cron again from Vercel (Settings &gt; Cron Jobs &gt; Run).', {size: 14, lh: 21})});
  const c = counts || {};
  return ui.adminNotice({subject: `BayCounty.me: This week in Bay County ready to review`, kicker: 'Review queue', tone: 'amber', icon: 'check',
    text: `This week's email was saved as a draft in Resend (Broadcasts): "${subject}". Review and send it there:\n\nhttps://resend.com/broadcasts${id ? '/' + id : ''}`,
    eyebrow: 'Weekly email', title: 'This week’s email is ready to review', preheader: subject,
    body: ui.p('This week’s email was saved as a draft in Resend. Nothing has gone to subscribers yet.') +
      ui.facts([['Subject', esc(subject)], ['Events', String(c.ev || 0)], ['Meetings', String(c.mt || 0)], ['New votes', String(c.vt || 0)], ['New contracts', String(c.ct || 0)]]) +
      ui.button(`https://resend.com/broadcasts${id ? '/' + id : ''}`, 'Review in Resend') + ui.small(`The same list is on ${ui.link('https://baycounty.me/this-week', 'baycounty.me/this-week')}.`)});
}

async function loadEdition() {
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 15000);
  try {
    const r = await fetch(`${SITE_URL}/data/weekly.json?ts=${Date.now()}`, {signal: ctl.signal});
    if (!r.ok) throw new Error(`weekly.json: HTTP ${r.status}`);
    const ed = await r.json();
    if (!ed || !Array.isArray(ed.rows)) throw new Error('weekly.json has no "rows" list');
    return ed;
  } catch (e) { throw e.name === 'AbortError' ? new Error('weekly.json timed out after 15 seconds') : e; } finally { clearTimeout(timer); }
}

// This week's broadcast, if a run already made it (sent or draft). Broadcasts are named "<subject> (<monday>)".
async function alreadyMade(monday, key) {
  const r = await resend('/broadcasts?limit=100', 'GET', null, key);
  if (!r.ok) throw new Error(`Resend broadcasts list: HTTP ${r.status}`);
  return ((r.body && r.body.data) || []).find(b => b && String(b.name || '').endsWith(`(${monday})`) &&
    (b.segment_id || b.audience_id || WEEKLY[1]) === WEEKLY[1]) || null;
}

module.exports = async (req, res) => {
  if (!require('./_gate').isCronAuthorized(req)) return res.status(401).json({ok: false});
  const key = process.env.RESEND_FULL_KEY;
  if (!key) return res.status(500).json({ok: false, error: 'RESEND_FULL_KEY missing'});
  const reviewer = process.env.DIGEST_REVIEWER || 'hello@fluxlabs.net';
  const test = req.query && req.query.test === '1';
  // ?home=1: the "Your home this week" emails for signed-in residents (api/_account.js). Two Monday runs an hour apart;
  // each account gets the week once. With test=1, only the reviewer's own account (if they have one) gets a copy.
  if (req.query && req.query.home === '1') {
    try { return res.status(200).json({ok: true, home: await require('./_account').weeklyRun(req, {only: test ? reviewer : null})}); }
    catch (e) { console.error('weekly home:', e.message); return res.status(500).json({ok: false, error: 'Home weekly run failed.'}); }
  }
  const attempt = Math.min(LAST_TRY, Math.max(1, parseInt(req.query && req.query.try, 10) || LAST_TRY));
  const fail = async (code, why) => {
    console.error('weekly:', why);
    if (!test) await resend('/emails', 'POST', {from: FROM, to: [reviewer], ...reviewEmail('failed', {why})}, key).catch(() => {});
    return res.status(code).json({ok: false, error: code >= 500 ? 'Weekly email run failed.' : why});
  };
  let ed;
  try { ed = await loadEdition(); } catch (e) { return fail(502, e.message); }
  const monday = thisMonday();
  if (!test) {
    let made;
    try { made = await alreadyMade(monday, key); } catch (e) { return attempt < LAST_TRY ? res.status(503).json({ok: false, waiting: 'Resend broadcasts temporarily unavailable.'}) : fail(502, e.message); }
    if (made) return res.status(200).json({ok: true, skipped: `already made this week (${made.status || 'draft'})`, id: made.id});
  }
  if (ed.week_of !== monday && !test) {
    const why = `the site's weekly list is for the week of ${ed.week_of}, not ${monday} (the morning rebuild may not have deployed)`;
    if (attempt >= LAST_TRY) return fail(409, why);
    let kicked = null;  // start the refresh again; the next try reads the new list
    try { await require('./_github').dispatch('refresh-meetings.yml'); kicked = 'refresh-meetings.yml'; } catch (e) { kicked = `could not start the refresh: ${e.message}`; }
    console.warn('weekly: try', attempt, why, kicked);
    return res.status(202).json({ok: false, waiting: why, try: attempt, refresh: kicked});
  }
  const m = weeklyEmail(ed);
  if (!m) return res.status(200).json({ok: true, skipped: 'nothing this week'});
  if (test) { // one copy to the reviewer, with their own manage link in place of the broadcast placeholders
    const fill = s => s.split('{{{contact.prefs_token|none}}}').join(prefsUrl(reviewer).split('?t=')[1]).split('{{{RESEND_UNSUBSCRIBE_URL}}}').join(prefsUrl(reviewer));
    const r = await resend('/emails', 'POST', {from: FROM, to: [reviewer], reply_to: 'hello@fluxlabs.net', subject: `[Test] ${m.subject}`, html: fill(m.html), text: fill(m.text)}, key);
    return res.status(r.ok ? 200 : 502).json({ok: r.ok, test: true, to: reviewer, id: r.body && r.body.id, error: r.ok ? undefined : 'Resend rejected the test email.'});
  }
  const autosend = process.env.WEEKLY_AUTOSEND === '1';
  await ensurePrefsProperty(key).catch(e => console.error('weekly: prefs property', e.message));
  const r = await resend('/broadcasts', 'POST', {segment_id: WEEKLY[1], from: FROM, reply_to: 'hello@fluxlabs.net', subject: m.subject,
    name: `${m.subject} (${monday})`, html: m.html, text: m.text, send: autosend}, key);
  if (!r.ok) return fail(502, `Resend refused the broadcast: ${JSON.stringify(r.body)}`);
  const id = r.body && r.body.id;
  if (!autosend) await resend('/emails', 'POST', {from: FROM, to: [reviewer], ...reviewEmail('ready', {id, subject: m.subject, counts: m.counts})}, key).catch(e => console.error('weekly: review note', e.message));
  return res.status(200).json({ok: true, autosend, id, subject: m.subject, counts: m.counts});
};
module.exports.thisMonday = thisMonday;
module.exports.reviewEmail = reviewEmail;
