'use strict';

const crypto = require('crypto');
const https = require('https');
const http = require('http');
const store = require('../store');
const creds = require('./credentials');

/**
 * Payment and credit partners on offers (Kostoma first).
 *   Payment partners (Paystack, Payaza) take the customer's mobile money for the offer, so no loan is needed.
 *   Credit partners (SeeSail, ShopAza) give the credit instead of the standard Kostoma lender.
 *
 * Everything is set in Master Control; the apps hold no partner rules.
 *   visibility  off      nobody sees the partner
 *               preview  only people holding a preview link sent from Master Control (the default, until a partner agrees)
 *               live     everyone with an open offer
 *   connection  simulate no money moves; payments and credit decisions are played out
 *               connected real calls with the partner's keys
 *
 * Paystack's connected mode uses its published Charge API for Ghana mobile money (POST /charge, POST /charge/submit_otp,
 * GET /transaction/verify/:reference) and its signed webhook (x-paystack-signature, HMAC-SHA512 of the body with the
 * secret key). Payaza, SeeSail and ShopAza have no public API HNN could confirm: in connected mode they receive HNN's
 * own signed request at the address set in Master Control. Adjust those to each partner's documents once they arrive.
 */

const KEY = 'paypartners:cfg'; const PL = 'paypartners:plink:'; const REF = 'paypartners:ref:';
const LIST = {
  paystack: { kind: 'payment', name: 'Paystack', apiBase: 'https://api.paystack.co' },
  payaza: { kind: 'payment', name: 'Payaza', apiBase: '' },
  seesail: { kind: 'credit', name: 'SeeSail' },
  shopaza: { kind: 'credit', name: 'ShopAza' },
};
const VIS = ['off', 'preview', 'live']; const CONN = ['simulate', 'connected'];
const NETWORKS = { mtn: 'MTN MoMo', vod: 'Telecel Cash', atl: 'AirtelTigo Money' };
const KEYS = { payment: ['secretKey', 'publicKey'], credit: ['signingSecret'] };
const PAY_IDS = Object.keys(LIST).filter((id) => LIST[id].kind === 'payment');
/** Which payment partner a shop can pick (live ones; Master Control may also pick preview ones). */
async function paymentChoices({ includePreview = false } = {}) { const c = await raw(); return { default: c.defaultPayment, choices: PAY_IDS.filter((id) => c.partners[id].visibility === 'live' || (includePreview && c.partners[id].visibility === 'preview')).map((id) => ({ id, name: LIST[id].name, visibility: c.partners[id].visibility })) }; }
/** Ghana numbers: the network from the prefix, so "Click to Pay" needs one tap. Unknown prefixes ask the customer. */
function guessNetwork(e164) {
  const m = /^\+233(\d{2})/.exec(String(e164 || '')); if (!m) return null; const p = m[1];
  if (['24', '25', '53', '54', '55', '59'].includes(p)) return 'mtn'; if (['20', '50'].includes(p)) return 'vod'; if (['26', '27', '56', '57'].includes(p)) return 'atl'; return null;
}

const err = (status, message) => { const e = new Error(message); e.status = status; return e; };
const now = () => new Date().toISOString();
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const K = () => require('./kostoma');

const blank = (id) => ({ visibility: 'preview', connection: 'simulate', apiBase: LIST[id].apiBase || '', chargePath: '', statusPath: '', pushUrl: '', ratePct: null, tenorDays: null, maxAmount: null, autoApprove: true, label: '', keysEnc: null, keyHints: {} });
async function raw() {
  const s = (await store.settings.get(KEY)) || {}; const partners = {};
  for (const id of Object.keys(LIST)) partners[id] = { ...blank(id), ...((s.partners || {})[id] || {}) };
  if (!s.hookSecret) { s.hookSecret = crypto.randomBytes(16).toString('hex'); await store.settings.set(KEY, { ...s, partners }); }
  return { hookSecret: s.hookSecret, defaultPayment: PAY_IDS.includes(s.defaultPayment) ? s.defaultPayment : 'paystack', partners };
}
const keysOf = (p) => { try { return (p.keysEnc && creds.decrypt(p.keysEnc)) || {}; } catch (_e) { return {}; } };
const hint = (s) => (s ? `••••${String(s).slice(-4)}` : '');

