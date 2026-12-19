// Turns an uploaded file (CSV, TSV or Excel) into a grid of cells and finds the header row.
// Pure Node built-ins only (node:zlib for .xlsx ZIP decompression). No external deps, filesystem, network or DB access.
const zlib = require('node:zlib');

// RFC 4180 CSV with quoted fields, doubled quotes and embedded newlines. The delimiter is guessed from the first lines.
function sniffDelimiter(text) {
  const head = text.split(/\r?\n/).slice(0, 10).join('\n');
  let best = ',', bestN = -1;
  for (const d of [',', '\t', ';', '|']) {
    const n = head.split(d).length - 1;
    if (n > bestN) { best = d; bestN = n; }
  }
  return best;
}

function parseCsv(text, delimiter) {
  text = String(text).replace(/^﻿/, '');
  const d = delimiter || sniffDelimiter(text);
  const rows = [];
  let row = [], cell = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; } else inQ = false;
      } else cell += c;
    } else if (c === '"' && cell === '') inQ = true;
    else if (c === d) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.map(r => r.map(v => v.trim())).filter(r => r.some(v => v !== ''));
}

// Excel: every sheet is read; the one with the most non-empty rows wins. Dates come back as Date objects,
// formulas as their cached result, rich text as plain text.
function cellValue(v) {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v;
  if (typeof v === 'object') {
    if ('result' in v) return cellValue(v.result);
    if (Array.isArray(v.richText)) return v.richText.map(t => t.text).join('');
    if ('text' in v) return String(v.text);
    if ('error' in v) return '';
    return '';
  }
  return v;
}

const MAX_ZIP_BYTES = 50 * 1024 * 1024;
const MAX_ENTRIES = 500;
const MAX_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_RATIO = 500;

const xlsxErr = (msg, status = 400) => Object.assign(new Error(msg), {status});

