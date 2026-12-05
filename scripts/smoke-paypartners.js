'use strict';
// Smoke test: payment partners (Paystack, Payaza) and credit partners (SeeSail, ShopAza) on Kostoma offers, hidden until
// Master Control shows them, and preview links sent by SMS that show them on one offer.
//   node scripts/smoke-paypartners.js
process.env.CREDENTIAL_ENCRYPTION_KEY = process.env.CREDENTIAL_ENCRYPTION_KEY || 'smoke-test-only-key-do-not-use-in-production';
const crypto = require('crypto');
const store = require('../src/store');
const messaging = require('../src/services/messaging');
const operatingMode = require('../src/services/operatingMode');
const messagingAccount = require('../src/services/messagingAccount');
const accounts = require('../src/services/patientAccounts');
const k = require('../src/services/kostoma');
const P = require('../src/services/payPartners');
let a = 0;
const ok = (cond, label) => { a++; if (!cond) { console.error(`FAIL #${a}: ${label}`); process.exitCode = 1; } else console.log(`ok  : ${label}`); };
const rej = (p) => p.then(() => null, (e) => e);
const sms = []; messaging._setRequestImplForTests(async (url, opts) => { const f = new URLSearchParams(opts.body); sms.push({ to: f.get('to'), message: f.get('message') }); return { status: 201, body: JSON.stringify({ SMSMessageData: { Recipients: [{ number: f.get('to'), status: 'Success', messageId: 'x' }] } }) }; });
const last = (to) => [...sms].reverse().find((s) => s.to === to);
(async () => {
  await store.init?.();
  await operatingMode.set({ settlement: { sandbox: true }, messaging: { sandbox: false } });
  await messagingAccount.set({ provider: 'africastalking', credentials: { apiKey: 'k', username: 'sandbox' }, active: true });
  await k.setConfig({ enabled: true, requireVerifiedPhone: false, shopApproval: 'auto' });
  const mk = async (phone, name) => { await accounts.register({ first_name: name, last_name: 'Test', phone, password: 'secret1' }); const x = await accounts.byPhone(phone); return { ...x, phone, phoneVerified: true }; };
  const ama = await mk('+233241770001', 'Ama'); const yaw = await mk('+233241770002', 'Yaw');
  const shop = await k.createShop(ama, { name: 'Ama Store', country: 'GH', wallet: { provider: 'MoMo', number: '0244770001', name: 'Ama' } });
  const offer = (phone, price = 60) => k.createOffer(ama, { shopId: shop.id, customerPhone: phone, items: [{ name: 'Rice 5kg', category: 'food', qty: 1, price }] });

  // hidden by default
  const cfg = await P.adminConfig('https://biller.test');
  ok(Object.values(cfg.partners).every((p) => p.visibility === 'preview' && p.connection === 'simulate'), 'all four partners start as preview-only and simulated');
  ok(/\/pay-partners\/paystack\/webhook$/.test(cfg.addresses.paystackWebhook) && /kostoma-hooks/.test(cfg.addresses.creditCallbacks.decision), 'Master Control shows the addresses to give each partner');
  let s1 = await offer(yaw.phone); let mine = await k.getMine(yaw, s1.id);
  ok(!mine.partners, 'customers see no partner while partners are preview-only');

  // preview link with a demo offer
  const pv = await P.createPreview({ partners: ['paystack', 'seesail'], phone: '0593845652' }, 'admin');
  ok(pv.demo && pv.state === 'active' && /#\/o\/[\w-]+\?p=[\w-]+$/.test(pv.url), 'a preview link opens a demo offer page');
  ok(/HNN Kostoma preview/.test(last('+233593845652').message) && last('+233593845652').message.includes(pv.url), 'the link is texted to the chosen number');
  ok((await P.listPreviews()).some((x) => x.token === pv.token && x.partners.join() === 'Paystack,SeeSail'), 'and listed in Master Control');
  const [vt, pt] = /#\/o\/([\w-]+)\?p=([\w-]+)/.exec(pv.url).slice(1);
  let g = await k.guestView(vt, pt);
  ok(g.partners && g.partners.preview && g.partners.payment.map((x) => x.id).join() === 'paystack' && g.partners.credit.map((x) => x.id).join() === 'seesail', 'the link shows Paystack under mobile money and SeeSail under credit');
  ok(!(await k.guestView(vt)).partners, 'the same offer without the preview token shows no partner');
  ok(g.partners.credit[0].consentText.includes('from SeeSail'), 'the credit agreement names the partner giving the credit');
  ok((await k.myVouchers({ phone: '+233593845652' })).some((v) => v.demo), 'the demo offer shows in the customer\'s list (it never counts towards limits)');
  let e = await rej(k.guestGateway(vt, 'start', { partner: 'payaza', phone: '0593845652', network: 'mtn', pv: pt })); ok(e && e.status === 403, 'a partner not in the link cannot be used');
  g = await k.guestGateway(vt, 'start', { partner: 'paystack', phone: '0593845652', network: 'mtn', pv: pt });
  ok(g.gateway && g.gateway.status === 'pending' && g.gateway.simulated && /Test mode/.test(g.gateway.message), 'simulated Paystack payment waits for the customer to approve');
  g = await k.guestGateway(vt, 'check', { pv: pt });
  ok(g.status === 'paid' && /through Paystack/.test(g.nextStep), '"I approved it" marks the offer paid through Paystack');

  // credit through a partner on a real offer, via a preview link by offer number
  const s2 = await offer('+233241770099');
  const pv2 = await P.createPreview({ partners: ['seesail', 'payaza'], phone: '0557389017', voucherNo: s2.voucherNo });
  ok(!pv2.demo && pv2.voucherNo === s2.voucherNo, 'a preview link can be put on a real open offer');
  const [vt2, pt2] = /#\/o\/([\w-]+)\?p=([\w-]+)/.exec(pv2.url).slice(1);
  await k.setConfig({}); await P.setConfig({ partners: { seesail: { ratePct: 6, tenorDays: 30 } } });
  g = await k.guestView(vt2, pt2); const sc = g.partners.credit[0];
  ok(sc.ratePct === 6 && sc.interest === 3.6 && sc.totalRepay === 63.6, 'the partner\'s own rate and days are shown');
  await k.guestCode(vt2); const code = /(\d{6})/.exec(last('+233241770099').message)[1];
  g = await k.guestAccept(vt2, { code, agree: true, lender: 'seesail', pv: pt2 });
  ok(g.status === 'funded' && g.lenderName === 'SeeSail' && g.totalRepay === 63.6, 'accepting with SeeSail in test mode is approved and funded at once');
  ok(/release code/.test(last('+233241770099').message), 'and the customer gets the release code');

  // revoke
  await P.revokePreview(pt); ok((await P.listPreviews()).find((x) => x.token === pt).state === 'revoked' && !(await k.guestView(vt, pt)).partners, 'a revoked link shows no partner');
  e = await rej(P.setConfig({ partners: { paystack: { connection: 'connected' } } })); ok(e && e.status === 422, 'Paystack cannot be connected without its secret key');

  // Paystack connected and live, against a stand-in for its API
  const calls = []; P._setRequestImplForTests(async (method, url, body, headers) => {
    calls.push({ method, url, body, headers });
    if (url.endsWith('/charge')) return { status: 200, body: { status: true, data: { status: 'pay_offline', display_text: 'Approve on your phone' } } };
    if (url.includes('/transaction/verify/')) return { status: 200, body: { status: true, data: { status: 'success', amount: 6000, currency: 'GHS' } } };
    return { status: 404, body: {} };
  });
  await P.setConfig({ partners: { paystack: { visibility: 'live', connection: 'connected', keys: { secretKey: 'sk_test_abc123', publicKey: 'pk_test_x' } } } });
  const ac = await P.adminConfig(); ok(ac.partners.paystack.hasKeys && ac.partners.paystack.keyHints.secretKey === '••••c123' && !JSON.stringify(ac).includes('sk_test_abc123'), 'keys are stored encrypted and never sent back');
  mine = await k.getMine(yaw, s1.id); ok(mine.partners && mine.partners.payment[0].id === 'paystack' && !mine.partners.preview, 'once live, every customer sees Paystack on open offers');
  mine = await k.gateway(yaw, s1.id, 'start', { partner: 'paystack', phone: yaw.phone, network: 'vod' });
  const ch = calls.find((c) => c.url.endsWith('/charge'));
  ok(ch && ch.body.amount === 6000 && ch.body.currency === 'GHS' && ch.body.mobile_money.provider === 'vod' && ch.body.mobile_money.phone === '0241770002' && ch.headers.authorization === 'Bearer sk_test_abc123', 'Paystack is asked to charge the wallet in pesewas');
  ok(mine.gateway.status === 'pending' && mine.gateway.message === 'Approve on your phone', 'the customer sees Paystack\'s instruction');
  mine = await k.gateway(yaw, s1.id, 'check'); ok(mine.status === 'paid' && /through Paystack/.test(mine.nextStep), 'Paystack confirms and the offer is paid');
  ok(/through Paystack/.test(last('+233241770001').message), 'the shop is told it was paid through Paystack');

  // Paystack webhook
  const s3 = await offer(yaw.phone, 30); await k.gateway(yaw, s3.id, 'start', { partner: 'paystack', phone: yaw.phone, network: 'mtn' });
  const ref = (await k.voucherById(s3.id)).gateway.reference;
  const body = Buffer.from(JSON.stringify({ event: 'charge.success', data: { reference: ref, amount: 3000, currency: 'GHS' } }));
  e = await rej(P.paystackWebhook(body, 'bad')); ok(e && e.status === 401, 'a webhook without Paystack\'s signature is refused');
  await P.paystackWebhook(body, crypto.createHmac('sha512', 'sk_test_abc123').update(body).digest('hex'));
  ok((await k.voucherById(s3.id)).status === 'paid', 'a signed charge.success webhook marks the offer paid');

  // credit partner connected: the application goes to the partner, signed with its secret
  const posts = []; k._setPostImplForTests(async (url, b, h) => { posts.push({ url, b, h }); return { status: 202 }; });
  await P.setConfig({ partners: { shopaza: { visibility: 'live', connection: 'connected', pushUrl: 'https://shopaza.test/hnn/applications', keys: { signingSecret: 'shh' }, maxAmount: 50 } } });
  const s4 = await offer(yaw.phone, 40); mine = await k.getMine(yaw, s4.id); const sz = mine.partners.credit.find((x) => x.id === 'shopaza');
  ok(sz && !sz.unavailable, 'ShopAza is offered as credit');
  mine = await k.accept(yaw, s4.id, { agree: true, lender: 'shopaza' }).then(() => k.getMine(yaw, s4.id));
  const push = posts.find((x) => x.url === 'https://shopaza.test/hnn/applications');
  ok(mine.status === 'submitted' && push && push.b.packet.applicationNo === s4.voucherNo && push.h['x-kostoma-signature'] === `sha256=${crypto.createHmac('sha256', 'shh').update(JSON.stringify(push.b)).digest('hex')}`, 'the application is sent to ShopAza, signed with its secret');
  const s5 = await offer('+233241770055', 60); const v5 = await k.voucherById(s5.id);
  ok((await P.options(v5)).credit.find((x) => x.id === 'shopaza').unavailable, 'above the partner\'s largest amount it shows as unavailable');
  e = await rej(P.creditChoice(v5, 'shopaza')); ok(e && e.status === 422, 'and cannot be chosen');

  // "Click to Pay": one tap uses the customer's own number, the network from its prefix, and the shop's chosen partner
  ok(P.guessNetwork('+233241770002') === 'mtn' && P.guessNetwork('+233201234567') === 'vod' && P.guessNetwork('+233271234567') === 'atl', 'the network is read from Ghana number prefixes');
  await P.setConfig({ partners: { payaza: { visibility: 'live', connection: 'simulate' } } });
  let po = await k.payOptions(ama, shop.id); ok(po.current === 'auto' && po.defaultName === 'Paystack' && po.choices.map((x) => x.id).join() === 'paystack,payaza', 'a shop sees the live payment options and the HNN default');
  const s6 = await offer(yaw.phone, 20); mine = await k.getMine(yaw, s6.id); ok(mine.partners.payment[0].id === 'paystack' && mine.partners.payment[0].default, 'with no choice, Click to Pay uses the HNN default (Paystack)');
  await k.updateShop(ama, shop.id, { payPartner: 'payaza' }); mine = await k.getMine(yaw, s6.id); ok(mine.partners.payment[0].id === 'payaza' && mine.partners.payment[0].default, 'the shop owner can switch Click to Pay to Payaza');
  mine = await k.gateway(yaw, s6.id, 'start', {}); ok(mine.gateway && mine.gateway.name === 'Payaza' && mine.gateway.phone.endsWith('0002') && /MTN/.test(mine.gateway.message), 'one tap starts the payment from the customer\'s number on the right network');
  await k.gateway(yaw, s6.id, 'cancel');
  e = await rej(k.updateShop(ama, shop.id, { payPartner: 'seesail' })); ok(e && e.status === 422, 'a shop cannot pick a credit partner or a hidden one as its payment option');
  // Master Control edits shops and re-sets their items
  let as = await k.adminUpdateShop(shop.id, { name: 'Ama Store Kasoa', area: 'Kasoa', payPartner: 'paystack', inventoryOnly: true, wallet: { number: '0244770011', name: 'Ama M' } });
  ok(as.name === 'Ama Store Kasoa' && as.payPartner === 'paystack' && as.wallet.number === '+233244770011' && as.inventoryOnly, 'Master Control edits details, wallet, list-only and the payment option');
  const inv = require('../src/services/kostomaInventory');
  await inv.adminSaveItem(shop.id, { name: 'Sugar 1kg', price: 15, category: 'food' }); await inv.adminSaveItem(shop.id, { name: 'Milo 400g', price: 45, category: 'food' });
  let it = (await inv.adminShopInventory(shop.id)).items; ok(it.length === 2, 'Master Control adds items to a shop');
  await inv.adminRemoveItem(shop.id, it[0].id); ok((await inv.adminShopInventory(shop.id)).items.length === 1, 'and removes them');
  const ownerView = await inv.importForShop(ama, shop.id, { filename: 'x.csv', data: Buffer.from('item,price,category\nRice 5kg,60,food\nBar soap,8,soap_hygiene\n').toString('base64'), mode: 'replace' });
  ok(ownerView.total === 2 && !(await inv.inventoryOf(ama, shop.id)).some((x) => x.name === 'Milo 400g'), 'the owner can set the shop up again: a file replaces the whole list');
  ok((await inv.clearForShop(ama, shop.id)).removed === 2 && (await inv.inventoryOf(ama, shop.id)).length === 0, 'or clear the list and start over');
  console.log(`\n${a} checks`);
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); process.exit(1); });