function publicBase(b) { return String(b || require('../config').messaging.publicBaseUrl || '').replace(/\/$/, ''); }
async function addresses(baseUrl) {
  const c = await raw(); const b = publicBase(baseUrl); const kh = await K().hookUrls(b);
  return { paystackWebhook: `${b}/pay-partners/paystack/webhook`, payazaCallback: `${b}/pay-partners/${c.hookSecret}/payaza/callback`, creditCallbacks: { decision: kh.decision, funded: kh.funded, repayment: kh.repayment } };
}
/** Master Control view: keys are never sent back, only their last four characters. */
async function adminConfig(baseUrl) {
  const c = await raw(); const partners = {};
  for (const [id, p] of Object.entries(c.partners)) { const { keysEnc: _k, ...rest } = p; partners[id] = { id, ...LIST[id], ...rest, keyHints: p.keyHints || {}, hasKeys: !!p.keysEnc }; }
  return { defaultPayment: c.defaultPayment, partners, networks: NETWORKS, addresses: await addresses(baseUrl) };
}
async function setConfig(body = {}) {
  const c = await raw();
  if (body.defaultPayment !== undefined) { if (!PAY_IDS.includes(body.defaultPayment)) throw err(422, 'The default must be Paystack or Payaza.'); c.defaultPayment = body.defaultPayment; }
  for (const [id, v] of Object.entries(body.partners || {})) {
    const p = c.partners[id]; if (!p) throw err(422, `unknown partner: ${id}`); const kind = LIST[id].kind;
    if (v.visibility !== undefined) { if (!VIS.includes(v.visibility)) throw err(422, 'visibility must be off, preview or live'); p.visibility = v.visibility; }
    if (v.connection !== undefined) { if (!CONN.includes(v.connection)) throw err(422, 'connection must be simulate or connected'); p.connection = v.connection; }
    for (const f of ['apiBase', 'pushUrl']) if (v[f] !== undefined) { const u = String(v[f]).trim().replace(/\/$/, ''); if (u && !/^https:\/\/[^\s]+$/i.test(u)) throw err(422, `${LIST[id].name}: the address must start with https://`); p[f] = u; }
    for (const f of ['chargePath', 'statusPath']) if (v[f] !== undefined) { const s = String(v[f]).trim(); if (s && !/^\/[\w\-/:.{}]*$/.test(s)) throw err(422, `${LIST[id].name}: a path starts with / (use :reference for the payment reference)`); p[f] = s; }
    if (v.label !== undefined) p.label = String(v.label).trim().slice(0, 40);
    if (v.autoApprove !== undefined) p.autoApprove = !!v.autoApprove;
    for (const [f, lo, hi] of [['ratePct', 0, 30], ['tenorDays', 7, 180], ['maxAmount', 1, 1e7]]) if (v[f] !== undefined) { if (v[f] === null || v[f] === '') p[f] = null; else { const n = Number(v[f]); if (!(n >= lo && n <= hi)) throw err(422, `${LIST[id].name}: ${f} must be between ${lo} and ${hi}`); p[f] = n; } }
    if (v.keys) {
      const cur = keysOf(p); let changed = false;
      for (const f of KEYS[kind]) if (v.keys[f] !== undefined && String(v.keys[f]).trim() && !String(v.keys[f]).startsWith('••')) { cur[f] = String(v.keys[f]).trim(); changed = true; }
      if (v.keys.clear) { for (const f of KEYS[kind]) delete cur[f]; changed = true; }
      if (changed) { if (!creds.isConfigured()) throw err(422, 'Keys cannot be stored yet: the server has no encryption key (CREDENTIAL_ENCRYPTION_KEY).'); p.keysEnc = Object.keys(cur).length ? creds.encrypt(cur) : null; p.keyHints = Object.fromEntries(Object.entries(cur).map(([k, s]) => [k, hint(s)])); }
    }
    if (p.connection === 'connected') {
      const k = keysOf(p);
      if (id === 'paystack' && !k.secretKey) throw err(422, 'Paystack: enter the secret key before connecting.');
      if (id === 'payaza' && !(k.secretKey && p.apiBase && p.chargePath)) throw err(422, 'Payaza: enter the secret key, API address and payment path before connecting.');
      if (kind === 'credit' && !p.pushUrl) throw err(422, `${LIST[id].name}: enter the application address before connecting.`);
    }
  }
  await store.settings.set(KEY, c); return adminConfig();
}

