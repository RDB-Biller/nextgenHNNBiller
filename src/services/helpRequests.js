'use strict';

const crypto = require('crypto');
const store = require('../store');
const config = require('../config');
const messaging = require('./messaging');
const k = require('./kostoma');
const ap = require('./apRemit');

/**
 * Help requests ("ask someone to pay"), shared by Kostoma and InsureCredit.
 *
 * Instead of a loan, a person asks a benefactor (a relative, an employer, a charity, a well-wisher, here or abroad) to
 * cover a need: everyday goods at a shop, or the person's share of a medical bill. Nothing is lent. The benefactor
 * gets a link, sees exactly what the money is for, and chooses:
 *   - pay the shop (or facility) directly: the shop is told to serve the person and sends the benefactor a receipt, or
 *   - pay the person: the person gets the money; the shop then sends the benefactor a receipt independently, using a
 *     receipt link the person can pass on.
 * The money moves through AP Remittance (see apRemit.js). The Biller never holds it.
 *
 * When a lender declined a person's loan, the request carries that as evidence, verified by HNN, so the benefactor
 * can see the need is real. Declined people are prompted to ask.
 */
const DTOK = 'help:dtok:';
const REQ = 'help:req:'; const TOK = 'help:tok:'; const RTOK = 'help:rtok:'; const PAY = 'help:pay:';
const { err, now, round2, dial, validPhone, mask, rid, allOf, sms, tell, first } = k._internal;
const ALPHA = 'abcdefghjkmnpqrstuvwxyz23456789';
const token = (n) => { let t = ''; for (let i = 0; i < n; i++) t += ALPHA[crypto.randomInt(ALPHA.length)]; return t; };
const ACTIVE = ['awaiting_benefactor', 'awaiting_payment', 'paid', 'delivered', 'received'];
const base = () => String(config.messaging.publicBaseUrl || '').replace(/\/$/, '');
const giveBase = (p) => (p === 'insurecredit' ? String(process.env.INSURECREDIT_PUBLIC_URL || base()).replace(/\/$/, '') : base());
const giveLink = (r) => `${giveBase(r.product)}/give/${r.token}`;
const receiptLink = (r) => `${giveBase(r.product)}/receipt/${r.receipt.token}`;
const save = (r) => store.settings.set(REQ + r.id, r);
const ev = (r, type, detail) => { (r.history = r.history || []).push({ at: now(), type, ...(detail ? { detail } : {}) }); };
const money = (a, c) => `${c} ${Number(a).toFixed(2)}`;
const brand = (p) => (p === 'insurecredit' ? 'InsureCredit' : p === 'facility' ? 'HNN Biller' : 'Kostoma');
const detailsLink = (r) => `${giveBase(r.product)}/details/${r.detailsToken}`;
const clip = (s, n) => String(s || '').trim().slice(0, n);

