// Tests for the finance import engine: parsing, shape detection, column mapping, normalization and tie-out.
const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');

const prevFinanceHashSecret = process.env.FINANCE_HASH_SECRET;
if (!process.env.FINANCE_HASH_SECRET) process.env.FINANCE_HASH_SECRET = 'test-finance-secret-for-ci-only-32ch';
test.after(() => {
  if (prevFinanceHashSecret === undefined) delete process.env.FINANCE_HASH_SECRET;
  else process.env.FINANCE_HASH_SECRET = prevFinanceHashSecret;
});

const {parseCsv, readGrid} = require('../_finance/parse');
const {detect} = require('../_finance/detect');
const {money, date, payeeKey, maskAccount, normalize, fiscalYear} = require('../_finance/normalize');

const run = (csv, opts = {}) => {
  const rows = parseCsv(csv), det = detect(rows, opts);
  return {det, ...normalize(det.shape, rows, det, opts)};
};

test('money handles the formats accounting exports use', () => {
  assert.equal(money('$1,234.56'), 1234.56);
  assert.equal(money('(1,234.56)'), -1234.56);
  assert.equal(money('1,234.56-'), -1234.56);
  assert.equal(money('-$20.00'), -20);
  assert.equal(money('-'), null);
  assert.equal(money(''), null);
  assert.equal(money('n/a'), null);
  assert.equal(money(19.999), 20);
});

test('dates: US, ISO, Excel serial, month names, impossible dates', () => {
  assert.equal(date('9/30/2026'), '2026-09-30');
  assert.equal(date('09/30/26'), '2026-09-30');
  assert.equal(date('2026-10-01'), '2026-10-01');
  assert.equal(date(46295), '2026-09-30');
  assert.equal(date('Sep 30, 2026'), '2026-09-30');
  assert.equal(date('September 2026'), '2026-09-30');
  assert.equal(date('2/30/2026'), null);
  assert.equal(date(new Date(Date.UTC(2026, 0, 5))), '2026-01-05');
});

test('fiscal year starts in October', () => {
  assert.equal(fiscalYear('2025-10-01'), 2026);
  assert.equal(fiscalYear('2026-09-30'), 2026);
});

test('payee keys merge spelling variants', () => {
  assert.equal(payeeKey('Roberts & Roberts, Inc.'), payeeKey('ROBERTS AND ROBERTS INC'));
  assert.equal(payeeKey('Gulf Power Company'), 'GULF POWER');
});

test('bank account numbers are masked and hashed, never kept', () => {
  const a = maskAccount('000123456789'), b = maskAccount('0001-2345-6789');
  assert.equal(a.label, '…6789');
  assert.equal(a.hash, b.hash);
  assert.ok(!JSON.stringify(a).includes('123456'));
});

test('CSV parser: quotes, embedded commas and newlines, BOM, tabs', () => {
  assert.deepEqual(parseCsv('﻿a,b\n"x, y","he said ""hi"""\n'), [['a', 'b'], ['x, y', 'he said "hi"']]);
  assert.deepEqual(parseCsv('a\tb\n1\t2'), [['a', 'b'], ['1', '2']]);
  assert.deepEqual(parseCsv('a,b\n"line1\nline2",2\n\n'), [['a', 'b'], ['line1\nline2', '2']]);
});

const REGISTER = `City of Lynn Haven
Check Register 10/01/2025 - 10/31/2025
Check Date,Check #,Vendor Name,Invoice No,Amount,Status
10/02/2025,50101,Gulf Power Company,INV-1,"$12,500.00",
10/03/2025,50102,Total Pest Control LLC,TP-9,350.00,
10/09/2025,50103,ACME Paving Inc.,A-77,"$34,000.00",
10/10/2025,50104,ACME Paving Inc.,A-78,"$33,500.00",Voided
,,,Report Total:,"$80,350.00",
`;