// ------------------------------------------------------------------ preview links (sent from Master Control)
const plinkView = async (r) => {
  let st = null; try { st = (await K().voucherById(r.voucherId)).status; } catch (_e) { st = 'gone'; }
  return { token: r.token, url: r.url, partners: r.partners.map((id) => LIST[id].name), partnerIds: r.partners, phone: K()._internal.mask(r.phone), voucherNo: r.voucherNo, voucherStatus: st, demo: !!r.demo, note: r.note || '', opens: r.opens || 0, lastOpenedAt: r.lastOpenedAt || null, smsSent: !!r.smsSent, createdAt: r.createdAt, expiresAt: r.expiresAt, state: r.revoked ? 'revoked' : Date.now() > Date.parse(r.expiresAt) ? 'expired' : 'active' };
};
async function createPreview(b = {}, actor) {
  const c = await raw(); const k = K(); const I = k._internal;
  const partners = [...new Set((Array.isArray(b.partners) ? b.partners : []).filter((id) => LIST[id]))];
  if (!partners.length) throw err(422, 'Choose at least one partner.');
  for (const id of partners) if (c.partners[id].visibility === 'off') throw err(409, `${LIST[id].name} is switched off. Set it to "Preview links only" first.`);
  const phone = I.dial(b.phone); if (!I.validPhone(phone)) throw err(422, 'Enter the phone number to send the link to.');
  const days = Math.min(30, Math.max(1, Math.round(Number(b.days) || 7)));
  let v;
  if (String(b.voucherNo || '').trim()) { v = await k.voucherByNo(String(b.voucherNo).trim()); if (v.status !== 'offered') throw err(409, `Offer ${v.voucherNo} is ${v.status}. Preview links work on open offers; leave the number blank for a demo offer.`); }
  else v = await k.createDemoOffer(phone, days);
  const token = crypto.randomBytes(9).toString('base64url');
  const url = `${k.appUrl()}/#/o/${v.viewToken}?p=${token}`;
  const names = partners.map((id) => LIST[id].name).join(' and ');
  const sim = partners.every((id) => c.partners[id].connection === 'simulate');
  const r = { token, partners, voucherId: v.id, voucherNo: v.voucherNo, demo: !!v.demo, phone, url, note: String(b.note || '').slice(0, 120), createdAt: now(), expiresAt: new Date(Date.now() + days * 86400000).toISOString(), revoked: false, opens: 0, by: actor || null };
  const s = await I.sms(phone, `HNN Kostoma preview: see how paying with ${names} works on ${v.demo ? 'a demo' : 'this'} offer: ${url}${sim ? ' Test mode, no real money moves.' : ''} Valid ${days} day${days === 1 ? '' : 's'}.`);
  r.smsSent = !!(s && s.ok !== false); await store.settings.set(PL + token, r);
  return plinkView(r);
}
async function listPreviews() { const out = []; for (const key of await store.settings.keys(PL)) { const r = await store.settings.get(key); if (r) out.push(await plinkView(r)); } return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)); }
async function revokePreview(token) { const r = await store.settings.get(PL + token); if (!r) throw err(404, 'preview_not_found'); r.revoked = true; await store.settings.set(PL + token, r); return plinkView(r); }
async function previewFor(v, pv) {
  if (!pv) return null; const r = await store.settings.get(PL + String(pv));
  if (!r || r.revoked || r.voucherId !== v.id || Date.now() > Date.parse(r.expiresAt)) return null; return r;
}
async function touchPreview(v, pv) { const r = await previewFor(v, pv); if (r) { r.opens = (r.opens || 0) + 1; r.lastOpenedAt = now(); await store.settings.set(PL + r.token, r); } }

