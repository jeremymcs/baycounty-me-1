// The one layout every BayCounty.me email uses, the "Briefing" look (picked 2026-12-04): a solid color band at the top
// says what kind of email it is (navy news, red alert, teal account, amber money/review), a white sheet under it holds
// tight ledger rows with amounts and results lined up on the right, and the footer sits under the sheet. Inter, square-ish
// corners, no icons. Email-safe on purpose: table layout, inline styles, bgcolor on every colored cell, a bulletproof
// button. Dark mode comes from a small <style> block (Apple Mail, iOS Mail and the Outlook apps honor it; Gmail applies
// its own dark tint and ignores it).
// site/email_ui.py is the Python twin for the agenda watcher and the workflow alerts; api/__tests__/email-ui.test.js
// checks the two give the same HTML. Files starting with _ are not routes.
const SITE = 'https://baycounty.me'; // emails always link to the live site
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));

const F = "Inter,'Segoe UI',Helvetica,Arial,sans-serif";
const MONO = "'IBM Plex Mono',Consolas,'Courier New',monospace";
// Light values go inline; the class names carry the dark values (see DARK below).
const C = {bg: '#E9EDF2', card: '#FFFFFF', sunken: '#F3F5F8', ink: '#111827', muted: '#4B5563', faint: '#6B7280', line: '#E5E8EE',
  link: '#1E3A76', btn: '#1E3A76', btnTx: '#FFFFFF', salmon: '#FF8C82', accent: '#1E3A76'};
// Pills: [background, text]. green is for results that passed or things that are fine.
const TONES = {blue: ['#E8EEF8', '#1E3A76'], teal: ['#E3F4F1', '#0F766E'], amber: ['#FDF3DF', '#8A5A0B'], salmon: ['#FCE9E7', '#B3261E'], green: ['#E7F5EC', '#15803D']};
const TONES_DARK = {blue: ['#1C2A40', '#A9C1F0'], teal: ['#0F2E2A', '#5ED0C0'], amber: ['#33270F', '#FFC86B'], salmon: ['#3A1714', '#FF8A80'], green: ['#12301F', '#5FD38A']};
// The top band: [background, second text color]. Titles on it are white.
const BANDS = {blue: ['#1E3A76', '#C9D6F0'], teal: ['#0F766E', '#C5E8E3'], amber: ['#8A5A0B', '#F5E1BF'], salmon: ['#B3261E', '#F8D3CF'], green: ['#15803D', '#CDEBD7']};
const BANDS_DARK = {blue: ['#1B2C4F', '#B7C3DA'], teal: ['#0C3D39', '#A9D6CF'], amber: ['#3D2A0B', '#E8D2AC'], salmon: ['#5C1A16', '#F0C2BD'], green: ['#123B22', '#B5DEC2']};
// Kept so older callers that pass an icon name still work; the Briefing look draws no icons.
const ICONS = ['alert', 'bell', 'calendar', 'chat', 'check', 'dollar', 'file', 'key', 'lock', 'mail', 'megaphone', 'reply', 'search', 'spark', 'vote'];

