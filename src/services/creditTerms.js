'use strict';

const crypto = require('crypto');
const http = require('http');
const https = require('https');
const store = require('../store');

/**
 * Credit terms, set in Master Control and shared by Kostoma and InsureCredit.
 *
 * 1. Consumer credit: the interest a customer (Kostoma) or patient (InsureCredit) pays, as a flat rate for the tenor.
 *    Default 8% to 12% for 30 days, with a standard rate inside that range. A Kostoma shop can apply for a different
 *    rate (a "rate variation"); the operator approves or declines it, and an approved rate must stay inside the range.
 * 2. Working-capital advances (B2B): an institution (a Kostoma shop, or a hospital on the Biller) can ask for an
 *    advance at a flat fee, default 5% for 5 days. The money comes from HNN's own financing partner or a third-party
 *    financier the operator names; the request is pushed to the financier, signed, if a push address is set.
 *    HNN never holds the money: the financier pays the institution's wallet or account and is repaid by it.
 */
const KEY = 'credit:terms'; const VAR = 'credit:var:'; const ADV = 'credit:adv:';
const err = (status, message) => Object.assign(new Error(message), { status });
const now = () => new Date().toISOString();
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const rid = (p) => `${p}_${crypto.randomBytes(6).toString('hex')}`;
const PRODUCTS = ['kostoma', 'insurecredit'];
const allOf = async (prefix) => { const out = []; for (const k of await store.settings.keys(prefix)) { const v = await store.settings.get(k); if (v) out.push(v); } return out; };

const DEFAULTS = () => ({
  consumer: {
    kostoma: { minPct: 8, maxPct: 12, standardPct: 10, tenorDays: 30, allowShopVariation: true },
    insurecredit: { minPct: 8, maxPct: 12, standardPct: 10, tenorDays: 30 },
  },
  b2b: { enabled: false, feePct: 5, tenorDays: 5, maxAmount: 50000, source: 'hnn', financier: { name: "HNN's financing partner", pushUrl: '', secret: '' }, eligible: { shops: true, hospitals: true } },
});
async function getTerms() {
  const s = (await store.settings.get(KEY)) || {}; const d = DEFAULTS();
  const consumer = {}; for (const p of PRODUCTS) consumer[p] = { ...d.consumer[p], ...((s.consumer || {})[p] || {}) };
  const b = s.b2b || {};
  return { consumer, b2b: { ...d.b2b, ...b, financier: { ...d.b2b.financier, ...(b.financier || {}) }, eligible: { ...d.b2b.eligible, ...(b.eligible || {}) } } };
}
const pct = (v, label, lo = 0, hi = 100) => { const n = Number(v); if (!(n >= lo && n <= hi)) throw err(422, `${label} must be between ${lo} and ${hi}.`); return round2(n); };
async function setTerms(p = {}) {
  const t = await getTerms();
  for (const prod of PRODUCTS) {
    const x = (p.consumer || {})[prod]; if (!x) continue; const c = t.consumer[prod];
    if (x.minPct !== undefined) c.minPct = pct(x.minPct, `${prod} lowest rate`);
    if (x.maxPct !== undefined) c.maxPct = pct(x.maxPct, `${prod} highest rate`);
    if (x.standardPct !== undefined) c.standardPct = pct(x.standardPct, `${prod} standard rate`);
    if (x.tenorDays !== undefined) c.tenorDays = Math.round(pct(x.tenorDays, `${prod} days`, 1, 365));
    if (x.allowShopVariation !== undefined && prod === 'kostoma') c.allowShopVariation = !!x.allowShopVariation;
    if (!(c.minPct <= c.standardPct && c.standardPct <= c.maxPct)) throw err(422, `${prod}: the standard rate must sit between the lowest and highest rate.`);
  }
  if (p.b2b) {
    const x = p.b2b; const b = t.b2b;
    if (x.enabled !== undefined) b.enabled = !!x.enabled;
    if (x.feePct !== undefined) b.feePct = pct(x.feePct, 'Advance fee');
    if (x.tenorDays !== undefined) b.tenorDays = Math.round(pct(x.tenorDays, 'Advance days', 1, 90));
    if (x.maxAmount !== undefined) { const n = Number(x.maxAmount); if (!(n > 0)) throw err(422, 'The largest advance must be above zero.'); b.maxAmount = round2(n); }
    if (x.source !== undefined) { if (!['hnn', 'third_party'].includes(x.source)) throw err(422, 'The source must be hnn or third_party.'); b.source = x.source; }
    if (x.financier) {
      if (x.financier.name !== undefined) b.financier.name = String(x.financier.name).trim().slice(0, 60) || b.financier.name;
      if (x.financier.pushUrl !== undefined) { const u = String(x.financier.pushUrl).trim(); if (u && !/^https:\/\/\S+$/i.test(u)) throw err(422, 'The financier address must start with https://'); b.financier.pushUrl = u; }
      if (x.financier.secret !== undefined) b.financier.secret = String(x.financier.secret).slice(0, 200);
    }
    if (x.eligible) for (const k of ['shops', 'hospitals']) if (x.eligible[k] !== undefined) b.eligible[k] = !!x.eligible[k];
    if (b.enabled && b.source === 'third_party' && !b.financier.pushUrl) throw err(422, 'A third-party financier needs its https address before advances can be switched on.');
  }
  await store.settings.set(KEY, t); return view(t);
}
const view = (t) => ({ ...t, b2b: { ...t.b2b, financier: { name: t.b2b.financier.name, pushUrl: t.b2b.financier.pushUrl, secret: t.b2b.financier.secret ? '••••' : '' } } });
async function adminView() { return view(await getTerms()); }

