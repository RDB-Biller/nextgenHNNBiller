'use strict';
// Smoke test: "Try it with your number" quick access on Kostoma, demo offers, limits, and finishing the account.
//   node scripts/smoke-quick.js
process.env.CREDENTIAL_ENCRYPTION_KEY = process.env.CREDENTIAL_ENCRYPTION_KEY || 'smoke-test-only-key-do-not-use-in-production';
const store = require('../src/store');
const messaging = require('../src/services/messaging');
const operatingMode = require('../src/services/operatingMode');
const messagingAccount = require('../src/services/messagingAccount');
const accounts = require('../src/services/patientAccounts');
const savings = require('../src/services/savingsPlans');
const k = require('../src/services/kostoma');
let n = 0; const ok = (c, l) => { n++; if (!c) { console.error(`FAIL #${n}: ${l}`); process.exitCode = 1; } else console.log(`ok  : ${l}`); };
const rej = (p) => p.then(() => null, (e) => e);
const sms = []; messaging._setRequestImplForTests(async (url, opts) => { const f = new URLSearchParams(opts.body); sms.push({ to: f.get('to'), message: f.get('message') }); return { status: 201, body: JSON.stringify({ SMSMessageData: { Recipients: [{ number: f.get('to'), status: 'Success', messageId: 'x' }] } }) }; });
const last = (to) => [...sms].reverse().find((s) => s.to === to);
const prove = async (phone) => { await savings.startVerification(phone); const code = /(\d{6})/.exec(last(messaging.toDialable(phone)).message)[1]; return savings.verifyAndReceipt(phone, code); };
(async () => {
  await operatingMode.set({ settlement: { sandbox: true }, messaging: { sandbox: false } });
  await messagingAccount.set({ provider: 'africastalking', credentials: { apiKey: 'k', username: 'sandbox' }, active: true });
  await k.setConfig({ enabled: true, requireVerifiedPhone: true, shopApproval: 'auto' });
  let e = await rej(accounts.quickAccess({ phone: '0245550001', verifiedAt: new Date().toISOString(), receipt: 'nope' })); ok(e && e.status === 401, 'quick access needs a real SMS code');
  const r = await prove('0245550001');
  const u = await accounts.quickAccess({ phone: '0245550001', ...r, source: 'kostoma' });
  ok(u.quick && u.quickNew && u.phoneVerified && u.tokens[0].token && !u.passwordHash, 'a proved number opens a light account with no password');
  const a = await accounts.authenticate(`Bearer ${u.tokens[0].token}`); ok(a.quick && a.phone === '+233245550001', 'its token signs the person in');
  const again = await accounts.quickAccess({ phone: '0245550001', ...(await prove('0245550001')) }); ok(again._id === u._id && !again.quickNew, 'coming back with the same number opens the same account');
  e = await rej(accounts.login({ identifier: '0245550001', password: '' })); ok(e && e.status === 401, 'a light account cannot be signed into with a password');
  // demo offer
  const d = await k.demoFor(a); ok(d.demo && d.status === 'offered' && d.shop === 'HNN demo shop', 'a demo offer is ready to try');
  ok((await k.demoFor(a)).id === d.id, 'only one open demo at a time');
  ok((await k.myVouchers(a)).some((v) => v.id === d.id), 'the demo shows in My vouchers');
  const fin = await k.accept(a, d.id, { agree: true }).then(() => k.getMine(a, d.id)); ok(fin.status === 'funded', 'accepting the demo on credit is approved and funded at once, with no lender contacted');
  const d2 = await k.demoFor(a); ok(d2.id === d.id, 'a funded demo is still the open one');
  // limits on real offers
  await accounts.register({ first_name: 'Ama', last_name: 'Shop', phone: '0245550009', password: 'secret1' });
  const ama = { ...(await accounts.byPhone('0245550009')), phoneVerified: true };
  const shop = await k.createShop(ama, { name: 'Ama Store', country: 'GH', wallet: { provider: 'MoMo', number: '0245550009', name: 'Ama' } });
  await k.setConfig({ guest: { maxAccepted: 1 } }); const lim = (await k.getConfig()).guest.maxAccepted; let big = null; e = null;
  for (let i = 0; i <= lim && !e; i++) { big = await k.createOffer(ama, { shopId: shop.id, customerPhone: '0245550001', items: [{ name: 'Sugar 1kg', category: 'food', qty: 1, price: 15 }] }); e = await rej(k.accept(a, big.id, { agree: true })); }
  ok(e && e.status === 403 && /Finish your account/.test(e.message), `a light account keeps the first-time limit on real offers (${lim} accepted)`);
  e = await rej(k.createShop(a, { name: 'My kiosk', country: 'GH', wallet: { provider: 'MoMo', number: '0245550001', name: 'Me' } })); ok(e && e.status === 403 && /Finish your account/.test(e.message), 'and cannot open a shop');
  const pd = await k.demoFor({ ...a, phone: '+233245550002' }); await k.payDirect({ phone: '+233245550002' }, pd.id, { method: 'cash' }); ok((await k.voucherById(pd.id)).status === 'paid', 'paying a demo by cash is confirmed at once');
  // finish the account
  e = await rej(accounts.completeQuick(a, { first_name: 'Kofi', last_name: '', password: 'secret1' })); ok(e && e.status === 422, 'finishing needs both names');
  const full = await accounts.completeQuick(a, { first_name: 'Kofi', last_name: 'Mensah', password: 'secret12' });
  ok(!full.quick && full.first_name === 'Kofi' && full.tokens[0].token, 'finishing adds the name and password and keeps the same account');
  ok((await accounts.login({ identifier: '0245550001', password: 'secret12' }))._id === u._id, 'then the password signs in');
  e = await rej(accounts.quickAccess({ phone: '0245550001', ...(await prove('0245550001')) })); ok(e && e.status === 409, 'a full account must sign in with its password');
  const a2 = await accounts.byPhone('0245550001'); ok(await k.accept(a2, big.id, { agree: true }).then(() => true, (x) => !/full account/.test(x.message)), 'a finished account is no longer held to the light-account limit');
  console.log(`\n${n} checks`); process.exit(process.exitCode || 0);
})().catch((x) => { console.error(x); process.exit(1); });
