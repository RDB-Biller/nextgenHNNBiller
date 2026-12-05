'use strict';
// Smoke test: offers opened from the SMS link (guest accept with limits), Super Admin self-offers, customer baskets.
//   node scripts/smoke-baskets.js
process.env.CREDENTIAL_ENCRYPTION_KEY = process.env.CREDENTIAL_ENCRYPTION_KEY || 'smoke-test-only-key-do-not-use-in-production';
const store = require('../src/store');
const messaging = require('../src/services/messaging');
const operatingMode = require('../src/services/operatingMode');
const messagingAccount = require('../src/services/messagingAccount');
const accounts = require('../src/services/patientAccounts');
const k = require('../src/services/kostoma');
const bk = require('../src/services/kostomaBaskets');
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
  const efua = await mk('+233241880001', 'Efua'); const kofi = await mk('+233241880002', 'Kofi');
  const shop = await k.createShop(efua, { name: 'Efua Shop', country: 'GH', wallet: { provider: 'MoMo', number: '0244880001', name: 'Efua' }, items: [{ name: 'Rice 5kg', price: 60, category: 'food' }, { name: 'Bar soap', price: 8, category: 'soap_hygiene' }] });
  ok(/^[A-Z2-9]{6}$/.test(shop.code), 'every shop has a short code customers can type');
  // guest offer from the SMS link
  const NEW = '+233241880099';
  await k.createOffer(efua, { shopId: shop.id, customerPhone: NEW, items: [{ name: 'Rice 5kg', category: 'food', qty: 1, price: 60 }] });
  const link = /#\/o\/([A-Za-z0-9_-]+)/.exec(last(NEW).message); ok(!!link && !/Create your free account/.test(last(NEW).message), 'the offer text carries a private link to see it');
  let g = await k.guestView(link[1]); ok(g.status === 'offered' && !g.hasAccount && g.guest.allowed && g.totalRepay === 66, 'a first-time customer sees the offer and the loan terms without an account');
  let e = await rej(k.guestAccept(link[1], { code: '000000', agree: true })); ok(e && e.status >= 400, 'accepting needs the texted code');
  await k.guestCode(link[1]); const code = /(\d{6})/.exec(last(NEW).message)[1];
  g = await k.guestAccept(link[1], { code, agree: true }); ok(g.status === 'submitted', 'a first-time customer accepts with a texted code');
  await k.setConfig({ guest: { maxAmount: { GH: 50 } } });
  await k.createOffer(efua, { shopId: shop.id, customerPhone: NEW, items: [{ name: 'Rice 5kg', category: 'food', qty: 1, price: 60 }] });
  const big = /#\/o\/([A-Za-z0-9_-]+)/.exec(last(NEW).message)[1]; g = await k.guestView(big); ok(!g.guest.allowed && /account/.test(g.guest.reason), 'above the guest limit they are asked to create a free account');
  e = await rej(k.guestAccept(big, { code: '1', agree: true })); ok(e && e.status === 403, 'and cannot accept without one');
  // super admin
  e = await rej(k.createOffer(efua, { shopId: shop.id, customerPhone: efua.phone, items: [{ name: 'Rice 5kg', category: 'food', qty: 1, price: 60 }] })); ok(e && e.status === 422, 'an ordinary shop cannot make itself an offer');
  await k.setSuperAdmin(efua.phone, true);
  const self = await k.createOffer(efua, { shopId: shop.id, customerPhone: efua.phone, items: [{ name: 'Rice 5kg', category: 'food', qty: 1, price: 60 }] }); ok(self.status === 'offered', 'a Super Admin can be merchant and customer on one number');
  ok((await k.accept(efua, self.id, { agree: true })).status === 'submitted', 'and can accept their own test offer');
  ok((await k.getConfig()).superAdmins.includes('+233593845652'), 'the HNN admin number is a Super Admin by default');
  // baskets
  const look = await bk.lookup(shop.code.toLowerCase()); ok(look.items.length === 2 && look.items[0].price === 60, 'a customer finds the shop by its code and sees the prices');
  e = await rej(bk.create(kofi, { shop: shop.code, items: [] })); ok(e && e.status === 422, 'a basket needs items');
  const b1 = await bk.create(kofi, { shop: shop.code, items: [{ inventoryId: look.items[0].id, qty: 2, price: 1 }, { inventoryId: look.items[1].id, qty: 3 }] });
  ok(b1.total === 144 && b1.lines[0].price === 60 && /sent you a basket/.test(last(efua.phone).message), 'the customer sends a basket at the shop\'s prices and the owner is told');
  e = await rej(bk.approve(kofi, shop.id, b1.id)); ok(e && e.status === 404, 'only the shop owner can approve it');
  const r = await bk.approve(efua, shop.id, b1.id, { lines: [{ inventoryId: look.items[0].id, qty: 1 }, { inventoryId: look.items[1].id, qty: 3 }] });
  ok(r.basket.status === 'offered' && r.basket.changed && r.offer.amount === 84, 'the owner can change quantities; it becomes an offer at the new total');
  ok((await k.myVouchers(kofi)).some((v) => v.id === r.offer.id && v.status === 'offered'), 'the customer receives it as an offer to accept, decline or ask a sponsor');
  const b2 = await bk.create(kofi, { shop: shop.code, items: [{ inventoryId: look.items[1].id, qty: 1 }] }); await bk.decline(efua, shop.id, b2.id, { reason: 'Out of stock' });
  ok((await bk.mine(kofi)).find((x) => x.id === b2.id).status === 'declined' && /Out of stock/.test(last(kofi.phone).message), 'a shop can decline a basket with a reason');
  // pay directly: mobile money or cash, the shop confirms
  const pv = await k.createOffer(efua, { shopId: shop.id, customerPhone: kofi.phone, items: [{ name: 'Bar soap', category: 'soap_hygiene', qty: 1, price: 8 }] });
  let cv = (await k.myVouchers(kofi)).find((x) => x.id === pv.id); ok(cv.payDirect && cv.payDirect.wallet.number === '+233244880001' && cv.payDirect.amount === 8, 'an offer shows the shop wallet and amount to pay directly, without interest');
  cv = await k.payDirect(kofi, pv.id, { method: 'momo' }); ok(cv.status === 'payment_claimed' && /mobile money/.test(last(efua.phone).message), 'the customer says they paid by mobile money and the shop is told');
  const sv0 = (await k.myShops(efua))[0].stats.sales; const mp = await k.shopMarkPaid(efua, pv.id, {}); ok(mp.status === 'paid' && (await k.myShops(efua))[0].stats.sales === sv0 + 1 && /confirmed your mobile money/.test(last(kofi.phone).message), 'the shop confirms it, the sale counts and the customer is told');
  const cash = await k.createOffer(efua, { shopId: shop.id, customerPhone: kofi.phone, items: [{ name: 'Bar soap', category: 'soap_hygiene', qty: 1, price: 8 }] });
  ok((await k.shopMarkPaid(efua, cash.id, { method: 'cash' })).status === 'paid', 'a shop can mark an open offer paid in cash at the counter');
  // edit items and shop details
  const inv = require('../src/services/kostomaInventory'); const list0 = await inv.inventoryOf(efua, shop.id); const rice = list0.find((x) => x.name === 'Rice 5kg');
  await inv.saveItem(efua, shop.id, { name: 'Rice 4.5kg', price: 58, category: 'food', replaces: rice.id }); const list1 = await inv.inventoryOf(efua, shop.id);
  ok(list1.some((x) => x.name === 'Rice 4.5kg' && x.price === 58) && !list1.some((x) => x.id === rice.id), 'a shop can edit an item (rename and reprice)');
  await k.setConfig({ shopApproval: 'manual' });
  const up = await k.updateShop(efua, shop.id, { name: 'Efua Provisions', area: 'Kasoa' }); ok(up.name === 'Efua Provisions' && up.status === 'active', 'a shop can update its name and area');
  const up2 = await k.updateShop(efua, shop.id, { wallet: { number: '0244880099', name: 'Efua M' } }); ok(up2.status === 'pending' && /approval/.test(up2.note) && /wallet/.test(last(efua.phone).message), 'a new wallet sends the shop back for approval and the owner is warned');
  let ee = await rej(k.updateShop(kofi, shop.id, { name: 'Hijack' })); ok(ee && ee.status === 404, 'only the owner can update the shop');
  console.log(`\n${a} checks`); process.exit(process.exitCode || 0);
})().catch((x) => { console.error(x); process.exit(1); });
