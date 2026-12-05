'use strict';
// Smoke test for help requests (ask a benefactor to pay) and AP Remittance, across Kostoma and InsureCredit.
//   node scripts/smoke-help.js
process.env.CREDENTIAL_ENCRYPTION_KEY = process.env.CREDENTIAL_ENCRYPTION_KEY || 'smoke-test-only-key-do-not-use-in-production';
const store = require('../src/store');
const messaging = require('../src/services/messaging');
const operatingMode = require('../src/services/operatingMode');
const messagingAccount = require('../src/services/messagingAccount');
const accounts = require('../src/services/patientAccounts');
const k = require('../src/services/kostoma');
const ap = require('../src/services/apRemit');
const help = require('../src/services/helpRequests');

let a = 0;
const ok = (cond, label) => { a++; if (!cond) { console.error(`FAIL #${a}: ${label}`); process.exitCode = 1; } else console.log(`ok  : ${label}`); };
const rej = (p) => p.then(() => null, (e) => e);
const sms = [];
messaging._setRequestImplForTests(async (url, opts) => { const f = new URLSearchParams(opts.body); sms.push({ to: f.get('to'), message: f.get('message') }); return { status: 201, body: JSON.stringify({ SMSMessageData: { Recipients: [{ number: f.get('to'), status: 'Success', messageId: `x${sms.length}` }] } }) }; });
const lastTo = (to) => [...sms].reverse().find((s) => s.to === to);
const tokenOf = (m, kind) => new RegExp(`/${kind}/([a-z0-9]+)`).exec(m)[1];