test('check register: header found under title lines, vendor named Total is a payment, ties to report total', () => {
  const r = run(REGISTER);
  assert.equal(r.det.shape, 'disbursements');
  assert.equal(r.det.headerIndex, 2);
  assert.equal(r.records.length, 4);
  assert.equal(r.records[1].payee, 'Total Pest Control LLC');
  assert.equal(r.records[3].is_void, true);
  assert.equal(r.records[0].method, 'check');
  assert.equal(r.printedTotal, 80350);
  assert.equal(r.tie.status, 'ties');
  assert.equal(r.periodStart, '2025-10-02');
  assert.equal(r.periodEnd, '2025-10-10');
});

test('register whose total does not match is a mismatch with the difference', () => {
  const r = run(REGISTER.replace('$80,350.00', '$80,450.00'));
  assert.equal(r.tie.status, 'mismatch');
  assert.equal(r.tie.difference, -100);
});

test('a control total from the user overrides the file', () => {
  const r = run(REGISTER.replace(/,,,Report Total.*\n/, ''), {printedTotal: '80,350.00'});
  assert.equal(r.tie.status, 'ties');
  const n = run(REGISTER.replace(/,,,Report Total.*\n/, ''));
  assert.equal(n.tie.status, 'no_total');
});

const BUDGET = `Budget vs Actual - Period ending 03/31/2026
Fund,Department,Account,Description,Original Budget,Amended Budget,YTD Actual,Encumbrances
General,Police,001-0521-512.12,Regular Salaries,"1,200,000.00","1,200,000.00","610,000.00",0
General,Police,001-0521-552.10,Fuel,"80,000.00","80,000.00","70,000.00","5,000.00"
General,Police,,Total Police,"1,280,000.00","1,280,000.00","680,000.00","5,000.00"
General,Parks,001-0572-546.30,Repairs,"40,000.00","40,000.00","45,000.00",0
General,Parks,,Total Parks,"40,000.00","40,000.00","45,000.00",0
,,,Grand Total,"1,320,000.00","1,320,000.00","725,000.00","5,000.00"
`;

test('budget vs actual: subtotal lines dropped, grand total ties on the actual column', () => {
  const r = run(BUDGET);
  assert.equal(r.det.shape, 'budget');
  assert.equal(r.records.length, 3);
  assert.equal(r.records[1].encumbered, 5000);
  assert.equal(r.printedTotal, 725000);
  assert.equal(r.tie.status, 'ties');
});

test('budget with only subtotals and a miss is reported as untied, not held', () => {
  const r = run(BUDGET.replace(/,,,Grand Total.*\n/, '').replace('"45,000.00",0\nGeneral,Parks,,Total', '"45,000.00",0\nGeneral,Parks,,Total'), {});
  assert.notEqual(r.tie.status, 'mismatch');
});

const BANK = `Account,Posting Date,Description,Debit,Credit,Check Number
000123456789,10/03/2025,CHECK 50101,12500.00,,50101
000123456789,10/05/2025,DEPOSIT,,"20,000.00",
000123456789,10/12/2025,ACH GULF COAST UTILITIES,1200.00,,
`;

test('bank statement: debit/credit columns become a signed amount; account is masked', () => {
  const r = run(BANK);
  assert.equal(r.det.shape, 'bank_transactions');
  assert.deepEqual(r.records.map(x => x.amount), [-12500, 20000, -1200]);
  assert.equal(r.records[0].check_no, '50101');
  assert.equal(r.records[0].account_label, '…6789');
  assert.ok(!JSON.stringify(r.records).includes('000123456789'));
});

const RECS = `Bank Account,Statement Date,Statement Balance,Outstanding Checks,Deposits in Transit,Book Balance,Date Reconciled,Prepared By,Reviewed By
Operating 4455,10/31/2025,"510,000.00","40,000.00","5,000.00","475,000.00",11/20/2025,J. Smith,K. Lee
Operating 4455,11/30/2025,"500,000.00","30,000.00",0,"468,000.00",,J. Smith,
`;

test('bank rec summary maps balances and dates', () => {
  const r = run(RECS);
  assert.equal(r.det.shape, 'bank_recs');
  assert.equal(r.records.length, 2);
  assert.equal(r.records[0].reconciled_on, '2025-11-20');
  assert.equal(r.records[1].reconciled_on, null);
  assert.equal(r.records[0].approved_by, 'K. Lee');
});