// [class, property, dark value]. Background classes also get the Outlook.com [data-ogsb] rule, text ones [data-ogsc].
const DARK = [
  ['bc-bg', 'background-color', '#0B0F14'], ['bc-card', 'background-color', '#141A22'], ['bc-sk', 'background-color', '#1A212B'],
  ['bc-btn', 'background-color', '#A9C1F0'], ['bc-ln', 'border-color', '#252E3A'], ['bc-rule', 'border-color', '#A9C1F0'],
  ['bc-ink', 'color', '#E8EDF4'], ['bc-mu', 'color', '#A2ACBA'], ['bc-fa', 'color', '#8590A0'], ['bc-lk', 'color', '#A9C1F0'],
  ['bc-btx', 'color', '#0B0F14'], ['bc-sal', 'color', '#FF8C82'], ['bc-acc', 'color', '#A9C1F0'],
  ...Object.entries(TONES_DARK).flatMap(([t, [bg, fg]]) => [[`bc-tb-${t}`, 'background-color', bg], [`bc-tf-${t}`, 'color', fg], [`bc-tr-${t}`, 'border-color', fg]]),
  ...Object.entries(BANDS_DARK).flatMap(([t, [bg, fg]]) => [[`bc-band-${t}`, 'background-color', bg], [`bc-ob-${t}`, 'color', fg]]),
];
const darkCss = () => {
  const rules = DARK.map(([c, p, v]) => `.${c}{${p}:${v}!important}`).join('');
  const ogs = DARK.filter(([, p]) => p !== 'border-color').map(([c, p, v]) => `[data-${p === 'color' ? 'ogsc' : 'ogsb'}] .${c}{${p}:${v}!important}`).join('');
  return `@media (prefers-color-scheme:dark){${rules}}${ogs}`;
};
const HEAD_CSS = `body{margin:0;padding:0;-webkit-text-size-adjust:100%}a{text-decoration:none}table{border-collapse:separate}` +
  `@media (max-width:620px){.bc-px{padding-left:20px!important;padding-right:20px!important}.bc-h1{font-size:27px!important;line-height:32px!important}` +
  `.bc-out{padding-left:0!important;padding-right:0!important;padding-top:0!important}.bc-sheet{border-radius:0!important}.bc-stat{font-size:22px!important;line-height:26px!important}}` + darkCss();

const tone = t => (TONES[t] ? t : 'blue');
const T = (cls, style) => `<table role="presentation" ${cls ? `class="${cls}" ` : ''}width="100%" cellpadding="0" cellspacing="0" border="0"${style ? ` style="${style}"` : ''}>`;

function p(html, o = {}) {
  return `<p class="${o.muted ? 'bc-mu' : 'bc-ink'}" style="margin:0 0 ${o.mb ?? 14}px 0;${o.center ? 'text-align:center;' : ''}font-family:${F};font-size:${o.size || 15}px;line-height:${o.lh || 24}px;color:${o.muted ? C.muted : C.ink}">${html}</p>`;
}
const small = (html, mb = 0) => p(html, {size: 13, lh: 20, muted: true, mb});

// The colored top band with the wordmark, a kicker on the right, then the eyebrow and title (title may be empty for
// letters, which get a slim navy band with only the wordmark).
function band({tone: t, eyebrow, title, sub}, kicker) {
  t = BANDS[t] ? t : 'blue';
  const [bg, fg2] = BANDS[t];
  const head = `${T()}<tr><td style="font-family:${F};font-size:16px;line-height:20px;font-weight:800;letter-spacing:-0.2px">` +
    `<a href="${SITE}" style="color:#FFFFFF;text-decoration:none">BayCounty<span class="bc-sal" style="color:${C.salmon}">.me</span></a></td>` +
    `<td class="bc-ob-${t}" align="right" style="font-family:${F};font-size:11px;line-height:20px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:${fg2}">${kicker || ''}</td></tr></table>`;
  const body = title ? `<div style="height:26px;line-height:26px;font-size:1px">&nbsp;</div>` +
    (eyebrow ? `<div class="bc-ob-${t}" style="font-family:${F};font-size:12px;line-height:16px;font-weight:700;letter-spacing:1.3px;text-transform:uppercase;color:${fg2};margin-bottom:8px">${eyebrow}</div>` : '') +
    `<div class="bc-h1" style="font-family:${F};font-size:31px;line-height:37px;font-weight:800;letter-spacing:-0.8px;color:#FFFFFF">${title}</div>` +
    (sub ? `<div class="bc-ob-${t}" style="font-family:${F};font-size:15px;line-height:23px;color:${fg2};margin-top:8px">${sub}</div>` : '') : '';
  return `<td class="bc-band-${t} bc-px" bgcolor="${bg}" style="background-color:${bg};padding:${title ? '24px 36px 28px 36px' : '20px 36px'}">${head}${body}</td>`;
}
// Old callers build a hero by itself; it is now the band (layout puts it at the top of the sheet).
const hero = h => `${T()}<tr>${band(h)}</tr></table>`;
const badge = () => '';