/** The rate a customer pays: the shop's approved variation if it has one, else the standard rate. */
async function consumerTerms(product, amount, shop) {
  const c = (await getTerms()).consumer[product]; if (!c) throw err(422, 'unknown product');
  let ratePct = c.standardPct; let source = 'standard';
  if (product === 'kostoma' && c.allowShopVariation && shop && shop.rate && shop.rate.pct !== undefined && shop.rate.pct >= c.minPct && shop.rate.pct <= c.maxPct) { ratePct = shop.rate.pct; source = 'shop'; }
  const interest = round2(Number(amount || 0) * ratePct / 100);
  return { ratePct, tenorDays: c.tenorDays, interest, totalRepay: round2(Number(amount || 0) + interest), source, range: { minPct: c.minPct, maxPct: c.maxPct } };
}
async function publicTerms() { const t = await getTerms(); return { consumer: t.consumer, b2b: { enabled: t.b2b.enabled, feePct: t.b2b.feePct, tenorDays: t.b2b.tenorDays, maxAmount: t.b2b.maxAmount, financier: t.b2b.financier.name } }; }

// ---------------------------------------------------------------- rate variation (Kostoma shops)
const varView = (r) => ({ id: r.id, shopId: r.shopId, shopName: r.shopName, currentPct: r.currentPct, requestedPct: r.requestedPct, reason: r.reason, status: r.status, decidedAt: r.decidedAt || null, note: r.note || null, createdAt: r.createdAt });
async function requestVariation(shop, b = {}) {
  const c = (await getTerms()).consumer.kostoma; if (!c.allowShopVariation) throw err(403, 'Rate changes are not open at the moment.');
  if (shop.status !== 'active') throw err(409, 'The shop must be approved first.');
  const want = Number(b.ratePct); if (!(want >= c.minPct && want <= c.maxPct)) throw err(422, `Choose a rate from ${c.minPct}% to ${c.maxPct}%.`);
  const current = shop.rate && shop.rate.pct !== undefined ? shop.rate.pct : c.standardPct; if (round2(want) === current) throw err(422, `Your rate is already ${current}%.`);
  const reason = String(b.reason || '').trim().slice(0, 300); if (reason.length < 10) throw err(422, 'Tell us briefly why you need a different rate.');
  if ((await allOf(VAR)).some((r) => r.shopId === shop.id && r.status === 'pending')) throw err(409, 'You already have a request waiting for a decision.');
  const r = { id: rid('rv'), shopId: shop.id, shopName: shop.name, ownerPhone: shop.ownerPhone || null, currentPct: current, requestedPct: round2(want), reason, status: 'pending', createdAt: now() };
  await store.settings.set(VAR + r.id, r); return varView(r);
}
async function variationsOf(shopId) { return (await allOf(VAR)).filter((r) => r.shopId === shopId).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).map(varView); }
async function adminVariations() { return (await allOf(VAR)).sort((a, b) => (a.status === 'pending' ? -1 : 1) - (b.status === 'pending' ? -1 : 1) || (a.createdAt < b.createdAt ? 1 : -1)).slice(0, 300).map(varView); }
/** Approve or decline; on approval the shop's rate changes for new vouchers only. */
async function decideVariation(id, { approve, note } = {}, hooks = {}) {
  const r = await store.settings.get(VAR + id); if (!r) throw err(404, 'request_not_found'); if (r.status !== 'pending') throw err(409, 'This request was already decided.');
  r.status = approve ? 'approved' : 'declined'; r.decidedAt = now(); r.note = String(note || '').slice(0, 300) || null; await store.settings.set(VAR + id, r);
  if (approve && hooks.applyRate) await hooks.applyRate(r.shopId, r.requestedPct);
  if (hooks.tell && r.ownerPhone) await hooks.tell(r.ownerPhone, approve ? `Your new rate of ${r.requestedPct}% is approved for ${r.shopName}. It applies to new vouchers.` : `Your request to change the rate for ${r.shopName} was not approved.${r.note ? ' ' + r.note : ''}`);
  return varView(r);
}

