'use strict';

const store = require('../store');
const k = require('./kostoma');

/**
 * Shop groups. The operator programs groups (and subgroups under them) in Master Control. A shop joins a group by ticking
 * a box (open groups) and/or by entering a code the operator gave it. Joining a subgroup also joins its parent.
 * A group carries "benefits": today only a note and an optional discount percentage the operator records, for example a
 * discount or a voucher promotion that group members take part in. The groups hold no names of their own: the operator
 * chooses every name, so nothing about a company is built into the platform. Benefits are data for now; pricing and
 * promotion rules attach to a group later, here, without touching the app.
 */
const { err, now, rid, allOf, shopOwned } = k._internal;
const GRP = 'kostoma:group:'; const SHOP = 'kostoma:shop:';
const saveShop = (s) => store.settings.set(SHOP + s.id, s);
const CODE = /^[A-Z0-9][A-Z0-9-]{2,19}$/;
const live = (g) => g && !g.deleted;
const all = async () => (await allOf(GRP)).filter(live);
const norm = (c) => String(c || '').trim().toUpperCase().replace(/\s+/g, '');

const view = (g) => ({ id: g.id, name: g.name, code: g.code || null, parentId: g.parentId || null, openJoin: !!g.openJoin, description: g.description || '', benefits: g.benefits || { kind: 'none', note: '', discountPct: null }, active: g.active !== false });
/** What a shop sees on the registration form: the open groups with their subgroups. Codes are never shown. */
const shopFacing = (g) => ({ id: g.id, name: g.name, description: g.description || '', parentId: g.parentId || null, benefit: g.benefits && g.benefits.kind !== 'none' ? (g.benefits.note || (g.benefits.discountPct ? `${g.benefits.discountPct}% discount` : '')) : '' });

async function list() {
  const gs = await all(); const shops = await allOf(SHOP); const count = (id) => shops.filter((s) => (s.groups || []).includes(id)).length;
  return gs.sort((a, b) => (a.parentId ? 1 : 0) - (b.parentId ? 1 : 0) || a.name.localeCompare(b.name)).map((g) => ({ ...view(g), members: count(g.id) }));
}
async function save(b = {}) {
  const name = String(b.name || '').trim(); if (name.length < 2 || name.length > 60) throw err(422, 'Give the group a name.');
  const gs = await all(); const prev = b.id ? gs.find((g) => g.id === b.id) : null; if (b.id && !prev) throw err(404, 'group_not_found');
  const code = b.code ? norm(b.code) : ''; if (code && !CODE.test(code)) throw err(422, 'A code is 3 to 20 letters, numbers or dashes.');
  if (code && gs.some((g) => g.code === code && g.id !== b.id)) throw err(409, 'That code is already used by another group.');
  let parentId = b.parentId || null; if (parentId) { const p = gs.find((g) => g.id === parentId); if (!p) throw err(422, 'The parent group was not found.'); if (p.parentId) throw err(422, 'A subgroup cannot have its own subgroups.'); if (prev && parentId === prev.id) throw err(422, 'A group cannot be its own parent.'); if (prev && gs.some((g) => g.parentId === prev.id)) throw err(422, 'This group has subgroups, so it cannot become a subgroup itself.'); }
  const bf = b.benefits || {}; const kind = ['discount', 'promotion'].includes(bf.kind) ? bf.kind : 'none';
  const pct = bf.discountPct === null || bf.discountPct === undefined || bf.discountPct === '' ? null : Number(bf.discountPct); if (pct !== null && !(pct >= 0 && pct <= 100)) throw err(422, 'A discount is a percentage from 0 to 100.');
  const g = { id: prev ? prev.id : rid('grp'), name, code: code || null, parentId, openJoin: !!b.openJoin, description: String(b.description || '').trim().slice(0, 200), benefits: { kind, note: String(bf.note || '').trim().slice(0, 200), discountPct: kind === 'discount' ? pct : null }, active: b.active !== false, createdAt: prev ? prev.createdAt : now(), updatedAt: now() };
  await store.settings.set(GRP + g.id, g); return view(g);
}
async function remove(id) {
  const gs = await all(); const g = gs.find((x) => x.id === id); if (!g) throw err(404, 'group_not_found');
  const ids = [id, ...gs.filter((x) => x.parentId === id).map((x) => x.id)];
  for (const i of ids) { const x = await store.settings.get(GRP + i); x.deleted = true; await store.settings.set(GRP + i, x); }
  for (const s of await allOf(SHOP)) if ((s.groups || []).some((x) => ids.includes(x))) { s.groups = s.groups.filter((x) => !ids.includes(x)); await saveShop(s); }
  return { ok: true, removed: ids.length };
}
async function openForShops() { return (await all()).filter((g) => g.openJoin && g.active !== false).sort((a, b) => a.name.localeCompare(b.name)).map(shopFacing); }

/** Turn ticked ids and typed codes into the group ids to join, adding each parent. Throws on anything unknown, so nothing is half-joined. */
async function resolve({ ids = [], codes = [] } = {}, { adminAll = false } = {}) {
  const gs = (await all()).filter((g) => g.active !== false); const out = new Set(); const bad = [];
  for (const id of [].concat(ids || [])) { const g = gs.find((x) => x.id === id); if (g && (g.openJoin || adminAll)) out.add(g.id); else bad.push('a group you ticked'); }
  for (const raw of [].concat(codes || [])) { const c = norm(raw); if (!c) continue; const g = gs.find((x) => x.code === c); if (g) out.add(g.id); else bad.push(`the code ${raw}`); }
  if (bad.length) throw err(422, `We could not find ${bad[0]}. Check it and try again.`);
  for (const id of [...out]) { const g = gs.find((x) => x.id === id); if (g && g.parentId) out.add(g.parentId); }
  return [...out];
}
async function groupsOf(ids) { const gs = await all(); return (ids || []).map((id) => gs.find((g) => g.id === id)).filter(Boolean).map((g) => ({ id: g.id, name: g.name, parentId: g.parentId || null, benefit: shopFacing(g).benefit })); }

async function join(account, shopId, b = {}) {
  const s = await shopOwned(account, shopId); const add = await resolve(b); s.groups = [...new Set([...(s.groups || []), ...add])]; await saveShop(s); return { groups: await groupsOf(s.groups) };
}
async function leave(account, shopId, gid) {
  const s = await shopOwned(account, shopId); const gs = await all(); const drop = new Set([gid, ...gs.filter((g) => g.parentId === gid).map((g) => g.id)]);
  s.groups = (s.groups || []).filter((x) => !drop.has(x)); await saveShop(s); return { groups: await groupsOf(s.groups) };
}
async function members(id) {
  const gs = await all(); if (!gs.some((g) => g.id === id)) throw err(404, 'group_not_found');
  return (await allOf(SHOP)).filter((s) => (s.groups || []).includes(id)).map((s) => ({ id: s.id, name: s.name, area: s.area, country: s.country, status: s.status, kind: s.kind || 'store' }));
}
/** Admin: put shops into groups or take them out (by group ids or codes). */
async function adminSet(shopIds, { add = [], remove: rem = [] } = {}) {
  const a = await resolve({ ids: add.filter((x) => !String(x).startsWith('code:')), codes: [] }, { adminAll: true }); const r = new Set(rem);
  let n = 0; for (const id of shopIds || []) { const s = await store.settings.get(SHOP + id); if (!s) continue; s.groups = [...new Set([...(s.groups || []), ...a])].filter((x) => !r.has(x)); await saveShop(s); n++; } return { shops: n };
}
module.exports = { list, save, remove, openForShops, resolve, groupsOf, join, leave, members, adminSet };
