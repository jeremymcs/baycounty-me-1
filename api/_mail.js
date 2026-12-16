// Public mail viewer (/correspondence, GET /api/v1/mail and /api/v1/mail/{id}): every email between BayCounty.me and
// officials or governments, read-only, start to finish. Four folders:
//   letters   letters to officials and their replies (corr.threads)
//   requests  public records requests and the answers (corr.threads linked from corr.records_requests)
//   sent_in   records a government emailed to its intake address (gov.intake_emails, with what happened to each file)
//   other     other mail to hello@baycounty.me from a government address that isn't part of a conversation yet
// Never included: sign-in codes and links, alerts and digests to residents, mail from outside senders to an intake
// address (dropped unread), and anything not from or to a government. Residents' details are hidden (api/_redact.js);
// officials and staff stay named. Conversations are public by default (migration 0094); one the admin takes down is
// listed with the reason and no messages.
const {redact, shownAddress} = require('./_redact');
const {stripQuoted} = require('./_correspondence');

const err = (msg, status = 400) => Object.assign(new Error(msg), {status, expose: true});
const FREE_MAIL = new Set(['gmail.com', 'yahoo.com', 'outlook.com', 'hotmail.com', 'aol.com', 'icloud.com', 'me.com', 'live.com', 'msn.com', 'comcast.net',
  'att.net', 'bellsouth.net', 'protonmail.com', 'proton.me', 'mail.com', 'ymail.com', 'gmx.com', 'knology.net', 'mchsi.com']);
const FOLDERS = {letters: 'Letters to officials', requests: 'Records requests', sent_in: 'Records sent in', other: 'Other mail from governments'};
const US = 'BayCounty.me';
const domainOf = a => String(a || '').toLowerCase().split('@')[1] || '';
const addrOf = s => { const m = String(s || '').match(/<([^>]+)>/); return (m ? m[1] : String(s || '')).trim().toLowerCase(); };
const nameOf = s => { const m = String(s || '').match(/^\s*"?([^"<]+?)"?\s*</); return m ? m[1].trim() : null; };

// Government domains (addresses on them stay visible) and which government each belongs to.
async function context(q) {
  const safe = p => p.catch(() => []);
  const src = await safe(q(`select lower(s.gov_domain) d, w.name from ingest.sources s left join gov.workspaces w on w.id = s.finance_workspace_id where s.gov_domain is not null`));
  const contacts = await safe(q(`select distinct lower(split_part(email, '@', 2)) d, government name from corr.contacts where email like '%@%'`));
  const rr = await safe(q(`select distinct lower(split_part(recipient_email, '@', 2)) d, government name from corr.records_requests where recipient_email like '%@%'`));
  const govOf = new Map();
  for (const r of [...src, ...contacts, ...rr]) if (r.d && !FREE_MAIL.has(r.d) && !govOf.has(r.d)) govOf.set(r.d, r.name || null);
  const govDomains = new Set([...govOf.keys(), 'baycounty.me']);
  const phrases = await safe(q('select thread_key, phrase from corr.redactions order by id limit 500'));
  return {govDomains, govOf, phrases};
}
const phrasesFor = (ctx, keys) => ctx.phrases.filter(p => !p.thread_key || keys.includes(p.thread_key)).map(p => p.phrase);
const isGov = (ctx, addr) => Boolean(shownAddress(addr, ctx.govDomains)) && domainOf(addr) !== 'baycounty.me';
const govFor = (ctx, addr) => { const d = domainOf(addr); for (const [k, v] of ctx.govOf) if (d === k || d.endsWith('.' + k)) return v; return null; };

async function schemaTables(q) {
  const [r] = await q(`select to_regclass('corr.threads') is not null has_corr,
    to_regclass('corr.records_requests') is not null has_rr,
    to_regclass('corr.messages') is not null has_msg,
    to_regclass('gov.intake_emails') is not null has_intake,
    to_regclass('gov.workspaces') is not null has_ws`).catch(() => [{}]);
  return r || {};
}