// ---------------------------------------------------------------- working-capital advances (B2B)
let _post = (url, body, headers) => new Promise((resolve, reject) => {
  const u = new URL(url); const lib = u.protocol === 'https:' ? https : http; const data = JSON.stringify(body);
  const rq = lib.request({ method: 'POST', hostname: u.hostname, port: u.port || undefined, path: u.pathname + u.search, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...headers }, timeout: 12000 }, (res) => { res.resume(); res.on('end', () => resolve({ status: res.statusCode })); });
  rq.on('timeout', () => rq.destroy(new Error('timeout'))); rq.on('error', reject); rq.end(data);
});
function _setPostImplForTests(fn) { _post = fn || _post; }
const ADV_STATES = ['requested', 'approved', 'funded', 'repaid', 'declined', 'overdue', 'cancelled'];
const advView = (a) => ({ id: a.id, no: a.no, institution: { kind: a.institution.kind, id: a.institution.id, name: a.institution.name }, amount: a.amount, currency: a.currency, feePct: a.feePct, fee: a.fee, totalRepay: a.totalRepay, tenorDays: a.tenorDays,
  purpose: a.purpose, financier: a.financier.name, source: a.financier.source, status: a.status, dueAt: a.dueAt || null, pushed: a.pushed || null, history: a.history, createdAt: a.createdAt });
