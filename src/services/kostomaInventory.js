'use strict';

const crypto = require('crypto');
const store = require('../store');
const accounts = require('./patientAccounts');
const k = require('./kostoma');
const { parseTable } = require('./tabular');

/**
 * Shop inventory: the items a shop sells and what they cost. A shop adds a few items when it sets up, can upload a
 * CSV or Excel file, and picks from the list when it makes a voucher offer. Master Control can upload many shops at once
 * (each with its own items and prices) and keep common price lists that are applied to many shops.
 * Every item passes the same rules as a voucher item (category, pharmacy-only health items, no alcohol, no prescriptions).
 */
const { itemRule, err, now, round2, dial, validPhone, rid, allOf, shopOwned, BLOCKED } = k._internal;
const SHOP = 'kostoma:shop:'; const PLIST = 'kostoma:plist:'; const MAX_ITEMS = 500;
const saveShop = (s) => store.settings.set(SHOP + s.id, s);

const KEYWORDS = [['soap_hygiene', /soap|hygien|toothpaste|tooth|detergent|omo|sanitary|tissue|wash/], ['cooking', /cook|oil|spice|seasoning|salt|sugar|flour|tomato/], ['baby_care', /baby|diaper|nappy|infant|formula/], ['school', /school|exercise book|pen\b|pencil|stationer/], ['health_pharmacy', /health|pharm|medic|vitamin|paracetamol|plaster|bandage/], ['cosmetics', /cosmet|beauty|lotion|cream|makeup|hair/], ['household', /house|home|bulb|candle|match|broom|bucket/], ['food', /food|drink|rice|beans|bread|milk|water|juice|grocer|snack|noodle|egg|fish/]];
function catKey(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/[\s-]+/g, '_'); if (!s) return '';
  if (k.CATEGORIES[s]) return s;
  for (const [key, label] of Object.entries(k.CATEGORIES)) if (label.toLowerCase().replace(/[\s-]+/g, '_') === s) return key;
  const plain = String(raw).toLowerCase(); for (const [key, re] of KEYWORDS) if (re.test(plain)) return key;
  return '';
}
function num(v) {
  let s = String(v == null ? '' : v).trim().replace(/[^\d.,-]/g, ''); if (!s) return NaN;
  if (/^\d+,\d{1,2}$/.test(s)) s = s.replace(',', '.'); else s = s.replace(/,/g, '');
  return round2(Number(s));
}
const slug = (name, brand) => `i_${crypto.createHash('sha1').update(`${String(name).trim().toLowerCase()}|${String(brand || '').trim().toLowerCase()}`).digest('hex').slice(0, 10)}`;
const pick = (r, ...keys) => { for (const x of keys) if (r[x] !== undefined && String(r[x]).trim() !== '') return String(r[x]).trim(); return ''; };
const itemView = (i) => ({ id: i.id, name: i.name, category: i.category, categoryLabel: k.CATEGORIES[i.category], price: i.price, brand: i.brand || '', source: i.source || 'shop' });

/** One item, checked. Throws a plain sentence naming what to fix. */
function cleanItem(raw, shop, source) {
  const name = String(raw.name || '').trim().slice(0, 60); if (!name) throw err(422, 'Every item needs a name.');
  const price = num(raw.price); if (!(price > 0)) throw err(422, `${name}: enter a price above zero.`);
  const category = catKey(raw.category); if (!category) throw err(422, `${name}: choose a category (${Object.keys(k.CATEGORIES).join(', ')}).`);
  const brand = String(raw.brand || '').trim().slice(0, 40); const it = { name, category, price, brand };
  const m = itemRule(it, shop); if (m) throw err(422, m);
  if (BLOCKED.test(name) || BLOCKED.test(brand)) throw err(422, `${name}: vouchers cannot be used for alcohol, tobacco, betting, airtime or cash.`);
  return { id: slug(name, brand), ...it, source: source || 'shop' };
}
/** Merge rows into a shop's list. mode 'replace' starts from empty. Returns what happened per row. */
function applyItems(shop, rows, { mode = 'merge', source } = {}) {
  const list = mode === 'replace' ? [] : [...(shop.inventory || [])]; const out = { added: 0, updated: 0, skipped: [] };
  for (const r of rows) {
    try {
      const it = cleanItem({ name: pick(r, 'name', 'item', 'product', 'item_name', 'description'), price: pick(r, 'price', 'cost', 'unit_price', 'price_each', 'amount'), category: pick(r, 'category', 'categ', 'item_category', 'group', 'used_for'), brand: pick(r, 'brand', 'make') }, shop, source);
      const at = list.findIndex((x) => x.id === it.id); if (at >= 0) { list[at] = it; out.updated++; } else { if (list.length >= MAX_ITEMS) throw err(422, `A shop can have at most ${MAX_ITEMS} items.`); list.push(it); out.added++; }
    } catch (e) { out.skipped.push({ row: r._row || null, item: pick(r, 'name', 'item', 'product') || '', reason: e.message }); }
  }
  shop.inventory = list; return out;
}
const dialFor = (cc, raw) => { const t = String(raw || '').replace(/[\s().-]/g, ''); return cc === 'NG' && /^0\d{10}$/.test(t) ? `+234${t.slice(1)}` : dial(t); };
const tableRows = (file) => parseTable(file).rows;