// ------------------------------------------------------------------ what a customer sees on an offer
async function allowedIds(v, pv) {
  const c = await raw(); const r = await previewFor(v, pv);
  return { c, r, ids: Object.keys(LIST).filter((id) => { const vis = c.partners[id].visibility; return vis === 'live' || (vis === 'preview' && r && r.partners.includes(id)); }) };
}
function creditTerms(v, p) {
  const ratePct = p.ratePct === null || p.ratePct === undefined ? (v.ratePct || 0) : p.ratePct; const tenorDays = p.tenorDays || v.tenorDays;
  const interest = round2(v.amount * ratePct / 100); return { ratePct, tenorDays, interest, totalRepay: round2(v.amount + interest) };
}
async function options(v, pv) {
  if (v.status !== 'offered') return null;
  const { c, r, ids } = await allowedIds(v, pv); if (!ids.length) return null;
  const payment = []; const credit = [];
  const shop = await store.settings.get('kostoma:shop:' + v.shop.id).catch(() => null); const want = [shop && shop.payPartner, c.defaultPayment].find((x) => x && x !== 'auto' && ids.includes(x)) || ids.find((x) => PAY_IDS.includes(x));
  for (const id of ids) {
    const p = c.partners[id]; const sim = p.connection === 'simulate';
    if (LIST[id].kind === 'payment') payment.push({ id, name: LIST[id].name, label: p.label || `Pay now with ${LIST[id].name}`, simulated: sim, networks: NETWORKS, default: id === want });
    else { const t = creditTerms(v, p); credit.push({ id, name: LIST[id].name, ...t, simulated: sim, unavailable: p.maxAmount && v.amount > p.maxAmount ? `${LIST[id].name} lends up to ${v.currency} ${p.maxAmount} for now.` : null, consentText: K().consentFor({ ...v, lender: LIST[id].name, ...t }) }); }
  }
  payment.sort((x, y) => (y.default ? 1 : 0) - (x.default ? 1 : 0));
  return { preview: !!r, payment, credit, guessedNetwork: guessNetwork(v.customer.phone) };
}

// ------------------------------------------------------------------ credit through a partner
async function creditChoice(v, id, pv) {
  if (!LIST[id] || LIST[id].kind !== 'credit') throw err(422, 'Choose who gives the credit.');
  const { c, ids } = await allowedIds(v, pv); if (!ids.includes(id)) throw err(403, `${LIST[id].name} is not available on this offer.`);
  const p = c.partners[id]; if (p.maxAmount && v.amount > p.maxAmount) throw err(422, `${LIST[id].name} lends up to ${v.currency} ${p.maxAmount} for now.`);
  return { id, name: LIST[id].name, ...creditTerms(v, p), connection: p.connection, pushUrl: p.pushUrl, autoApprove: p.autoApprove, signingSecret: keysOf(p).signingSecret || null };
}
async function lenderTarget(v) {
  if (!v.lenderPartner) return null; const c = await raw(); const p = c.partners[v.lenderPartner]; if (!p) return null;
  return { connection: p.connection, pushUrl: p.connection === 'connected' ? p.pushUrl : '', autoApprove: p.autoApprove, signingSecret: keysOf(p).signingSecret || null };
}