const DOMAIN_EXPR = `split_part(lower(trim(both ' ' from coalesce(substring(m.from_addr from '<([^>]+)>'), m.from_addr))), '@', 2)`;

function buildMailSources(t) {
  const parts = [];
  if (t.has_corr) {
    parts.push(`select
      'c' || t.id as id,
      ${t.has_rr ? "case when rr.status is not null then 'requests' else 'letters' end" : "'letters'"} as folder,
      t.subject,
      t.government,
      coalesce(nullif(concat_ws(', ', nullif(t.official_name, ''), nullif(t.official_seat, '')), ''), t.government) as "with",
      t.created_at as started_at,
      t.last_at,
      case when t.published then (select count(*)::int from corr.messages m where m.thread_id = t.id) else 0 end as messages,
      (select count(*)::int from corr.messages m where m.thread_id = t.id and m.direction = 'in') as replies,
      case when t.published then (select coalesce(sum(jsonb_array_length(m.attachments)), 0)::int from corr.messages m where m.thread_id = t.id) else 0 end as files,
      ${t.has_rr ? 'coalesce(rr.status, t.status)' : 't.status'} as status,
      case when t.published then null else t.hidden_reason end as hidden_reason,
      case when (select m.direction from corr.messages m where m.thread_id = t.id order by m.at desc limit 1) = 'in'
        then coalesce(nullif(t.official_name, ''), 'Reply') else '${US}' end as last_from,
      case when t.published then (select m.body_text from corr.messages m where m.thread_id = t.id order by m.at desc limit 1) else null end as raw_text,
      null::text as from_addr,
      null::text as decision
    from corr.threads t
    ${t.has_rr ? 'left join corr.records_requests rr on rr.thread_id = t.id' : ''}
    where t.published or t.hidden_reason is not null`);
  }
  if (t.has_intake) {
    parts.push(`select
      'e' || e.id as id,
      'sent_in' as folder,
      case when e.decision = 'accepted' then coalesce(nullif(e.subject, ''), '(no subject)')
           else 'Not accepted: sender isn’t on the allowed list' end as subject,
      ${t.has_ws ? 'w.name' : 'null::text'} as government,
      ${t.has_ws ? "case when w.name is not null then 'Staff, ' || w.name else e.sender end" : 'e.sender'} as "with",
      coalesce(e.received_at, e.logged_at) as started_at,
      coalesce(e.finished_at, e.logged_at) as last_at,
      1 + case when e.notice_sent then 1 else 0 end as messages,
      0::int as replies,
      case when e.decision = 'accepted' then jsonb_array_length(e.attachments)::int else 0 end as files,
      e.decision as status,
      null::text as hidden_reason,
      case when e.notice_sent then '${US}'
           else ${t.has_ws ? "case when w.name is not null then 'Staff, ' || w.name else 'Staff' end" : "'Staff'"} end as last_from,
      case when e.decision = 'accepted' then e.body_text else 'Not opened.' end as raw_text,
      null::text as from_addr,
      e.decision
    from gov.intake_emails e
    ${t.has_ws ? 'left join gov.workspaces w on w.id = e.workspace_id' : ''}
    where e.decision in ('accepted', 'refused')`);
  }
  if (t.has_msg) {
    parts.push(`select
      'm' || m.id as id,
      'other' as folder,
      coalesce(nullif(m.subject, ''), '(no subject)') as subject,
      (select gd.name from dom gd where ${DOMAIN_EXPR} = gd.d or ${DOMAIN_EXPR} like ('%.' || gd.d) limit 1) as government,
      m.from_addr as "with",
      m.at as started_at,
      m.at as last_at,
      1::int as messages,
      0::int as replies,
      jsonb_array_length(m.attachments)::int as files,
      null::text as status,
      null::text as hidden_reason,
      m.from_addr as last_from,
      m.body_text as raw_text,
      m.from_addr as from_addr,
      null::text as decision
    from corr.messages m
    where m.thread_id is null and m.direction = 'in'
      and ${DOMAIN_EXPR} <> 'baycounty.me'
      and exists (select 1 from dom gd where ${DOMAIN_EXPR} = gd.d or ${DOMAIN_EXPR} like ('%.' || gd.d))`);
  }
  return parts;
}