function readZipEntries(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length < 22) throw xlsxErr('Invalid .xlsx file (too small).');
  if (buf.length > MAX_ZIP_BYTES) throw xlsxErr('The .xlsx file exceeds the maximum allowed size.', 413);

  const minOff = Math.max(0, buf.length - 65557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= minOff; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50 && i + 22 + buf.readUInt16LE(i + 20) === buf.length) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw xlsxErr('Invalid .xlsx file (corrupt ZIP directory).');

  const diskNo = buf.readUInt16LE(eocd + 4);
  const cdDisk = buf.readUInt16LE(eocd + 6);
  const diskEntries = buf.readUInt16LE(eocd + 8);
  const totalEntries = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);

  if (diskNo !== 0 || cdDisk !== 0 || diskEntries !== totalEntries) throw xlsxErr('Invalid .xlsx file (multi-disk ZIP not supported).');
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw xlsxErr('ZIP64 .xlsx files are not supported.');
  if (totalEntries > MAX_ENTRIES) throw xlsxErr('The .xlsx file contains too many ZIP entries.', 413);
  if (cdOffset + cdSize > eocd) throw xlsxErr('Invalid .xlsx file (corrupt central directory bounds).');

  const entries = new Map();
  const entriesLower = new Map();
  let pos = cdOffset;
  let totalDeclared = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > cdOffset + cdSize || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw xlsxErr('Invalid .xlsx file (corrupt central directory entry).');
    }
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const crc = buf.readUInt32LE(pos + 16);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);

    if (pos + 46 + nameLen + extraLen + commentLen > cdOffset + cdSize) {
      throw xlsxErr('Invalid .xlsx file (truncated central directory entry).');
    }
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
      throw xlsxErr('ZIP64 .xlsx files are not supported.');
    }

    const rawName = buf.toString((flags & 0x0800) ? 'utf8' : 'latin1', pos + 46, pos + 46 + nameLen);
    pos += 46 + nameLen + extraLen + commentLen;

    const name = rawName.replace(/\\/g, '/');
    if (!name || name.startsWith('/') || name.includes('\0') || name.split('/').includes('..')) {
      throw xlsxErr('Unsafe path in .xlsx archive.');
    }
    if (uncompSize > MAX_ENTRY_BYTES) throw xlsxErr('An entry in the .xlsx file exceeds the size limit.', 413);
    totalDeclared += uncompSize;
    if (totalDeclared > MAX_TOTAL_BYTES) throw xlsxErr('The .xlsx file total uncompressed size exceeds the safety limit.', 413);

    if (name.endsWith('/')) continue;
    const rec = {name, flags, method, crc, compSize, uncompSize, localOffset};
    entries.set(name, rec);
    entriesLower.set(name.toLowerCase(), rec);
  }
  if (pos !== cdOffset + cdSize) throw xlsxErr('Invalid .xlsx file (central directory size mismatch).');

  const cache = new Map();
  let totalActual = 0;

  function readEntry(target) {
    const rec = entries.get(target) || entriesLower.get(target.toLowerCase());
    if (!rec) return null;
    if (cache.has(rec.name)) return cache.get(rec.name);

    if (rec.flags & 1) throw xlsxErr('Encrypted or password-protected .xlsx files cannot be read.');
    if (rec.localOffset + 30 > cdOffset || buf.readUInt32LE(rec.localOffset) !== 0x04034b50) {
      throw xlsxErr('Invalid .xlsx file (corrupt local file header).');
    }
    const lNameLen = buf.readUInt16LE(rec.localOffset + 26);
    const lExtraLen = buf.readUInt16LE(rec.localOffset + 28);
    const dataStart = rec.localOffset + 30 + lNameLen + lExtraLen;
    const dataEnd = dataStart + rec.compSize;
    if (dataEnd > cdOffset) throw xlsxErr('Invalid .xlsx file (entry extends past archive).');

    const remaining = MAX_TOTAL_BYTES - totalActual;
    const limit = Math.min(MAX_ENTRY_BYTES, remaining);
    if (limit < 0) throw xlsxErr('The .xlsx file exceeds the total decompressed size limit.', 413);

    let out;
    if (rec.method === 0) {
      if (rec.compSize !== rec.uncompSize || rec.compSize > limit) {
        throw xlsxErr('Invalid or oversized stored entry in .xlsx file.', rec.compSize > limit ? 413 : 400);
      }
      out = Buffer.from(buf.subarray(dataStart, dataEnd));
    } else if (rec.method === 8) {
      if (rec.compSize === 0 && rec.uncompSize > 0) throw xlsxErr('Corrupt compressed entry in .xlsx file.');
      try {
        out = zlib.inflateRawSync(buf.subarray(dataStart, dataEnd), {maxOutputLength: limit});
      } catch (e) {
        if (e && (e.code === 'ERR_BUFFER_TOO_LARGE' || e.name === 'RangeError')) {
          throw xlsxErr('The .xlsx file expands beyond the safety size limit.', 413);
        }
        throw xlsxErr('Corrupt deflate stream in .xlsx file.');
      }
      if (out.length > 1024 * 1024 && rec.compSize > 0 && (out.length / rec.compSize) > MAX_RATIO) {
        throw xlsxErr('The .xlsx file compression ratio exceeds the safety limit.', 413);
      }
    } else {
      throw xlsxErr(`Unsupported ZIP compression method (${rec.method}) in .xlsx file.`);
    }

    if (out.length !== rec.uncompSize) throw xlsxErr('Corrupt .xlsx entry (uncompressed size mismatch).');
    if (typeof zlib.crc32 === 'function' && zlib.crc32(out) !== rec.crc) {
      throw xlsxErr('Corrupt .xlsx entry (CRC-32 mismatch).');
    }

    totalActual += out.length;
    cache.set(rec.name, out);
    return out;
  }

  return {entries, readEntry};
}

function assertSafeXml(xml) {
  if (/<!(?:DOCTYPE|ENTITY)\b/i.test(xml)) {
    throw xlsxErr('Unsafe XML declaration in .xlsx file (DOCTYPE/ENTITY is not allowed).');
  }
}