const requesterView = (r) => ({
  id: r.id, no: r.no, product: r.product, status: r.status, summary: r.need.summary, items: r.need.items || [], lines: r.need.lines || [], amount: r.need.amount, currency: r.need.currency,
  recipientName: r.need.recipient ? r.need.recipient.name : null, benefactor: { name: r.benefactor.name || null, phone: r.benefactor.phone ? mask(r.benefactor.phone) : null, country: r.benefactor.country || null },
  origin: r.origin ? { type: r.origin.type, by: r.origin.by, entry: r.origin.entry } : null, detailsLink: r.status === 'awaiting_details' ? detailsLink(r) : null,
  evidence: r.evidence, mode: r.mode, paid: r.payment ? { amount: r.payment.quote.amount, currency: r.payment.quote.currency, status: r.payment.status } : null,
  receipt: r.receipt && r.receipt.at ? { at: r.receipt.at, amount: r.receipt.amount, note: r.receipt.note, number: r.receipt.number } : null,
  link: giveLink(r), receiptLink: r.mode === 'to_person' && !(r.receipt && r.receipt.at) ? receiptLink(r) : null,
  next: nextFor(r), history: r.history.map((h) => ({ at: h.at, type: h.type })), expiresAt: r.expiresAt, createdAt: r.createdAt,
});
function nextFor(r) {
  const who = r.benefactor.name || 'your benefactor';
  return ({
    awaiting_details: `${(r.origin && r.origin.by) || 'The facility'} texted you a link to add who should be asked to help. The amount and purpose are fixed.`,
    awaiting_benefactor: `Waiting for ${who} to open the link and choose how to help. You can send the link again.`,
    awaiting_payment: `${who} has chosen how to help and is paying now.`,
    paid: 'The payment is on its way. We will text you when it arrives.',
    delivered: r.mode === 'to_shop' ? `The money has reached ${r.need.recipient.name}. Go to the shop and collect what you asked for.` : 'The money has reached you. Buy what you need, then give the receipt link below to the shop so they can send the receipt to your benefactor.',
    received: 'You confirmed you received it. The shop can now send the receipt to your benefactor.',
    completed: `Done. ${who} has the receipt.`, declined: `${who} could not help this time. You can ask someone else.`, cancelled: 'You cancelled this request.', expired: 'No answer in time. You can ask again.',
  })[r.status];
}
const benefactorView = (r) => ({
  no: r.no, brand: brand(r.product), status: r.status, requesterFirstName: first(r.requester.name), need: r.need.summary, items: r.need.items || [], lines: r.need.lines || [], itemBased: !!r.need.itemBased, amount: r.need.amount, currency: r.need.currency,
  recipient: r.need.recipient ? { name: r.need.recipient.name, kind: r.need.recipient.kind } : null, canPayShop: !!r.need.recipient, evidence: r.evidence, mode: r.mode, benefactorName: r.benefactor.name,
  payment: r.payment ? { quote: r.payment.quote, status: r.payment.status, testMode: !!r.payment.testMode, payUrl: r.payment.payUrl || null } : null,
  receipt: r.receipt && r.receipt.at ? { at: r.receipt.at, amount: r.receipt.amount, items: r.receipt.items, note: r.receipt.note, number: r.receipt.number, by: r.receipt.by } : null,
  payCurrencies: null, expiresAt: r.expiresAt, partnerName: ap.PUBLIC_NAME,
});

async function open() { const c = await ap.getConfig(); if (!c.enabled) throw err(404, 'Asking for help is not open yet.'); return c; }
async function status() { const c = await ap.getConfig(); return { enabled: c.enabled, payCurrencies: c.payCurrencies, partnerName: ap.PUBLIC_NAME }; }

