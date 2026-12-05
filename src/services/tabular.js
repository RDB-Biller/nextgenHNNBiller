'use strict';

const zlib = require('zlib');

/**
 * Reads a spreadsheet a person uploads: .csv, .txt (comma, semicolon or tab separated) or .xlsx (the first sheet).
 * No dependencies: an .xlsx is a zip of XML files, read here with node's zlib. Old .xls files are not supported.
 * Returns { headers, rows } where each row is an object keyed by the lower-cased, trimmed header.
 */
const err = (m) => { const e = new Error(m); e.status = 422; return e; };
const MAX_BYTES = 2 * 1024 * 1024; const MAX_ROWS = 5000;

function parseCsv(text) {
  const t = String(text || '').replace(/^﻿/, ''); const first = t.split(/\r?\n/, 1)[0] || '';
  const delim = ['\t', ';', ','].map((d) => [d, first.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
  const rows = []; let row = []; let cur = ''; let q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) { if (c === '"') { if (t[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === delim) { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && t[i + 1] === '\n') i++; row.push(cur); cur = ''; rows.push(row); row = []; }
    else cur += c;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ''));
}
const ent = (s) => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(+n)).replace(/&#x([0-9a-f]+);/gi, (_m, n) => String.fromCharCode(parseInt(n, 16))).replace(/&amp;/g, '&');
function unzip(buf) {
  let end = -1; for (let i = buf.length - 22; i >= Math.max(0, buf.length - 70000); i--) if (buf.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  if (end < 0) throw err('This does not look like an Excel (.xlsx) file. Save it as .xlsx or .csv and try again.');
  const n = buf.readUInt16LE(end + 10); let p = buf.readUInt32LE(end + 16); const files = {};
  for (let i = 0; i < n; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10); const csize = buf.readUInt32LE(p + 20); const nl = buf.readUInt16LE(p + 28); const el = buf.readUInt16LE(p + 30); const cl = buf.readUInt16LE(p + 32); const off = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nl); p += 46 + nl + el + cl;
    const ln = buf.readUInt16LE(off + 26); const le = buf.readUInt16LE(off + 28); const data = buf.subarray(off + 30 + ln + le, off + 30 + ln + le + csize);
    files[name] = () => { const out = method === 8 ? zlib.inflateRawSync(data, { maxOutputLength: 20 * 1024 * 1024 }) : data; return out.toString('utf8'); };
  }
  return files;
}
const colIndex = (ref) => { let n = 0; for (const ch of /^[A-Z]+/.exec(ref)[0]) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };
function parseXlsx(buf) {
  const f = unzip(buf); const shared = [];
  if (f['xl/sharedStrings.xml']) for (const m of f['xl/sharedStrings.xml']().matchAll(/<si>([\s\S]*?)<\/si>/g)) shared.push(ent([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((x) => x[1]).join('')));
  const sheetName = Object.keys(f).filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k)).sort((a, b) => parseInt(a.match(/(\d+)\.xml/)[1], 10) - parseInt(b.match(/(\d+)\.xml/)[1], 10))[0];
  if (!sheetName) throw err('We could not find a sheet in this Excel file.');
  const rows = [];
  for (const rm of f[sheetName]().matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
    const r = [];
    for (const cm of rm[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = /\br="([A-Z]+\d+)"/.exec(cm[1]); if (!ref) continue; const t = /\bt="(\w+)"/.exec(cm[1]); const inner = cm[2] || ''; let val = '';
      if (t && t[1] === 's') { const v = /<v>([\s\S]*?)<\/v>/.exec(inner); val = v ? shared[+v[1]] || '' : ''; }
      else if (t && t[1] === 'inlineStr') val = ent([...inner.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((x) => x[1]).join(''));
      else { const v = /<v>([\s\S]*?)<\/v>/.exec(inner); val = v ? ent(v[1]) : ''; }
      r[colIndex(ref[1])] = val;
    }
    for (let i = 0; i < r.length; i++) if (r[i] === undefined) r[i] = '';
    rows.push(r);
  }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ''));
}
/** file: { filename, text } or { filename, data: base64 } */
function parseTable(file = {}) {
  let rows;
  const name = String(file.filename || '').toLowerCase();
  if (file.data) {
    const buf = Buffer.from(String(file.data).replace(/^data:[^,]*,/, ''), 'base64'); if (!buf.length) throw err('The file is empty.'); if (buf.length > MAX_BYTES) throw err('The file is too big. Keep it under 2 MB.');
    if (buf.length > 3 && buf.readUInt32LE(0) === 0x04034b50) rows = parseXlsx(buf);
    else if (/\.xls$/.test(name) || (buf.length > 4 && buf.readUInt32BE(0) === 0xd0cf11e0)) throw err('Old Excel (.xls) files are not supported. Open it and choose Save as .xlsx or .csv.');
    else rows = parseCsv(buf.toString('utf8'));
  } else { const t = String(file.text || ''); if (!t.trim()) throw err('Choose a file or paste the rows.'); if (t.length > MAX_BYTES) throw err('That is too much text. Keep it under 2 MB.'); rows = parseCsv(t); }
  if (rows.length < 2) throw err('The file needs a header row and at least one row of data.');
  if (rows.length - 1 > MAX_ROWS) throw err(`Too many rows. Upload at most ${MAX_ROWS} at a time.`);
  const headers = rows[0].map((h) => String(h).trim().toLowerCase().replace(/[\s\-/]+/g, '_'));
  return { headers, rows: rows.slice(1).map((r, i) => { const o = { _row: i + 2 }; headers.forEach((h, k) => { if (h) o[h] = String(r[k] === undefined ? '' : r[k]).trim(); }); return o; }) };
}
module.exports = { parseTable, parseCsv };
