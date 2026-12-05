'use strict';

const store = require('../store');
const k = require('./kostoma');
const inv = require('./kostomaInventory');
const groups = require('./kostomaGroups');
const ct = require('./creditTerms');

/**
 * Master Control's retail overview: how the last mile is doing (shops, credit given, repayment, advances, groups),
 * and a demo seed so an evaluator sees a living network instead of empty tables.
 */
const { allOf, round2 } = k._internal;
async function overview() {
  const shops = await allOf('kostoma:shop:'); const vs = await allOf('kostoma:vch:'); const advs = await ct.adminAdvances(); const t = await ct.getTerms();
  const by = (arr, f) => arr.reduce((m, x) => { const key = f(x); m[key] = (m[key] || 0) + 1; return m; }, {});
  const released = vs.filter((v) => ['released', 'closed', 'defaulted'].includes(v.status)); const closed = vs.filter((v) => v.status === 'closed');
  const sum = (arr, f) => round2(arr.reduce((a, x) => a + (Number(f(x)) || 0), 0));
  return {
    shops: { total: shops.length, ...by(shops, (s) => s.status), pharmacies: shops.filter((s) => s.kind === 'pharmacy').length, inGroups: shops.filter((s) => (s.groups || []).length).length, withOwnRate: shops.filter((s) => s.rate).length, items: sum(shops, (s) => (s.inventory || []).length) },
    credit: { offers: vs.length, financedSales: released.length, financedValue: sum(released, (v) => v.amount), interestEarned: sum(closed, (v) => v.interest), repaid: closed.length, onTimePct: closed.length ? Math.round(100 * closed.filter((v) => v.onTime).length / closed.length) : null, defaulted: vs.filter((v) => v.status === 'defaulted').length },
    advances: { total: advs.length, open: advs.filter((a) => ['requested', 'approved', 'funded', 'overdue'].includes(a.status)).length, fundedValue: sum(advs.filter((a) => ['funded', 'repaid', 'overdue'].includes(a.status)), (a) => a.amount), feesEarned: sum(advs.filter((a) => a.status === 'repaid'), (a) => a.fee) },
    groups: (await groups.list()).length,
    terms: { customer: `${t.consumer.kostoma.minPct}% to ${t.consumer.kostoma.maxPct}% for ${t.consumer.kostoma.tenorDays} days (standard ${t.consumer.kostoma.standardPct}%)`, advances: t.b2b.enabled ? `${t.b2b.feePct}% for ${t.b2b.tenorDays} days, from ${t.b2b.financier.name}` : 'switched off' },
  };
}
/** Only for demo and evaluator logins, which work on a private scratch copy: a small network of shops with items, a group and a price list. */
async function seedDemo() {
  const g = await groups.save({ name: 'Supplier group (demo)', code: 'DEMO-GRP', openJoin: true, benefits: { kind: 'discount', note: 'Member discount on supplier lines', discountPct: 5 } });
  const shops = [['Mama Akos Provisions', 'Madina', '0240001001'], ['Kasoa Corner Store', 'Kasoa', '0240001002'], ['Tema Family Pharmacy', 'Tema', '0240001003', 'pharmacy', 'PC/0123'], ['Nima Mini Mart', 'Nima', '0240001004']];
  const rows = ['shop_name,area,country,shop_type,licence,owner_phone,wallet_number,wallet_name,group_codes,item,price,category'];
  for (const [n, a, ph, kind, lic] of shops) {
    const items = kind === 'pharmacy' ? [['Paracetamol 500mg (strip)', 5, 'health_pharmacy'], ['Oral rehydration salts', 4, 'health_pharmacy'], ['Baby diapers (pack)', 45, 'baby_care']] : [['Rice 5kg', 62.5, 'food'], ['Cooking oil 1L', 33, 'cooking'], ['Bar soap', 8, 'soap_hygiene'], ['Exercise book', 6, 'school']];
    items.forEach(([i, p, c], x) => rows.push(x ? `,,,,,,,,,${i},${p},${c}` : `${n},${a},GH,${kind || 'store'},${lic || ''},${ph},${ph},${n},DEMO-GRP,${i},${p},${c}`));
  }
  const r = await inv.bulkShops({ filename: 'demo.csv', text: rows.join('\n') });
  for (const s of await allOf('kostoma:shop:')) if (s.status !== 'active') { s.status = 'active'; await store.settings.set('kostoma:shop:' + s.id, s); }
  return { shopsCreated: r.created, group: g.name };
}
module.exports = { overview, seedDemo };