/* ---------- the list ---------- */
async function list(q, {folder = '', government = '', q: needle = '', page = 1} = {}) {
  const ctx = await context(q);
  const t = await schemaTables(q);
  const sources = buildMailSources(t);
  const size = 50, p = Math.max(1, parseInt(page, 10) || 1);
  const note = 'Every email between BayCounty.me and officials or governments, read-only. Residents’ email addresses, phone numbers and street addresses are hidden; officials and government staff are named. Sign-in codes and links are never included.';
  if (!sources.length) {
    return {folders: Object.entries(FOLDERS).map(([id, label]) => ({id, label, count: 0})), total: 0, governments: [],
      matched: 0, page: p, pages: 1, threads: [], note};
  }
  const domJson = JSON.stringify([...ctx.govOf.entries()].filter(([d]) => d !== 'baycounty.me').map(([d, name]) => ({d, name})));
  const trimNeedle = String(needle || '').trim();
  const likeNeedle = trimNeedle ? '%' + trimNeedle.replace(/[\\%_]/g, '\\$&') + '%' : '';
  const offset = (p - 1) * size;
  const [agg] = await q(`
    with dom as (select d, name from jsonb_to_recordset($1::jsonb) as x(d text, name text)),
    base as (${sources.join(' union all ')}),
    filtered as (
      select * from base
      where ($2 = '' or folder = $2)
        and ($3 = '' or government = $3)
        and ($4 = '' or (coalesce(subject, '') || ' ' || coalesce("with", '') || ' ' || coalesce(government, '') || ' ' || coalesce(raw_text, '')) ilike $4 escape '\\')
    )
    select
      (select coalesce(jsonb_object_agg(folder, c), '{}'::jsonb) from (select folder, count(*)::int c from base group by folder) f) as folder_counts,
      (select count(*)::int from base) as total_count,
      (select coalesce(array_agg(distinct government order by government) filter (where government is not null), '{}') from base) as governments,
      (select count(*)::int from filtered) as matched_count,
      (select coalesce(jsonb_agg(row_to_json(pg) order by pg.last_at desc, pg.id desc), '[]'::jsonb) from (
        select * from filtered order by last_at desc, id desc limit $5 offset $6
      ) pg) as page_rows`,
  [domJson, String(folder || ''), String(government || ''), likeNeedle, size, offset]);

  const counts = (agg && agg.folder_counts) || {};
  const total = (agg && agg.total_count) || 0;
  const governments = (agg && agg.governments) || [];
  const matched = (agg && agg.matched_count) || 0;
  const pageRows = (agg && agg.page_rows) || [];

  const snip = (txt, keys) => redact(stripQuoted(txt || '').text, {govDomains: ctx.govDomains, phrases: phrasesFor(ctx, keys)}).replace(/\s+/g, ' ').trim().slice(0, 160);
  const threads = pageRows.map(r => {
    const isHidden = r.id.startsWith('c') && r.hidden_reason !== null;
    const snippet = isHidden ? '' : (r.id.startsWith('e') && r.decision !== 'accepted' ? 'Not opened.' : snip(r.raw_text, [r.id]));
    const who = r.from_addr ? (nameOf(r.from_addr) || addrOf(r.from_addr)) : r.with;
    const lastFrom = r.from_addr ? (nameOf(r.from_addr) || addrOf(r.from_addr)) : r.last_from;
    return {
      id: r.id, folder: r.folder, subject: r.subject, government: r.government, with: who,
      started_at: r.started_at, last_at: r.last_at, messages: r.messages, replies: r.replies, files: r.files,
      status: r.status, hidden_reason: r.hidden_reason, last_from: lastFrom, snippet,
    };
  });
  return {folders: Object.entries(FOLDERS).map(([id, label]) => ({id, label, count: Number(counts[id] || 0)})), total, governments,
    matched, page: p, pages: Math.max(1, Math.ceil(matched / size)), threads, note};
}