const NAMED_ENTITIES = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'"};
function decodeXml(s) {
  if (!s) return '';
  let out = s;
  if (out.includes('&')) {
    out = out.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (_, ent) => {
      if (ent[0] !== '#') return NAMED_ENTITIES[ent];
      const cp = ent[1] === 'x' || ent[1] === 'X' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      if (!Number.isFinite(cp) || cp < 1 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return '';
      return String.fromCodePoint(cp);
    });
  }
  if (out.includes('_x')) {
    out = out.replace(/_x000(9|A|a|D|d)_/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  }
  return out;
}

function findTagEnd(xml, start) {
  let q = null;
  for (let i = start; i < xml.length; i++) {
    const ch = xml[i];
    if (q) { if (ch === q) q = null; }
    else if (ch === '"' || ch === "'") q = ch;
    else if (ch === '>') return i;
  }
  return -1;
}

function parseTagName(raw) {
  let i = 0;
  while (i < raw.length && !/[\s/>]/.test(raw[i])) i++;
  const full = raw.slice(0, i);
  const colon = full.indexOf(':');
  return {full, local: colon >= 0 ? full.slice(colon + 1) : full, rest: raw.slice(i)};
}

function parseAttrs(attrStr) {
  const attrs = {};
  if (!attrStr) return attrs;
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(attrStr))) {
    const val = decodeXml(m[2] !== undefined ? m[2] : m[3]);
    attrs[m[1]] = val;
    const colon = m[1].indexOf(':');
    if (colon >= 0) {
      const local = m[1].slice(colon + 1);
      if (!(local in attrs)) attrs[local] = val;
    }
  }
  return attrs;
}

function findElementClose(xml, tagFull, fromPos, limitEnd) {
  const closeStr = `</${tagFull}`;
  const openPrefix = `<${tagFull}`;
  let depth = 1;
  let pos = fromPos;
  while (pos < limitEnd) {
    const lt = xml.indexOf('<', pos);
    if (lt < 0 || lt >= limitEnd) return -1;
    if (xml.startsWith('<![CDATA[', lt)) {
      const cdEnd = xml.indexOf(']]>', lt + 9);
      pos = cdEnd < 0 ? limitEnd : cdEnd + 3;
      continue;
    }
    if (xml.startsWith('<!--', lt)) {
      const cEnd = xml.indexOf('-->', lt + 4);
      pos = cEnd < 0 ? limitEnd : cEnd + 3;
      continue;
    }
    const gt = findTagEnd(xml, lt + 1);
    if (gt < 0 || gt >= limitEnd) return -1;
    if (xml.startsWith(closeStr, lt)) {
      const next = xml[lt + closeStr.length];
      if (next === '>' || /\s/.test(next)) {
        depth--;
        if (depth === 0) return lt;
      }
    } else if (xml.startsWith(openPrefix, lt)) {
      const next = xml[lt + openPrefix.length];
      if ((next === '>' || /\s/.test(next)) && xml[gt - 1] !== '/') depth++;
    }
    pos = gt + 1;
  }
  return -1;
}

function extractTextContent(xml, start, end) {
  let out = '';
  let pos = start;
  let skipDepth = 0;
  let inT = false;
  while (pos < end) {
    const lt = xml.indexOf('<', pos);
    if (lt < 0 || lt >= end) {
      if (inT && skipDepth === 0) out += decodeXml(xml.slice(pos, end));
      break;
    }
    if (lt > pos && inT && skipDepth === 0) out += decodeXml(xml.slice(pos, lt));
    if (xml.startsWith('<![CDATA[', lt)) {
      const cdEnd = xml.indexOf(']]>', lt + 9);
      const stop = cdEnd < 0 || cdEnd > end ? end : cdEnd;
      if (inT && skipDepth === 0) out += xml.slice(lt + 9, stop);
      pos = cdEnd < 0 ? end : cdEnd + 3;
      continue;
    }
    if (xml.startsWith('<!--', lt)) {
      const cEnd = xml.indexOf('-->', lt + 4);
      pos = cEnd < 0 ? end : cEnd + 3;
      continue;
    }
    const gt = findTagEnd(xml, lt + 1);
    if (gt < 0 || gt >= end) break;
    const inner = xml.slice(lt + 1, gt);
    if (inner[0] === '/') {
      const {local} = parseTagName(inner.slice(1).trim());
      if (local === 'rPh' || local === 'phoneticPr') skipDepth = Math.max(0, skipDepth - 1);
      else if (local === 't') inT = false;
    } else if (inner[0] !== '?' && inner[0] !== '!') {
      const selfClosing = inner.endsWith('/');
      const {local} = parseTagName(selfClosing ? inner.slice(0, -1) : inner);
      if (!selfClosing) {
        if (local === 'rPh' || local === 'phoneticPr') skipDepth++;
        else if (local === 't' && skipDepth === 0) inT = true;
      }
    }
    pos = gt + 1;
  }
  return out;
}