// ---- a shop owner
async function inventoryOf(account, shopId) { const s = await shopOwned(account, shopId); return (s.inventory || []).map(itemView); }
async function saveItem(account, shopId, b = {}) { const s = await shopOwned(account, shopId); const it = cleanItem(b, s, 'shop'); const l = s.inventory || (s.inventory = []); if (b.replaces && b.replaces !== it.id) { const old = l.findIndex((x) => x.id === b.replaces); if (old >= 0) l.splice(old, 1); } const at = l.findIndex((x) => x.id === it.id); if (at >= 0) l[at] = it; else { if (l.length >= MAX_ITEMS) throw err(422, `A shop can have at most ${MAX_ITEMS} items.`); l.push(it); } await saveShop(s); return itemView(it); }
async function removeItem(account, shopId, itemId) { const s = await shopOwned(account, shopId); s.inventory = (s.inventory || []).filter((x) => x.id !== itemId); await saveShop(s); return { ok: true }; }
async function importForShop(account, shopId, b = {}) {
  const s0 = await shopOwned(account, shopId); const s = b.dryRun ? structuredClone(s0) : s0; const rows = tableRows(b); const r = applyItems(s, rows, { mode: b.mode === 'replace' ? 'replace' : 'merge', source: 'file' });
  if (!b.dryRun) await saveShop(s); return { ...r, total: (s.inventory || []).length, saved: !b.dryRun };
}
/** A few items typed in when the shop is registered. */
async function seedShop(shop, items) { if (!Array.isArray(items) || !items.length) return { added: 0, updated: 0, skipped: [] }; const r = applyItems(shop, items.slice(0, 50).map((x, i) => ({ ...x, _row: i + 1 }))); return r; }