// ------------------------------------------------------------------ paying an offer through a payment partner
let _request = (method, url, body, headers) => new Promise((resolve, reject) => {
  const u = new URL(url); const lib = u.protocol === 'https:' ? https : http; const data = body ? JSON.stringify(body) : null;
  const rq = lib.request({ method, hostname: u.hostname, port: u.port || undefined, path: u.pathname + u.search, headers: { accept: 'application/json', ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}), ...headers }, timeout: 20000 }, (res) => {
    let s = ''; res.on('data', (d) => { s += d; }); res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch (_e) { /* not json */ } resolve({ status: res.statusCode, body: j }); });
  });
  rq.on('timeout', () => rq.destroy(new Error('timeout'))); rq.on('error', reject); if (data) rq.write(data); rq.end();
});
function _setRequestImplForTests(fn) { _request = fn; }
const localPhone = (p) => (p.startsWith('+233') ? `0${p.slice(4)}` : p.replace(/^\+/, ''));

async function partnerFor(v, id, pv) {
  if (!LIST[id] || LIST[id].kind !== 'payment') throw err(422, 'Choose how to pay.');
  const { c, ids } = await allowedIds(v, pv); if (!ids.includes(id)) throw err(403, `${LIST[id].name} is not available on this offer.`);
  return { ...c.partners[id], keys: keysOf(c.partners[id]) };
}
function applyPaystack(g, d) {
  const st = d && d.status;
  if (st === 'success') { g.status = 'success'; return; }
  if (st === 'send_otp') { g.status = 'otp'; g.message = d.display_text || 'Enter the code your network sent you.'; return; }
  if (st === 'pay_offline' || st === 'pending' || st === 'ongoing') { g.status = 'pending'; g.message = d.display_text || 'Approve the payment prompt on your phone, then press "I approved it".'; return; }
  if (st === 'failed' || st === 'abandoned' || st === 'reversed') { g.status = 'failed'; g.message = (d.gateway_response || d.message || 'The payment did not go through.'); return; }
  g.status = 'pending';
}
function applyGeneric(g, b) {
  const st = String((b && (b.status || (b.data && b.data.status))) || '').toLowerCase();
  if (['success', 'successful', 'completed', 'paid'].includes(st)) g.status = 'success';
  else if (['failed', 'declined', 'cancelled', 'canceled', 'reversed'].includes(st)) { g.status = 'failed'; g.message = (b && (b.message || (b.data && b.data.message))) || 'The payment did not go through.'; }
  else { g.status = 'pending'; g.message = (b && b.message) || 'Approve the payment prompt on your phone, then press "I approved it".'; }
}
/** Starts a payment. Returns the voucher, with v.gateway showing where it stands; a finished payment marks the offer paid. */
async function startPayment(v, { partner, phone, network, pv } = {}) {
  if (v.status !== 'offered') throw err(409, 'This offer can no longer be paid.');
  if (!partner) { const o = await options(v, pv); const d = o && o.payment.find((x) => x.default); if (!d) throw err(403, 'Paying here is not switched on yet. Send the money to the shop\'s wallet, then press "I have paid".'); partner = d.id; }
  const p = await partnerFor(v, partner, pv); const I = K()._internal;
  const ph = phone ? I.dial(phone) : v.customer.phone; if (!I.validPhone(ph)) throw err(422, 'Enter the mobile money number to pay from.');
  if (!network) network = guessNetwork(ph);
  if (!NETWORKS[network]) { const e = err(422, 'Choose your network: MTN, Telecel or AirtelTigo.'); e.needs = 'network'; throw e; }
  const reference = `${v.voucherNo}-${crypto.randomBytes(3).toString('hex')}`;
  const g = { partner, name: LIST[partner].name, reference, phone: I.mask(ph), network, simulated: p.connection === 'simulate', status: 'pending', message: '', startedAt: now() };
  await store.settings.set(REF + reference, { voucherId: v.id, partner });
  if (g.simulated) g.message = `Test mode: no money moves. In real use ${NETWORKS[network]} sends a prompt to ${g.phone} to approve ${v.currency} ${v.amount.toFixed(2)}. Press "I approved it" to finish.`;
  else if (partner === 'paystack') {
    const r = await _request('POST', `${p.apiBase || LIST.paystack.apiBase}/charge`, { email: `${ph.replace(/\D/g, '')}@customers.hnnworld.com`, amount: Math.round(v.amount * 100), currency: v.currency, reference, mobile_money: { phone: localPhone(ph), provider: network }, metadata: { voucherNo: v.voucherNo, shop: v.shop.name } }, { authorization: `Bearer ${p.keys.secretKey}` }).catch(() => null);
    if (!r || !r.body) throw err(502, 'Paystack could not be reached. Try again, or pay another way.');
    if (r.status >= 400 || r.body.status === false) throw err(402, r.body.message || 'Paystack did not accept the request.');
    applyPaystack(g, r.body.data);
  } else {
    const r = await _request('POST', `${p.apiBase}${p.chargePath}`, { reference, amount: v.amount, currency: v.currency, phone: ph, network, description: `Kostoma ${v.voucherNo} at ${v.shop.name}`, callbackUrl: (await addresses()).payazaCallback }, { authorization: `Bearer ${p.keys.secretKey}`, ...(p.keys.publicKey ? { 'x-public-key': p.keys.publicKey } : {}) }).catch(() => null);
    if (!r || !r.body) throw err(502, `${g.name} could not be reached. Try again, or pay another way.`);
    if (r.status >= 400) throw err(402, r.body.message || `${g.name} did not accept the request.`);
    applyGeneric(g, r.body);
  }
  if (g.status === 'failed') throw err(402, g.message);
  return K().gatewayUpdate(v, g);
}
async function submitOtp(v, { otp } = {}) {
  const g = v.gateway; if (!g || v.status !== 'offered') throw err(409, 'There is no payment waiting for a code.'); if (g.partner !== 'paystack' || g.simulated) throw err(409, 'This payment does not need a code.');
  const p = await raw(); const keys = keysOf(p.partners.paystack);
  const r = await _request('POST', `${p.partners.paystack.apiBase || LIST.paystack.apiBase}/charge/submit_otp`, { otp: String(otp || '').trim(), reference: g.reference }, { authorization: `Bearer ${keys.secretKey}` }).catch(() => null);
  if (!r || !r.body) throw err(502, 'Paystack could not be reached. Try again.'); if (r.status >= 400 || r.body.status === false) throw err(422, r.body.message || 'The code was not accepted.');
  applyPaystack(g, r.body.data); if (g.status === 'success') return verifyAndFinish(v); if (g.status === 'failed') { await K().gatewayUpdate(v, null); throw err(402, g.message); }
  return K().gatewayUpdate(v, g);
}
/** "I approved it": asks the partner whether the money arrived. Only the partner's answer marks the offer paid. */
async function checkPayment(v) {
  const g = v.gateway; if (!g || v.status !== 'offered') throw err(409, 'There is no payment to check.');
  if (g.simulated) return K().gatewayPaid(v, { partner: g.partner, name: g.name, reference: g.reference, simulated: true });
  return verifyAndFinish(v);
}
async function verifyAndFinish(v) {
  const g = v.gateway; const c = await raw(); const p = c.partners[g.partner]; const keys = keysOf(p);
  if (g.partner === 'paystack') {
    const r = await _request('GET', `${p.apiBase || LIST.paystack.apiBase}/transaction/verify/${encodeURIComponent(g.reference)}`, null, { authorization: `Bearer ${keys.secretKey}` }).catch(() => null);
    if (!r || !r.body || !r.body.data) throw err(502, 'Paystack could not be reached. Try again in a moment.');
    const d = r.body.data;
    if (d.status === 'success') { if (Number(d.amount) !== Math.round(v.amount * 100) || String(d.currency).toUpperCase() !== v.currency) throw err(409, 'The amount paid does not match this offer. Contact HNN.'); return K().gatewayPaid(v, { partner: g.partner, name: g.name, reference: g.reference }); }
    applyPaystack(g, d);
  } else {
    if (!p.statusPath) throw err(409, `${g.name} confirms by its own message to HNN. We will text you when it arrives.`);
    const r = await _request('GET', `${p.apiBase}${p.statusPath.replace(':reference', encodeURIComponent(g.reference))}`, null, { authorization: `Bearer ${keys.secretKey}` }).catch(() => null);
    if (!r || !r.body) throw err(502, `${g.name} could not be reached. Try again in a moment.`);
    applyGeneric(g, r.body); if (g.status === 'success') return K().gatewayPaid(v, { partner: g.partner, name: g.name, reference: g.reference });
  }
  if (g.status === 'failed') { const m = g.message; await K().gatewayUpdate(v, null); throw err(402, m); }
  g.message = 'Not received yet. Approve the prompt on your phone, then press "I approved it" again.';
  return K().gatewayUpdate(v, g);
}
async function cancelPayment(v) { if (v.status !== 'offered' || !v.gateway) throw err(409, 'There is no payment to cancel.'); return K().gatewayUpdate(v, null); }

