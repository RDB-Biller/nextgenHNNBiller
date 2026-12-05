'use strict';
// Smoke test for credit terms: consumer interest (8-12% / 30 days), shop rate variations, and 5% / 5-day working-capital advances.
//   node scripts/smoke-credit-terms.js
process.env.CREDENTIAL_ENCRYPTION_KEY = process.env.CREDENTIAL_ENCRYPTION_KEY || 'smoke-test-only-key-do-not-use-in-production';
const store = require('../src/store');
const messaging = require('../src/services/messaging');
const operatingMode = require('../src/services/operatingMode');
const messagingAccount = require('../src/services/messagingAccount');
const accounts = require('../src/services/patientAccounts');
const k = require('../src/services/kostoma');
const ct = require('../src/services/creditTerms');
const hooks = require('../src/services/creditTermsHooks');
let a = 0;
const ok = (cond, label) => { a++; if (!cond) { console.error(`FAIL #${a}: ${label}`); process.exitCode = 1; } else console.log(`ok  : ${label}`); };
const rej = (p) => p.then(() => null, (e) => e);
const sms = []; messaging._setRequestImplForTests(async (url, opts) => { const f = new URLSearchParams(opts.body); sms.push({ to: f.get('to'), message: f.get('message') }); return { status: 201, body: JSON.stringify({ SMSMessageData: { Recipients: [{ number: f.get('to'), status: 'Success', messageId: 'x' }] } }) }; });
const pushed = []; ct._setPostImplForTests(async (url, body, headers) => { pushed.push({ url, body, headers }); return { status: 202 }; });
(async () => {
  await store.init?.();
  await operatingMode.set({ settlement: { sandbox: true }, messaging: { sandbox: false } });
  await messagingAccount.set({ provider: 'africastalking', credentials: { apiKey: 'k', username: 'sandbox' }, active: true });
  await k.setConfig({ enabled: true, requireVerifiedPhone: false, shopApproval: 'auto' });
  const mk = async (phone, name) => { await accounts.register({ first_name: name, last_name: 'Test', phone, password: 'secret1' }); const x = await accounts.byPhone(phone); return { ...x, phone, phoneVerified: true }; };
  const efua = await mk('+233241660001', 'Efua'); const kofi = await mk('+233241660002', 'Kofi');

  const t0 = await ct.getTerms(); ok(t0.consumer.kostoma.minPct === 8 && t0.consumer.kostoma.maxPct === 12 && t0.consumer.kostoma.tenorDays === 30 && t0.consumer.insurecredit.tenorDays === 30, 'default consumer terms are 8-12% for 30 days');
  ok(t0.b2b.feePct === 5 && t0.b2b.tenorDays === 5 && !t0.b2b.enabled, 'default advance terms are 5% for 5 days, off until switched on');
  let e = await rej(ct.setTerms({ consumer: { kostoma: { standardPct: 15 } } })); ok(e && e.status === 422, 'the standard rate must sit inside the range');
  e = await rej(ct.setTerms({ b2b: { enabled: true, source: 'third_party' } })); ok(e && e.status === 422, 'a third-party financier needs an address before advances open');

  const shop = await k.createShop(efua, { name: 'Efua Shop', country: 'GH', wallet: { provider: 'MoMo', number: '0244660001', name: 'Efua M' } });
  const rawShop = () => store.settings.get('kostoma:shop:' + shop.id);
  const v1 = await k.createOffer(efua, { shopId: shop.id, customerPhone: kofi.phone, items: [{ name: 'Rice 5kg', category: 'food', qty: 1, price: 100 }] });
  ok(v1.ratePct === 10 && v1.interest === 10 && v1.totalRepay === 110 && v1.tenorDays === 30, 'a voucher carries the standard 10% over 30 days');
  const cv = (await k.myVouchers(kofi))[0]; ok(/GHS 110.00/.test(cv.consentText) && /10% interest/.test(cv.consentText), 'the customer agrees to the total with interest shown');

  e = await rej(ct.requestVariation(await rawShop(), { ratePct: 14, reason: 'Our customers are low income' })); ok(e && e.status === 422, 'a shop cannot ask for a rate outside the range');
  e = await rej(ct.requestVariation(await rawShop(), { ratePct: 8, reason: 'x' })); ok(e && e.status === 422, 'a reason is needed');
  const rv = await ct.requestVariation(await rawShop(), { ratePct: 8, reason: 'Our customers are low income market traders' }); ok(rv.status === 'pending' && rv.currentPct === 10, 'a shop can apply for a different rate');
  e = await rej(ct.requestVariation(await rawShop(), { ratePct: 9, reason: 'Another request while waiting' })); ok(e && e.status === 409, 'one request at a time');
  await ct.decideVariation(rv.id, { approve: true }, hooks); ok(sms.some((m) => /8% is approved/.test(m.message)), 'the shop is told the new rate was approved');
  await k.cancelOffer(efua, v1.id);
  const v2 = await k.createOffer(efua, { shopId: shop.id, customerPhone: kofi.phone, items: [{ name: 'Rice 5kg', category: 'food', qty: 1, price: 100 }] });
  ok(v2.ratePct === 8 && v2.totalRepay === 108, 'new vouchers use the approved shop rate');
  await ct.setTerms({ consumer: { kostoma: { minPct: 9 } } }); const v3 = await ct.consumerTerms('kostoma', 100, (await store.settings.get('kostoma:shop:' + shop.id)));
  ok(v3.ratePct === 10 && v3.source === 'standard', 'a shop rate that falls outside a narrowed range goes back to the standard rate');
  ok((await ct.consumerTerms('insurecredit', 2000)).totalRepay === 2200, 'InsureCredit uses its own standard rate');

  // working-capital advances
  const inst = { kind: 'shop', id: shop.id, name: 'Efua Shop', currency: 'GHS', phone: efua.phone, payTo: { provider: 'MoMo', number: '+233244660001', name: 'Efua M' } };
  e = await rej(ct.requestAdvance(inst, { amount: 1000, purpose: 'Restocking rice' })); ok(e && e.status === 404, 'advances are closed until switched on');
  await ct.setTerms({ b2b: { enabled: true, source: 'third_party', financier: { name: 'Partner Capital', pushUrl: 'https://fin.example/advances', secret: 's3' } } });
  ok((await ct.adminView()).b2b.financier.secret === '••••', 'the financier secret is never shown back');
  e = await rej(ct.requestAdvance(inst, { amount: 999999, purpose: 'Restocking rice' })); ok(e && e.status === 422, 'an advance above the limit is refused');
  const adv = await ct.requestAdvance(inst, { amount: 1000, purpose: 'Restocking rice' });
  ok(adv.fee === 50 && adv.totalRepay === 1050 && adv.tenorDays === 5 && adv.financier === 'Partner Capital', 'an advance costs 5% for 5 days from the named financier');
  ok(pushed.length === 1 && pushed[0].body.reference === adv.no && pushed[0].headers['x-hnn-signature'], 'the request is pushed to the third-party financier, signed');
  e = await rej(ct.requestAdvance(inst, { amount: 100, purpose: 'More stock' })); ok(e && e.status === 409, 'one open advance at a time');
  e = await rej(ct.setAdvanceStatus(adv.id, 'repaid')); ok(e && e.status === 409, 'steps must follow in order');
  await ct.setAdvanceStatus(adv.id, 'approved', {}, hooks); const f = await ct.setAdvanceStatus(adv.id, 'funded', {}, hooks);
  ok(f.dueAt && Math.round((Date.parse(f.dueAt) - Date.now()) / 86400000) === 5, 'funding starts the 5-day clock');
  const raw = await store.settings.get('credit:adv:' + adv.id); raw.dueAt = '2020-01-01T00:00:00Z'; await store.settings.set('credit:adv:' + adv.id, raw);
  ok((await ct.sweepAdvances(hooks)).overdue === 1 && sms.some((m) => /overdue/.test(m.message)), 'a late advance is marked overdue and the shop is told');
  await ct.setAdvanceStatus(adv.id, 'repaid', {}, hooks); ok((await ct.advancesOf('shop', shop.id))[0].status === 'repaid', 'an advance can be closed as repaid');
  const h = await ct.requestAdvance({ kind: 'hospital', id: 'tn1', name: 'Test Clinic', currency: 'GHS', phone: null, payTo: {} }, { amount: 20000, purpose: 'Payroll while claims are paid' }); ok(h.fee === 1000, 'a hospital can take an advance too');
  await ct.setTerms({ b2b: { eligible: { hospitals: false } } }); e = await rej(ct.requestAdvance({ kind: 'hospital', id: 'tn2', name: 'X', currency: 'GHS' }, { amount: 10, purpose: 'Payroll' })); ok(e && e.status === 403, 'the operator can close advances to hospitals');
  console.log(`\n${a} checks`); process.exit(process.exitCode || 0);
})().catch((x) => { console.error(x); process.exit(1); });
