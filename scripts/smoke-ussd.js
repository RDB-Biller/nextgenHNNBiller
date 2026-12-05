'use strict';
// Smoke test: one USSD service and SMS commands across Kostoma, InsureCredit, sponsor help, BirthPrep and the shop menu.
//   node scripts/smoke-ussd.js
process.env.CREDENTIAL_ENCRYPTION_KEY = process.env.CREDENTIAL_ENCRYPTION_KEY || 'smoke-test-only-key-do-not-use-in-production';
const store = require('../src/store');
const messaging = require('../src/services/messaging');
const operatingMode = require('../src/services/operatingMode');
const messagingAccount = require('../src/services/messagingAccount');
const accounts = require('../src/services/patientAccounts');
const k = require('../src/services/kostoma');
const ap = require('../src/services/apRemit');
const hub = require('../src/services/ussdHub');
const sv = require('../src/services/savingsPlans');
const sf = require('../src/services/secureFunds');
const bk = require('../src/services/kostomaBaskets');
let a = 0;
const ok = (cond, label) => { a++; if (!cond) { console.error(`FAIL #${a}: ${label}`); process.exitCode = 1; } else console.log(`ok  : ${label}`); };
const sms = []; messaging._setRequestImplForTests(async (url, opts) => { const f = new URLSearchParams(opts.body); sms.push({ to: f.get('to'), message: f.get('message') }); return { status: 201, body: JSON.stringify({ SMSMessageData: { Recipients: [{ number: f.get('to'), status: 'Success', messageId: 'x' }] } }) }; });
const at = async (phone, text) => (await hub.handle('africastalking', { sessionId: 's1', phoneNumber: phone, text })).body;
(async () => {
  await store.init?.();
  await operatingMode.set({ settlement: { sandbox: true }, messaging: { sandbox: false } });
  await messagingAccount.set({ provider: 'africastalking', credentials: { apiKey: 'k', username: 'sandbox' }, active: true });
  await k.setConfig({ enabled: true, requireVerifiedPhone: false, shopApproval: 'auto' }); await ap.setConfig({ enabled: true });
  await accounts.register({ first_name: 'Efua', last_name: 'T', phone: '+233241990001', password: 'secret1' }); const ef = { ...(await accounts.byPhone('+233241990001')), phone: '+233241990001', phoneVerified: true };
  const shop = await k.createShop(ef, { name: 'Efua Shop', country: 'GH', wallet: { provider: 'MoMo', number: '0244990001', name: 'Efua' }, items: [{ name: 'Rice 5kg', price: 60, category: 'food' }, { name: 'Bar soap', price: 8, category: 'soap_hygiene' }] });
  const C = '+233241990002';
  ok(/^END/.test(await at(C, '')), 'the service is closed until switched on');
  await hub.setConfig({ enabled: true });
  let t = await at(C, ''); ok(/^CON/.test(t) && /Shop offers/.test(t) && /BirthPrep/.test(t) && /My shop/.test(t), 'the main menu lists every solution');
  // shop owner makes an offer by USSD
  t = await at(ef.phone, '5'); ok(/Baskets waiting/.test(t) && new RegExp(shop.code).test(t), 'a shop owner sees the shop menu with its code');
  t = await at(ef.phone, '5*2*0241990002*1*2*1*2*1'); ok(/How many|Total/.test(t) || /^CON/.test(t), 'the owner picks items and quantities');
  t = await at(ef.phone, '5*2*0241990002*1*1*2'); ok(/^END Offer KST-/.test(t), 'and sends the offer');
  // customer accepts by USSD
  t = await at(C, '1'); ok(/Efua Shop/.test(t) && /66\.00/.test(t), 'the customer sees the offer with the total to repay');
  t = await at(C, '1*1'); ok(/1\. Accept/.test(t) && /3\. Ask a sponsor/.test(t), 'and can accept, decline or ask a sponsor');
  t = await at(C, '1*1*1*1'); ok(/^END Accepted/.test(t), 'a first-time customer accepts by USSD within the limits');
  // back and menu keys
  t = await at(C, '1*0'); ok(/^CON HNN/.test(t), '0 goes back a level');
  // sponsor from a new offer, via the sponsor menu
  await k.createOffer(ef, { shopId: shop.id, customerPhone: C, items: [{ name: 'Bar soap', category: 'soap_hygiene', qty: 2, price: 8 }] });
  t = await at(C, '3*1'); ok(/What should they pay for/.test(t), 'the sponsor menu lists the offers');
  t = await at(C, '3*1*1*447700900123*Aunt Grace*1'); ok(/^END Sent \(HR-/.test(t), 'a sponsor abroad is asked from a keypad without "+"');
  ok(sms.some((m) => m.to === '+447700900123' && /\/give\//.test(m.message)), 'the sponsor gets the link');
  t = await at(C, '3*2'); ok(/HR-/.test(t), 'the customer sees their requests');
  // baskets by USSD
  const look = await bk.lookup(shop.code); await accounts.register({ first_name: 'Kofi', last_name: 'T', phone: '+233241990003', password: 'secret1' });
  await bk.create({ ...(await accounts.byPhone('+233241990003')), phone: '+233241990003' }, { shop: shop.code, items: [{ inventoryId: look.items[0].id, qty: 1 }] });
  t = await at(ef.phone, '5*1*1*1'); ok(/^END Approved/.test(t), 'the owner approves a basket by USSD');
  // Hubtel step-by-step format keeps the session
  await hub.setConfig({ provider: 'hubtel' });
  let h = JSON.parse((await hub.handle('hubtel', { Type: 'Initiation', SessionId: 'h1', Mobile: '233241990002', Message: '*713*55#' })).body); ok(h.Type === 'Response' && /Shop offers/.test(h.Message), 'Hubtel sessions start at the menu');
  h = JSON.parse((await hub.handle('hubtel', { Type: 'Response', SessionId: 'h1', Mobile: '233241990002', Message: '1' })).body); ok(/Your offers/.test(h.Message), 'and remember the answers step by step');
  // SMS commands
  let r = await hub.handleSms({ from: C, text: 'offers' }); ok(r && /KST-/.test(r.reply), 'SMS OFFERS lists the offers');
  const no = /(KST-\d+)/.exec(r.reply.split('\n').find((l) => /offered/.test(l)) || '')?.[1];
  r = await hub.handleSms({ from: C, text: `DECLINE ${no}` }); ok(/Declined/.test(r.reply), 'SMS DECLINE works');
  ok((await hub.handleSms({ from: C, text: 'hello there' })) === null, 'other texts pass through to the other handlers');
  // BirthPrep by USSD
  await store.tenants.save({ id: 'hA', name: 'Hope Maternity' }); const prod = await sv.ensureDefaultProduct();
  const plan = await sv.enrol({ tenant: { id: 'hA', name: 'Hope Maternity' }, product: prod || (await sv.defaultProduct()), input: { patient: { name: 'Abena O', phone: C }, goal: 'delivery', horizon: '6' } });
  await sv.contribute(plan, { amount: 500, via: 'momo', reference: 'x1' }); await sf.setConfig({ enabled: true });
  plan.secure = { pinHash: require('crypto').createHash('sha256').update(`${plan.planNo}|4071`).digest('hex') }; await store.savingsPlans.update(plan);
  await hub.setConfig({ provider: 'africastalking' });
  t = await at(C, '4'); ok(/saved GHS 500\.00/.test(t), 'a saver sees her balance by USSD');
  t = await at(C, '4*1*100*9999'); ok(/Wrong PIN/.test(t), 'cash needs her PIN');
  t = await at(C, '4*1*100*4071'); ok(/withdrawal code/.test(t) && sms.some((m) => m.to === C && /withdrawal code is \d{8}/.test(m.message)), 'with the PIN she gets a withdrawal code by text');
  // InsureCredit offer page: ask a sponsor with a texted code
  const ic = require('../src/services/insurecredit');
  await store.credits.insert({ id: 'cx9', appNo: '55559999', token: 'tok9999999ab', status: 'opened', tenantId: 'hA', patient: { name: 'Lmusa B', phone: '+233241990005' }, facility: 'Euracare Hospital', amount: 9.24, loanable: 9.24, currency: 'GHS', consents: [], shares: [], events: [], expiresAt: new Date(Date.now() + 86400000).toISOString(), createdAt: new Date().toISOString() });
  await ic.sponsorCode('tok9999999ab'); const sc = /(\d{6})/.exec([...sms].reverse().find((m) => m.to === '+233241990005').message)[1];
  const sr = await ic.askSponsor('tok9999999ab', { code: sc, name: 'Uncle Kojo', phone: '+233241990006' }); ok(sr.ok && /^HR-/.test(sr.no) && sms.some((m) => m.to === '+233241990006' && /InsureCredit/.test(m.message)), 'the InsureCredit offer page can ask a sponsor, confirmed by a texted code');
  const sim = await hub.simulate({ phone: C, text: '' }); ok(/^CON/.test(sim.reply), 'Master Control can simulate a session');
  console.log(`\n${a} checks`); process.exit(process.exitCode || 0);
})().catch((x) => { console.error(x); process.exit(1); });