// ------------------------------------------------------------------ partner messages to HNN
async function byReference(reference) { const r = await store.settings.get(REF + String(reference || '')); return r ? { ...r, v: await K().voucherById(r.voucherId).catch(() => null) } : null; }
/** Paystack webhook: the signature is checked against the raw body before anything is read. */
async function paystackWebhook(rawBody, signature) {
  const c = await raw(); const keys = keysOf(c.partners.paystack); if (!keys.secretKey) throw err(404, 'not_found');
  const want = crypto.createHmac('sha512', keys.secretKey).update(rawBody).digest('hex'); const a = Buffer.from(String(signature || '')); const b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw err(401, 'bad signature');
  let e; try { e = JSON.parse(rawBody.toString('utf8')); } catch (_e) { throw err(400, 'bad body'); }
  if (e.event !== 'charge.success' || !e.data) return { ok: true, ignored: e.event };
  const r = await byReference(e.data.reference); if (!r || !r.v) return { ok: true, ignored: 'unknown reference' };
  if (r.v.status === 'paid') return { ok: true, already: true };
  if (r.v.status !== 'offered' || Number(e.data.amount) !== Math.round(r.v.amount * 100)) return { ok: true, ignored: 'state or amount' };
  await K().gatewayPaid(r.v, { partner: 'paystack', name: 'Paystack', reference: e.data.reference }); return { ok: true };
}
/** Payaza (and any partner without a signed webhook): the secret in the address is the credential; a status address, when set, is asked again. */
async function genericCallback(secret, id, body = {}) {
  const c = await raw(); const a = Buffer.from(String(secret || '')); const b = Buffer.from(c.hookSecret);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b) || !LIST[id] || LIST[id].kind !== 'payment') throw err(404, 'not_found');
  const r = await byReference(body.reference || (body.data && body.data.reference)); if (!r || !r.v || r.partner !== id) return { ok: true, ignored: 'unknown reference' };
  if (r.v.status === 'paid') return { ok: true, already: true }; if (r.v.status !== 'offered' || !r.v.gateway || r.v.gateway.reference !== (body.reference || body.data.reference)) return { ok: true, ignored: 'state' };
  if (c.partners[id].statusPath) { await verifyAndFinish(r.v).catch(() => null); return { ok: true, checked: true }; }
  const g = { ...r.v.gateway }; applyGeneric(g, body); if (g.status === 'success') await K().gatewayPaid(r.v, { partner: id, name: LIST[id].name, reference: g.reference }); else if (g.status === 'failed') await K().gatewayUpdate(r.v, null);
  return { ok: true };
}

module.exports = { paymentChoices, guessNetwork, LIST, NETWORKS, adminConfig, setConfig, addresses, createPreview, listPreviews, revokePreview, previewFor, touchPreview, options, creditChoice, lenderTarget, startPayment, submitOtp, checkPayment, cancelPayment, paystackWebhook, genericCallback, _setRequestImplForTests };