// What the request is for, taken from the person's own voucher or application (never from what they type about someone else's).
async function needFromKostoma(account, b) {
  const kc = await k.getConfig();
  if (b.ref) {
    const v = (await allOf('kostoma:vch:')).find((x) => x.customer.phone === account.phone && x.voucherNo === String(b.ref).trim());
    if (!v) throw err(404, 'We could not find that voucher on your account.');
    const declined = v.status === 'declined';
    return { need: { summary: `Everyday goods from ${v.shop.name}`, items: v.items.map((i) => `${i.qty} × ${i.name}`), amount: v.amount, currency: v.currency, recipient: { kind: 'shop', id: v.shop.id, name: v.shop.name, wallet: v.shop.wallet, phone: v.shop.ownerPhone || null, country: v.shop.country || null } },
      evidence: declined ? { type: 'loan_declined', source: 'Kostoma', ref: v.voucherNo, at: (v.history.find((h) => h.type === 'declined') || {}).at || null, verifiedBy: 'HNN' } : null, ref: v.voucherNo };
  }
  const s = await findShop(b.shop); const cur = (kc.countries[s.country] || {}).currency || 'GHS';
  const recipient = { kind: 'shop', id: s.id, name: s.name, wallet: s.wallet, phone: s.ownerPhone || null, country: s.country };
  const picks = Array.isArray(b.items) ? b.items.filter((x) => x && x.inventoryId) : [];
  if (picks.length) {
    // Prices come from the shop's own list. The person can only change how many.
    const inv = new Map((s.inventory || []).map((x) => [x.id, x])); const lines = [];
    for (const p of picks.slice(0, 30)) { const x = inv.get(p.inventoryId); if (!x) throw err(422, 'One of the items is no longer on the shop\'s list. Refresh and try again.'); const qty = Math.round(Number(p.qty)); if (!(qty >= 1 && qty <= 99)) throw err(422, `How many ${x.name}? Choose between 1 and 99.`); lines.push({ name: x.name, qty, price: x.price, brand: x.brand || '' }); }
    const amount = round2(lines.reduce((a, l) => a + l.qty * l.price, 0));
    return { need: { summary: clip(b.summary, 200) || `Items from ${s.name}`, items: lines.map((l) => `${l.qty} × ${l.name}`), lines, amount, currency: cur, itemBased: true, recipient }, evidence: null, ref: null };
  }
  if (s.inventoryOnly || (s.inventory || []).length) { if (s.inventoryOnly) throw err(422, `${s.name} sells from a fixed list. Pick the items you need.`); }
  const amt = round2(b.amount); if (!(amt > 0)) throw err(422, 'Pick the items you need, or enter how much you need.');
  const what = clip(b.summary, 200); if (what.length < 3) throw err(422, 'Say what you need, for example "food and soap for the week".');
  return { need: { summary: what, items: [], amount: amt, currency: cur, recipient }, evidence: null, ref: null };
}
async function findShop(raw) {
  const key = String(raw || '').trim(); if (!key) throw err(422, 'Say which shop the help is for: its code or its phone number.');
  const shops = await allOf('kostoma:shop:'); const ph = dial(key);
  const s = shops.find((x) => x.status === 'active' && (x.id === key || (x.code || k._internal.shopCode(x)) === key.toUpperCase() || x.ownerPhone === ph || x.claimPhone === ph)); if (!s) throw err(404, 'We could not find an active Kostoma shop with that code or phone number.'); return s;
}
/** The person looks up a shop to see its items and prices before asking. */
async function shopLookup(account, q) {
  await open(); const s = await findShop(q); const cfg = await k.getConfig();
  return { id: s.id, name: s.name, area: s.area, country: s.country, currency: (cfg.countries[s.country] || {}).currency || 'GHS', listOnly: !!s.inventoryOnly, items: (s.inventory || []).map((i) => ({ id: i.id, name: i.name, category: i.category, categoryLabel: k.CATEGORIES[i.category], price: i.price, brand: i.brand || '' })) };
}
async function needFromInsureCredit(account, b) {
  const credit = require('./insurecredit'); const no = String(b.ref || '').replace(/\D/g, ''); if (!no) throw err(422, 'Choose the offer this help is for.');
  const a = await store.credits.byAppNo(no); const mine = await credit.mine(account);
  if (!a || !mine.offers.some((o) => o.applicationNo === a.appNo)) throw err(404, 'We could not find that application on your account.');
  const tenant = a.tenantId ? await store.tenants.get(a.tenantId) : null; const declined = a.status === 'declined'; const amt = round2(b.amount) > 0 ? Math.min(round2(b.amount), a.amount) : (a.loanable || a.amount);
  return { need: { summary: `Your share of the medical bill at ${a.facility}`, items: [], amount: amt, currency: a.currency, recipient: { kind: 'facility', id: a.tenantId || null, name: a.facility, wallet: null, phone: (tenant && tenant.contact && tenant.contact.phone) || null, country: null } },
    evidence: declined ? { type: 'loan_declined', source: 'InsureCredit', ref: a.appNo, at: a.decision && a.decision.at, verifiedBy: 'HNN' } : null, ref: a.appNo };
}