function extractRawScalar(xml, start, end) {
  let out = '';
  let pos = start;
  while (pos < end) {
    const lt = xml.indexOf('<', pos);
    if (lt < 0 || lt >= end) { out += decodeXml(xml.slice(pos, end)); break; }
    if (lt > pos) out += decodeXml(xml.slice(pos, lt));
    if (xml.startsWith('<![CDATA[', lt)) {
      const cdEnd = xml.indexOf(']]>', lt + 9);
      const stop = cdEnd < 0 || cdEnd > end ? end : cdEnd;
      out += xml.slice(lt + 9, stop);
      pos = cdEnd < 0 ? end : cdEnd + 3;
      continue;
    }
    const gt = findTagEnd(xml, lt + 1);
    if (gt < 0 || gt >= end) break;
    pos = gt + 1;
  }
  return out;
}

function skipCommentOrCdata(xml, lt, limit) {
  if (xml.startsWith('<!--', lt)) {
    const cEnd = xml.indexOf('-->', lt + 4);
    return cEnd < 0 || cEnd + 3 > limit ? limit : cEnd + 3;
  }
  if (xml.startsWith('<![CDATA[', lt)) {
    const cdEnd = xml.indexOf(']]>', lt + 9);
    return cdEnd < 0 || cdEnd + 3 > limit ? limit : cdEnd + 3;
  }
  return -1;
}

function parseSharedStrings(xml) {
  assertSafeXml(xml);
  const strings = [];
  let pos = 0;
  while (pos < xml.length) {
    const lt = xml.indexOf('<', pos);
    if (lt < 0) break;
    const skip = skipCommentOrCdata(xml, lt, xml.length);
    if (skip >= 0) { pos = skip; continue; }
    const gt = findTagEnd(xml, lt + 1);
    if (gt < 0) break;
    const raw = xml.slice(lt + 1, gt);
    if (!raw.startsWith('/') && !raw.startsWith('?') && !raw.startsWith('!')) {
      const selfClosing = raw.endsWith('/');
      const {full, local} = parseTagName(selfClosing ? raw.slice(0, -1) : raw);
      if (local === 'si') {
        if (selfClosing) { strings.push(''); pos = gt + 1; continue; }
        const close = findElementClose(xml, full, gt + 1, xml.length);
        if (close < 0) throw xlsxErr('Malformed sharedStrings XML in .xlsx file.');
        strings.push(extractTextContent(xml, gt + 1, close));
        const closeGt = xml.indexOf('>', close);
        pos = closeGt < 0 ? xml.length : closeGt + 1;
        continue;
      }
    }
    pos = gt + 1;
  }
  return strings;
}

function resolveZipTarget(baseDir, target) {
  if (!target) return null;
  let clean = target.replace(/\\/g, '/');
  if (clean.startsWith('/')) clean = clean.slice(1);
  else if (baseDir) clean = `${baseDir}/${clean}`;
  const out = [];
  for (const seg of clean.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { if (!out.length) return null; out.pop(); }
    else out.push(seg);
  }
  return out.join('/');
}

function parseWorkbook(xml) {
  assertSafeXml(xml);
  let is1904 = false;
  let sawWorkbook = false;
  const sheets = [];
  let pos = 0;
  while (pos < xml.length) {
    const lt = xml.indexOf('<', pos);
    if (lt < 0) break;
    const skip = skipCommentOrCdata(xml, lt, xml.length);
    if (skip >= 0) { pos = skip; continue; }
    const gt = findTagEnd(xml, lt + 1);
    if (gt < 0) break;
    const raw = xml.slice(lt + 1, gt);
    if (!raw.startsWith('/') && !raw.startsWith('?') && !raw.startsWith('!')) {
      const selfClosing = raw.endsWith('/');
      const {local, rest} = parseTagName(selfClosing ? raw.slice(0, -1) : raw);
      if (local === 'workbook') sawWorkbook = true;
      else if (local === 'workbookPr') {
        const a = parseAttrs(rest);
        if (a.date1904 === '1' || String(a.date1904).toLowerCase() === 'true') is1904 = true;
      } else if (local === 'sheet') {
        const a = parseAttrs(rest);
        const relEntry = Object.entries(a).find(([k]) => k.endsWith(':id'));
        const rId = a['r:id'] || (relEntry && relEntry[1]) || a.id || '';
        sheets.push({name: a.name || `Sheet${sheets.length + 1}`, rId});
      }
    }
    pos = gt + 1;
  }
  if (!sawWorkbook) throw xlsxErr('Invalid workbook.xml in .xlsx file.');
  return {is1904, sheets};
}