const safeHref = href => {
  const s = String(href ?? '').trim();
  if (!s || /[\x00-\x1f\x7f]/.test(s)) return '#';
  if (/^https?:\/\//i.test(s) || /^mailto:/i.test(s) || /^\/(?![\/\\])/.test(s) || s.startsWith('#') || /^\{\{\{[^{}\s]+\}\}\}$/.test(s)) return s;
  return '#';
};
const linkTo = (href, label, cls = 'bc-lk', color = C.link, style = '') => `<a class="${cls}" href="${esc(safeHref(href))}" style="color:${color};text-decoration:none;${style}">${label}</a>`;
const a = (href, label, style = '') => linkTo(href, label, 'bc-lk', C.link, style);
const link = (href, label) => `<a class="bc-lk" href="${esc(safeHref(href))}" style="color:${C.link};text-decoration:underline">${label}</a>`;
const footLink = (href, label) => `<a class="bc-mu" href="${esc(safeHref(href))}" style="color:${C.muted};text-decoration:underline">${label}</a>`;

// A section head: bold caps title and count over a 2px rule, an "All ›" link on the right when given a URL.
// t: 'salmon' draws the rule in alert red; everything else is navy. ic is ignored (kept for old callers).
function section(t, ic, title, count, href) {
  const red = t === 'salmon';
  const rule = red ? `bc-tr-salmon` : 'bc-rule';
  const rc = red ? TONES.salmon[1] : C.link;
  const td = (inner, extra = '') => `<td class="${rule}"${extra} style="padding:0 0 9px 0;border-bottom:2px solid ${rc};font-family:${F};font-size:13px;line-height:18px">${inner}</td>`;
  return `${T('', 'margin:28px 0 0 0')}<tr>` +
    td(`<span class="bc-ink" style="font-weight:800;letter-spacing:1.2px;text-transform:uppercase;color:${C.ink}">${title}</span>${count != null ? ` <span class="bc-fa" style="font-weight:600;color:${C.faint}">${count}</span>` : ''}`) +
    (href ? td(a(href, 'All&nbsp;&rsaquo;', 'font-weight:700'), ' align="right"') : '') + `</tr></table>`;
}

// One ledger row: title (linked when url), a small meta line, a little text, an optional "→" link, and an optional
// right-hand cell (an amount, a result pill).
function item({title, url, meta, text, more, moreUrl, right}) {
  const main = `<div style="font-family:${F};font-size:15px;line-height:22px;font-weight:600">${url ? a(url, title) : `<span class="bc-ink" style="color:${C.ink}">${title}</span>`}</div>` +
    (meta ? `<div class="bc-fa" style="font-family:${F};font-size:12px;line-height:18px;color:${C.faint};margin-top:2px">${meta}</div>` : '') +
    (text ? `<div class="bc-mu" style="font-family:${F};font-size:13px;line-height:20px;color:${C.muted};margin-top:4px">${text}</div>` : '') +
    (more && (moreUrl || url) ? `<div style="font-family:${F};font-size:13px;line-height:18px;font-weight:600;margin-top:6px">${a(moreUrl || url, `${more} &rarr;`)}</div>` : '');
  return `${T()}<tr><td class="bc-ln" valign="top" style="padding:13px 0;border-bottom:1px solid ${C.line}">${main}</td>` +
    (right ? `<td class="bc-ln" valign="top" align="right" style="padding:13px 0 13px 14px;border-bottom:1px solid ${C.line};white-space:nowrap">${right}</td>` : '') + `</tr></table>`;
}

// A big figure for the right cell of a ledger row ("$405,500").
const amount = html => `<span class="bc-ink" style="font-family:${F};font-size:16px;line-height:22px;font-weight:800;letter-spacing:-0.3px;color:${C.ink}">${html}</span>`;

function pill(t, text) {
  t = tone(t);
  return `<span class="bc-tb-${t} bc-tf-${t}" style="display:inline-block;font-family:${F};font-size:12px;line-height:16px;font-weight:700;padding:4px 9px;border-radius:3px;background-color:${TONES[t][0]};color:${TONES[t][1]};white-space:nowrap">${text}</span>`;
}

// A meeting or event row: a small month/day column, the title and time, and the agenda link (or a pill) on the right.
// mon/day are already formatted ("OCT", "28").
function meeting({mon, day, title, time, agendaUrl, pending, linkLabel = 'Read the agenda'}) {
  const short = linkLabel === 'Read the agenda' ? 'Agenda' : linkLabel;
  return `${T()}<tr>` +
    `<td class="bc-ln" width="44" valign="top" style="width:44px;padding:13px 12px 13px 0;border-bottom:1px solid ${C.line}">` +
    `<div class="bc-acc" style="font-family:${F};font-size:11px;line-height:14px;font-weight:700;letter-spacing:1px;color:${C.accent}">${mon}</div>` +
    `<div class="bc-ink" style="font-family:${F};font-size:21px;line-height:24px;font-weight:800;color:${C.ink}">${day}</div></td>` +
    `<td class="bc-ln" valign="top" style="padding:13px 0;border-bottom:1px solid ${C.line}"><div class="bc-ink" style="font-family:${F};font-size:15px;line-height:22px;font-weight:600;color:${C.ink}">${title}</div>` +
    (time ? `<div class="bc-mu" style="font-family:${F};font-size:13px;line-height:19px;color:${C.muted};margin-top:2px">${time}</div>` : '') + `</td>` +
    `<td class="bc-ln" valign="top" align="right" style="padding:13px 0 13px 12px;border-bottom:1px solid ${C.line};white-space:nowrap">` +
    (agendaUrl ? `<span style="font-family:${F};font-size:13px;line-height:22px;font-weight:700">${a(agendaUrl, `${short}&nbsp;&rsaquo;`)}</span>` : pending ? pill('amber', pending) : '') +
    `</td></tr></table>`;
}

// The week at a glance: [[figure, label], ...], 2 to 4 cells.
function stats(cells) {
  cells = (cells || []).filter(Boolean).slice(0, 4);
  if (!cells.length) return '';
  const w = Math.floor(100 / cells.length);
  return `${T('', 'margin:0 0 2px 0')}<tr>` + cells.map(([n, label], i) =>
    `<td class="bc-sk bc-ln" width="${w}%" align="center" bgcolor="${C.sunken}" style="width:${w}%;padding:13px 6px 12px 6px;background-color:${C.sunken};${i ? `border-left:1px solid ${C.line};` : ''}">` +
    `<div class="bc-ink bc-stat" style="font-family:${F};font-size:26px;line-height:30px;font-weight:800;letter-spacing:-0.5px;color:${C.ink}">${n}</div>` +
    `<div class="bc-mu" style="font-family:${F};font-size:12px;line-height:16px;font-weight:600;color:${C.muted};margin-top:3px">${label}</div></td>`).join('') + `</tr></table>`;
}

function button(href, label, o = {}) {
  return `${T('', `margin:${o.mt ?? 8}px 0 ${o.mb ?? 18}px 0`)}<tr><td class="bc-btn" align="center" bgcolor="${C.btn}" style="background-color:${C.btn};border-radius:4px;padding:15px 20px">` +
    `<a class="bc-btx" href="${esc(safeHref(href))}" style="font-family:${F};font-size:15px;line-height:18px;font-weight:700;color:${C.btnTx};text-decoration:none;display:inline-block">${esc(label)}</a></td></tr></table>`;
}

const box = (inner, style) => `${T('', `margin:${style.m}`)}<tr><td class="bc-sk ${style.cls || ''}" ${style.align ? `align="${style.align}" ` : ''}bgcolor="${C.sunken}" style="background-color:${C.sunken};border-radius:4px;${style.s}">${inner}</td></tr></table>`;
const note = html => box(html, {m: '6px 0 16px 0', cls: 'bc-mu', s: `padding:13px 16px;font-family:${F};font-size:13px;line-height:20px;color:${C.muted}`});
// Quoted text (a message, a request). Plain text in, escaped here, line breaks kept.
const quote = text => box(esc(text).replace(/\r?\n/g, '<br>'), {m: '2px 0 18px 0', cls: 'bc-ink', s: `padding:16px 18px;font-family:${F};font-size:14px;line-height:22px;color:${C.ink}`});
const code = c => box(esc(c), {m: '4px 0 18px 0', cls: 'bc-ink', align: 'center', s: `padding:20px 12px;font-family:${MONO};font-size:34px;line-height:40px;letter-spacing:10px;font-weight:600;color:${C.ink}`});

// Label/value rows. Values are HTML (escape them first).
function facts(rows) {
  return `${T('', 'margin:4px 0 16px 0')}` + rows.map(([k, v], i) => {
    const top = i ? `border-top:1px solid ${C.line};` : '';
    return `<tr><td class="bc-fa bc-ln" width="110" valign="top" style="padding:10px 12px 10px 0;${top}font-family:${F};font-size:11px;line-height:20px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:${C.faint}">${k}</td>` +
      `<td class="bc-ink bc-ln" valign="top" style="padding:10px 0;${top}font-family:${F};font-size:14px;line-height:20px;font-weight:500;color:${C.ink};word-break:break-word">${v}</td></tr>`;
  }).join('') + `</table>`;
}

// Rows with a status pill: [[tone, label, html], ...].
function list(rows) {
  return `${T('', 'margin:0 0 16px 0')}` + rows.map(([t, label, html]) =>
    `<tr><td class="bc-ln" style="padding:11px 0;border-bottom:1px solid ${C.line}"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>` +
    `<td valign="top" style="padding:1px 10px 0 0;white-space:nowrap">${pill(t, label)}</td>` +
    `<td class="bc-ink" valign="top" style="font-family:${F};font-size:14px;line-height:21px;color:${C.ink};word-break:break-word">${html}</td></tr></table></td></tr>`).join('') + `</table>`;
}

// Numbered rows ("01 Events / what's in it"): [[title, text], ...].
function steps(rows) {
  return `${T('', 'margin:2px 0 4px 0')}` + rows.map(([title, text], i) =>
    `<tr><td class="bc-lk bc-ln" width="34" valign="top" style="width:34px;padding:12px 0;border-bottom:1px solid ${C.line};font-family:${F};font-size:15px;line-height:22px;font-weight:800;color:${C.link}">${String(i + 1).padStart(2, '0')}</td>` +
    `<td class="bc-ln" valign="top" style="padding:12px 0;border-bottom:1px solid ${C.line}"><div class="bc-ink" style="font-family:${F};font-size:15px;line-height:22px;font-weight:700;color:${C.ink}">${title}</div>` +
    `<div class="bc-mu" style="font-family:${F};font-size:14px;line-height:21px;color:${C.muted}">${text}</div></td></tr>`).join('') + `</table>`;
}

// Two to four label/value pairs side by side under a hairline (Where / From / Posted). Values are HTML.
function across(cells) {
  return `${T('', 'margin:0 0 18px 0')}<tr>` + cells.map(([k, v], i) =>
    `<td class="bc-ln" valign="top" style="padding:12px 0 0 ${i ? 14 : 0}px;border-top:1px solid ${C.line}">` +
    `<div class="bc-fa" style="font-family:${F};font-size:11px;line-height:15px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:${C.faint}">${k}</div>` +
    `<div class="bc-ink" style="font-family:${F};font-size:14px;line-height:20px;font-weight:600;color:${C.ink};margin-top:3px">${v}</div></td>`).join('') + `</tr></table>`;
}

const spacer = h => `<div style="height:${h}px;line-height:${h}px;font-size:1px">&nbsp;</div>`;

// Hidden inbox preview text, padded so the client doesn't pull body text in after it.
const preheader = text => text ? `<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;opacity:0">${esc(text)}${'&#8199;&#65279;&#847; '.repeat(40)}</div>` : '';

const ABOUT = 'BayCounty.me puts Bay County, Florida public records in plain view. Built by Flux Labs in Panama City.';

// The whole email. hero: {tone, eyebrow, title, sub} (icon is ignored) or null (letters: slim navy band). letter: HTML
// for the in-sheet footer used by correspondence. footer: HTML under the sheet. kicker: small label in the band.
function layout({title, preheader: pre, kicker = '', hero: h, body, letter, footer = ABOUT}) {
  const pad = 'padding-left:36px;padding-right:36px';
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="X-UA-Compatible" content="IE=edge">` +
    `<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><title>${esc(title)}</title>` +
    `<!--[if !mso]><!--><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&amp;family=IBM+Plex+Mono:wght@600&amp;display=swap"><!--<![endif]-->` +
    `<!--[if mso]><style>*{font-family:'Segoe UI',Arial,sans-serif!important}</style><![endif]-->` +
    `<style>${HEAD_CSS}</style></head>\n` +
    `<body class="bc-bg" style="margin:0;padding:0;background-color:${C.bg}">${preheader(pre)}\n` +
    `<table class="bc-bg" role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.bg}" style="background-color:${C.bg}"><tr><td class="bc-out" align="center" style="padding:28px 12px 36px 12px">\n` +
    `<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px">\n` +
    `<tr><td><table role="presentation" class="bc-sheet" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-radius:4px;overflow:hidden">\n` +
    `<tr>${band(h || {tone: 'blue'}, kicker)}</tr>\n` +
    `<tr><td class="bc-card bc-px" bgcolor="${C.card}" style="background-color:${C.card};padding-top:${h ? 24 : 28}px;padding-bottom:${letter ? 14 : 22}px;${pad}">${body}</td></tr>\n` +
    (letter ? `<tr><td class="bc-card bc-px bc-mu" bgcolor="${C.card}" style="background-color:${C.card};padding-top:0;padding-bottom:26px;${pad};font-family:${F};font-size:12px;line-height:19px;color:${C.muted}">` +
      `<div class="bc-ln" style="border-top:1px solid ${C.line};padding-top:16px">${letter}</div></td></tr>\n` : '') +
    `</table></td></tr>\n` +
    `<tr><td class="bc-mu bc-px" style="padding:20px 36px 0 36px;font-family:${F};font-size:12px;line-height:19px;color:${C.muted}">${footer}</td></tr>\n` +
    `</table></td></tr></table></body></html>`;
}

// Admin notices share a footer.
const adminFooter = (why = 'Admin notice. Sent to BayCounty.me admins only.') => `${why} ${footLink(`${SITE}/admin`, 'Open admin')}`;

// An admin notice: {subject, html, text}. text is the plain-text part (kept as the old text-only emails had it).
function adminNotice({subject, preheader: pre, kicker, tone: t = 'blue', icon: ic = 'bell', eyebrow, title, body, text, footer}) {
  return {subject, text, html: layout({title: subject, preheader: pre, kicker, hero: {tone: t, icon: ic, eyebrow, title}, body, footer: footer || adminFooter()})};
}

module.exports = {adminNotice, SITE, esc, safeHref, C, F, MONO, TONES, TONES_DARK, BANDS, ICONS, ABOUT, layout, hero, band, badge, section, item, amount, pill, meeting, stats, steps, across, button, note, quote, code,
  facts, list, p, small, a, link, footLink, spacer, preheader, adminFooter, darkCss};
