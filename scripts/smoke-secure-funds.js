'use strict';
// Smoke test for Security by Design: hospital withdrawals (bank ATM, ATM switch, hospital cashier), deposits, locked channels.
//   node scripts/smoke-secure-funds.js
process.env.CREDENTIAL_ENCRYPTION_KEY = process.env.CREDENTIAL_ENCRYPTION_KEY || 'smoke-test-only-key-do-not-use-in-production';
const store = require('../src/store');
const messaging = require('../src/services/messaging');
const operatingMode = require('../src/services/operatingMode');
const messagingAccount = require('../src/services/messagingAccount');
const savings = require('../src/services/savingsPlans');
const sf = require('../src/services/secureFunds');
let a = 0;
const ok = (cond, label) => { a++; if (!cond) { console.error(`FAIL #${a}: ${label}`); process.exitCode = 1; } else console.log(`ok  : ${label}`); };
const rej = (p) => p.then(() => null, (e) => e);
const sms = []; messaging._setRequestImplForTests(async (url, opts) => { const f = new URLSearchParams(opts.body); sms.push({ to: f.get('to'), message: f.get('message') }); return { status: 201, body: JSON.stringify({ SMSMessageData: { Recipients: [{ number: f.get('to'), status: 'Success', messageId: 'x' }] } }) }; });
const last = (to) => [...sms].reverse().find((s) => s.to === to);
const otp = async (phone) => { await savings.startVerification(phone); return /(\d{6})/.exec(last(phone).message)[1]; };
(async () => {
  await store.init?.();
  await operatingMode.set({ settlement: { sandbox: true }, messaging: { sandbox: false } });
  await messagingAccount.set({ provider: 'africastalking', credentials: { apiKey: 'k', username: 'sandbox' }, active: true });
  await store.tenants.save({ id: 'hA', name: 'Hope Maternity', apiKey: 'k1' }); await store.tenants.save({ id: 'hB', name: 'Other Clinic', apiKey: 'k2' });
  const product = await savings.ensureDefaultProduct();
  const PH = '+233241770001';
  const rec = await savings.enrol({ tenant: { id: 'hA', name: 'Hope Maternity' }, product: product || (await savings.defaultProduct()), input: { patient: { name: 'Abena Owusu', phone: PH }, goal: 'delivery', horizon: '6' } });
  await savings.contribute(rec, { amount: 1500, via: 'momo', reference: 'r1' });
  const T = rec.token;
  let e = await rej(sf.requestWithdrawal(T, { amount: 100, code: '1' })); ok(e && e.status === 404, 'withdrawals are closed until the operator opens them');
  await sf.setConfig({ enabled: true });
  e = await rej(sf.requestWithdrawal(T, { amount: 100, code: '1' })); ok(e && e.status === 409 && /PIN/.test(e.message), 'a PIN must be set first');
  e = await rej(sf.setPin(T, { code: await otp(PH), pin: '1234' })); ok(e && e.status === 422, 'a simple PIN is refused');
  ok((await sf.setPin(T, { code: await otp(PH), pin: '4071' })).ok, 'the saver sets a PIN with a texted code');
  e = await rej(sf.requestWithdrawal(T, { amount: 100, code: '000000' })); ok(e && e.status === 401, 'a withdrawal needs a fresh texted code');
  e = await rej(sf.requestWithdrawal(T, { amount: 2500, code: await otp(PH) })); ok(e && e.status === 422, 'the per-withdrawal limit applies');
  const w = await sf.requestWithdrawal(T, { amount: 400, code: await otp(PH) }); const code = /code is (\d{8})/.exec(last(PH).message)[1];
  ok(w.status === 'issued' && w.facility === 'Hope Maternity' && w.channels.includes('Hospital cashier') && !JSON.stringify(w).includes(code), 'a one-time code is issued for her hospital and sent only by text');
  let v = await sf.savingsView(T); ok(v.balance.available === 1100 && v.balance.reserved === 400, 'the amount is held while the code is open');
  e = await rej(sf.redeem({ channel: 'hospital_cashier', tenantId: 'hB', code, pin: '4071' })); ok(e && e.status === 403, 'the code works only at her hospital');
  e = await rej(sf.redeem({ channel: 'bank_atm', terminalId: 'ATM1', code, pin: '4071' })); ok(e && e.status === 403, 'a switched-off channel is refused');
  e = await rej(sf.redeem({ channel: 'hospital_cashier', tenantId: 'hA', code, pin: '9999' })); ok(e && e.status === 401, 'a wrong PIN is refused');
  const r = await sf.redeem({ channel: 'hospital_cashier', tenantId: 'hA', code, pin: '4071' }); ok(r.ok && r.amount === 400 && /paid to you in cash/.test(last(PH).message), 'the cashier pays out and the saver is told');
  e = await rej(sf.redeem({ channel: 'hospital_cashier', tenantId: 'hA', code, pin: '4071' })); ok(e && e.status === 409, 'a code cannot be used twice');
  v = await sf.savingsView(T); ok(v.balance.withdrawn === 400 && v.balance.available === 1100, 'the balance shows what was withdrawn');
  // bank ATM with a registered terminal; three wrong PINs block
  await sf.setConfig({ channels: { bank_atm: { enabled: true } }, terminals: [{ id: 'ATM1', channel: 'bank_atm', tenantId: 'hA', label: 'Main lobby' }] });
  const w2 = await sf.requestWithdrawal(T, { amount: 200, code: await otp(PH) }); const c2 = /code is (\d{8})/.exec(last(PH).message)[1];
  e = await rej(sf.redeem({ channel: 'bank_atm', terminalId: 'ATM9', code: c2, pin: '4071' })); ok(e && e.status === 403, 'an unregistered ATM is refused');
  ok((await sf.redeem({ channel: 'bank_atm', terminalId: 'ATM1', code: c2, pin: '4071' })).paidVia === 'Partner bank ATM', 'a partner bank ATM in the hospital pays out');
  const w3 = await sf.requestWithdrawal(T, { amount: 50, code: await otp(PH) }); const c3 = /code is (\d{8})/.exec(last(PH).message)[1];
  for (let i = 0; i < 3; i++) await rej(sf.redeem({ channel: 'bank_atm', terminalId: 'ATM1', code: c3, pin: '0000' }));
  e = await rej(sf.redeem({ channel: 'bank_atm', terminalId: 'ATM1', code: c3, pin: '4071' })); ok(e && e.status === 409 && /blocked/.test(last(PH).message), 'three wrong PINs block the code and the saver is warned');
  ok(!!w2 && !!w3, 'several withdrawals can be issued over time');
  // deposits
  e = await rej(sf.deposit({ channel: 'hospital_cashier', tenantId: 'hA', planNo: rec.planNo, amount: 100 })); ok(e && e.status === 404, 'deposits are off until switched on');
  await sf.setConfig({ deposits: { enabled: true } });
  e = await rej(sf.deposit({ channel: 'hospital_cashier', tenantId: 'hB', planNo: rec.planNo, amount: 100 })); ok(e && e.status === 403, 'a deposit is taken only at the plan\'s hospital');
  const d = await sf.deposit({ channel: 'hospital_cashier', tenantId: 'hA', planNo: rec.planNo, amount: 100, reference: 'cash-1' }); ok(d.saved === 1600, 'a cash deposit at the hospital is credited to the plan');
  // locked channels
  ok((await sf.checkTransfer({ planNo: rec.planNo, from: { kind: 'wallet' }, to: { kind: 'bank', id: rec.planNo } })).allowed, 'wallet to the saver\'s own health account is allowed');
  ok(!(await sf.checkTransfer({ planNo: rec.planNo, from: { kind: 'wallet' }, to: { kind: 'bank', id: 'ACC-OTHER' } })).allowed, 'wallet to someone else\'s bank account is refused');
  ok(!(await sf.checkTransfer({ phone: PH, from: { kind: 'bank' }, to: { kind: 'wallet', id: '+233200000000' } })).allowed, 'bank to another wallet is refused');
  ok((await sf.checkTransfer({ phone: PH, from: { kind: 'bank' }, to: { kind: 'hospital', id: 'hB' } })).allowed, 'payment to a network hospital is allowed');
  ok(!(await sf.checkTransfer({ phone: PH, from: { kind: 'wallet' }, to: { kind: 'merchant', id: 'betting' } })).allowed, 'any other merchant is refused');
  ok((await sf.checkTransfer({ phone: '+233200000001', from: { kind: 'wallet' }, to: { kind: 'merchant' } })).tagged === false, 'money not tagged for health is not affected');
  await sf.setConfig({ offlineMode: true }); ok((await sf.publicStatus()).maxPerWithdrawal === 3000 && (await sf.publicStatus()).offlineMode, 'offline mode raises the cash limit and tells the apps');
  console.log(`\n${a} checks`); process.exit(process.exitCode || 0);
})().catch((x) => { console.error(x); process.exit(1); });