/* ---------- one conversation ---------- */
function attachmentsOf(list) {
  return (list || []).map(a => ({name: a.filename || a.name || 'file', size: a.size ?? null, type: a.content_type || null, sha256: a.sha256 || null,
    note: a.skipped || (a.duplicate ? 'Already received earlier (same fingerprint)' : null)}));
}

const ACTION_TEXT = {
  file_received: 'File received', file_preview: 'File read, waiting for staff to confirm it', file_committed: 'Staff confirmed it’s the right file; imported',
  file_received_status: 'Staff confirmed it’s the right file', file_held: 'Held for review', file_published: 'Published on BayCounty.me', file_unpublished: 'Taken off the site',
  file_withdrawn: 'Withdrawn by the government', file_replaced: 'Replaced by a newer file', review_publish: 'Published after review', review_hold: 'Kept off the site after review',
};
function eventText(a) {
  if (a.action === 'file_checked') {
    const c = (a.detail && a.detail.counts) || {};
    const st = a.detail && a.detail.status;
    return `Checked against our own records: ${c.match || 0} matched, ${(c.mismatch || 0) + (c.missing || 0)} didn’t match or missing, ${c.unconfirmed || 0} couldn’t be confirmed` +
      (st === 'verified' ? '. Everything matched.' : '. Waiting for review.');
  }
  if (a.action === 'file_received' && a.detail && a.detail.status) return ACTION_TEXT.file_received_status;
  return ACTION_TEXT[a.action] || null;
}

