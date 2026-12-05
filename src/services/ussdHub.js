'use strict';

const crypto = require('crypto');
const store = require('../store');
const messaging = require('./messaging');

/**
 * One USSD service and SMS commands for every HNN solution, for phones without data at the last mile.
 *
 * USSD (one service code, e.g. *713*55#): Kostoma offers (accept, decline, ask a sponsor, pay the shop), InsureCredit
 * offers (apply, ask a sponsor, cancel), sponsor requests, BirthPrep savings (balance, cash at the hospital) and a
 * shop owner's menu (baskets to approve, make an offer). The network supplies the caller's number, which is the
 * identity; money moves still need what they need on the web (a PIN for cash, a release code to pay a shop).
 *
 * Providers: Africa's Talking (form fields sessionId, phoneNumber, serviceCode, text = every answer joined by "*";
 * reply "CON ..." or "END ..."), Hubtel (JSON Type/Message/Mobile/SessionId; reply JSON Type Response/Release) and a
 * generic JSON shape ({ sessionId, phone, input } -> { message, end }). For the step-by-step providers the session's
 * answers are kept here, so the same menu code serves all of them.
 *
 * SMS commands (inbound SMS): OFFERS, ACCEPT <voucher>, DECLINE <voucher>, SPONSOR <voucher or application> <phone> <name>,
 * SAVINGS, HELP.
 */