function parseRels(xml) {
  assertSafeXml(xml);
  const map = new Map();
  let pos = 0;
  while (pos < xml.length) {
    const lt = xml.indexOf('<', pos);
    if (lt < 0) break;
    const skip = skipCommentOrCdata(xml, lt, xml.length);
    if (skip >= 0) { pos = skip; continue; }
    const gt = findTagEnd(xml, lt + 1);
    if (gt < 0) break;
    const raw = xml.slice(lt + 1, gt);
    if (!raw.startsWith('/') && !raw.startsWith('?') && !raw.startsWith('!')) {
      const selfClosing = raw.endsWith('/');
      const {local, rest} = parseTagName(selfClosing ? raw.slice(0, -1) : raw);
      if (local === 'Relationship') {
        const a = parseAttrs(rest);
        if (a.Id && a.Target && String(a.TargetMode || '').toLowerCase() !== 'external') {
          map.set(a.Id, {target: a.Target, type: a.Type || ''});
        }
      }
    }
    pos = gt + 1;
  }
  return map;
}

const BUILTIN_DATE_FMTS = new Set([14, 15, 16, 17, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
function isDateFormatCode(code) {
  if (!code) return false;
  const cleaned = String(code)
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/\[[^\]]*\]/g, '');
  if (/[#0?%]/.test(cleaned) && !/[yd]/i.test(cleaned)) return false;
  return /[yd]/i.test(cleaned) || /\bm{3,5}\b/i.test(cleaned);
}

function parseStyles(xml) {
  assertSafeXml(xml);
  const customFmts = new Map();
  const xfNumFmtIds = [];
  let inCellXfs = false;
  let pos = 0;
  while (pos < xml.length) {
    const lt = xml.indexOf('<', pos);
    if (lt < 0) break;
    const skip = skipCommentOrCdata(xml, lt, xml.length);
    if (skip >= 0) { pos = skip; continue; }
    const gt = findTagEnd(xml, lt + 1);
    if (gt < 0) break;
    const raw = xml.slice(lt + 1, gt);
    if (raw.startsWith('/')) {
      const {local} = parseTagName(raw.slice(1).trim());
      if (local === 'cellXfs') inCellXfs = false;
    } else if (!raw.startsWith('?') && !raw.startsWith('!')) {
      const selfClosing = raw.endsWith('/');
      const {local, rest} = parseTagName(selfClosing ? raw.slice(0, -1) : raw);
      if (local === 'numFmt') {
        const a = parseAttrs(rest);
        if (a.numFmtId !== undefined && a.formatCode !== undefined) customFmts.set(Number(a.numFmtId), a.formatCode);
      } else if (local === 'cellXfs' && !selfClosing) {
        inCellXfs = true;
      } else if (local === 'xf' && inCellXfs) {
        const a = parseAttrs(rest);
        xfNumFmtIds.push(Number(a.numFmtId || 0));
      }
    }
    pos = gt + 1;
  }
  const dateStyles = new Set();
  for (let i = 0; i < xfNumFmtIds.length; i++) {
    const fmtId = xfNumFmtIds[i];
    const custom = customFmts.get(fmtId);
    if (custom !== undefined ? isDateFormatCode(custom) : BUILTIN_DATE_FMTS.has(fmtId)) {
      dateStyles.add(i);
    }
  }
  return dateStyles;
}

function colIndex(ref) {
  let idx = 0;
  for (let i = 0; i < ref.length; i++) {
    const c = ref.charCodeAt(i);
    if (c >= 65 && c <= 90) idx = idx * 26 + (c - 64);
    else if (c >= 97 && c <= 122) idx = idx * 26 + (c - 96);
    else break;
  }
  return idx - 1;
}

function excelSerialToDate(serial, is1904) {
  const base = is1904 ? Date.UTC(1904, 0, 1) : (serial >= 60 ? Date.UTC(1899, 11, 30) : Date.UTC(1899, 11, 31));
  return new Date(Math.round(base + serial * 86400000));
}

function parseCell(xml, start, end, type, styleIdx, sharedStrings, dateStyles, is1904) {
  if (type === 'e') return '';
  if (type === 'inlineStr') {
    let pos = start;
    while (pos < end) {
      const lt = xml.indexOf('<', pos);
      if (lt < 0 || lt >= end) break;
      const gt = findTagEnd(xml, lt + 1);
      if (gt < 0 || gt >= end) break;
      const raw = xml.slice(lt + 1, gt);
      if (!raw.startsWith('/') && !raw.startsWith('?') && !raw.startsWith('!')) {
        const selfClosing = raw.endsWith('/');
        const {full, local} = parseTagName(selfClosing ? raw.slice(0, -1) : raw);
        if (local === 'is') {
          if (selfClosing) return '';
          const close = findElementClose(xml, full, gt + 1, end);
          if (close < 0) break;
          return extractTextContent(xml, gt + 1, close).trim();
        }
      }
      pos = gt + 1;
    }
    return '';
  }

  let rawVal = null;
  let pos = start;
  while (pos < end) {
    const lt = xml.indexOf('<', pos);
    if (lt < 0 || lt >= end) break;
    const gt = findTagEnd(xml, lt + 1);
    if (gt < 0 || gt >= end) break;
    const raw = xml.slice(lt + 1, gt);
    if (!raw.startsWith('/') && !raw.startsWith('?') && !raw.startsWith('!')) {
      const selfClosing = raw.endsWith('/');
      const {full, local} = parseTagName(selfClosing ? raw.slice(0, -1) : raw);
      if (local === 'v') {
        if (selfClosing) { rawVal = ''; break; }
        const close = findElementClose(xml, full, gt + 1, end);
        if (close < 0) break;
        rawVal = extractRawScalar(xml, gt + 1, close);
        break;
      }
      if (!selfClosing && local === 'f') {
        const close = findElementClose(xml, full, gt + 1, end);
        if (close >= 0) {
          const closeGt = xml.indexOf('>', close);
          pos = closeGt < 0 || closeGt >= end ? end : closeGt + 1;
          continue;
        }
      }
    }
    pos = gt + 1;
  }

  if (rawVal === null) return '';
  if (type === 's') {
    const idx = parseInt(rawVal.trim(), 10);
    const s = Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : '';
    return String(s).trim();
  }
  if (type === 'str') return rawVal.trim();
  if (type === 'b') {
    const s = rawVal.trim().toLowerCase();
    return s === '1' || s === 'true';
  }
  if (type === 'd') {
    const s = rawVal.trim();
    const d = new Date(s);
    return !isNaN(d) ? d : s;
  }
  const trimmed = rawVal.trim();
  if (trimmed === '') return '';
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return trimmed;
  if (styleIdx >= 0 && dateStyles.has(styleIdx) && num >= 0 && num < 2958466) {
    return excelSerialToDate(num, is1904);
  }
  return num;
}

function parseWorksheet(xml, sharedStrings, dateStyles, is1904) {
  assertSafeXml(xml);
  const rows = [];
  let pos = 0;
  let sawWorksheet = false;
  let sawSheetData = false;
  let inSheetData = false;
  let curRow = null;
  let lastCol = -1;

  while (pos < xml.length) {
    const lt = xml.indexOf('<', pos);
    if (lt < 0) break;
    const skip = skipCommentOrCdata(xml, lt, xml.length);
    if (skip >= 0) { pos = skip; continue; }
    const gt = findTagEnd(xml, lt + 1);
    if (gt < 0) break;
    const raw = xml.slice(lt + 1, gt);

    if (raw.startsWith('/')) {
      const {local} = parseTagName(raw.slice(1).trim());
      if (local === 'sheetData') break;
      if (local === 'row' && curRow) {
        for (let c = 0; c < curRow.length; c++) if (curRow[c] === undefined) curRow[c] = '';
        if (curRow.some(v => v !== '' && v !== null && v !== undefined)) rows.push(curRow);
        curRow = null;
      }
      pos = gt + 1;
      continue;
    }
    if (raw.startsWith('?') || raw.startsWith('!')) { pos = gt + 1; continue; }

    const selfClosing = raw.endsWith('/');
    const {full, local, rest} = parseTagName(selfClosing ? raw.slice(0, -1) : raw);
    if (!inSheetData) {
      if (local === 'worksheet') sawWorksheet = true;
      else if (local === 'sheetData') {
        sawSheetData = true;
        if (selfClosing) break;
        inSheetData = true;
      }
      pos = gt + 1;
      continue;
    }
    if (local === 'row') {
      if (!selfClosing) { curRow = []; lastCol = -1; }
      pos = gt + 1;
      continue;
    }
    if (local === 'c' && curRow) {
      const a = parseAttrs(rest);
      const col = a.r && /^[A-Za-z]+\d+$/.test(a.r) ? colIndex(a.r) : lastCol + 1;
      lastCol = col;
      if (col < 0 || col > 16384) throw xlsxErr('Invalid cell column index in .xlsx file.');
      if (selfClosing) {
        curRow[col] = '';
        pos = gt + 1;
        continue;
      }
      const close = findElementClose(xml, full, gt + 1, xml.length);
      if (close < 0) throw xlsxErr('Malformed worksheet cell XML in .xlsx file.');
      const styleIdx = a.s !== undefined ? parseInt(a.s, 10) : -1;
      curRow[col] = parseCell(xml, gt + 1, close, a.t || 'n', styleIdx, sharedStrings, dateStyles, is1904);
      const closeGt = xml.indexOf('>', close);
      pos = closeGt < 0 ? xml.length : closeGt + 1;
      continue;
    }
    pos = gt + 1;
  }
  if (!sawWorksheet && !sawSheetData) throw xlsxErr('Invalid worksheet XML in .xlsx file.');
  return rows;
}

async function parseXlsx(buffer) {
  const zip = readZipEntries(buffer);

  const sstBuf = zip.readEntry('xl/sharedStrings.xml');
  const sharedStrings = sstBuf ? parseSharedStrings(sstBuf.toString('utf8')) : [];

  const stylesBuf = zip.readEntry('xl/styles.xml');
  const dateStyles = stylesBuf ? parseStyles(stylesBuf.toString('utf8')) : new Set();

  const wbBuf = zip.readEntry('xl/workbook.xml');
  const relsBuf = zip.readEntry('xl/_rels/workbook.xml.rels');
  const wb = wbBuf ? parseWorkbook(wbBuf.toString('utf8')) : {is1904: false, sheets: []};
  const rels = relsBuf ? parseRels(relsBuf.toString('utf8')) : new Map();

  const targets = [];
  for (const s of wb.sheets) {
    const rel = rels.get(s.rId);
    if (!rel) continue;
    if (rel.type && !/\/worksheet$/i.test(rel.type)) continue;
    const p = resolveZipTarget('xl', rel.target);
    if (p) targets.push({name: s.name, path: p});
  }
  if (!targets.length) {
    const fallbackPaths = [...zip.entries.keys()]
      .filter(k => /^xl\/worksheets\/[^/]+\.xml$/i.test(k))
      .sort((a, b) => a.localeCompare(b, undefined, {numeric: true}));
    for (const p of fallbackPaths) {
      const base = p.split('/').pop().replace(/\.xml$/i, '');
      targets.push({name: base, path: p});
    }
  }
  if (!targets.length) throw xlsxErr('Invalid .xlsx file (no worksheets found).');

  let best = {sheet: null, name: null, rows: []};
  for (const t of targets) {
    const wsBuf = zip.readEntry(t.path);
    if (!wsBuf) continue;
    const rows = parseWorksheet(wsBuf.toString('utf8'), sharedStrings, dateStyles, wb.is1904);
    if (rows.length > best.rows.length) best = {sheet: t.name, name: t.name, rows};
  }
  return best;
}

const isXlsx = (name, buf) => /\.xlsx$/i.test(name || '') || (buf && buf[0] === 0x50 && buf[1] === 0x4b);
const isLegacyXls = (name, buf) => /\.xls$/i.test(name || '') || (buf && buf[0] === 0xd0 && buf[1] === 0xcf);

// Returns {sheet, rows} where rows is an array of arrays of cell values (strings, numbers, Dates).
async function readGrid(name, buffer) {
  if (isLegacyXls(name, buffer)) {
    throw Object.assign(new Error('Old .xls files can’t be read. Open it in Excel and save as .xlsx or .csv.'), {status: 415});
  }
  if (/\.pdf$/i.test(name || '') || (buffer && buffer.slice(0, 4).toString() === '%PDF')) {
    throw Object.assign(new Error('PDF uploads aren’t supported yet. Export the report as Excel or CSV from the accounting system.'), {status: 415});
  }
  if (isXlsx(name, buffer)) return parseXlsx(buffer);
  return {sheet: null, rows: parseCsv(buffer.toString('utf8'))};
}

module.exports = {parseCsv, sniffDelimiter, readGrid, cellValue, parseXlsx};