(async () => {
  await store.init?.();
  await operatingMode.set({ settlement: { sandbox: true }, messaging: { sandbox: false } });
  await messagingAccount.set({ provider: 'africastalking', credentials: { apiKey: 'k', username: 'sandbox' }, active: true });
  await k.setConfig({ enabled: true, requireVerifiedPhone: false });
  const mk = async (phone, name) => { await accounts.register({ first_name: name, last_name: 'Test', phone, password: 'secret1' }); const x = await accounts.byPhone(phone); return { ...x, _id: x._id, phone, phoneVerified: true }; };
  const efua = await mk('+233241330001', 'Efua'); const kwame = await mk('+233241330002', 'Kwame'); const ama = await mk('+233241330003', 'Ama');
  const shop = await k.createShop(efua, { name: 'Efua Provisions', area: 'Kasoa', country: 'GH', wallet: { provider: 'MoMo', number: '0244990001', name: 'Efua Mensah' } }); await k.approveShop(shop.id);
  const BEN = { name: 'Aunt Grace', phone: '+44 7700 900123', country: 'GB' };

  let e = await rej(help.create(kwame, { shop: shop.id, amount: 80, summary: 'Food and soap', benefactor: BEN })); ok(e && e.status === 404, 'closed until the operator opens it');
  e = await rej(ap.setConfig({ enabled: true, sandbox: false })); ok(e && e.status === 422, 'live mode needs the partner URL and key first');
  const cfg = await ap.setConfig({ enabled: true, partner: { apiKey: 'sk_live_abcdef1234' } }); ok(cfg.partner.apiKey === '••••1234' && cfg.publicName === 'AP Remittance', 'the key is masked and the public name is AP Remittance');
  ok(!JSON.stringify(await help.status()).toLowerCase().includes('payangel'), 'the partner brand is not in anything public');
  e = await rej(help.create({ ...kwame, phoneVerified: false }, { shop: shop.id, amount: 80, summary: 'Food', benefactor: BEN })); ok(e && e.status === 403, 'a requester must have a confirmed phone');
  e = await rej(help.create(kwame, { shop: shop.id, amount: 80, summary: 'Food', benefactor: { name: 'Me', phone: kwame.phone } })); ok(e && e.status === 422, 'a person cannot name their own number as benefactor');
  e = await rej(help.create(kwame, { shop: 'nope', amount: 80, summary: 'Food and soap', benefactor: BEN })); ok(e && e.status === 404, 'an unknown shop is refused');

  // to the shop, paid from the UK
  const r1 = await help.create(kwame, { shop: shop.id, amount: 80, summary: 'Food and soap for the week', benefactor: BEN });
  ok(r1.status === 'awaiting_benefactor' && r1.currency === 'GHS' && r1.evidence === null, 'a request is made for the shop in its own currency, with no evidence when no loan was declined');
  const gm = lastTo('+447700900123'); ok(gm && /\/give\//.test(gm.message) && gm.message.includes('Kwame'), 'the benefactor is texted a link on their international number');
  const T1 = tokenOf(gm.message, 'give');
  let v = await help.bView(T1); ok(v.canPayShop && v.recipient.name === 'Efua Provisions' && v.requesterFirstName === 'Kwame' && !JSON.stringify(v).includes('0241330002'), 'the benefactor sees what it is for and never the requester\'s phone');
  ok(/opened your request/.test(lastTo('+233241330002').message), 'the requester is told it was opened');
  let q = await help.bQuote(T1, { payCurrency: 'GBP' }); ok(q.payCurrency === 'GBP' && q.rate === 15.5 && q.payAmount === 5.16 && q.fee === 0.1 && q.testMode, 'a GBP quote converts at the rate, adds the fee and is marked test mode');
  e = await rej(help.bQuote(T1, { payCurrency: 'JPY' })); ok(e && e.status === 422, 'a currency the operator has not opened is refused');
  e = await rej(help.bQuote(T1, { amount: 500, payCurrency: 'GBP' })); ok(e && e.status === 422, 'cannot pay more than was asked');
  await ap.setConfig({ rates: { 'GBP>GHS': 16 } }); q = await help.bQuote(T1, { payCurrency: 'GBP' }); ok(q.rate === 16 && q.payAmount === 5, 'an operator rate overrides the demo rate');
  const c1 = await help.bChoose(T1, { mode: 'to_shop', payCurrency: 'GBP' }); ok(c1.status === 'awaiting_payment' && c1.mode === 'to_shop' && c1.payment.testMode, 'choosing to pay the shop starts a payment');
  e = await rej(help.bChoose(T1, { mode: 'to_person' })); ok(e && e.status === 409, 'a request can only be answered once');
  const ref = (await store.settings.get('help:req:' + (await store.settings.get('help:tok:' + T1)))).payment.ref;
  const RT1 = (await store.settings.get('help:req:' + (await store.settings.get('help:tok:' + T1)))).receipt.token;
  e = await rej(help.submitReceipt(RT1, { amount: 80, items: 'Rice and soap' })); ok(e && e.status === 409, 'no receipt before the money is delivered');
  e = await rej(help.onPayment({ reference: 'nope', status: 'paid' })); ok(e && e.status === 404, 'an unknown payment reference is refused');
  await help.onPayment({ reference: ref, status: 'paid' }); ok((await help.get(kwame, r1.id)).status === 'paid', 'the partner reports paid');
  await help.onPayment({ reference: ref, status: 'delivered' });
  ok((await help.get(kwame, r1.id)).status === 'delivered' && /collect/.test(lastTo('+233241330002').message), 'delivered: the requester is told to collect');
  const shopSms = lastTo('+233244990001') || lastTo(shop.wallet.number); const sShop = sms.find((s) => /receipt here/.test(s.message)); ok(sShop && /\/receipt\//.test(sShop.message), 'the shop is told it was paid and gets a receipt link');
  e = await rej(help.submitReceipt(RT1, { amount: 900, items: 'Rice and soap' })); ok(e && e.status === 422, 'a receipt cannot exceed what was paid');
  const rv = await help.submitReceipt(RT1, { amount: 78.5, items: 'Rice 5kg, soap, oil', receiptNumber: 'A-17' }); ok(rv.done, 'the shop sends the receipt');
  ok(/receipt from Efua Provisions/.test(lastTo('+447700900123').message) && /78\.50/.test(lastTo('+447700900123').message), 'the benefactor is texted the receipt');
  e = await rej(help.submitReceipt(RT1, { amount: 10, items: 'again' })); ok(e && e.status === 409, 'a receipt link works once');
  ok((await help.bView(T1)).receipt.amount === 78.5 && (await help.get(kwame, r1.id)).status === 'completed', 'the receipt shows on the benefactor page and the request is complete');

  // items picked from the shop's list: price fixed by the shop, benefactor sends the same or more
  const inv = require('../src/services/kostomaInventory'); await inv.saveItem(efua, shop.id, { name: 'Rice 5kg', price: 60, category: 'food' }); await inv.saveItem(efua, shop.id, { name: 'Omo 1kg', price: 20, category: 'soap_hygiene' });
  const lk = await help.shopLookup(kwame, shop.id); ok(lk.name === 'Efua Provisions' && lk.items.length === 2 && lk.currency === 'GHS', 'a person can look a shop up by code and see its items and prices');
  const lk2 = await help.shopLookup(kwame, '0241330001'); ok(lk2.id === shop.id, 'or by the shop\'s phone number');
  e = await rej(help.create(kwame, { shop: shop.id, items: [{ inventoryId: 'i_nope', qty: 1 }], benefactor: BEN })); ok(e && e.status === 422, 'an item that is not on the shop\'s list is refused');
  e = await rej(help.create(kwame, { shop: shop.id, items: [{ inventoryId: lk.items[0].id, qty: 0 }], benefactor: BEN })); ok(e && e.status === 422, 'a quantity of zero is refused');
  const r7 = await help.create(kwame, { shop: shop.id, items: [{ inventoryId: lk.items.find((i) => i.name === 'Rice 5kg').id, qty: 2, price: 1 }, { inventoryId: lk.items.find((i) => i.name === 'Omo 1kg').id, qty: 1 }], benefactor: BEN });
  ok(r7.amount === 140 && r7.lines.length === 2 && r7.lines[0].price === 60, 'the amount is worked out from the shop\'s prices; a price sent by the app is ignored (2 × 60 + 20)');
  const T7 = tokenOf(lastTo('+447700900123').message, 'give'); const v7 = await help.bView(T7); ok(v7.itemBased && v7.lines[0].qty === 2, 'the benefactor sees each item with quantity and price');
  e = await rej(help.bQuote(T7, { amount: 100, payCurrency: 'GHS' })); ok(e && e.status === 422 && /at least/.test(e.message), 'the benefactor cannot send less than the items cost');
  await help.bChoose(T7, { mode: 'to_shop', amount: 150, payCurrency: 'GHS' }); const d7 = await store.settings.get('help:req:' + r7.id); ok(d7.need.paidAmount === 150, 'the benefactor can send more than the items cost');
  await help.sandboxPay(T7, 'delivered'); const rv7 = await help.submitReceipt(d7.receipt.token, { amount: 140, items: '2 rice, 1 omo' }); ok(rv7.done, 'the shop receipts the items');
  e = await rej(help.create(kwame, { shop: shop.id, benefactor: BEN })); ok(e && e.status === 422, 'with no items and no amount the request is refused');

  // to the person, receipt independent
  const r2 = await help.create(kwame, { shop: shop.id, amount: 40, summary: 'School books', benefactor: { ...BEN, name: 'Uncle Joe' } });
  const T2 = tokenOf(lastTo('+447700900123').message, 'give'); await help.bChoose(T2, { mode: 'to_person', payCurrency: 'GHS' });
  const doc2 = await store.settings.get('help:req:' + r2.id); await help.sandboxPay(T2, 'delivered');
  const mine2 = await help.get(kwame, r2.id); ok(mine2.status === 'delivered' && /\/receipt\//.test(mine2.receiptLink), 'paid to the person: they get a receipt link to pass to the shop');
  await help.confirmReceived(kwame, r2.id); ok((await help.get(kwame, r2.id)).status === 'received', 'the person confirms the money arrived');
  await help.submitReceipt(doc2.receipt.token, { amount: 40, items: 'School books x4', shopName: 'Kasoa Books' });
  ok((await help.bView(T2)).receipt.by === 'Kasoa Books', 'the shop (any shop) sends the receipt independently to the benefactor');
  e = await rej(help.get(ama, r2.id)); ok(e && e.status === 404, 'another account cannot see the request');

  // declined loan = evidence (Kostoma voucher seeded as declined)
  await store.settings.set('kostoma:vch:vdec', { id: 'vdec', voucherNo: 'KST-777777', status: 'declined', customer: { phone: ama.phone }, shop: { id: shop.id, name: shop.name, wallet: { number: '0244990001' }, ownerPhone: efua.phone, country: 'GH' }, items: [{ name: 'Rice 5kg', qty: 1 }], amount: 60, currency: 'GHS', history: [{ at: '2026-12-01T10:00:00Z', type: 'declined' }] });
  const r3 = await help.create(ama, { product: 'kostoma', ref: 'KST-777777', benefactor: { name: 'Pastor Yaw', phone: '0241330009' } });
  ok(r3.evidence && r3.evidence.type === 'loan_declined' && r3.evidence.verifiedBy === 'HNN' && r3.amount === 60, 'a declined Kostoma voucher becomes verified evidence and fixes the amount');
  ok(/declined/.test(lastTo('+233241330009').message), 'the benefactor is told the loan was declined');
  e = await rej(help.create(ama, { product: 'kostoma', ref: 'KST-777777', benefactor: { name: 'Pastor Yaw', phone: '0241330009' } })); ok(e && e.status === 409, 'the same voucher cannot be asked for twice');
  e = await rej(help.create(kwame, { product: 'kostoma', ref: 'KST-777777', benefactor: BEN })); ok(e && e.status === 404, 'someone else\'s voucher cannot be used');

  // InsureCredit: a declined application
  await store.credits.insert({ id: 'cx1', appNo: '55550001', token: 'zzzzzzzzzzzz', status: 'declined', tenantId: null, patient: { name: 'Ama', phone: ama.phone }, facility: 'Korle Bu Clinic', amount: 450, loanable: 400, currency: 'GHS', decision: { decision: 'declined', at: '2026-12-02T09:00:00Z' }, expiresAt: new Date(Date.now() + 864e5).toISOString(), createdAt: new Date().toISOString(), consents: [], events: [] });
  const r4 = await help.create(ama, { product: 'insurecredit', ref: '55550001', benefactor: { name: 'Employer HR', phone: '+233241330010' } });
  ok(r4.product === 'insurecredit' && r4.evidence && r4.evidence.source === 'InsureCredit' && r4.amount === 400 && r4.recipientName === 'Korle Bu Clinic', 'an InsureCredit decline is evidence too, for the loanable amount at the facility');
  ok(/InsureCredit/.test(lastTo('+233241330010').message), 'the benefactor text carries the InsureCredit brand');
  e = await rej(help.create(kwame, { product: 'insurecredit', ref: '55550001', benefactor: BEN })); ok(e && e.status === 404, 'someone else\'s application cannot be used');

  // decline, cancel, expiry
  const T4 = tokenOf(lastTo('+233241330010').message, 'give'); await help.bChoose(T4, { mode: 'decline' }); ok((await help.get(ama, r4.id)).status === 'declined', 'a benefactor can say no and the person is told');
  const r5 = await help.create(kwame, { shop: shop.id, amount: 20, summary: 'Bread and milk', benefactor: BEN }); await help.cancel(kwame, r5.id); ok((await help.get(kwame, r5.id)).status === 'cancelled', 'the person can cancel before it is answered');
  const r6 = await help.create(kwame, { shop: shop.id, amount: 20, summary: 'Bread and milk', benefactor: BEN }); const d6 = await store.settings.get('help:req:' + r6.id); d6.expiresAt = '2020-01-01T00:00:00Z'; await store.settings.set('help:req:' + r6.id, d6);
  ok((await help.sweep()).expired >= 1 && (await help.get(kwame, r6.id)).status === 'expired', 'unanswered requests expire');
  ok((await ap.hookUrls('http://x')).status.includes('/ap-remit-hooks/') && (await ap.checkSecret((await ap.secret()))) && !(await ap.checkSecret('wrong')), 'the partner callback address carries a secret that can be checked');

  // started by the hospital from the Biller
  const ten = { id: 'tn1', name: 'Test Clinic' }; const ten2 = { id: 'tn2', name: 'Other Clinic' };
  await store.bills.insert({ id: 'bl1', tenantId: 'tn1', provider: 'Test Clinic', currency: 'GHS', patient: { name: 'Yaw Boateng', phone: '+233241330020' }, totals: { patientPayable: 300 } });
  await store.bills.insert({ id: 'bl2', tenantId: 'tn1', provider: 'Test Clinic', currency: 'GHS', patient: { name: 'Yaw Boateng', phone: '+233241330020' }, totals: { patientPayable: 120 } });
  e = await rej(help.facilityCreate(ten2, { billId: 'bl1', entry: 'hospital', benefactor: BEN })); ok(e && e.status === 404, 'a hospital cannot start a request on another hospital\'s bill');
  e = await rej(help.facilityCreate(ten, { billId: 'bl1', amount: 999, entry: 'hospital', benefactor: BEN })); ok(e && e.status === 422, 'the amount cannot exceed the patient\'s share');
  e = await rej(help.facilityCreate(ten, { billId: 'bl1', entry: 'hospital', benefactor: { name: 'X', phone: '+233241330020' } })); ok(e && e.status === 422, 'the benefactor cannot be the patient');
  const f1 = await help.facilityCreate(ten, { billId: 'bl1', entry: 'hospital', benefactor: BEN });
  ok(f1.status === 'awaiting_benefactor' && f1.amount === 300 && f1.origin.type === 'facility' && f1.patient.phone !== '+233241330020', 'the hospital can ask a benefactor for the patient\'s share');
  const fg = lastTo('+447700900123'); ok(fg && /\/give\//.test(fg.message) && /Yaw/.test(fg.message), 'the benefactor is texted straight away');
  ok(/asked Aunt Grace/.test(lastTo('+233241330020').message), 'the patient is told who was asked');
  e = await rej(help.facilityCreate(ten, { billId: 'bl1', entry: 'hospital', benefactor: BEN })); ok(e && e.status === 409, 'only one open request per bill');
  const fv = await help.bView(tokenOf(fg.message, 'give')); ok(fv.canPayShop && fv.recipient.kind === 'facility' && fv.brand === 'HNN Biller', 'the benefactor can pay the hospital directly');
  await help.bChoose(tokenOf(fg.message, 'give'), { mode: 'to_person', payCurrency: 'GBP' });
  const yaw = { ...(await mk('+233241330020', 'Yaw')) }; ok((await help.list(yaw)).some((x) => x.id === f1.id), 'the patient sees the hospital\'s request once their phone is confirmed');
  ok((await help.facilityList(ten)).length === 1 && (await help.facilityList(ten2)).length === 0, 'each hospital sees only its own requests');
  // the patient enters the benefactor, but cannot change the amount
  const f2 = await help.facilityCreate(ten, { billId: 'bl2', entry: 'patient' });
  ok(f2.status === 'awaiting_details' && !f2.benefactor.name && f2.detailsLink, 'the hospital can instead let the patient enter the benefactor');
  const dm = lastTo('+233241330020'); ok(/\/details\//.test(dm.message), 'the patient is texted a details link'); const DT = tokenOf(dm.message, 'details');
  let dv = await help.dView(DT); ok(dv.locked && dv.amount === 120 && dv.canEnter, 'the details page shows a fixed amount');
  e = await rej(help.dSubmit(DT, { benefactor: { name: 'Me', phone: '+233241330020' } })); ok(e && e.status === 422, 'the patient cannot name their own number');
  dv = await help.dSubmit(DT, { amount: 5, benefactor: { name: 'Uncle Kojo', phone: '+233241330030' } });
  ok(!dv.canEnter && dv.benefactor.name === 'Uncle Kojo' && (await help.facilityGet(ten, f2.id)).amount === 120, 'an amount sent by the patient is ignored');
  ok(/\/give\//.test(lastTo('+233241330030').message), 'the benefactor is texted once the patient adds them');
  e = await rej(help.dSubmit(DT, { benefactor: { name: 'Other', phone: '+233241330031' } })); ok(e && e.status === 409, 'the details can be added only once');
  e = await rej(help.facilityCancel(ten2, f2.id)); ok(e && e.status === 404, 'another hospital cannot cancel it');
  console.log(`\n${a} checks`); process.exit(process.exitCode || 0);
})().catch((x) => { console.error(x); process.exit(1); });