const CFG = 'ussd:cfg'; const SESS = 'ussd:sess:';
const err = (status, message) => Object.assign(new Error(message), { status });
const PRODUCTS = { kostoma: 'Shop offers (Kostoma)', insurecredit: 'Hospital bill loan (InsureCredit)', sponsor: 'Ask a sponsor to pay', birthprep: 'BirthPrep savings', shop: 'My shop' };
const DEFAULTS = () => ({ enabled: false, provider: 'africastalking', serviceCode: '*713*55#', title: 'HNN', products: Object.fromEntries(Object.keys(PRODUCTS).map((k) => [k, true])), smsCommands: true, secret: '', credentials: { username: '', apiKey: '' } });
async function getConfig() {
  const s = (await store.settings.get(CFG)) || {}; const d = DEFAULTS();
  const c = { ...d, ...s, products: { ...d.products, ...(s.products || {}) }, credentials: { ...d.credentials, ...(s.credentials || {}) } };
  if (!c.secret) { c.secret = crypto.randomBytes(18).toString('hex'); await store.settings.set(CFG, c); }
  return c;
}
async function setConfig(p = {}) {
  const c = await getConfig();
  for (const k of ['enabled', 'smsCommands']) if (p[k] !== undefined) c[k] = !!p[k];
  if (p.provider !== undefined) { if (!['africastalking', 'hubtel', 'generic'].includes(p.provider)) throw err(422, 'Provider must be africastalking, hubtel or generic.'); c.provider = p.provider; }
  if (p.serviceCode !== undefined) { const v = String(p.serviceCode).trim(); if (v && !/^\*[\d*]+#$/.test(v)) throw err(422, 'A service code looks like *713*55#.'); c.serviceCode = v; }
  if (p.title !== undefined) c.title = String(p.title).trim().slice(0, 20) || 'HNN';
  if (p.products) for (const k of Object.keys(PRODUCTS)) if (p.products[k] !== undefined) c.products[k] = !!p.products[k];
  if (p.credentials) { if (p.credentials.username !== undefined) c.credentials.username = String(p.credentials.username).trim().slice(0, 80); if (p.credentials.apiKey && !String(p.credentials.apiKey).startsWith('••')) c.credentials.apiKey = String(p.credentials.apiKey).trim().slice(0, 200); }
  await store.settings.set(CFG, c); return view(c);
}
async function rotateSecret() { const c = await getConfig(); c.secret = crypto.randomBytes(18).toString('hex'); await store.settings.set(CFG, c); return view(c); }
const view = (c) => ({ ...c, secret: undefined, credentials: { username: c.credentials.username, apiKey: c.credentials.apiKey ? '••••' + c.credentials.apiKey.slice(-4) : '' }, productLabels: PRODUCTS });
async function adminView(baseUrl) { const c = await getConfig(); return { config: view(c), callbackUrl: `${String(baseUrl || '').replace(/\/$/, '')}/ussd-hub/${c.secret}` }; }
async function checkSecret(s) { const c = await getConfig(); const a = Buffer.from(String(s || '')); const b = Buffer.from(c.secret); return a.length === b.length && crypto.timingSafeEqual(a, b); }

// ------------------------------------------------------------------ helpers
const n2 = (x) => Number(x || 0).toFixed(2);
const short = (s, n) => { s = String(s || ''); return s.length > n ? s.slice(0, n - 1) + '.' : s; };
const dialOf = (p) => messaging.toDialable(String(p || '').replace(/[\s().-]/g, ''));
/** Keypads have no '+': 00447700900123 or 447700900123 means +44..., 0244... is local. */
const intl = (raw) => { let x = String(raw || '').replace(/[^\d+]/g, ''); if (x.startsWith('00')) x = '+' + x.slice(2); else if (!x.startsWith('+') && !x.startsWith('0') && x.length > 10) x = '+' + x; return dialOf(x); };
const same = (a, b) => messaging.normalizePhone(a) === messaging.normalizePhone(b);
const say = (t) => ({ text: t, end: false }); const done = (t) => ({ text: t, end: true });
const K = () => require('./kostoma'); const IC = () => require('./insurecredit'); const H = () => require('./helpRequests'); const SV = () => require('./savingsPlans'); const SF = () => require('./secureFunds'); const BK = () => require('./kostomaBaskets');

async function kostomaOffers(phone) { return (await K().myVouchers({ phone })).filter((v) => ['offered', 'funded', 'declined', 'payment_claimed'].includes(v.status)).slice(0, 6); }
async function icOffers(phone) { return (await IC().mine({ phone, phoneVerified: true })).offers.filter((o) => !o.expired && ['offered', 'opened', 'consented', 'declined'].includes(o.status)).slice(0, 6); }
async function plansOf(phone) { return (await store.savingsPlans.all(5000)).filter((r) => same(r.patient.phone, phone) && r.status !== 'closed').slice(0, 5); }
async function shopsOf(phone) { return (await K()._internal.allOf('kostoma:shop:')).filter((s) => s.status === 'active' && (same(s.ownerPhone, phone) || same(s.claimPhone, phone))); }
const pick = (list, a) => { const i = Number(a) - 1; return Number.isInteger(i) && i >= 0 && i < list.length ? list[i] : null; };

/** Sponsor sub-flow, shared: steps = [sponsor phone, sponsor name, confirm]. */
async function sponsorFlow(phone, product, ref, label, rest) {
  const st = await H().status(); if (!st.enabled) return done('Asking a sponsor is not open yet.');
  if (!rest.length) return say(`Sponsor for ${label}\nEnter your sponsor's phone number (with country code if abroad, e.g. 447700900123):`);
  const sp = intl(rest[0]);
  if (rest.length === 1) return say('Enter your sponsor\'s name:');
  if (rest.length === 2) return say(`Ask ${short(rest[1], 20)} (${sp}) to pay ${label}?\n1. Yes, send\n2. Cancel`);
  if (rest[2] !== '1') return done('Cancelled. Nothing was sent.');
  try { const r = await H().createByPhone(phone, { product, ref, benefactor: { name: rest[1], phone: sp } }); return done(`Sent (${r.no}). ${short(rest[1], 20)} gets a text with exactly what it is for. We will text you their answer.`); }
  catch (e) { return done(e.message || 'Could not send.'); }
}

// ------------------------------------------------------------------ the menu
async function menu(phone, steps) {
  const c = await getConfig(); const on = Object.keys(PRODUCTS).filter((k) => c.products[k]);
  if (!steps.length) return say(`${c.title}\n${on.map((k, i) => `${i + 1}. ${PRODUCTS[k]}`).join('\n')}`);
  const prod = pick(on, steps[0]); if (!prod) return done('Invalid choice. Dial again.');
  const r = steps.slice(1);

  if (prod === 'kostoma') {
    const list = await kostomaOffers(phone); if (!list.length) return done('You have no shop offers. Ask your shop, or send a basket in the Kostoma app.');
    if (!r.length) return say(`Your offers\n${list.map((v, i) => `${i + 1}. ${short(v.shop, 14)} ${v.currency} ${n2(v.totalRepay || v.amount)}${v.status === 'funded' ? ' (collect)' : v.status === 'declined' ? ' (declined)' : v.status === 'payment_claimed' ? ' (paid?)' : ''}`).join('\n')}`);
    const v = pick(list, r[0]); if (!v) return done('Invalid choice. Dial again.');
    const what = v.items.map((i) => `${i.qty}x${short(i.name, 10)}`).join(', ');
    if (v.status === 'funded') {
      if (r.length === 1) return say(`${short(v.shop, 16)}: ${short(what, 60)}\nCollect your goods, then enter the release code we texted you to pay the shop:`);
      try { await K().release({ phone }, v.id, { code: r[1] }); return done(`Done. ${short(v.shop, 20)} has been paid. Repay ${v.currency} ${n2(v.totalRepay || v.amount)} within ${v.tenorDays} days.`); } catch (e) { return done(e.message); }
    }
    if (v.status === 'payment_claimed') return done(`${short(v.shop, 16)} has not confirmed your payment yet. We will text you when it does.`);
    if (v.status === 'declined') { if (r.length === 1) return say(`${short(v.shop, 16)} ${v.currency} ${n2(v.amount)}\nThe lender declined it.\n1. Ask a sponsor to pay`); return r[1] === '1' ? sponsorFlow(phone, 'kostoma', v.voucherNo, `${v.currency} ${n2(v.amount)} at ${short(v.shop, 14)}`, r.slice(2)) : done('Invalid choice.'); }
    if (r.length === 1) return say(`${short(v.shop, 16)}: ${short(what, 50)}\nGoods ${v.currency} ${n2(v.amount)}${v.ratePct ? `, ${v.ratePct}% for ${v.tenorDays} days` : ''}. Repay ${v.currency} ${n2(v.totalRepay || v.amount)}\n1. Accept credit\n2. Decline\n3. Ask a sponsor instead\n4. Pay now: mobile money or cash`);
    if (r[1] === '1') {
      if (r.length === 2) return say(`Accept a loan of ${v.currency} ${n2(v.amount)} from ${short(v.lender || 'the lender', 12)}, locked to ${short(v.shop, 14)} for these goods? Repay ${v.currency} ${n2(v.totalRepay || v.amount)}.\n1. I agree\n2. Cancel`);
      if (r[2] !== '1') return done('Not accepted. The offer is still open.');
      try { await K().acceptByPhone(phone, v.id); return done('Accepted. The lender is checking it. We will text you.'); } catch (e) { return done(e.message); }
    }
    if (r[1] === '2') { try { await K().declineOffer({ phone }, v.id); return done('Declined. We told the shop.'); } catch (e) { return done(e.message); } }
    if (r[1] === '4') {
      if (r.length === 2) return say(`Pay ${v.currency} ${n2(v.amount)}, no interest:\n1. Mobile money to ${v.shop.wallet ? '' : ''}${short(v.shop, 14)}\n2. Cash at the shop`);
      const m = r[2] === '1' ? 'momo' : r[2] === '2' ? 'cash' : null; if (!m) return done('Invalid choice.');
      const full = (await K().myVouchers({ phone })).find((x) => x.id === v.id); const w = full && full.payDirect && full.payDirect.wallet;
      if (r.length === 3) return say(m === 'momo' ? `Send ${v.currency} ${n2(v.amount)} to ${w ? `${w.provider} ${w.number} (${short(w.name, 16)})` : 'the shop'}, reference ${v.voucherNo}. Then:\n1. I have paid` : `Pay ${v.currency} ${n2(v.amount)} cash at ${short(v.shop, 16)} and give the number ${v.voucherNo}.\n1. OK, I will pay cash`);
      if (r[3] !== '1') return done('Nothing was recorded.');
      try { await K().payDirectByPhone(phone, v.id, m); return done(`Recorded. ${short(v.shop, 16)} will confirm your payment and we will text you.`); } catch (e) { return done(e.message); }
    }
    if (r[1] === '3') return sponsorFlow(phone, 'kostoma', v.voucherNo, `${v.currency} ${n2(v.amount)} at ${short(v.shop, 14)}`, r.slice(2));
    return done('Invalid choice.');
  }

  if (prod === 'insurecredit') {
    const list = await icOffers(phone); if (!list.length) return done('You have no hospital bill offers.');
    if (!r.length) return say(`Hospital bill offers\n${list.map((o, i) => `${i + 1}. ${short(o.facility, 16)} ${o.currency} ${n2(o.loanableAmount || o.amount)}${o.status === 'declined' ? ' (declined)' : ''}`).join('\n')}`);
    const o = pick(list, r[0]); if (!o) return done('Invalid choice. Dial again.');
    const lbl = `your bill at ${short(o.facility, 16)}`;
    if (o.status === 'declined') { if (r.length === 1) return say(`${short(o.facility, 18)}: the lender declined it.\n1. Ask a sponsor to pay`); return r[1] === '1' ? sponsorFlow(phone, 'insurecredit', o.applicationNo, lbl, r.slice(2)) : done('Invalid choice.'); }
    if (r.length === 1) return say(`${short(o.facility, 18)}: borrow ${o.currency} ${n2(o.loanableAmount || o.amount)}${o.terms ? `, repay ${n2(o.terms.totalRepay)} in ${o.terms.tenorDays} days` : ''}\n1. Apply\n2. Ask a sponsor instead\n3. Cancel the offer`);
    if (r[1] === '1') { const t = await IC().ussd({ phoneNumber: phone, text: r.length === 2 ? o.applicationNo : `${o.applicationNo}*${r[2]}` }); return t.startsWith('CON') ? say(t.slice(4)) : done(t.replace(/^END /, '')); }
    if (r[1] === '2') return sponsorFlow(phone, 'insurecredit', o.applicationNo, lbl, r.slice(2));
    if (r[1] === '3') { const t = await IC().ussd({ phoneNumber: phone, text: `${o.applicationNo}*2` }); return done(t.replace(/^END /, '')); }
    return done('Invalid choice.');
  }

  if (prod === 'sponsor') {
    if (!r.length) return say('Ask a sponsor\n1. New request\n2. My requests');
    if (r[0] === '2') { const rs = (await H().list({ phone, phoneVerified: true, _id: null })).slice(0, 4); return done(rs.length ? rs.map((x) => `${x.no}: ${x.currency} ${n2(x.amount)} ${x.status.replace(/_/g, ' ')}`).join('\n') : 'No requests yet.'); }
    const items = [...(await kostomaOffers(phone)).filter((v) => v.status !== 'funded').map((v) => ({ product: 'kostoma', ref: v.voucherNo, label: `${v.currency} ${n2(v.amount)} at ${short(v.shop, 14)}` })), ...(await icOffers(phone)).map((o) => ({ product: 'insurecredit', ref: o.applicationNo, label: `bill at ${short(o.facility, 14)}` }))];
    if (!items.length) return done('Start with an offer from a shop or hospital, then ask a sponsor to pay it.');
    if (r.length === 1) return say(`What should they pay for?\n${items.map((x, i) => `${i + 1}. ${x.label}`).join('\n')}`);
    const x = pick(items, r[1]); if (!x) return done('Invalid choice.');
    return sponsorFlow(phone, x.product, x.ref, x.label, r.slice(2));
  }

  if (prod === 'birthprep') {
    const plans = await plansOf(phone); if (!plans.length) return done('No BirthPrep savings plan is linked to this number.');
    const p = plans.length === 1 ? plans[0] : pick(plans, r[0]); const rr = plans.length === 1 ? r : r.slice(1);
    if (!p) return say(`Your plans\n${plans.map((x, i) => `${i + 1}. ${short(x.goalLabel, 16)} at ${short(x.facility, 12)}`).join('\n')}`);
    const bal = await SF().balanceOf(p); const next = (p.schedule || []).find((m) => m.status !== 'paid');
    if (!rr.length) return say(`Plan ${p.planNo}: saved GHS ${n2(p.saved)} of ${n2(p.target.target)}${next ? `. Next GHS ${n2(next.amount)} by ${next.dueDate}` : ''}\n1. Cash at ${short(p.facility, 14)}\n2. Pay in: give the cashier your plan number`);
    if (rr[0] === '2') return done(`Pay cash or mobile money at ${p.facility} with plan number ${p.planNo}.`);
    if (rr[0] !== '1') return done('Invalid choice.');
    const st = await SF().publicStatus(); if (!st.enabled) return done('Cash at the hospital is not open yet.');
    if (st.emergency && st.emergency.active) return done(`State of emergency: go to ${p.facility} and withdraw with your PIN at the cash point. Up to GHS ${n2(Math.min(bal.available, st.emergency.perSaverCap))}.`);
    if (rr.length === 1) return say(`Available GHS ${n2(bal.available)}. How much do you need? (up to ${n2(Math.min(bal.available, st.maxPerWithdrawal))})`);
    if (rr.length === 2) return say('Enter your withdrawal PIN:');
    try { const w = await SF().requestWithdrawalByPin(p.planNo, phone, { amount: Number(rr[1]), pin: rr[2] }); return done(`Done. We texted you a withdrawal code for GHS ${n2(w.amount)} at ${w.facility}. Use it with your PIN within ${st.codeTtlHours} hours.`); } catch (e) { return done(e.message); }
  }

  if (prod === 'shop') {
    const shops = await shopsOf(phone); if (!shops.length) return done('No approved shop is registered to this number.');
    const s = shops.length === 1 ? shops[0] : pick(shops, r[0]); const rr = shops.length === 1 ? r : r.slice(1);
    if (!s) return say(`Your shops\n${shops.map((x, i) => `${i + 1}. ${short(x.name, 20)}`).join('\n')}`);
    const owner = { phone, _id: s.ownerId, phoneVerified: true };
    const cur = s.country === 'NG' ? 'NGN' : 'GHS';
    if (!rr.length) { const waiting = (await BK().forShop(owner, s.id).catch(() => [])).filter((b) => b.status === 'requested'); return say(`${short(s.name, 20)} (code ${K()._internal.shopCode(s)})\n1. Baskets waiting (${waiting.length})\n2. Make an offer`); }
    if (rr[0] === '1') {
      const waiting = (await BK().forShop(owner, s.id)).filter((b) => b.status === 'requested').slice(0, 6); if (!waiting.length) return done('No baskets waiting.');
      if (rr.length === 1) return say(`Baskets\n${waiting.map((b, i) => `${i + 1}. ${short(b.customer.name || b.customer.phone, 14)} ${cur} ${n2(b.total)}`).join('\n')}`);
      const b = pick(waiting, rr[1]); if (!b) return done('Invalid choice.');
      if (rr.length === 2) return say(`${b.lines.map((l) => `${l.qty}x${short(l.name, 12)}`).join(', ')}\nTotal ${cur} ${n2(b.total)}\n1. Approve as offer\n2. Decline`);
      try { if (rr[2] === '1') { await BK().approve(owner, s.id, b.id); return done('Approved. The customer has the offer.'); } if (rr[2] === '2') { await BK().decline(owner, s.id, b.id, {}); return done('Declined. We told the customer.'); } } catch (e) { return done(e.message); }
      return done('Invalid choice.');
    }
    if (rr[0] === '2') {
      const inv = (s.inventory || []).slice(0, 8); if (!inv.length) return done('Add your items in the Kostoma app first.');
      if (rr.length === 1) return say('Customer\'s phone number:');
      const cust = intl(rr[1]); const picked = []; let i = 2;
      const itemMenu = `Pick an item\n${inv.map((x, j) => `${j + 1}. ${short(x.name, 14)} ${n2(x.price)}`).join('\n')}`;
      while (true) {
        if (rr.length === i) return say(picked.length ? itemMenu : `Customer ${cust}\n${itemMenu}`);
        const it = pick(inv, rr[i]); if (!it) return done('Invalid item.');
        if (rr.length === i + 1) return say(`How many ${short(it.name, 16)}?`);
        const q = Math.round(Number(rr[i + 1])); if (!(q >= 1 && q <= 99)) return done('Enter a number from 1 to 99.');
        picked.push({ inventoryId: it.id, qty: q, name: it.name, price: it.price });
        if (rr.length === i + 2) { const tot = picked.reduce((a, x) => a + x.qty * x.price, 0); return say(`${picked.map((x) => `${x.qty}x${short(x.name, 10)}`).join(', ')}\nTotal ${cur} ${n2(tot)}\n1. Add another item\n2. Send offer`); }
        if (rr[i + 2] === '2') { try { const o = await K().createOffer(owner, { shopId: s.id, customerPhone: cust, items: picked.map((x) => ({ inventoryId: x.inventoryId, qty: x.qty })) }); return done(`Offer ${o.voucherNo} sent to ${cust}.`); } catch (e) { return done(e.message); } }
        if (rr[i + 2] !== '1') return done('Invalid choice.');
        i += 3;
      }
    }
    return done('Invalid choice.');
  }
  return done('Invalid choice.');
}

/** Normalise a provider callback into { sessionId, phone, steps } and turn the answer back into the provider's format. */
async function handle(provider, body = {}) {
  const c = await getConfig(); const fmt = (r) => format(provider, r);
  if (!c.enabled) return fmt(done('This service is not available right now.'));
  let sessionId; let phone; let steps;
  if (provider === 'africastalking') { sessionId = body.sessionId; phone = body.phoneNumber; steps = String(body.text || '') === '' ? [] : String(body.text).split('*').map((x) => x.trim()); }
  else {
    const isNew = provider === 'hubtel' ? String(body.Type || '').toLowerCase() === 'initiation' : !!body.newSession;
    sessionId = provider === 'hubtel' ? body.SessionId : body.sessionId; phone = provider === 'hubtel' ? body.Mobile : body.phone;
    const input = String(provider === 'hubtel' ? (body.Message || '') : (body.input || '')).trim();
    const s = isNew ? { steps: [] } : ((await store.settings.get(SESS + sessionId)) || { steps: [] });
    if (!isNew && input !== '') s.steps.push(input);
    steps = s.steps; await store.settings.set(SESS + sessionId, { steps, at: new Date().toISOString() });
  }
  phone = dialOf(phone && !String(phone).startsWith('+') && String(phone).length > 10 ? '+' + phone : phone);
  // "0" goes back one level, "00" to the main menu
  const clean = []; for (const st of steps) { if (st === '00') clean.length = 0; else if (st === '0') clean.pop(); else clean.push(st); }
  let r; try { r = await menu(phone, clean); } catch (e) { console.error('[ussd]', e); r = done('Sorry, something went wrong. Please try again.'); }
  if (!r.end) r = { ...r, text: `${r.text}\n0. Back  00. Menu` };
  if (r.end && provider !== 'africastalking' && sessionId) await store.settings.set(SESS + sessionId, null);
  return fmt(r);
}
function format(provider, r) {
  const text = String(r.text).slice(0, 182);
  if (provider === 'africastalking') return { contentType: 'text/plain', body: `${r.end ? 'END' : 'CON'} ${text}` };
  if (provider === 'hubtel') return { contentType: 'application/json', body: JSON.stringify({ Type: r.end ? 'Release' : 'Response', Message: text }) };
  return { contentType: 'application/json', body: JSON.stringify({ message: text, end: !!r.end }) };
}
/** Master Control: try the menu as a phone would, without a provider. */
async function simulate({ phone, text } = {}) { const c = await getConfig(); const was = c.enabled; if (!was) { c.enabled = true; await store.settings.set(CFG, c); } try { const r = await handle('africastalking', { sessionId: 'sim', phoneNumber: phone, text }); return { reply: r.body }; } finally { if (!was) { c.enabled = false; await store.settings.set(CFG, c); } } }

// ------------------------------------------------------------------ SMS commands
async function handleSms({ from, text }) {
  const c = await getConfig(); if (!c.smsCommands) return null;
  const words = String(text || '').trim().split(/\s+/); const cmd = (words[0] || '').toUpperCase(); const phone = dialOf(from);
  const R = (reply, outcome = 'command') => ({ outcome: `sms_${outcome}`, reply });
  if (cmd === 'OFFERS') { const v = await kostomaOffers(phone); const o = await icOffers(phone); const lines = [...v.map((x) => `${x.voucherNo} ${short(x.shop, 14)} ${x.currency} ${n2(x.totalRepay || x.amount)} ${x.status}`), ...o.map((x) => `${x.applicationNo} ${short(x.facility, 14)} ${x.currency} ${n2(x.loanableAmount || x.amount)} ${x.status}`)]; return R(lines.length ? `Your offers:\n${lines.join('\n')}\nReply ACCEPT, DECLINE or SPONSOR with the number.` : 'You have no open offers.'); }
  if (cmd === 'ACCEPT' || cmd === 'DECLINE') {
    const no = (words[1] || '').toUpperCase(); const v = (await kostomaOffers(phone)).find((x) => x.voucherNo === no);
    if (!v) return R(`We could not find offer ${no || '(number)'} for this phone. Reply OFFERS to see yours.`);
    try { if (cmd === 'ACCEPT') { await K().acceptByPhone(phone, v.id); return R(`Accepted ${v.voucherNo}: repay ${v.currency} ${n2(v.totalRepay || v.amount)} within ${v.tenorDays} days. The lender is checking it.`); } await K().declineOffer({ phone }, v.id); return R(`Declined ${v.voucherNo}.`); } catch (e) { return R(e.message); }
  }
  if (cmd === 'SPONSOR') {
    const ref = (words[1] || '').toUpperCase(); const sp = words[2]; const name = words.slice(3).join(' ');
    if (!ref || !sp || name.length < 2) return R('Reply: SPONSOR <offer number> <sponsor phone> <sponsor name>');
    const product = /^KST-/.test(ref) ? 'kostoma' : 'insurecredit';
    try { const r = await H().createByPhone(phone, { product, ref, benefactor: { name, phone: intl(sp) } }); return R(`Sent ${r.no}. ${name} gets a text with what it is for.`); } catch (e) { return R(e.message); }
  }
  if (cmd === 'SAVINGS') { const p = await plansOf(phone); return R(p.length ? p.map((x) => `Plan ${x.planNo}: GHS ${n2(x.saved)} of ${n2(x.target.target)} at ${short(x.facility, 16)}`).join('\n') : 'No savings plan is linked to this number.'); }
  if (cmd === 'HNN' || (cmd === 'HELP' && words.length === 1)) return R(`Text OFFERS, ACCEPT <number>, DECLINE <number>, SPONSOR <number> <phone> <name> or SAVINGS.${c.enabled && c.serviceCode ? ` Or dial ${c.serviceCode}.` : ''}`, 'help');
  return null;
}

module.exports = { PRODUCTS, getConfig, setConfig, rotateSecret, adminView, checkSecret, handle, simulate, handleSms, menu };