// ---- Master Control
const shopKey = (name, phone) => `${String(name).trim().toLowerCase()}|${phone || ''}`;
async function claimOwner(phone) { try { return phone ? await accounts.byPhone(phone) : null; } catch (_e) { return null; } }
/** Many shops, each with items, from one file. One row per item; shop columns repeat (or only the first row of a shop need carry them). */
async function bulkShops(b = {}) {
  const cfg = await k.getConfig(); const rows = tableRows(b); const groups = new Map(); let last = null; const errors = [];
  for (const r of rows) {
    const name = pick(r, 'shop_name', 'shop', 'store', 'store_name', 'business'); const ownerPhone = pick(r, 'owner_phone', 'owner', 'phone', 'mobile').replace(/[\s().-]/g, '');
    let g;
    if (name) { const key = shopKey(name, ownerPhone); g = groups.get(key); if (!g) { g = { name, rows: [], first: r, ownerPhone }; groups.set(key, g); } last = g; }
    else g = last;
    if (!g) { errors.push({ row: r._row, reason: 'This row has no shop name and no shop above it.' }); continue; }
    g.rows.push(r);
  }
  const existing = (await allOf(SHOP)).map((x) => (b.dryRun ? structuredClone(x) : x)); const summary = []; const dry = !!b.dryRun; const mode = b.mode === 'replace' ? 'replace' : 'merge';
  for (const g of groups.values()) {
    const f = g.first; const entry = { shop: g.name, action: '', items: { added: 0, updated: 0, skipped: [] }, problems: [] };
    const rawCountry = pick(f, 'country', 'country_code'); const cn = !rawCountry || /^(GH|GHANA)/i.test(rawCountry) ? 'GH' : /^(NG|NIGERIA)/i.test(rawCountry) ? 'NG' : rawCountry.toUpperCase().slice(0, 2);
    if (!cfg.countries[cn]) { entry.problems.push('Country must be Ghana or Nigeria.'); summary.push(entry); continue; }
    g.ownerPhone = dialFor(cn, g.ownerPhone);
    const kind = /pharm/i.test(pick(f, 'shop_type', 'kind', 'type_of_shop', 'shop_kind')) ? 'pharmacy' : 'store'; const licence = pick(f, 'licence', 'license', 'registration', 'registration_number').slice(0, 40);
    if (kind === 'pharmacy' && licence.length < 3) entry.problems.push('A pharmacy needs a licence or registration number.');
    let shop = existing.find((s) => s.name.toLowerCase() === g.name.toLowerCase() && (s.ownerPhone === g.ownerPhone || s.claimPhone === g.ownerPhone || !g.ownerPhone));
    if (!shop) {
      const wn = dialFor(cn, pick(f, 'wallet_number', 'momo_number', 'momo', 'wallet')); const wname = pick(f, 'wallet_name', 'wallet_holder', 'account_name');
      if (!validPhone(g.ownerPhone)) entry.problems.push('Owner phone is missing or not a valid mobile number.');
      if (!validPhone(wn)) entry.problems.push('Wallet number is missing or not valid.'); if (wname.length < 2) entry.problems.push('Wallet name is missing.');
      if (entry.problems.length) { summary.push(entry); continue; }
      const owner = await claimOwner(g.ownerPhone);
      shop = { id: rid('shp'), kind, licence, ownerId: owner ? String(owner._id) : null, claimPhone: g.ownerPhone, ownerPhone: g.ownerPhone, name: g.name, area: pick(f, 'area', 'town', 'location', 'market').slice(0, 80), country: cn, wallet: { provider: pick(f, 'wallet_provider', 'provider', 'network').slice(0, 20) || 'MoMo', number: wn, name: wname }, status: 'active', cashout: { enabled: false }, stats: { sales: 0, volume: 0, rewards: 0 }, createdAt: now(), createdBy: 'master_control', inventory: [] };
      entry.action = 'created'; entry.owner = owner ? 'linked to an existing account' : 'will be linked when the owner signs in with that number';
    } else { if (entry.problems.length) { summary.push(entry); continue; } entry.action = 'updated'; }
    const gcodes = pick(f, 'group_codes', 'groups', 'group_code', 'group').split(/[;,|]/).map((x) => x.trim()).filter(Boolean);
    for (const code of gcodes) { try { const ids = await require('./kostomaGroups').resolve({ codes: [code] }); shop.groups = [...new Set([...(shop.groups || []), ...ids])]; } catch (e) { entry.problems.push(e.message); } }
    const only = pick(f, 'inventory_only', 'items_only', 'fixed_items'); if (only) shop.inventoryOnly = /^(y|yes|true|1)$/i.test(only);
    entry.items = applyItems(shop, g.rows, { mode, source: 'bulk' });
    if (!dry) { await saveShop(shop); existing.push(shop); }
    entry.total = (shop.inventory || []).length; summary.push(entry);
  }
  return { dryRun: dry, shops: summary, created: summary.filter((x) => x.action === 'created').length, updated: summary.filter((x) => x.action === 'updated').length, rejected: summary.filter((x) => !x.action).length, errors };
}
async function clearForShop(account, shopId) { const s = await shopOwned(account, shopId); const n = (s.inventory || []).length; s.inventory = []; await saveShop(s); return { removed: n }; }
async function adminShopOf(id) { const s = await store.settings.get(SHOP + id); if (!s) throw err(404, 'shop_not_found'); return s; }
async function adminSaveItem(id, b = {}) { const s = await adminShopOf(id); const it = cleanItem(b, s, 'bulk'); const l = s.inventory || (s.inventory = []); if (b.replaces && b.replaces !== it.id) { const old = l.findIndex((x) => x.id === b.replaces); if (old >= 0) l.splice(old, 1); } const at = l.findIndex((x) => x.id === it.id); if (at >= 0) l[at] = it; else { if (l.length >= MAX_ITEMS) throw err(422, `A shop can have at most ${MAX_ITEMS} items.`); l.push(it); } await saveShop(s); return itemView(it); }
async function adminRemoveItem(id, itemId) { const s = await adminShopOf(id); s.inventory = (s.inventory || []).filter((x) => x.id !== itemId); await saveShop(s); return { ok: true }; }
async function adminClearItems(id) { const s = await adminShopOf(id); const n = (s.inventory || []).length; s.inventory = []; await saveShop(s); return { removed: n }; }
async function adminShopInventory(id) { const s = await store.settings.get(SHOP + id); if (!s) throw err(404, 'shop_not_found'); return { inventoryOnly: !!s.inventoryOnly, items: (s.inventory || []).map(itemView) }; }
async function adminImportShop(id, b = {}) { const s0 = await store.settings.get(SHOP + id); if (!s0) throw err(404, 'shop_not_found'); const s = b.dryRun ? structuredClone(s0) : s0; const r = applyItems(s, tableRows(b), { mode: b.mode === 'replace' ? 'replace' : 'merge', source: 'bulk' }); if (b.inventoryOnly !== undefined) s.inventoryOnly = !!b.inventoryOnly; if (!b.dryRun) await saveShop(s); return { ...r, total: s.inventory.length, saved: !b.dryRun }; }