async function create(account, b = {}) {
  const c = await open(); const product = b.product === 'insurecredit' ? 'insurecredit' : 'kostoma';
  if (!(account.phone && account.phoneVerified)) throw err(403, 'Confirm your mobile number first, so your benefactor knows the request is from you.');
  const mineOpen = (await allOf(REQ)).filter((r) => isMine(r, account) && ACTIVE.includes(r.status));
  if (mineOpen.length >= c.maxOpenPerRequester) throw err(429, 'You have several open requests already. Wait for an answer or cancel one.');
  const bn = clip(b.benefactor && b.benefactor.name, 60); const bp = dial(b.benefactor && b.benefactor.phone);
  if (bn.length < 2) throw err(422, 'Enter your benefactor\'s name.'); if (!validPhone(bp)) throw err(422, 'Enter your benefactor\'s mobile number with the country code if they live abroad, for example +44 7700 900123.');
  if (bp === account.phone) throw err(422, 'Your benefactor needs a different number from yours.');
  const src = product === 'insurecredit' ? await needFromInsureCredit(account, b) : await needFromKostoma(account, b);
  if ((await allOf(REQ)).some((r) => isMine(r, account) && ACTIVE.includes(r.status) && src.ref && r.need.ref === src.ref)) throw err(409, 'You already asked someone to help with this.');
  const payout = { provider: clip(b.payout && b.payout.provider, 30) || 'mobile money', number: dial((b.payout && b.payout.number) || account.phone) };
  if (!validPhone(payout.number)) throw err(422, 'Enter the mobile money number where you would like to receive money.');
  const r = { id: rid('hr'), no: `HR-${crypto.randomInt(100000, 1000000)}`, product, token: token(14), requester: { id: account._id ? String(account._id) : null, name: `${account.first_name || ''} ${account.last_name || ''}`.trim(), phone: account.phone, country: clip(b.country, 2).toUpperCase() || null, payout },
    need: { ...src.need, ref: src.ref }, evidence: src.evidence, benefactor: { name: bn, phone: bp, email: clip(b.benefactor.email, 120) || null, country: clip(b.benefactor.country, 2).toUpperCase() || null, relationship: clip(b.benefactor.relationship, 40) || null },
    mode: null, status: 'awaiting_benefactor', payment: null, receipt: { token: token(14), at: null }, history: [], createdAt: now(), expiresAt: new Date(Date.now() + c.requestTtlDays * 86400000).toISOString() };
  ev(r, 'requested'); await save(r); await store.settings.set(TOK + r.token, r.id); await store.settings.set(RTOK + r.receipt.token, r.id);
  await notifyBenefactor(r); return requesterView(r);
}
async function notifyBenefactor(r) {
  const what = r.need.items && r.need.items.length ? r.need.summary : r.need.summary;
  const evid = r.evidence ? ' Their loan application was declined, so they are asking for your help instead.' : '';
  await sms(r.benefactor.phone, `${brand(r.product)}: ${first(r.requester.name)} asked you to help with ${what} (${money(r.need.amount, r.need.currency)}).${evid} See exactly what it is for, and choose how to help, here: ${giveLink(r)} . You are never charged by opening it.`);
}

// a request is yours if you made it, or if a facility made it for your confirmed phone number
const isMine = (r, account) => (r.requester.id ? r.requester.id === String(account._id) : !!(account.phoneVerified && account.phone && account.phone === r.requester.phone));
const mineOf = async (account, id) => { const r = await store.settings.get(REQ + id); if (!r || !isMine(r, account)) throw err(404, 'request_not_found'); return r; };
async function list(account) { return (await allOf(REQ)).filter((r) => isMine(r, account)).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).map(requesterView); }
async function get(account, id) { return requesterView(await mineOf(account, id)); }
async function cancel(account, id) { const r = await mineOf(account, id); if (r.status !== 'awaiting_benefactor') throw err(409, 'This request can no longer be cancelled.'); r.status = 'cancelled'; ev(r, 'cancelled'); await save(r); return requesterView(r); }
async function resend(account, id) { const r = await mineOf(account, id); if (r.status !== 'awaiting_benefactor') throw err(409, 'This request is no longer waiting.'); if (r.history.filter((h) => h.type === 'resent').length >= 3) throw err(429, 'You already sent this three times.'); ev(r, 'resent'); await save(r); await notifyBenefactor(r); return requesterView(r); }
async function confirmReceived(account, id) { const r = await mineOf(account, id); if (r.mode !== 'to_person' || r.status !== 'delivered') throw err(409, 'There is nothing to confirm yet.'); r.status = 'received'; ev(r, 'received'); await save(r); await sms(r.benefactor.phone, `${brand(r.product)}: ${first(r.requester.name)} confirmed the money you sent arrived (${r.no}). The shop will send you a receipt.`); return requesterView(r); }

