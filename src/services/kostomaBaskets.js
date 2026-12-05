'use strict';

const store = require('../store');
const k = require('./kostoma');

/**
 * Customer baskets: the customer finds a shop by its code (or phone), picks items and how many from the shop's own list
 * (prices are shown but cannot be changed) and sends the basket to the shop. The shop owner can change the quantities,
 * then approves it, which makes it a normal Kostoma offer back to the customer, or declines it. Shop attendants no longer
 * have to key in every customer's basket.
 */
const { err, now, round2, rid, allOf, shopOwned, tell, mask, dial, first } = k._internal;
const BSK = 'kostoma:bsk:'; const SHOP = 'kostoma:shop:';
const save = (b) => store.settings.set(BSK + b.id, b);
const view = (b) => ({ id: b.id, no: b.no, shopId: b.shopId, shopName: b.shopName, customer: { name: b.customer.name, phone: mask(b.customer.phone) }, lines: b.lines, total: b.total, currency: b.currency, note: b.note, status: b.status, voucherId: b.voucherId || null, changed: !!b.changed, reason: b.reason || null, createdAt: b.createdAt });

async function findShop(raw) {
  const key = String(raw || '').trim(); if (!key) throw err(422, 'Enter the shop code or the shop\'s phone number.');
  const ph = dial(key); const shops = await allOf(SHOP);
  const s = shops.find((x) => x.status === 'active' && (x.id === key || k._internal.shopCode(x) === key.toUpperCase() || x.ownerPhone === ph || x.claimPhone === ph));
  if (!s) throw err(404, 'We could not find an active shop with that code or phone number.'); return s;
}
async function lookup(q) {
  const s = await findShop(q); const cfg = await k.getConfig();
  return { id: s.id, code: k._internal.shopCode(s), name: s.name, area: s.area, currency: (cfg.countries[s.country] || {}).currency || 'GHS', items: (s.inventory || []).map((i) => ({ id: i.id, name: i.name, price: i.price, categoryLabel: k.CATEGORIES[i.category], brand: i.brand || '' })) };
}
function linesFrom(s, picks) {
  const inv = new Map((s.inventory || []).map((x) => [x.id, x])); const lines = [];
  for (const p of (Array.isArray(picks) ? picks : []).slice(0, 15)) {
    const x = inv.get(p.inventoryId); if (!x) throw err(422, 'One of the items is no longer on the shop\'s list. Refresh and try again.');
    const qty = Math.round(Number(p.qty)); if (qty === 0) continue; if (!(qty >= 1 && qty <= 99)) throw err(422, `Choose how many ${x.name}, from 1 to 99.`);
    lines.push({ inventoryId: x.id, name: x.name, price: x.price, qty, category: x.category, brand: x.brand || '' });
  }
  if (!lines.length) throw err(422, 'Pick at least one item.'); return lines;
}
async function create(account, b = {}) {
  const cfg = await k.getConfig(); if (!cfg.enabled) throw err(404, 'Kostoma is not open yet.');
  if (!account.phone) throw err(403, 'Add your phone number first.');
  const s = await findShop(b.shop); if (!(s.inventory || []).length) throw err(409, `${s.name} has not listed its items yet. Ask the shop to make you an offer.`);
  const open = (await allOf(BSK)).filter((x) => x.customer.phone === account.phone && x.status === 'requested'); if (open.length >= 3) throw err(429, 'You have three baskets waiting already.');
  const lines = linesFrom(s, b.items); const cur = (cfg.countries[s.country] || {}).currency || 'GHS';
  const bk = { id: rid('bk'), no: `BK-${Math.floor(100000 + Math.random() * 900000)}`, shopId: s.id, shopName: s.name, customer: { phone: account.phone, name: `${account.first_name || ''} ${account.last_name || ''}`.trim() }, lines, total: round2(lines.reduce((a, l) => a + l.price * l.qty, 0)), currency: cur, note: String(b.note || '').trim().slice(0, 200), status: 'requested', createdAt: now() };
  await save(bk);
  if (s.ownerPhone) await tell(s.ownerPhone, 'Kostoma', `${first(bk.customer.name) || mask(bk.customer.phone)} sent you a basket ${bk.no} for ${cur} ${bk.total.toFixed(2)}. Open My shop to check it and make the offer.`, bk.no);
  return view(bk);
}
async function mine(account) { return (await allOf(BSK)).filter((x) => x.customer.phone === account.phone).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).slice(0, 30).map(view); }
async function forShop(account, shopId) { await shopOwned(account, shopId); return (await allOf(BSK)).filter((x) => x.shopId === shopId).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).slice(0, 50).map(view); }
async function own(account, shopId, id) { const s = await shopOwned(account, shopId); const b = await store.settings.get(BSK + id); if (!b || b.shopId !== s.id) throw err(404, 'basket_not_found'); if (b.status !== 'requested') throw err(409, 'This basket was already answered.'); return { s, b }; }
/** The owner may change quantities (0 removes an item); prices stay the shop's own. The basket becomes an offer to the customer. */
async function approve(account, shopId, id, { lines } = {}) {
  const { s, b } = await own(account, shopId, id);
  const final = lines ? linesFrom(s, lines) : b.lines; const changed = JSON.stringify(final.map((l) => [l.inventoryId, l.qty])) !== JSON.stringify(b.lines.map((l) => [l.inventoryId, l.qty]));
  const offer = await k.createOffer(account, { shopId, customerPhone: b.customer.phone, customerName: b.customer.name, items: final.map((l) => ({ inventoryId: l.inventoryId, qty: l.qty })), basketId: b.id });
  b.status = 'offered'; b.voucherId = offer.id; b.changed = changed; b.offeredLines = final; await save(b); return { basket: view(b), offer };
}
async function decline(account, shopId, id, { reason } = {}) {
  const { b } = await own(account, shopId, id); b.status = 'declined'; b.reason = String(reason || '').slice(0, 200) || null; await save(b);
  await tell(b.customer.phone, 'Kostoma', `${b.shopName} could not offer basket ${b.no}.${b.reason ? ' ' + b.reason : ''}`, b.no); return view(b);
}
async function cancel(account, id) { const b = await store.settings.get(BSK + id); if (!b || b.customer.phone !== account.phone) throw err(404, 'basket_not_found'); if (b.status !== 'requested') throw err(409, 'This basket was already answered.'); b.status = 'cancelled'; await save(b); return view(b); }
module.exports = { lookup, create, mine, forShop, approve, decline, cancel };