// Common price lists: one list of items and prices applied to many shops.
const listView = (p) => ({ id: p.id, name: p.name, country: p.country, items: p.items.length, updatedAt: p.updatedAt });
async function setPriceList(b = {}) {
  const name = String(b.name || '').trim().slice(0, 60); if (name.length < 2) throw err(422, 'Give the price list a name.');
  const cfg = await k.getConfig(); const country = String(b.country || 'GH').toUpperCase(); if (!cfg.countries[country]) throw err(422, 'Choose Ghana or Nigeria.');
  const probe = { kind: 'pharmacy', inventory: [] }; const r = applyItems(probe, tableRows(b), { source: 'list' });
  const id = b.id || rid('pl'); const prev = b.id ? await store.settings.get(PLIST + id) : null;
  const p = { id, name, country, items: probe.inventory.map((x) => ({ ...x, source: id })), updatedAt: now(), createdAt: prev ? prev.createdAt : now() }; await store.settings.set(PLIST + id, p);
  return { list: listView(p), skipped: r.skipped };
}
async function priceLists() { return (await allOf(PLIST)).filter((p) => !p.deleted).map(listView); }
async function deletePriceList(id) { const p = await store.settings.get(PLIST + id); if (p) { p.deleted = true; p.items = []; await store.settings.set(PLIST + id, p); } return { ok: true }; }
/** Put a list into shops: scope { all } | { country } | { kind } | { shopIds }. Items that a shop may not sell (a general store and a pharmacy-only item) are skipped for that shop. */
async function applyPriceList(id, b = {}) {
  const p = await store.settings.get(PLIST + id); if (!p || p.deleted) throw err(404, 'price_list_not_found'); const sc = b.scope || {};
  const shops = (await allOf(SHOP)).filter((s) => (sc.shopIds ? sc.shopIds.includes(s.id) : (sc.all || (sc.groupId ? (s.groups || []).includes(sc.groupId) : false) || (sc.country ? s.country === String(sc.country).toUpperCase() : false) || (sc.kind ? (s.kind || 'store') === sc.kind : false))) && s.country === p.country);
  if (!shops.length) throw err(422, 'No shops match. Choose all shops, a group, a type, or specific shops in the same country as the list.');
  const mode = b.mode === 'replace' ? 'replace' : 'merge'; let touched = 0; let skipped = 0;
  for (const s of shops) {
    const rows = p.items.map((i) => ({ name: i.name, price: i.price, category: i.category, brand: i.brand })); const r = applyItems(s, rows, { mode, source: p.id }); skipped += r.skipped.length; touched++;
    if (b.inventoryOnly !== undefined) s.inventoryOnly = !!b.inventoryOnly; await saveShop(s);
  }
  return { shops: touched, itemsPerShop: p.items.length, skippedItems: skipped, mode };
}
module.exports = { clearForShop, adminSaveItem, adminRemoveItem, adminClearItems, inventoryOf, saveItem, removeItem, importForShop, seedShop, bulkShops, adminShopInventory, adminImportShop, setPriceList, priceLists, deletePriceList, applyPriceList, _internal: { catKey, num, applyItems } };