// ---- benefactor (the token in the link is the credential)
async function byToken(t) { const id = await store.settings.get(TOK + String(t || '')); const r = id && await store.settings.get(REQ + id); if (!r) throw err(404, 'This link is not valid.'); return r; }
async function expireIf(r) { if (['awaiting_benefactor', 'awaiting_details'].includes(r.status) && Date.now() > Date.parse(r.expiresAt)) { r.status = 'expired'; ev(r, 'expired'); await save(r); } return r; }
async function bView(t) {
  const r = await expireIf(await byToken(t)); if (!r.openedAt) { r.openedAt = now(); ev(r, 'opened'); await save(r); await tell(r.requester.phone, brand(r.product), `${r.benefactor.name} opened your request ${r.no}.`, r.no); }
  const v = benefactorView(r); v.payCurrencies = (await ap.getConfig()).payCurrencies; return v;
}
// For a list of items the benefactor sends the same amount or more (the prices are the shop's). Other requests can be part-paid.
const amountOk = (r, amt) => (r.need.itemBased ? amt >= r.need.amount && amt <= r.need.amount * 10 : amt > 0 && amt <= r.need.amount);
const amountMsg = (r) => (r.need.itemBased ? `Send at least ${money(r.need.amount, r.need.currency)}, the cost of the items. You can send more.` : `Choose an amount up to ${money(r.need.amount, r.need.currency)}.`);
async function bQuote(t, { amount, payCurrency } = {}) { const r = await byToken(t); const amt = amount === undefined ? r.need.amount : round2(amount); if (!amountOk(r, amt)) throw err(422, amountMsg(r)); return ap.quote({ amount: amt, currency: r.need.currency, payCurrency }); }
async function bChoose(t, { mode, amount, payCurrency } = {}) {
  const r = await expireIf(await byToken(t)); if (r.status !== 'awaiting_benefactor') throw err(409, r.status === 'expired' ? 'This request has expired.' : 'This request has already been answered.');
  if (mode === 'decline') { r.status = 'declined'; ev(r, 'declined'); await save(r); await tell(r.requester.phone, brand(r.product), `${r.benefactor.name} could not help with ${r.no} this time. You can ask someone else.`, r.no); return benefactorView(r); }
  if (!['to_shop', 'to_person'].includes(mode)) throw err(422, 'Choose to pay the shop or to pay the person.'); if (mode === 'to_shop' && !r.need.recipient) throw err(422, 'This request has no shop to pay.');
  const amt = amount === undefined ? r.need.amount : round2(amount); const q = await bQuote(t, { amount: amt, payCurrency });
  const ref = `APR-${r.no}-${crypto.randomBytes(3).toString('hex')}`;
  const recipient = mode === 'to_shop' ? { kind: r.need.recipient.kind, name: r.need.recipient.name, wallet: r.need.recipient.wallet } : { kind: 'person', name: r.requester.name, wallet: r.requester.payout };
  const x = await ap.initiate({ reference: ref, kind: mode, quote: q, sender: { name: r.benefactor.name, phone: r.benefactor.phone, country: r.benefactor.country }, recipient, callbackBase: base() });
  r.mode = mode; r.need.paidAmount = amt; r.payment = { ref, partnerRef: x.partnerRef, status: 'awaiting_payment', payUrl: x.payUrl, quote: q, testMode: !!x.testMode, startedAt: now() }; r.status = 'awaiting_payment'; ev(r, 'chose', mode);
  await save(r); await store.settings.set(PAY + ref, r.id);
  await tell(r.requester.phone, brand(r.product), `${r.benefactor.name} is sending ${money(amt, r.need.currency)} ${mode === 'to_shop' ? `to ${r.need.recipient.name}` : 'to you'} (${r.no}).`, r.no);
  return benefactorView(r);
}
/** Partner callback (or the sandbox button): the payment changed state. */
async function onPayment({ reference, status } = {}) {
  const id = await store.settings.get(PAY + String(reference || '')); const r = id && await store.settings.get(REQ + id); if (!r) throw err(404, 'unknown reference');
  const st = String(status || '').toLowerCase(); if (!['paid', 'delivered', 'failed'].includes(st)) throw err(422, 'status must be paid, delivered or failed');
  if (['completed', 'delivered', 'received'].includes(r.status) || (r.status === 'paid' && st === 'paid')) return benefactorView(r);
  if (st === 'failed') { r.payment.status = 'failed'; r.status = 'awaiting_benefactor'; r.mode = null; ev(r, 'payment_failed'); await save(r); await sms(r.benefactor.phone, `${brand(r.product)}: your payment for ${r.no} did not go through and nothing was taken. Open ${giveLink(r)} to try again.`); return benefactorView(r); }
  if (st === 'paid' && r.status === 'awaiting_payment') { r.payment.status = 'paid'; r.status = 'paid'; ev(r, 'paid'); await save(r); return benefactorView(r); }
  r.payment.status = 'delivered'; r.status = 'delivered'; ev(r, 'delivered'); await save(r);
  const amt = money(r.need.paidAmount, r.need.currency);
  if (r.mode === 'to_shop') {
    await tell(r.requester.phone, brand(r.product), `${amt} has reached ${r.need.recipient.name}. Go and collect what you asked for (${r.no}).`, r.no);
    if (r.need.recipient.phone) await sms(r.need.recipient.phone, `${brand(r.product)}: ${amt} was paid to you for ${first(r.requester.name)} (${r.no}), sent by ${r.benefactor.name}. Serve ${first(r.requester.name)}, then send the benefactor your receipt here: ${receiptLink(r)}`);
  } else await tell(r.requester.phone, brand(r.product), `${amt} has reached you (${r.no}). Buy what you need. Then give the shop this receipt link so it can send the receipt to ${r.benefactor.name}: ${receiptLink(r)}`, r.no);
  await sms(r.benefactor.phone, `${brand(r.product)}: ${amt} was delivered ${r.mode === 'to_shop' ? `to ${r.need.recipient.name}` : `to ${first(r.requester.name)}`} (${r.no}). Thank you. You will get the shop's receipt here: ${giveLink(r)}`);
  return benefactorView(r);
}
async function sandboxPay(t, status) { const r = await byToken(t); const c = await ap.getConfig(); if (!c.sandbox) throw err(404, 'not_found'); if (!r.payment) throw err(409, 'Choose how to help first.'); return onPayment({ reference: r.payment.ref, status: status || 'delivered' }); }

