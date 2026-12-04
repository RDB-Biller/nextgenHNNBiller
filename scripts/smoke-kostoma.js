'use strict';
// Smoke test for Kostoma (voucher credit through retail shops): shops, offers, limits, consent, lender hooks,
// locked funds, semi and automated termination, reversal, repayment, optional cash-out and rewards, HTTP surface.
//   node scripts/smoke-kostoma.js
process.env.CREDENTIAL_ENCRYPTION_KEY = process.env.CREDENTIAL_ENCRYPTION_KEY || 'smoke-test-only-key-do-not-use-in-production';
let express = null; try { express = require('express'); } catch (_e) { console.log('note: express not installed, HTTP checks will be skipped'); }
const http = require('http');
const store = require('../src/store');
const messaging = require('../src/services/messaging');
const operatingMode = require('../src/services/operatingMode');
const messagingAccount = require('../src/services/messagingAccount');
const accounts = require('../src/services/patientAccounts');
const k = require('../src/services/kostoma');
const sp = require('../src/services/kostomaSponsor');
const routes = express ? require('../src/routes/kostoma') : null;

let a = 0;
const ok = (cond, label) => { a++; if (!cond) { console.error(`FAIL #${a}: ${label}`); process.exitCode = 1; } else console.log(`ok  : ${label}`); };
const rej = (p) => p.then(() => null, (e) => e);
const sms = [];
messaging._setRequestImplForTests(async (url, opts) => {
  const f = new URLSearchParams(opts.body); sms.push({ to: f.get('to'), message: f.get('message') });
  return { status: 201, body: JSON.stringify({ SMSMessageData: { Recipients: [{ number: f.get('to'), status: 'Success', messageId: `ATXid_${sms.length}` }] } }) };
});
const lastTo = (to) => [...sms].reverse().find((s) => s.to === to);
const codeIn = (m) => /code (\d{6})/.exec(m)[1];
const pushes = []; k._setPostImplForTests(async (url, body, headers) => { pushes.push({ url, body, headers }); return { status: 200 }; });

