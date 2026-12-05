'use strict';

const crypto = require('crypto');
const store = require('../store');
const config = require('../config');

/**
 * AP Remittance: how a benefactor's money reaches a shop, a facility or a person, locally or from abroad.
 *
 * The partner behind it (PayAngel) is not named anywhere a customer, benefactor or shop can see until the partner
 * allows its brand to be shown. Everything public says "AP Remittance"; the partner lives only in this file's
 * settings (`partner`) and the operator's Master Control page.
 *
 * The Biller never holds the money. It asks the partner for a quote, asks it to create the transfer, and records the
 * partner's status callbacks. Sandbox (the default) simulates the partner. HNN's partner contract below is a PROPOSAL,
 * not confirmed with the partner: when their real API is known, only `live*()` in this file changes.
 *
 *   consume (we call them)   POST {baseUrl}/quotes     { from, to, amount, currency, payCurrency }        -> { rate, fee, payAmount }
 *                            POST {baseUrl}/transfers  { reference, kind, amount, payCurrency, sender, recipient, callbackUrl } -> { partnerRef, status, payUrl }
 *   generate (they call us)  POST /ap-remit-hooks/<secret>/status  { reference, status: paid|delivered|failed, partnerRef }
 *                            requests we send carry  x-apremit-signature: sha256=HMAC(body, secret)
 */
const CFG = 'apremit:cfg'; const SEC = 'apremit:secret';
const err = (status, message) => { const e = new Error(message); e.status = status; return e; };
const now = () => new Date().toISOString();
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const base = () => String(process.env.INSURECREDIT_PUBLIC_URL ? '' : '') || String(config.messaging.publicBaseUrl || '').replace(/\/$/, '');
const PUBLIC_NAME = 'AP Remittance';

// Demo rates (units of the receiving currency per 1 unit paid). Used only in sandbox when the operator has set none.
const DEMO_RATES = { 'GBP>GHS': 15.5, 'USD>GHS': 12.2, 'EUR>GHS': 13.2, 'GBP>NGN': 2000, 'USD>NGN': 1550, 'EUR>NGN': 1700, 'NGN>GHS': 0.0079, 'GHS>NGN': 126 };

const DEFAULTS = () => ({
  enabled: false, sandbox: true, partner: { id: 'payangel', baseUrl: '', apiKey: '', merchantId: '' },
  payCurrencies: ['GHS', 'NGN', 'GBP', 'USD', 'EUR'], feePct: 2, minAmount: 1, requestTtlDays: 7, maxOpenPerRequester: 5, rates: {},
});
async function getConfig() { const s = (await store.settings.get(CFG)) || {}; const d = DEFAULTS(); return { ...d, ...s, partner: { ...d.partner, ...(s.partner || {}) }, rates: { ...(s.rates || {}) } }; }
const view = (c) => ({ ...c, partner: { ...c.partner, apiKey: c.partner.apiKey ? '••••' + String(c.partner.apiKey).slice(-4) : '' }, publicName: PUBLIC_NAME });
async function setConfig(p = {}) {
  const n = await getConfig();
  for (const k of ['enabled', 'sandbox']) if (p[k] !== undefined) n[k] = !!p[k];
  if (p.partner) {
    const q = p.partner;
    if (q.baseUrl !== undefined) { const u = String(q.baseUrl).trim(); if (u && !/^https:\/\/[^\s]+$/i.test(u)) throw err(422, 'baseUrl must be https'); n.partner.baseUrl = u.replace(/\/$/, ''); }
    if (q.apiKey !== undefined && q.apiKey !== '' && !String(q.apiKey).startsWith('••')) n.partner.apiKey = String(q.apiKey).trim().slice(0, 200);
    if (q.merchantId !== undefined) n.partner.merchantId = String(q.merchantId).trim().slice(0, 80);
  }
  if (p.payCurrencies !== undefined) { if (!Array.isArray(p.payCurrencies) || !p.payCurrencies.every((c) => /^[A-Z]{3}$/.test(c))) throw err(422, 'payCurrencies must be 3 letter codes'); n.payCurrencies = p.payCurrencies; }
  for (const [k, lo, hi] of [['feePct', 0, 15], ['minAmount', 0.01, 100000], ['requestTtlDays', 1, 60], ['maxOpenPerRequester', 1, 20]]) if (p[k] !== undefined) { const v = Number(p[k]); if (!(v >= lo && v <= hi)) throw err(422, `${k} must be between ${lo} and ${hi}`); n[k] = v; }
  if (p.rates) for (const [pair, v] of Object.entries(p.rates)) { if (!/^[A-Z]{3}>[A-Z]{3}$/.test(pair)) throw err(422, 'a rate key looks like GBP>GHS'); if (v === null) delete n.rates[pair]; else { if (!(Number(v) > 0)) throw err(422, 'a rate must be above zero'); n.rates[pair] = Number(v); } }
  if (!n.sandbox && (!n.partner.baseUrl || !n.partner.apiKey)) throw err(422, 'Live mode needs the partner base URL and API key first.');
  await store.settings.set(CFG, n); return view(n);
}
async function secret() { let s = await store.settings.get(SEC); if (!s) { s = { value: crypto.randomBytes(24).toString('hex'), at: now() }; await store.settings.set(SEC, s); } return s.value; }
async function rotateSecret() { await store.settings.set(SEC, { value: crypto.randomBytes(24).toString('hex'), at: now() }); }
async function checkSecret(given) { const s = await secret(); const a = Buffer.from(String(given || '')); const b = Buffer.from(s); return a.length === b.length && crypto.timingSafeEqual(a, b); }
async function hookUrls(baseUrl) { const b = String(baseUrl || base()).replace(/\/$/, ''); return { status: `${b}/ap-remit-hooks/${await secret()}/status` }; }