test('a forced shape and a manual column mapping win over detection', () => {
  const rows = parseCsv('When,Who,How much\n10/1/2025,Acme,100\n');
  const auto = detect(rows);
  assert.equal(auto.ok, false);
  const det = detect(rows, {shape: 'disbursements', mapping: {paid_on: 'When', payee: 'Who', amount: 'How much'}});
  assert.equal(det.ok, true);
  const out = normalize('disbursements', rows, det);
  assert.equal(out.records[0].amount, 100);
});

function buildZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data || '', 'utf8');
    const method = e.method ?? 8;
    const comp = e.compressed ?? (method === 8 ? zlib.deflateRawSync(raw) : raw);
    const crc = e.crc ?? zlib.crc32(raw);
    const uncompSize = e.uncompSize ?? raw.length;
    const flags = e.flags ?? 0x0800;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc >>> 0, 14);
    lfh.writeUInt32LE(comp.length, 18);
    lfh.writeUInt32LE(uncompSize, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc >>> 0, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(uncompSize, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);

    localParts.push(lfh, nameBuf, comp);
    cdParts.push(cd, nameBuf);
    offset += lfh.length + nameBuf.length + comp.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function buildMinimalXlsx({sheets, sharedStrings = [], stylesXml, date1904 = false}) {
  const wbSheets = sheets.map((s, i) => `<sheet name="${s.name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('');
  const rels = sheets.map((s, i) =>
    `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('');
  const entries = [
    {
      name: '[Content_Types].xml',
      data: '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>',
    },
    {
      name: 'xl/workbook.xml',
      data: `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${date1904 ? '<workbookPr date1904="1"/>' : ''}<sheets>${wbSheets}</sheets></workbook>`,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`,
    },
  ];
  if (sharedStrings.length) {
    entries.push({
      name: 'xl/sharedStrings.xml',
      data: `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${sharedStrings.join('')}</sst>`,
    });
  }
  if (stylesXml) {
    entries.push({name: 'xl/styles.xml', data: stylesXml});
  }
  sheets.forEach((s, i) => {
    entries.push({name: `xl/worksheets/sheet${i + 1}.xml`, data: s.xml});
  });
  return buildZip(entries);
}

test('Excel workbook round trip with real dates and numbers', async () => {
  const stylesXml = `<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
    <numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/></numFmts>
    <cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/></cellXfs>
  </styleSheet>`;
  const sharedStrings = [
    '<si><t>Lynn Haven check register</t></si>',
    '<si><t>Check Date</t></si>',
    '<si><t>Check No</t></si>',
    '<si><t>Payee</t></si>',
    '<si><t>Amount</t></si>',
    '<si><r><t xml:space="preserve">Gulf </t></r><r><rPr><b/></rPr><t>Power</t></r><rPh sb="0" eb="1"><t>ignored</t></rPh></si>',
    '<si><t>Acme</t></si>',
    '<si><t>Grand Total</t></si>',
  ];
  const emptySheet = '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Cover</t></is></c></row></sheetData></worksheet>';
  // Excel serial dates: 45932 = 2025-10-02, 45933 = 2025-10-03
  const registerSheet = `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c></row>
    <row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2" t="s"><v>2</v></c><c r="C2" t="s"><v>3</v></c><c r="D2" t="s"><v>4</v></c></row>
    <row r="3"><c r="A3" s="1"><v>45932</v></c><c r="B3"><v>50101</v></c><c r="C3" t="s"><v>5</v></c><c r="D3"><v>12500</v></c></row>
    <row r="4"><c r="A4" s="2"><v>45933</v></c><c r="B4"><v>50102</v></c><c r="C4" t="s"><v>6</v></c><c r="D4" t="n"><f>100+250</f><v>350</v></c></row>
    <row r="5"><c r="C5" t="s"><v>7</v></c><c r="D5"><v>12850</v></c></row>
  </sheetData></worksheet>`;
  const buf = buildMinimalXlsx({
    sheets: [{name: 'Cover', xml: emptySheet}, {name: 'Register', xml: registerSheet}],
    sharedStrings,
    stylesXml,
  });
  const grid = await readGrid('register.xlsx', buf);
  assert.equal(grid.sheet, 'Register');
  const det = detect(grid.rows), out = normalize(det.shape, grid.rows, det);
  assert.equal(det.shape, 'disbursements');
  assert.equal(out.records[0].paid_on, '2025-10-02');
  assert.equal(out.records[0].doc_no, '50101');
  assert.equal(out.records[0].payee, 'Gulf Power');
  assert.equal(out.records[1].paid_on, '2025-10-03');
  assert.equal(out.records[1].amount, 350);
  assert.equal(out.tie.status, 'ties');
});

test('XLSX parser handles inline strings, formula strings, booleans, errors, ISO dates, 1904 dates, and sparse cells', async () => {
  const stylesXml = `<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
    <cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs>
  </styleSheet>`;
  const ws = `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><r><t xml:space="preserve">  City </t></r><r><t>Hall &amp; Co  </t></r></is></c>
      <c r="C1" t="str"><f>"A"&amp;"B"</f><v>AB</v></c>
      <c r="D1" t="b"><v>1</v></c>
      <c r="E1" t="e"><f>1/0</f><v>#DIV/0!</v></c>
      <c r="F1" t="d"><v>2026-09-30T00:00:00.000Z</v></c>
      <c r="G1" s="1"><v>44470</v></c>
    </row>
  </sheetData></worksheet>`;
  const buf = buildMinimalXlsx({
    sheets: [{name: 'Data', xml: ws}],
    stylesXml,
    date1904: true,
  });
  const grid = await readGrid('sparse.xlsx', buf);
  assert.equal(grid.rows.length, 1);
  assert.equal(grid.rows[0][0], 'City Hall & Co');
  assert.equal(grid.rows[0][1], '');
  assert.equal(grid.rows[0][2], 'AB');
  assert.equal(grid.rows[0][3], true);
  assert.equal(grid.rows[0][4], '');
  assert.equal(grid.rows[0][5].toISOString().slice(0, 10), '2026-09-30');
  assert.equal(grid.rows[0][6].toISOString().slice(0, 10), '2025-10-02');
});

test('XLSX parser rejects zip bombs, path traversal, XXE, encryption, and corrupt ZIPs', async () => {
  await assert.rejects(readGrid('bad.xlsx', Buffer.from('PK\x03\x04not-a-real-zip')), /Invalid \.xlsx/);

  const validEntry = Buffer.from('<worksheet><sheetData/></worksheet>');
  const badCrc = buildZip([{name: 'xl/worksheets/sheet1.xml', data: validEntry, crc: 0xdeadbeef}]);
  await assert.rejects(readGrid('crc.xlsx', badCrc), /CRC-32 mismatch/);

  const encrypted = buildZip([{name: 'xl/worksheets/sheet1.xml', data: validEntry, flags: 0x0801}]);
  await assert.rejects(readGrid('enc.xlsx', encrypted), /Encrypted/);

  const traversal = buildZip([{name: '../../etc/passwd', data: 'root'}]);
  await assert.rejects(readGrid('slip.xlsx', traversal), /Unsafe path/);

  const xxe = buildMinimalXlsx({
    sheets: [{
      name: 'S1',
      xml: '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe "boom">]><worksheet><sheetData><row><c t="inlineStr"><is><t>&xxe;</t></is></c></row></sheetData></worksheet>',
    }],
  });
  await assert.rejects(readGrid('xxe.xlsx', xxe), /Unsafe XML/);

  const hugeZeros = Buffer.alloc(2 * 1024 * 1024, 0);
  const ratioBomb = buildZip([{name: 'xl/worksheets/sheet1.xml', data: hugeZeros}]);
  await assert.rejects(readGrid('ratio-bomb.xlsx', ratioBomb), /compression ratio|safety/);

  const entrySizeBomb = buildZip([{
    name: 'xl/worksheets/sheet1.xml',
    data: Buffer.from('<worksheet/>'),
    compressed: zlib.deflateRawSync(Buffer.alloc(33 * 1024 * 1024, 65)),
    uncompSize: 33 * 1024 * 1024,
  }]);
  await assert.rejects(readGrid('entry-bomb.xlsx', entrySizeBomb), /size limit|safety/);

  const totalSizeBomb = buildZip([
    {name: 'xl/worksheets/sheet1.xml', data: validEntry, uncompSize: 30 * 1024 * 1024},
    {name: 'xl/worksheets/sheet2.xml', data: validEntry, uncompSize: 30 * 1024 * 1024},
    {name: 'xl/worksheets/sheet3.xml', data: validEntry, uncompSize: 10 * 1024 * 1024},
  ]);
  await assert.rejects(readGrid('total-bomb.xlsx', totalSizeBomb), /total uncompressed size|safety/);

  const xxeSst = buildMinimalXlsx({
    sheets: [{name: 'S1', xml: '<?xml version="1.0"?><worksheet><sheetData/></worksheet>'}],
    sharedStrings: ['<!DOCTYPE sst [<!ENTITY x "y">]><si><t>&x;</t></si>'],
  });
  await assert.rejects(readGrid('xxe-sst.xlsx', xxeSst), /Unsafe XML/);

  const spoofedBomb = buildZip([{
    name: 'xl/worksheets/sheet1.xml',
    data: Buffer.from('<worksheet/>'),
    compressed: zlib.deflateRawSync(Buffer.alloc(33 * 1024 * 1024, 65)),
    uncompSize: 12,
  }]);
  await assert.rejects(readGrid('spoof-bomb.xlsx', spoofedBomb), /size limit|safety/);

  const tooMany = Array.from({length: 505}, (_, i) => ({name: `xl/worksheets/s${i}.xml`, data: '<worksheet><sheetData/></worksheet>', method: 0}));
  await assert.rejects(readGrid('many.xlsx', buildZip(tooMany)), /too many ZIP entries/);
});

test('cellValue preserves Date, formula result, richText, text, and error handling', () => {
  const {cellValue} = require('../_finance/parse');
  const d = new Date(Date.UTC(2025, 9, 2));
  assert.equal(cellValue(d), d);
  assert.equal(cellValue({formula: '1+1', result: 2}), 2);
  assert.equal(cellValue({richText: [{text: 'Gulf '}, {text: 'Power'}]}), 'Gulf Power');
  assert.equal(cellValue({text: 'Hello'}), 'Hello');
  assert.equal(cellValue({error: '#DIV/0!'}), '');
  assert.equal(cellValue(null), '');
});

test('pipeline.prepare extracts sheet name and Date as-of title from XLSX budget workbook', async () => {
  const {prepare} = require('../_finance/pipeline');
  const stylesXml = `<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
    <cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs>
  </styleSheet>`;
  const ws = `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>Period ending</t></is></c><c r="B1" s="1"><v>46112</v></c></row>
    <row r="2"><c r="A2" t="inlineStr"><is><t>Department</t></is></c><c r="B2" t="inlineStr"><is><t>Account</t></is></c><c r="C2" t="inlineStr"><is><t>Description</t></is></c><c r="D2" t="inlineStr"><is><t>Amended Budget</t></is></c><c r="E2" t="inlineStr"><is><t>YTD Actual</t></is></c></row>
    <row r="3"><c r="A3" t="inlineStr"><is><t>Fleet</t></is></c><c r="B3" t="inlineStr"><is><t>001-0590</t></is></c><c r="C3" t="inlineStr"><is><t>Fuel</t></is></c><c r="D3"><v>80000</v></c><c r="E3"><v>70000</v></c></row>
  </sheetData></worksheet>`;
  const buf = buildMinimalXlsx({sheets: [{name: 'Budget', xml: ws}], stylesXml});
  const out = await prepare(buf, 'bva.xlsx');
  assert.equal(out.sheet, 'Budget');
  assert.equal(out.shape, 'budget');
  assert.equal(out.ok, true);
  assert.equal(out.periodEnd, '2026-03-31');
  assert.equal(out.fiscalYear, 2026);
  assert.equal(out.records.length, 1);
});

test('PDF and old .xls get a clear message', async () => {
  await assert.rejects(readGrid('x.pdf', Buffer.from('%PDF-1.4')), /PDF uploads/);
  await assert.rejects(readGrid('x.xls', Buffer.from([0xd0, 0xcf, 0x11])), /save as \.xlsx/);
});