// ---- the shop's receipt (the token in the receipt link is the credential)
async function rByToken(t) { const id = await store.settings.get(RTOK + String(t || '')); const r = id && await store.settings.get(REQ + id); if (!r) throw err(404, 'This receipt link is not valid.'); return r; }
async function rView(t) { const r = await rByToken(t); return { no: r.no, brand: brand(r.product), forName: first(r.requester.name), need: r.need.summary, items: r.need.items || [], lines: r.need.lines || [], currency: r.need.currency, amountPaid: r.need.paidAmount || null, ready: ['delivered', 'received'].includes(r.status), done: r.status === 'completed', status: r.status, receipt: r.receipt.at ? { at: r.receipt.at, amount: r.receipt.amount } : null, shop: r.need.recipient ? r.need.recipient.name : null }; }
async function submitReceipt(t, b = {}) {
  const r = await rByToken(t); if (r.status === 'completed') throw err(409, 'A receipt was already sent.'); if (!['delivered', 'received'].includes(r.status)) throw err(409, 'The money has not been delivered yet. Try again when the person has it.');
  const amt = round2(b.amount); if (!(amt > 0) || amt > r.need.paidAmount + 0.005) throw err(422, `Enter the amount on the receipt, up to ${money(r.need.paidAmount, r.need.currency)}.`);
  const items = clip(b.items, 300); if (items.length < 3) throw err(422, 'List what was bought.'); const by = clip(b.shopName, 60) || (r.need.recipient ? r.need.recipient.name : 'The shop');
  r.receipt = { ...r.receipt, at: now(), amount: amt, items, number: clip(b.receiptNumber, 40) || null, note: clip(b.note, 200) || null, by }; r.status = 'completed'; ev(r, 'receipt'); await save(r);
  await sms(r.benefactor.phone, `${brand(r.product)}: receipt from ${by} for ${first(r.requester.name)}: ${money(amt, r.need.currency)} for ${items}${r.receipt.number ? ` (receipt ${r.receipt.number})` : ''}. See it here: ${giveLink(r)}`);
  await tell(r.requester.phone, brand(r.product), `${by} sent your benefactor the receipt (${r.no}). Thank you for using ${brand(r.product)}.`, r.no); return rView(t);
}

