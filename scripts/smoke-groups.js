'use strict';
// Smoke test for Kostoma shop groups: operator-programmed groups and subgroups, join by checkbox or code, bulk codes, price lists by group.
//   node scripts/smoke-groups.js
process.env.CREDENTIAL_ENCRYPTION_KEY = process.env.CREDENTIAL_ENCRYPTION_KEY || 'smoke-test-only-key-do-not-use-in-production';
const store = require('../src/store');
const messaging = require('../src/services/messaging');
const operatingMode = require('../src/services/operatingMode');
const messagingAccount = require('../src/services/messagingAccount');
const accounts = require('../src/services/patientAccounts');
const k = require('../src/services/kostoma');
const inv = require('../src/services/kostomaInventory');
const grp = require('../src/services/kostomaGroups');
let a = 0;
const ok = (cond, label) => { a++; if (!cond) { console.error(`FAIL #${a}: ${label}`); process.exitCode = 1; } else console.log(`ok  : ${label}`); };
const rej = (p) => p.then(() => null, (e) => e);
messaging._setRequestImplForTests(async (url, opts) => { const f = new URLSearchParams(opts.body); return { status: 201, body: JSON.stringify({ SMSMessageData: { Recipients: [{ number: f.get('to'), status: 'Success', messageId: 'x' }] } }) }; });
(async () => {
  await store.init?.();
  await operatingMode.set({ settlement: { sandbox: true }, messaging: { sandbox: false } });
  await messagingAccount.set({ provider: 'africastalking', credentials: { apiKey: 'k', username: 'sandbox' }, active: true });
  await k.setConfig({ enabled: true, requireVerifiedPhone: false, shopApproval: 'auto' });
  const mk = async (phone, name) => { await accounts.register({ first_name: name, last_name: 'Test', phone, password: 'secret1' }); const x = await accounts.byPhone(phone); return { ...x, phone, phoneVerified: true }; };
  const efua = await mk('+233241550001', 'Efua'); const yaw = await mk('+233241550002', 'Yaw');
  const W = { provider: 'MoMo', number: '0244550001', name: 'Efua M' };

  let e = await rej(grp.save({ name: 'A' })); ok(e && e.status === 422, 'a group needs a real name');
  const g1 = await grp.save({ name: 'Group One', code: 'g1-main', openJoin: true, description: 'Members share offers', benefits: { kind: 'discount', note: 'Member discount', discountPct: 5 } });
  ok(g1.code === 'G1-MAIN' && g1.benefits.discountPct === 5 && g1.openJoin, 'the operator creates a group with a code and a discount benefit');
  const s1 = await grp.save({ name: 'Sub A', parentId: g1.id, code: 'SUBA', openJoin: true, benefits: { kind: 'promotion', note: 'Seasonal voucher promotion' } });
  const s2 = await grp.save({ name: 'Sub Hidden', parentId: g1.id, code: 'SECRET1', openJoin: false });
  e = await rej(grp.save({ name: 'Dup', code: 'suba' })); ok(e && e.status === 409, 'a code is used by one group only');
  e = await rej(grp.save({ name: 'Deep', parentId: s1.id })); ok(e && e.status === 422, 'a subgroup cannot have subgroups');
  e = await rej(grp.save({ name: 'Bad', benefits: { kind: 'discount', discountPct: 150 } })); ok(e && e.status === 422, 'a discount is a percentage up to 100');
  const open = await grp.openForShops(); ok(open.some((g) => g.id === g1.id) && open.some((g) => g.id === s1.id) && !open.some((g) => g.id === s2.id) && !JSON.stringify(open).includes('SUBA') && !JSON.stringify(open).includes('SECRET1'), 'shops see only open groups and never the codes');

  e = await rej(k.createShop(efua, { name: 'Efua Shop', country: 'GH', wallet: W, groups: { codes: ['NOPE'] } })); ok(e && e.status === 422, 'an unknown code is refused with a plain message');
  e = await rej(k.createShop(efua, { name: 'Efua Shop', country: 'GH', wallet: W, groups: { ids: [s2.id] } })); ok(e && e.status === 422, 'a closed group cannot be joined by ticking a box');
  const shop = await k.createShop(efua, { name: 'Efua Shop', country: 'GH', wallet: W, groups: { ids: [s1.id], codes: ['secret1'] } });
  ok(shop.groups.length === 3 && shop.groups.some((g) => g.id === g1.id), 'a shop joins by box and by code, and a subgroup brings its parent');
  ok((await k.myShops(efua))[0].groups.length === 3, 'the shop sees its groups');
  let left = await grp.leave(efua, shop.id, s2.id); ok(left.groups.length === 2, 'a shop can leave a subgroup');
  left = await grp.leave(efua, shop.id, g1.id); ok(left.groups.length === 0, 'leaving a parent also leaves its subgroups');
  const j = await grp.join(efua, shop.id, { codes: ['SUBA'] }); ok(j.groups.length === 2, 'a shop can join later with a code');
  e = await rej(grp.join(yaw, shop.id, { codes: ['SUBA'] })); ok(e && e.status === 404, 'only the owner can change a shop\'s groups');
  ok((await grp.members(g1.id)).length === 1 && (await grp.list()).find((g) => g.id === g1.id).members === 1, 'the operator sees the members of a group');

  // bulk upload with group codes, then a price list by group
  const csv = 'shop_name,owner_phone,wallet_number,wallet_name,group_codes,item,price,category\nBulk Mart,0241550010,0244550010,Bulk M,"SUBA; WRONG",Rice 5kg,60,food\nBulk Two,0241550011,0244550011,Bulk T,G1-MAIN,Rice 5kg,61,food\n';
  const r = await inv.bulkShops({ filename: 'a.csv', text: csv }); ok(r.created === 2 && /WRONG/.test(JSON.stringify(r.shops)), 'bulk group codes join shops, and a wrong code is reported per shop');
  const pl = await inv.setPriceList({ name: 'Member list', country: 'GH', filename: 'p.csv', text: 'item,price,category\nOil 1L,30,cooking\n' });
  const ap = await inv.applyPriceList(pl.list.id, { scope: { groupId: g1.id } }); ok(ap.shops === 3, 'a price list can be applied to every shop in a group');
  await grp.adminSet([shop.id], { remove: [s1.id] }); ok((await grp.members(s1.id)).length === 1, 'the operator can move shops in and out of groups');
  const del = await grp.remove(g1.id); ok(del.removed === 3 && (await grp.openForShops()).length === 0 && (await k.myShops(efua))[0].groups.length === 0, 'deleting a group removes its subgroups and every membership');
  console.log(`\n${a} checks`); process.exit(process.exitCode || 0);
})().catch((x) => { console.error(x); process.exit(1); });