async function threadNeighbours(q, ctx, key, lastAt) {
  if (!lastAt) return {newer: null, older: null};
  const t = await schemaTables(q);
  const ts = new Date(lastAt).toISOString();
  const domJson = JSON.stringify([...ctx.govOf.entries()].filter(([d]) => d !== 'baycounty.me').map(([d, name]) => ({d, name})));
  const newerCand = [];
  const olderCand = [];
  const run = [];
  if (t.has_corr) {
    run.push(
      q(`select 'c' || id as id, last_at from corr.threads
         where (published or hidden_reason is not null)
           and (last_at > $1::timestamptz or (last_at = $1::timestamptz and 'c' || id > $2))
         order by last_at asc, ('c' || id) asc limit 1`, [ts, key]).then(r => r[0] && newerCand.push(r[0])).catch(() => {}),
      q(`select 'c' || id as id, last_at from corr.threads
         where (published or hidden_reason is not null)
           and (last_at < $1::timestamptz or (last_at = $1::timestamptz and 'c' || id < $2))
         order by last_at desc, ('c' || id) desc limit 1`, [ts, key]).then(r => r[0] && olderCand.push(r[0])).catch(() => {})
    );
  }
  if (t.has_intake) {
    run.push(
      q(`select 'e' || id as id, coalesce(finished_at, logged_at) as last_at from gov.intake_emails
         where decision in ('accepted', 'refused')
           and (coalesce(finished_at, logged_at) > $1::timestamptz or (coalesce(finished_at, logged_at) = $1::timestamptz and 'e' || id > $2))
         order by coalesce(finished_at, logged_at) asc, ('e' || id) asc limit 1`, [ts, key]).then(r => r[0] && newerCand.push(r[0])).catch(() => {}),
      q(`select 'e' || id as id, coalesce(finished_at, logged_at) as last_at from gov.intake_emails
         where decision in ('accepted', 'refused')
           and (coalesce(finished_at, logged_at) < $1::timestamptz or (coalesce(finished_at, logged_at) = $1::timestamptz and 'e' || id < $2))
         order by coalesce(finished_at, logged_at) desc, ('e' || id) desc limit 1`, [ts, key]).then(r => r[0] && olderCand.push(r[0])).catch(() => {})
    );
  }
  if (t.has_msg) {
    run.push(
      q(`with dom as (select d from jsonb_to_recordset($3::jsonb) as x(d text))
         select 'm' || m.id as id, m.at as last_at from corr.messages m
         where m.thread_id is null and m.direction = 'in'
           and ${DOMAIN_EXPR} <> 'baycounty.me'
           and exists (select 1 from dom gd where ${DOMAIN_EXPR} = gd.d or ${DOMAIN_EXPR} like ('%.' || gd.d))
           and (m.at > $1::timestamptz or (m.at = $1::timestamptz and 'm' || m.id > $2))
         order by m.at asc, ('m' || m.id) asc limit 1`, [ts, key, domJson]).then(r => r[0] && newerCand.push(r[0])).catch(() => {}),
      q(`with dom as (select d from jsonb_to_recordset($3::jsonb) as x(d text))
         select 'm' || m.id as id, m.at as last_at from corr.messages m
         where m.thread_id is null and m.direction = 'in'
           and ${DOMAIN_EXPR} <> 'baycounty.me'
           and exists (select 1 from dom gd where ${DOMAIN_EXPR} = gd.d or ${DOMAIN_EXPR} like ('%.' || gd.d))
           and (m.at < $1::timestamptz or (m.at = $1::timestamptz and 'm' || m.id < $2))
         order by m.at desc, ('m' || m.id) desc limit 1`, [ts, key, domJson]).then(r => r[0] && olderCand.push(r[0])).catch(() => {})
    );
  }
  await Promise.all(run);
  const cmp = (a, b) => (new Date(a.last_at) - new Date(b.last_at)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  newerCand.sort(cmp);
  olderCand.sort((a, b) => cmp(b, a));
  return {newer: newerCand[0] ? newerCand[0].id : null, older: olderCand[0] ? olderCand[0].id : null};
}

async function thread(q, id) {
  const m = String(id || '').match(/^([cem])(\d{1,12})$/);
  if (!m) throw err('Unknown conversation.', 404);
  const ctx = await context(q);
  const key = m[1] + m[2], n = Number(m[2]);
  const R = (t, extra = []) => redact(t, {govDomains: ctx.govDomains, phrases: phrasesFor(ctx, [key, ...extra])});
  let out;

  if (m[1] === 'c') {
    const [t] = await q(`select t.*, rr.status rr_status, rr.subject rr_subject from corr.threads t left join corr.records_requests rr on rr.thread_id = t.id where t.id = $1`, [n]);
    if (!t || (!t.published && !t.hidden_reason)) throw err('Unknown conversation.', 404);
    const official = {name: t.official_name || null, role: [t.official_seat, t.government].filter(Boolean).join(', ') || null};
    const head = {id: key, folder: t.rr_status ? 'requests' : 'letters', subject: t.subject, government: t.government, status: t.rr_status || t.status,
      participants: [{name: US, role: 'Independent public-records site'}, official], started_at: t.created_at, last_at: t.last_at};
    if (!t.published) return {...head, hidden_reason: t.hidden_reason, items: []};
    const msgs = await q(`select id, direction, from_addr, to_addr, cc, subject, body_text, message_id, in_reply_to, status, attachments, at from corr.messages where thread_id = $1 order by at, id limit 500`, [n]);
    const officialAddr = String(t.email || '').toLowerCase();
    out = {...head, items: msgs.map(x => {
      const mk = 'm' + x.id;
      const from = x.direction === 'out' ? {name: US, role: null}
        : addrOf(x.from_addr) === officialAddr ? official
        : {name: nameOf(x.from_addr) && isGov(ctx, addrOf(x.from_addr)) ? nameOf(x.from_addr) : null, address: shownAddress(addrOf(x.from_addr), ctx.govDomains),
          role: govFor(ctx, addrOf(x.from_addr)) || (isGov(ctx, addrOf(x.from_addr)) ? null : 'Someone else (address hidden)')};
      const shown = x.direction === 'in' ? stripQuoted(x.body_text || '') : {text: x.body_text || '', quoted: false};
      return {type: 'message', id: mk, direction: x.direction, from, to: x.direction === 'out' ? [official] : [{name: US}], at: x.at, subject: x.subject,
        text: R(shown.text, [mk]), quoted: shown.quoted ? R(String(x.body_text || '').slice(shown.text.length).trim(), [mk]) : null,
        attachments: attachmentsOf(x.attachments), delivery: x.direction === 'out' ? x.status : null, message_id: x.message_id || null, in_reply_to: x.in_reply_to || null};
    })};
  } else if (m[1] === 'e') {
    const [e] = await q(`select e.*, w.name government from gov.intake_emails e left join gov.workspaces w on w.id = e.workspace_id where e.id = $1 and e.decision in ('accepted', 'refused')`, [n]);
    if (!e) throw err('Unknown conversation.', 404);
    const staff = {name: e.government ? `Staff, ${e.government}` : 'Government staff', address: shownAddress(e.sender, ctx.govDomains), role: e.government};
    const intake = {name: `${US} records intake`, address: e.intake_address || (e.recipients || [])[0] || null};
    const ok = e.decision === 'accepted';
    const files = attachmentsOf(ok ? e.attachments : []);
    const items = [{type: 'message', id: 'e' + e.id, direction: 'in', from: staff, to: [intake], at: e.received_at || e.logged_at, sent_at: e.sent_at,
      subject: ok ? e.subject || '(no subject)' : null, text: ok ? R(e.body_text || '') : null,
      not_opened: ok ? null : 'Not opened: this address isn’t on the government’s list of who may send records, so nothing in the email was read or kept.',
      attachments: files, message_id: e.message_id || null, logged_at: e.logged_at}];
    if (e.notice_sent && e.notice_text) items.push({type: 'message', id: 'e' + e.id + 'r', direction: 'out', from: {name: US}, to: [staff], at: e.finished_at,
      subject: `Not accepted: records for ${e.government || 'your government'}`, text: R(e.notice_text), attachments: []});
    const shas = files.map(f => f.sha256).filter(Boolean);
    const trail = shas.length ? await q(`select id, at, action, detail, hash from gov.audit_log where file_sha256 = any($1::text[]) and action not in ('email_logged', 'email_finished') order by id limit 500`, [shas]).catch(() => []) : [];
    const seen = new Set();
    for (const a of trail) {
      const text = eventText(a);
      const k = text + '|' + (a.detail && a.detail.name || '');
      if (!text || seen.has(k)) continue;
      seen.add(k);
      items.push({type: 'event', at: a.at, text, file: (a.detail && a.detail.name) || null, hash: a.hash});
    }
    out = {id: key, folder: 'sent_in', subject: items[0].subject || 'Not accepted: sender isn’t on the allowed list', government: e.government, status: e.decision,
      participants: [staff, intake], started_at: items[0].at, last_at: e.finished_at || e.logged_at, items: items.sort((a, b) => new Date(a.at) - new Date(b.at))};
  } else {
    const [x] = await q(`select id, from_addr, to_addr, subject, body_text, message_id, attachments, at from corr.messages where id = $1 and thread_id is null and direction = 'in'`, [n]);
    if (!x || !isGov(ctx, addrOf(x.from_addr))) throw err('Unknown conversation.', 404);
    const g = govFor(ctx, addrOf(x.from_addr));
    const from = {name: nameOf(x.from_addr), address: addrOf(x.from_addr), role: g};
    const shown = stripQuoted(x.body_text || '');
    out = {id: key, folder: 'other', subject: x.subject || '(no subject)', government: g, status: null, participants: [from, {name: US}], started_at: x.at, last_at: x.at,
      items: [{type: 'message', id: key, direction: 'in', from, to: [{name: US}], at: x.at, subject: x.subject, text: R(shown.text), quoted: shown.quoted ? R(String(x.body_text || '').slice(shown.text.length).trim()) : null,
        attachments: attachmentsOf(x.attachments), message_id: x.message_id || null}]};
  }
  const {newer, older} = await threadNeighbours(q, ctx, key, out.last_at);
  return {...out, newer, older};
}

module.exports = {list, thread, FOLDERS, eventText};