async function sweep() { let n = 0; for (const r of await allOf(REQ)) if (['awaiting_benefactor', 'awaiting_details'].includes(r.status) && Date.now() > Date.parse(r.expiresAt)) { r.status = 'expired'; ev(r, 'expired'); await save(r); n++; await tell(r.requester.phone, brand(r.product), `Your request ${r.no} expired without an answer. You can ask again.`, r.no); } return { expired: n }; }
async function adminList() { return (await allOf(REQ)).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).slice(0, 300).map((r) => ({ id: r.id, no: r.no, product: r.product, status: r.status, requester: r.requester.phone, benefactor: `${r.benefactor.name} ${r.benefactor.phone}`, amount: r.need.amount, currency: r.need.currency, mode: r.mode, evidence: !!r.evidence, createdAt: r.createdAt })); }

/* ---------- started by the facility (the Biller) ----------
 * The hospital can start the request for a patient's bill. Two ways:
 *   entry 'hospital': the hospital types the benefactor and the benefactor is texted straight away.
 *   entry 'patient':  the patient is texted a link and types the benefactor themselves. The amount and purpose are
 *                     fixed by the hospital; the patient cannot change them, only say who to ask.
 * Either way the benefactor can pay the facility directly or the patient, and the money moves through AP Remittance. */
function benefactorInput(b, patientPhone) {
  const bn = clip(b && b.name, 60); const bp = dial(b && b.phone);
  if (bn.length < 2) throw err(422, 'Enter the benefactor\'s name.');
  if (!validPhone(bp)) throw err(422, 'Enter the benefactor\'s mobile number with the country code if they live abroad, for example +44 7700 900123.');
  if (bp === patientPhone) throw err(422, 'The benefactor needs a different number from the patient\'s.');
  return { name: bn, phone: bp, email: clip(b.email, 120) || null, country: clip(b.country, 2).toUpperCase() || null, relationship: clip(b.relationship, 40) || null };
}
async function facilityCreate(tenant, b = {}) {
  const c = await open();
  const bill = await store.bills.get(String(b.billId || '')); if (!bill || bill.tenantId !== tenant.id) throw err(404, 'bill_not_found');
  const share = round2(bill.totals.patientPayable); if (!(share > 0)) throw err(422, 'There is nothing for the patient to pay on this bill.');
  const amount = b.amount != null && b.amount !== '' ? round2(b.amount) : share;
  if (!(amount > 0) || amount > share + 0.005) throw err(422, `Choose an amount up to the patient's share, ${money(share, bill.currency)}.`);
  const phone = dial(b.patientPhone || (bill.patient && bill.patient.phone)); if (!validPhone(phone)) throw err(422, 'The patient\'s mobile number is needed, with the country code if abroad.');
  const ref = `bill:${bill.id}`;
  if ((await allOf(REQ)).some((r) => r.need.ref === ref && ['awaiting_details', ...ACTIVE].includes(r.status))) throw err(409, 'A request for this bill is already open.');
  const entry = b.entry === 'patient' ? 'patient' : 'hospital';
  const benefactor = entry === 'hospital' ? benefactorInput(b.benefactor, phone) : { name: '', phone: '', email: null, country: null, relationship: null };
  const fname = bill.provider || tenant.name;
  const r = { id: rid('hr'), no: `HR-${crypto.randomInt(100000, 1000000)}`, product: 'facility', token: token(14),
    requester: { id: null, name: (bill.patient && bill.patient.name) || '', phone, country: null, payout: { provider: 'mobile money', number: phone } },
    origin: { type: 'facility', tenantId: tenant.id, billId: bill.id, by: fname, entry },
    need: { summary: `Your share of the medical bill at ${fname}`, items: [], amount, currency: bill.currency, ref,
      recipient: { kind: 'facility', id: tenant.id, name: fname, wallet: null, phone: (tenant.contact && tenant.contact.phone) || null, country: null } },
    evidence: null, benefactor, mode: null, status: entry === 'hospital' ? 'awaiting_benefactor' : 'awaiting_details', payment: null, receipt: { token: token(14), at: null }, history: [],
    detailsToken: entry === 'patient' ? token(14) : null, createdAt: now(), expiresAt: new Date(Date.now() + c.requestTtlDays * 86400000).toISOString() };
  ev(r, 'requested', { by: fname, entry }); await save(r); await store.settings.set(TOK + r.token, r.id); await store.settings.set(RTOK + r.receipt.token, r.id);
  if (r.detailsToken) await store.settings.set(DTOK + r.detailsToken, r.id);
  if (entry === 'hospital') { await notifyBenefactor(r); await sms(phone, `${fname}: we asked ${benefactor.name} to help with your share of the bill (${money(amount, bill.currency)}). Reference ${r.no}. They will see exactly what it is for.`); }
  else await notifyPatientForDetails(r);
  return facilityView(r);
}
const notifyPatientForDetails = (r) => sms(r.requester.phone, `${r.origin.by}: you can ask a relative or well-wisher to help with your share of the bill (${money(r.need.amount, r.need.currency)}). Add who to ask here: ${detailsLink(r)} . The amount is set by the hospital.`);
const facilityView = (r) => ({ ...requesterView(r), patient: { name: r.requester.name, phone: mask(r.requester.phone) }, billId: r.origin.billId });
async function facilityOwn(tenant, id) { const r = await store.settings.get(REQ + id); if (!r || !r.origin || r.origin.tenantId !== tenant.id) throw err(404, 'request_not_found'); return r; }
async function facilityList(tenant, billId) { return (await allOf(REQ)).filter((r) => r.origin && r.origin.tenantId === tenant.id && (!billId || r.origin.billId === billId)).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).slice(0, 200).map(facilityView); }
async function facilityGet(tenant, id) { return facilityView(await facilityOwn(tenant, id)); }
async function facilityCancel(tenant, id) { const r = await facilityOwn(tenant, id); if (!['awaiting_benefactor', 'awaiting_details'].includes(r.status)) throw err(409, 'This request can no longer be cancelled.'); r.status = 'cancelled'; ev(r, 'cancelled'); await save(r); return facilityView(r); }
async function facilityResend(tenant, id) {
  const r = await facilityOwn(tenant, id); if (!['awaiting_benefactor', 'awaiting_details'].includes(r.status)) throw err(409, 'This request is no longer waiting.');
  if (r.history.filter((h) => h.type === 'resent').length >= 3) throw err(429, 'Already sent three times.');
  ev(r, 'resent'); await save(r); if (r.status === 'awaiting_details') await notifyPatientForDetails(r); else await notifyBenefactor(r); return facilityView(r);
}
/** The patient's details page: the amount and purpose are shown and cannot be changed. */
async function dByToken(t) { const id = await store.settings.get(DTOK + String(t || '')); const r = id && await store.settings.get(REQ + id); if (!r) throw err(404, 'This link is not valid.'); return expireIf(r); }
const dViewOf = (r) => ({ no: r.no, brand: brand(r.product), facility: r.need.recipient.name, forName: first(r.requester.name), summary: r.need.summary, amount: r.need.amount, currency: r.need.currency, locked: true,
  status: r.status, canEnter: r.status === 'awaiting_details', benefactor: r.benefactor.name ? { name: r.benefactor.name, phone: mask(r.benefactor.phone), country: r.benefactor.country } : null, expiresAt: r.expiresAt });