(async () => {
  await store.init?.();
  await operatingMode.set({ settlement: { sandbox: true }, messaging: { sandbox: false } });
  await messagingAccount.set({ provider: 'africastalking', credentials: { apiKey: 'k', username: 'sandbox' }, active: true });
  const mk = async (phone, name) => { await accounts.register({ first_name: name, last_name: 'Test', phone, password: 'secret1' }); return accounts.byPhone(phone); };
  const efua = await mk('+233241220001', 'Efua'); const kofi = await mk('+233241220002', 'Kofi'); const ama = await mk('+233241220003', 'Ama');
  const shopBody = { name: 'Efua Provisions', area: 'Kasoa', country: 'GH', wallet: { provider: 'MoMo', number: '0244990001', name: 'Efua Mensah' } };
  const basket = (extra) => ({ items: [{ name: 'Omo 1kg', category: 'soap_hygiene', qty: 2, price: 20, brand: 'Unilever' }, { name: 'Rice 5kg', category: 'food', qty: 1, price: 60 }], ...extra });

  let e = await rej(k.createShop(efua, shopBody)); ok(e && e.status === 404, 'closed until the operator opens it');
  await k.setConfig({ enabled: true, requireVerifiedPhone: false });
  e = await rej(k.setConfig({ countries: { GH: { termination: 'auto' } } })); ok(e && e.status === 422 && /legal/.test(e.message), 'automated termination is refused until the legal switch is on');
  e = await rej(k.setConfig({ countries: { GH: { ladder: { new: 5000, trusted: 100 } } } })); ok(e && e.status === 422, 'limits must rise from new to preferred');

  const shop = await k.createShop(efua, shopBody); ok(shop.status === 'pending' && shop.wallet.number.endsWith('0001') && !shop.wallet.number.includes('0244'), 'shop starts pending and its wallet is masked');
  e = await rej(k.createShop(efua, shopBody)); ok(e && e.status === 409, 'same shop name twice is refused');
  e = await rej(k.createOffer(efua, { shopId: shop.id, customerPhone: '0241220002', ...basket() })); ok(e && e.status === 409, 'a pending shop cannot give vouchers');
  await k.approveShop(shop.id); ok((await k.myShops(efua))[0].status === 'active', 'operator approves the shop');
  e = await rej(k.createOffer(ama, { shopId: shop.id, customerPhone: '0241220002', ...basket() })); ok(e && e.status === 404, 'only the owner can use a shop');

  e = await rej(k.createOffer(efua, { shopId: shop.id, customerPhone: '0241220002', items: [{ name: 'Star beer', category: 'food', qty: 1, price: 20 }] })); ok(e && /alcohol/.test(e.message), 'alcohol is refused');
  e = await rej(k.createOffer(efua, { shopId: shop.id, customerPhone: '0241220002', items: [{ name: 'Rice', category: 'food', qty: 1, price: 500 }] })); ok(e && /limit is GHS 100/.test(e.message), 'a new customer is held to the lowest limit');
  e = await rej(k.createOffer(efua, { shopId: shop.id, customerPhone: '0244990001', ...basket() })); ok(e && e.status === 422, 'a shop cannot give a voucher to its own wallet number');

  // ---- semi-automated flow
  let o = await k.createOffer(efua, { shopId: shop.id, customerPhone: '0241220002', customerName: 'Kofi Test', ...basket() });
  ok(o.amount === 100 && o.status === 'offered' && /offers you a Kostoma voucher/.test(lastTo('+233241220002').message), 'offer totals the basket and texts the customer');
  e = await rej(k.accept(ama, o.id, { agree: true })); ok(e && e.status === 404, 'another customer cannot accept it');
  e = await rej(k.accept(kofi, o.id, {})); ok(e && e.status === 422, 'consent is required');
  e = await rej(k.accept(kofi, o.id, { agree: true, auto: true })); ok(e && /not available/.test(e.message), 'automatic payment cannot be chosen while it is off');
  await k.setConfig({ lender: { pushUrl: 'https://lender.example/push' } });
  let v = await k.accept(kofi, o.id, { agree: true, ip: '1.2.3.4' }); ok(v.status === 'submitted' && v.termination === 'semi', 'accepted and sent to the lender, semi termination');
  ok(pushes.length === 1 && /^sha256=/.test(pushes[0].headers['x-kostoma-signature']) && pushes[0].body.packet.destination === 'locked to merchant wallet' && pushes[0].body.callbacks.funded.includes('/kostoma-hooks/'), 'signed push carries the locked destination and callbacks');
  const no = o.voucherNo;
  e = await rej(k.recordFunded({ applicationNo: no })); ok(e && e.status === 409, 'cannot be funded before approval');
  await k.recordDecision({ applicationNo: no, decision: 'approved', approvedAmount: 100 });
  v = await k.recordFunded({ applicationNo: no, reference: 'w1' }); ok(v.status === 'funded' && v.locked.destination === 'Efua Provisions', 'funded into the customer wallet, locked to the shop');
  const code = codeIn(lastTo('+233241220002').message);
  e = await rej(k.handover(efua, o.id)); ok(e && /approves the payment themselves/.test(e.message), 'the shop cannot release funds in semi mode');
  e = await rej(k.release(kofi, o.id, { code: '000000' })); ok(e && e.status === 422, 'wrong release code refused');
  v = await k.release(kofi, o.id, { code }); ok(v.status === 'released', 'customer final approval pays the shop');
  ok(/paid to your merchant wallet/.test(lastTo('+233241220001').message) || sms.some((s) => s.to === '+233241220001' && /paid to your merchant wallet/.test(s.message)), 'shop is told it was paid');
  e = await rej(k.release(kofi, o.id, { code })); ok(e && e.status === 409, 'cannot release twice');
  await k.recordRepayment({ applicationNo: no, amount: 50, reference: 'r1', outstanding: 50 }); await k.recordRepayment({ applicationNo: no, amount: 50, reference: 'r1', outstanding: 50 });
  ok((await k.getMine(kofi, o.id)).repayments.length === 1, 'a repeated repayment reference is not counted twice');
  v = await k.recordRepayment({ applicationNo: no, amount: 50, reference: 'r2', outstanding: 0 }); ok(v.status === 'closed', 'fully repaid closes the voucher');
  ok((await k.catalogue(kofi.phone)).countries.GH.passport.level === 'trusted', 'on-time repayment raises the customer to Trusted');

  // ---- reversal when the customer never approves
  o = await k.createOffer(efua, { shopId: shop.id, customerPhone: '0241220002', items: [{ name: 'Soap', category: 'soap_hygiene', qty: 1, price: 20 }] });
  await k.accept(kofi, o.id, { agree: true }); await k.simulate(o.id, { action: 'approve' }); await k.simulate(o.id, { action: 'fund' });
  const raw = await store.settings.get(`kostoma:vch:${o.id}`); raw.release.byDate = new Date(Date.now() - 1000).toISOString(); await store.settings.set(`kostoma:vch:${o.id}`, raw);
  e = await rej(k.release(kofi, o.id, { code: '123456' })); ok(e && e.status === 410, 'approval after the window is refused');
  const sw = await k.sweep(); ok(sw.reversed === 1 && (await k.getMine(kofi, o.id)).status === 'reversed', 'sweep reverses a loan the customer never approved; the shop is not paid');

  // ---- decline, cancel, expiry
  o = await k.createOffer(efua, { shopId: shop.id, customerPhone: '0241220002', items: [{ name: 'Salt', category: 'cooking', qty: 1, price: 10 }] });
  await k.accept(kofi, o.id, { agree: true }); await k.simulate(o.id, { action: 'decline' }); ok((await k.getMine(kofi, o.id)).status === 'declined', 'lender decline is final');
  o = await k.createOffer(efua, { shopId: shop.id, customerPhone: '0241220002', items: [{ name: 'Salt', category: 'cooking', qty: 1, price: 10 }] }); ok((await k.cancelOffer(efua, o.id)).status === 'cancelled', 'shop can cancel an unaccepted offer');

  // ---- automated termination: needs the country switch AND customer agreement
  await k.setConfig({ countries: { GH: { autoAllowed: true, termination: 'auto' } } });
  o = await k.createOffer(efua, { shopId: shop.id, customerPhone: '0241220002', items: [{ name: 'Oil 1L', category: 'cooking', qty: 1, price: 40, brand: 'Unilever' }] });
  await k.accept(kofi, o.id, { agree: true, auto: true }); await k.simulate(o.id, { action: 'approve' }); v = await k.simulate(o.id, { action: 'fund' });
  ok(v.termination === 'auto' && v.status === 'funded', 'auto mode: funded and waiting for the shop to hand over');
  e = await rej(k.release(kofi, o.id, { code: '111111' })); ok(e && e.status === 409, 'no customer code step in auto mode');
  const so = await k.handover(efua, o.id); ok(so.status === 'released', 'shop hand-over ends the transaction');
  v = await k.dispute(kofi, o.id, { reason: 'Goods not given' }); ok(v.status === 'disputed', 'customer can raise a problem inside the window');
  o = await k.createOffer(efua, { shopId: shop.id, customerPhone: '0241220003', items: [{ name: 'Oil', category: 'cooking', qty: 1, price: 40 }] });
  await k.accept(ama, o.id, { agree: true, auto: false }); await k.simulate(o.id, { action: 'approve' }); await k.simulate(o.id, { action: 'fund' });
  ok((await k.getMine(ama, o.id)).termination === 'semi', 'a customer who does not agree to auto still approves it themselves');

  // ---- optional programs
  e = await rej(k.setShopOptions(efua, shop.id, { cashout: { enabled: true } })); ok(e && e.status === 403, 'cash-out is off unless the operator offers it');
  await k.setConfig({ programs: { cashout: { enabled: true, dailyLimit: 300, feePct: 2 } } });
  const sh = await k.setShopOptions(efua, shop.id, { cashout: { enabled: true } }); ok(sh.cashout.enabled, 'the shop opts in to cash-out');
  const cr = await k.cashoutRequest(efua, shop.id, { customerPhone: '0241220003', amount: 100 }); ok(cr.fee === 2, 'cash-out request computes the shop fee');
  e = await rej(k.cashoutConfirm(efua, shop.id, cr.id, { code: '000000' })); ok(e && e.status === 422, 'cash-out needs the customer code');
  const cc = await k.cashoutConfirm(efua, shop.id, cr.id, { code: codeIn(lastTo('+233241220003').message) }); ok(cc.ok, 'cash-out confirmed');
  e = await rej(k.cashoutRequest(efua, shop.id, { customerPhone: '0241220003', amount: 250 })); ok(e && /limit/.test(e.message), 'the daily cash-out limit holds');
  e = await rej(k.setConfig({ programs: { rewards: { list: [{ kind: 'volume_bonus', brand: 'Unilever', bonusPct: 50 }] } } })); ok(e && e.status === 422, 'reward percent is capped');
  await k.setConfig({ programs: { rewards: { enabled: true, list: [{ kind: 'volume_bonus', name: 'Unilever volume', brand: 'Unilever', bonusPct: 5 }, { kind: 'on_time_bonus', name: 'On-time', bonusPct: 1 }] } } });
  o = await k.createOffer(efua, { shopId: shop.id, customerPhone: '0241220002', items: [{ name: 'Omo', category: 'soap_hygiene', qty: 1, price: 50, brand: 'Unilever' }] });
  await k.accept(kofi, o.id, { agree: true, auto: true }); await k.simulate(o.id, { action: 'approve' }); await k.simulate(o.id, { action: 'fund' }); await k.handover(efua, o.id); await k.simulate(o.id, { action: 'repay' });
  const rw = await k.rewardsOf(efua, shop.id); ok(rw.total === 2.5 + 0.5 && rw.entries.length === 2, 'rewards: 5% on the Unilever items plus 1% for on-time repayment');

  // ---- health and pharmacy category
  ok((await k.catalogue()).categories.health_pharmacy === 'Non-prescription health products' && (await k.catalogue()).categories.cosmetics, 'non-prescription health and cosmetics are categories');
  e = await rej(k.createShop(ama, { ...shopBody, name: 'Ama Pharmacy', kind: 'pharmacy' })); ok(e && /licence/.test(e.message), 'a pharmacy must give its licence number');
  const ph = await k.createShop(ama, { ...shopBody, name: 'Ama Pharmacy', kind: 'pharmacy', licence: 'PC-12345' }); await k.approveShop(ph.id); ok(ph.kind === 'pharmacy', 'pharmacy registered');
  e = await rej(k.createOffer(efua, { shopId: shop.id, customerPhone: '0241220003', items: [{ name: 'Paracetamol 500mg', category: 'health_pharmacy', qty: 1, price: 10 }] })); ok(e && /registered pharmacy/.test(e.message), 'a general store cannot sell health products on a voucher');
  e = await rej(k.createOffer(ama, { shopId: ph.id, customerPhone: '0241220002', items: [{ name: 'Amoxicillin 500mg (prescription)', category: 'health_pharmacy', qty: 1, price: 20 }] })); ok(e && /InsureCredit/.test(e.message), 'prescription medicines point to InsureCredit');
  const po = await k.createOffer(ama, { shopId: ph.id, customerPhone: '0241220002', items: [{ name: 'Paracetamol 500mg', category: 'health_pharmacy', qty: 1, price: 10 }, { name: 'Body lotion', category: 'cosmetics', qty: 1, price: 25 }] }); ok(po.amount === 35, 'a pharmacy sells non-prescription goods and cosmetics on a voucher'); await k.cancelOffer(ama, po.id);
  const gs = await k.createOffer(efua, { shopId: shop.id, customerPhone: '0241220003', items: [{ name: 'Body lotion', category: 'cosmetics', qty: 1, price: 25 }] }); ok(gs.amount === 25, 'any shop may sell cosmetics'); await k.cancelOffer(efua, gs.id);

  // ---- sponsored gift vouchers (NGO / brand funded)
  e = await rej(sp.createOrg(ama, { name: 'Safe Start NGO', type: 'ngo' })); ok(e && e.status === 404, 'sponsorship is closed until switched on');
  await k.setConfig({ programs: { sponsorship: { enabled: true } } });
  const org = await sp.createOrg(ama, { name: 'Safe Start NGO', type: 'ngo', country: 'GH' }); ok(org.status === 'pending', 'sponsor starts pending');
  e = await rej(sp.createCampaign(ama, org.id, { name: 'x', purpose: 'Nutrition for new mothers', faceValue: 50, quantity: 5 })); ok(e && e.status === 409, 'a pending sponsor cannot run campaigns');
  await sp.approveOrg(org.id);
  e = await rej(sp.createCampaign(kofi, org.id, { name: 'x', purpose: 'Nutrition', faceValue: 50, quantity: 5 })); ok(e && e.status === 404, 'only the owner manages a sponsor');
  e = await rej(sp.createCampaign(ama, org.id, { name: 'Mums', purpose: 'Buy beer', faceValue: 50, quantity: 5 })); ok(e && /alcohol/.test(e.message), 'a campaign cannot be for alcohol');
  const cmp = await sp.createCampaign(ama, org.id, { name: 'Mums', purpose: 'Nutrition for new mothers', faceValue: 50, quantity: 3, categories: ['food', 'health_pharmacy'] }); ok(cmp.status === 'awaiting_funds' && cmp.budget === 150 && /^KSC-/.test(cmp.fundingRef), 'campaign waits for the sponsor\'s payment, with a reference');
  e = await rej(sp.issue(ama, cmp.id, { count: 1 })); ok(e && /Waiting for the sponsor/.test(e.message), 'no vouchers before funds are confirmed');
  await sp.fundCampaign(cmp.id, { reference: 'bank-1' });
  e = await rej(sp.issue(ama, cmp.id, { count: 5 })); ok(e && /Only 3/.test(e.message), 'cannot issue more than the campaign has');
  const bat = await sp.issue(ama, cmp.id, { phones: '0241220002', count: 0 }); ok(bat.issued === 1 && /gift voucher worth GHS 50/.test(lastTo('+233241220002').message), 'a voucher is texted to the holder');
  const bearer = await sp.issue(ama, cmp.id, { count: 2 }); ok(bearer.issued === 2 && bearer.vouchers.every((x) => x.bearer && /^KSV-/.test(x.code)), 'bearer codes are returned to the sponsor');
  e = await rej(sp.issue(ama, cmp.id, { count: 1 })); ok(e && /Only 0/.test(e.message), 'campaign is fully issued');
  const gifts = await sp.myGifts(kofi); ok(gifts.length === 1 && gifts[0].purpose === 'Nutrition for new mothers', 'the holder sees the gift voucher');
  const gcode = /Code (KSV-[A-Z0-9]{4}-[A-Z0-9]{4})/.exec(lastTo('+233241220002').message)[1];
  // claim at the shop
  e = await rej(sp.lookup(efua, shop.id, 'KSV-AAAA-AAAA')); ok(e && e.status === 404, 'a wrong code is not found');
  const lk = await sp.lookup(efua, shop.id, gcode.toLowerCase()); ok(lk.needsHolderCode && lk.categories.length === 2 && lk.faceValue === 50, 'shop looks up a code and sees what it covers (any case)');
  e = await rej(sp.redeem(efua, shop.id, { code: gcode, items: [{ name: 'Omo', category: 'soap_hygiene', qty: 1, price: 20 }] })); ok(e && /covers Food and drinks/.test(e.message), 'goods outside the campaign categories are refused');
  e = await rej(sp.redeem(efua, shop.id, { code: gcode, items: [{ name: 'Milk powder', category: 'food', qty: 1, price: 80 }] })); ok(e && /more than the voucher/.test(e.message), 'goods above the voucher value are refused');
  let rq = await sp.redeem(efua, shop.id, { code: gcode, items: [{ name: 'Milk powder', category: 'food', qty: 1, price: 35 }, { name: 'Maize flour', category: 'food', qty: 1, price: 10 }] }); ok(rq.needsHolderCode && rq.total === 45, 'holder-bound voucher asks for the holder\'s one-time code');
  const otp = codeIn(lastTo('+233241220002').message);
  e = await rej(sp.redeem(efua, shop.id, { code: gcode, otp: '000000' })); ok(e && e.status === 422, 'wrong holder code refused');
  const done = await sp.redeem(efua, shop.id, { code: gcode, otp }); ok(done.ok && done.amount === 45 && done.sponsor === 'Safe Start NGO', 'holder code completes the claim');
  e = await rej(sp.redeem(efua, shop.id, { code: gcode, items: [{ name: 'Rice', category: 'food', qty: 1, price: 10 }] })); ok(e && /already been used/.test(e.message), 'a voucher works only once');
  let adm = await sp.adminList(); const pend = adm.settlements.find((x) => x.status === 'pending'); ok(pend && pend.amount === 45, 'a settlement is owed to the shop');
  await sp.paySettlement(pend.id); ok((await sp.shopClaims(efua, shop.id)).claims[0].status === 'paid', 'operator marks the shop paid');
  const bc = bearer.vouchers[0].code; rq = await sp.redeem(efua, shop.id, { code: bc, items: [{ name: 'Rice', category: 'food', qty: 1, price: 30 }] }); ok(rq.ok, 'a bearer code redeems with no holder code');
  const voidV = await sp.voidVoucher(ama, bearer.vouchers[1].id); ok(voidV.status === 'void', 'sponsor can cancel an unused voucher');
  e = await rej(sp.lookup(efua, shop.id, bearer.vouchers[1].code)); ok(e && /cancelled/.test(e.message), 'a cancelled voucher cannot be used');
  const re = await sp.issue(ama, cmp.id, { count: 1 }); ok(re.issued === 1, 'a cancelled voucher frees its place');
  const brandOrg = await sp.createOrg(kofi, { name: 'Sunshine Foods', type: 'brand', brand: 'Sunshine', country: 'GH' }); await sp.approveOrg(brandOrg.id);
  const bcmp = await sp.createCampaign(kofi, brandOrg.id, { name: 'Try Sunshine', purpose: 'Try our new oil', faceValue: 20, quantity: 2 }); await sp.fundCampaign(bcmp.id);
  const bb = await sp.issue(kofi, bcmp.id, { count: 1 });
  e = await rej(sp.redeem(efua, shop.id, { code: bb.vouchers[0].code, items: [{ name: 'Oil', category: 'cooking', qty: 1, price: 15, brand: 'Other' }] })); ok(e && /Sunshine products only/.test(e.message), 'a brand voucher only buys that brand');
  rq = await sp.redeem(efua, shop.id, { code: bb.vouchers[0].code, items: [{ name: 'Sunshine oil', category: 'cooking', qty: 1, price: 15, brand: 'Sunshine' }] }); ok(rq.ok, 'brand voucher redeems on that brand');
  const cmp2 = await sp.createCampaign(ama, org.id, { name: 'Short', purpose: 'Test expiry', faceValue: 10, quantity: 1, validDays: 1 }); await sp.fundCampaign(cmp2.id); const ex = await sp.issue(ama, cmp2.id, { count: 1 });
  const gv = await store.settings.get(`kostoma:spn:gv:${ex.vouchers[0].id}`); gv.expiresAt = new Date(Date.now() - 1000).toISOString(); await store.settings.set(`kostoma:spn:gv:${ex.vouchers[0].id}`, gv);
  e = await rej(sp.lookup(efua, shop.id, ex.vouchers[0].code)); ok(e && e.status === 410, 'an expired voucher is refused'); ok((await sp.sweep()).expired === 1, 'sweep expires old vouchers');

  // ---- HTTP surface
  if (express) {
  const app = express(); app.use('/kostoma/api', routes.api); app.use('/kostoma-hooks', routes.hooks);
  const srv = http.createServer(app); await new Promise((r) => srv.listen(0, r)); const port = srv.address().port;
  const call = (method, path, body, headers = {}) => new Promise((resolve) => { const d = body ? JSON.stringify(body) : null; const rq = http.request({ port, method, path, headers: { 'content-type': 'application/json', ...(d ? { 'content-length': Buffer.byteLength(d) } : {}), ...headers } }, (res) => { let s = ''; res.on('data', (c) => { s += c; }); res.on('end', () => resolve({ status: res.statusCode, json: s ? JSON.parse(s) : null })); }); if (d) rq.write(d); rq.end(); });
  let r = await call('GET', '/kostoma/api/catalogue'); ok(r.status === 200 && r.json.result.categories.food, 'catalogue is public');
  r = await call('GET', '/kostoma/api/vouchers'); ok(r.status === 401 || r.status === 403, 'vouchers need a sign-in');
  r = await call('POST', '/kostoma-hooks/wrong/decision', {}); ok(r.status === 404, 'hooks refuse a wrong secret');
  const hk = (await k.hookUrls('http://x')).decision.split('/kostoma-hooks/')[1].split('/')[0];
  r = await call('POST', `/kostoma-hooks/${hk}/decision`, { applicationNo: 'KST-000000', decision: 'approved' }); ok(r.status === 404, 'hook with the right secret reaches the service');
  srv.close(); }
  console.log(`\n${a} checks`); process.exit(process.exitCode || 0);
})().catch((x) => { console.error(x); process.exit(1); });