const quoteAdvance = (t, amount) => { const fee = round2(amount * t.b2b.feePct / 100); return { amount: round2(amount), feePct: t.b2b.feePct, fee, totalRepay: round2(amount + fee), tenorDays: t.b2b.tenorDays }; };
async function advanceQuote(amount) { const t = await getTerms(); const a = Number(amount); if (!(a > 0)) throw err(422, 'Enter an amount.'); return quoteAdvance(t, a); }
/** institution: { kind: 'shop'|'hospital', id, name, currency, payTo: { provider, number, name } } */
async function requestAdvance(institution, b = {}) {
  const t = await getTerms(); if (!t.b2b.enabled) throw err(404, 'Working-capital advances are not open yet.');
  if (!t.b2b.eligible[institution.kind === 'shop' ? 'shops' : 'hospitals']) throw err(403, 'Advances are not open to your kind of business yet.');
  const amount = Number(b.amount); if (!(amount > 0)) throw err(422, 'Enter the amount you need.'); if (amount > t.b2b.maxAmount) throw err(422, `The largest advance is ${institution.currency} ${t.b2b.maxAmount}.`);
  const purpose = String(b.purpose || '').trim().slice(0, 200); if (purpose.length < 5) throw err(422, 'Say briefly what the advance is for, for example restocking.');
  const open = (await allOf(ADV)).filter((a) => a.institution.kind === institution.kind && a.institution.id === institution.id && ['requested', 'approved', 'funded', 'overdue'].includes(a.status));
  if (open.length) throw err(409, 'You have an advance that is still open. Repay it before asking for another.');
  const q = quoteAdvance(t, amount);
  const a = { id: rid('adv'), no: `WC-${crypto.randomInt(100000, 1000000)}`, institution: { ...institution }, currency: institution.currency, ...q, purpose,
    financier: { name: t.b2b.financier.name, source: t.b2b.source }, status: 'requested', history: [{ at: now(), type: 'requested' }], createdAt: now() };
  if (t.b2b.financier.pushUrl) {
    const body = { event: 'advance.requested', reference: a.no, institution: { kind: institution.kind, name: institution.name, payTo: institution.payTo }, amount: a.amount, currency: a.currency, feePct: a.feePct, fee: a.fee, totalRepay: a.totalRepay, tenorDays: a.tenorDays, purpose };
    const sig = crypto.createHmac('sha256', t.b2b.financier.secret || '').update(JSON.stringify(body)).digest('hex');
    try { const r = await _post(t.b2b.financier.pushUrl, body, { 'x-hnn-signature': sig }); a.pushed = { at: now(), status: r.status }; } catch (e) { a.pushed = { at: now(), error: e.message }; }
  }
  await store.settings.set(ADV + a.id, a); return advView(a);
}
async function advancesOf(kind, id) { return (await allOf(ADV)).filter((a) => a.institution.kind === kind && a.institution.id === id).sort((x, y) => (x.createdAt < y.createdAt ? 1 : -1)).map(advView); }
async function adminAdvances() { return (await allOf(ADV)).sort((x, y) => (x.createdAt < y.createdAt ? 1 : -1)).slice(0, 300).map(advView); }
const NEXT = { requested: ['approved', 'declined', 'cancelled'], approved: ['funded', 'cancelled'], funded: ['repaid', 'overdue'], overdue: ['repaid'] };
/** Operator or financier records each step: approved, funded (starts the clock), repaid, declined, overdue. */
async function setAdvanceStatus(id, status, { note } = {}, hooks = {}) {
  const a = await store.settings.get(ADV + id); if (!a) throw err(404, 'advance_not_found'); if (!ADV_STATES.includes(status)) throw err(422, 'unknown status');
  if (!(NEXT[a.status] || []).includes(status)) throw err(409, `An advance that is ${a.status} cannot become ${status}.`);
  a.status = status; a.history.push({ at: now(), type: status, ...(note ? { note: String(note).slice(0, 200) } : {}) });
  if (status === 'funded') a.dueAt = new Date(Date.now() + a.tenorDays * 86400000).toISOString();
  await store.settings.set(ADV + id, a);
  if (hooks.tell && a.institution.phone) {
    const msg = { approved: `Your advance ${a.no} of ${a.currency} ${a.amount.toFixed(2)} is approved.`, funded: `Your advance ${a.no} has been paid. Repay ${a.currency} ${a.totalRepay.toFixed(2)} by ${String(a.dueAt || '').slice(0, 10)}.`, declined: `Your advance ${a.no} was not approved.`, repaid: `Thank you. Advance ${a.no} is repaid.`, overdue: `Advance ${a.no} is overdue. Please repay ${a.currency} ${a.totalRepay.toFixed(2)}.` }[status];
    if (msg) await hooks.tell(a.institution.phone, msg);
  }
  return advView(a);
}
async function sweepAdvances(hooks = {}) { let n = 0; for (const a of await allOf(ADV)) if (a.status === 'funded' && a.dueAt && Date.now() > Date.parse(a.dueAt)) { await setAdvanceStatus(a.id, 'overdue', {}, hooks); n++; } return { overdue: n }; }

module.exports = { getTerms, setTerms, adminView, consumerTerms, publicTerms, requestVariation, variationsOf, adminVariations, decideVariation, advanceQuote, requestAdvance, advancesOf, adminAdvances, setAdvanceStatus, sweepAdvances, _setPostImplForTests };