async function dView(t) { return dViewOf(await dByToken(t)); }
async function dSubmit(t, b = {}) {
  const r = await dByToken(t); if (r.status === 'expired') throw err(409, 'This link has expired. Ask the hospital to send it again.');
  if (r.status !== 'awaiting_details') throw err(409, 'Someone has already been asked for this bill.');
  r.benefactor = benefactorInput(b.benefactor || b, r.requester.phone); r.status = 'awaiting_benefactor'; ev(r, 'details_added'); await save(r);
  await notifyBenefactor(r); await sms(r.requester.phone, `${r.origin.by}: we asked ${r.benefactor.name} to help with your share of the bill (${money(r.need.amount, r.need.currency)}). Reference ${r.no}.`);
  return dViewOf(r);
}

/** USSD and SMS: the network vouches for the phone number, so the person is identified by it alone. */
async function createByPhone(phone, b = {}) { return create({ _id: null, phone: dial(phone), phoneVerified: true, first_name: b.requesterName || '', last_name: '' }, b); }
module.exports = { createByPhone, facilityCreate, facilityList, facilityGet, facilityCancel, facilityResend, dView, dSubmit, status, shopLookup, create, list, get, cancel, resend, confirmReceived, bView, bQuote, bChoose, onPayment, sandboxPay, rView, submitReceipt, sweep, adminList, _internal: { giveLink, receiptLink } };