function rateFor(c, from, to) {
  if (from === to) return 1;
  const r = c.rates[`${from}>${to}`]; if (r) return r;
  if (c.sandbox && DEMO_RATES[`${from}>${to}`]) return DEMO_RATES[`${from}>${to}`];
  return 0;
}
/** What the benefactor pays for `amount` (in the receiving currency): payAmount in their currency, the fee, and the total. */
async function quote({ amount, currency, payCurrency } = {}) {
  const c = await getConfig(); if (!c.enabled) throw err(404, 'Sending help is not open yet.');
  const amt = round2(amount); if (!(amt >= c.minAmount)) throw err(422, `The smallest amount is ${currency} ${c.minAmount}.`);
  const pc = String(payCurrency || currency).toUpperCase(); if (!c.payCurrencies.includes(pc)) throw err(422, `${pc} is not available. Choose ${c.payCurrencies.join(', ')}.`);
  if (c.sandbox || !c.partner.baseUrl) {
    const rate = rateFor(c, pc, currency); if (!rate) throw err(422, `Paying in ${pc} for ${currency} is not set up yet. Choose ${currency}.`);
    const payAmount = round2(amt / rate); const fee = round2(payAmount * c.feePct / 100);
    return { amount: amt, currency, payCurrency: pc, rate, payAmount, fee, total: round2(payAmount + fee), indicative: c.sandbox, testMode: c.sandbox };
  }
  const r = await live('/quotes', { amount: amt, currency, payCurrency: pc }, c);
  return { amount: amt, currency, payCurrency: pc, rate: Number(r.rate), payAmount: round2(r.payAmount), fee: round2(r.fee), total: round2(Number(r.payAmount) + Number(r.fee)), indicative: false, testMode: false };
}
async function live(path, body, c) {
  const json = JSON.stringify(body); const sig = crypto.createHmac('sha256', await secret()).update(json).digest('hex');
  let res; try { res = await fetch(c.partner.baseUrl + path, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${c.partner.apiKey}`, 'x-merchant-id': c.partner.merchantId, 'x-apremit-signature': `sha256=${sig}` }, body: json, signal: AbortSignal.timeout(20000) }); }
  catch (_e) { throw err(502, 'The payment service could not be reached. Please try again in a minute.'); }
  let d = null; try { d = await res.json(); } catch (_e) { /* not json */ }
  if (!res.ok) throw err(502, (d && (d.error || d.message)) || 'The payment service refused this payment.');
  return d || {};
}
/** Ask the partner to create the transfer. Returns where the benefactor pays, and the partner's reference. */
async function initiate({ reference, kind, quote: q, sender, recipient, callbackBase } = {}) {
  const c = await getConfig(); if (!c.enabled) throw err(404, 'Sending help is not open yet.');
  if (c.sandbox || !c.partner.baseUrl) return { partnerRef: `sbx_${crypto.randomBytes(5).toString('hex')}`, status: 'awaiting_payment', payUrl: null, testMode: true };
  const r = await live('/transfers', { reference, kind, amount: q.amount, currency: q.currency, payCurrency: q.payCurrency, sender, recipient, callbackUrl: (await hookUrls(callbackBase)).status }, c);
  return { partnerRef: String(r.partnerRef || r.id || ''), status: r.status || 'awaiting_payment', payUrl: r.payUrl || null, testMode: false };
}
module.exports = { PUBLIC_NAME, view, getConfig, setConfig, secret, rotateSecret, checkSecret, hookUrls, quote, initiate, _internal: { rateFor, DEMO_RATES } };
