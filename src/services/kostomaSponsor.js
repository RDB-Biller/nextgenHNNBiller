'use strict';

const crypto = require('crypto');
const store = require('../store');
const messaging = require('./messaging');
const accounts = require('./patientAccounts');
const outreach = require('./outreach');
const k = require('./kostoma');

/**
 * Sponsored gift vouchers. An NGO or a brand (an FMCG company) funds a campaign and gives people electronic vouchers
 * (a code, texted to a phone or handed out in bulk). The holder takes the code to a Kostoma shop and claims the
 * products. No loan is involved: the sponsor's money pays the shop.
 *
 *  - The Biller never holds the sponsor's money. A campaign starts "awaiting funds"; the operator (or, later, a
 *    payment hook) marks it funded when the sponsor's payment into the trust/escrow account is confirmed.
 *  - A voucher is single use, valid only in the campaign's country, only for the campaign's categories and brand, and
 *    can never be turned into cash. A voucher texted to a phone also needs a one-time code sent to that phone.
 *  - The shop is paid from the campaign's funds; payment is recorded as a settlement, marked paid by the operator
 *    (sandbox) or by the payment provider's callback.
 */
const ORG = 'kostoma:spn:org:'; const CMP = 'kostoma:spn:cmp:'; const GV = 'kostoma:spn:gv:'; const CODE = 'kostoma:spn:code:'; const SET = 'kostoma:spn:set:';
const { itemRule, err, now, round2, dial, validPhone, mask, sha, rid, allOf, shopOwned, tell, sms, BLOCKED, first } = k._internal;
const ALPHA = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const pick = (n) => { let t = ''; for (let i = 0; i < n; i++) t += ALPHA[crypto.randomInt(ALPHA.length)]; return t; };
const normCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^KSV/, '');
const fmtCode = (c) => `KSV-${c.slice(0, 4)}-${c.slice(4)}`;

async function cfgOn() { const cfg = await k.getConfig(); if (!cfg.enabled || !cfg.programs.sponsorship.enabled) throw err(404, 'Sponsored vouchers are not open yet.'); return cfg; }
const orgOwned = async (account, id) => { const o = await store.settings.get(ORG + id); if (!o || o.ownerId !== String(account._id)) throw err(404, 'sponsor_not_found'); return o; };
const orgView = (o) => ({ id: o.id, name: o.name, type: o.type, brand: o.brand, country: o.country, status: o.status, createdAt: o.createdAt });
const saveCmp = (c) => store.settings.set(CMP + c.id, c);
const saveGv = (v) => store.settings.set(GV + v.id, v);
const cmpView = (c) => ({ id: c.id, orgId: c.orgId, name: c.name, purpose: c.purpose, faceValue: c.faceValue, currency: c.currency, categories: c.categories, brand: c.brand, quantity: c.quantity, issued: c.issued, redeemed: c.redeemed, status: c.status, budget: round2(c.faceValue * c.quantity), fundingRef: c.fundingRef, funded: c.funded || null, expiresAt: c.expiresAt, createdAt: c.createdAt });
function gvView(v, c, reveal) {
  return { id: v.id, code: reveal ? fmtCode(v.code) : `KSV-${v.code.slice(0, 2)}••-••${v.code.slice(-2)}`, status: v.status, faceValue: v.faceValue, currency: v.currency, holder: v.phone ? mask(v.phone) : null, bearer: !v.phone, expiresAt: v.expiresAt, campaign: c ? c.name : '', purpose: c ? c.purpose : '', sponsor: v.sponsorName, categories: c ? c.categories.map((x) => k.CATEGORIES[x] || x) : [], brand: c ? c.brand : '', redeemed: v.redeemed ? { at: v.redeemed.at, shop: v.redeemed.shopName, amount: v.redeemed.amount } : null, issuedAt: v.issuedAt };
}

// ---- sponsors (NGOs and brands)
async function createOrg(account, b = {}) {
  await cfgOn(); const name = String(b.name || '').trim(); if (name.length < 2 || name.length > 60) throw err(422, 'Enter the organisation name.');
  const type = b.type === 'brand' ? 'brand' : 'ngo'; const country = String(b.country || 'GH').toUpperCase(); const cfg = await k.getConfig(); if (!cfg.countries[country]) throw err(422, 'Choose Ghana or Nigeria.');
  const brand = type === 'brand' ? String(b.brand || name).trim().slice(0, 40) : '';
  if ((await allOf(ORG)).some((o) => o.ownerId === String(account._id) && o.name.toLowerCase() === name.toLowerCase())) throw err(409, 'You already registered that organisation.');
  const o = { id: rid('org'), ownerId: String(account._id), ownerPhone: account.phone || null, name, type, brand, country, status: 'pending', createdAt: now() };
  await store.settings.set(ORG + o.id, o); return orgView(o);
}
const myOrgs = async (account) => (await allOf(ORG)).filter((o) => o.ownerId === String(account._id)).map(orgView);
async function approveOrg(id, { approve = true } = {}) {
  const o = await store.settings.get(ORG + id); if (!o) throw err(404, 'sponsor_not_found'); o.status = approve ? 'active' : 'suspended'; await store.settings.set(ORG + id, o);
  if (o.ownerPhone) await tell(o.ownerPhone, 'Kostoma', approve ? `${o.name} is approved as a voucher sponsor.` : `${o.name} was not approved as a sponsor.`); return orgView(o);
}

// ---- campaigns
async function createCampaign(account, orgId, b = {}) {
  const cfg = await cfgOn(); const o = await orgOwned(account, orgId); if (o.status !== 'active') throw err(409, 'Your organisation must be approved first.');
  const name = String(b.name || '').trim(); if (name.length < 2 || name.length > 60) throw err(422, 'Give the campaign a name.');
  const purpose = String(b.purpose || '').trim().slice(0, 120); if (purpose.length < 3) throw err(422, 'Say what the vouchers are for, for example "Back to school" or "Nutrition for new mothers".');
  const face = round2(b.faceValue); const c0 = cfg.countries[o.country]; if (!(face >= c0.min)) throw err(422, `The value of each voucher must be at least ${c0.currency} ${c0.min}.`);
  const qty = Math.round(Number(b.quantity)); if (!(qty >= 1 && qty <= cfg.programs.sponsorship.maxVouchersPerCampaign)) throw err(422, `Quantity must be between 1 and ${cfg.programs.sponsorship.maxVouchersPerCampaign}.`);
  const cats = Array.isArray(b.categories) ? [...new Set(b.categories.map(String))] : []; for (const c of cats) if (!k.CATEGORIES[c]) throw err(422, `Unknown category: ${c}`);
  const days = Math.round(Number(b.validDays) || cfg.programs.sponsorship.ttlDays); if (!(days >= 1 && days <= 365)) throw err(422, 'Validity must be between 1 and 365 days.');
  const brand = o.type === 'brand' ? o.brand : String(b.brand || '').trim().slice(0, 40);
  if (BLOCKED.test(purpose) || BLOCKED.test(brand)) throw err(422, 'Vouchers cannot be used for alcohol, tobacco, betting, airtime or cash.');
  const c = { id: rid('cmp'), orgId, orgName: o.name, name, purpose, faceValue: face, currency: c0.currency, country: o.country, categories: cats, brand, quantity: qty, issued: 0, redeemed: 0, voided: 0, status: 'awaiting_funds', fundingRef: `KSC-${pick(6)}`, validDays: days, createdAt: now() };
  await saveCmp(c); return cmpView(c);
}
async function myCampaigns(account, orgId) { await orgOwned(account, orgId); return (await allOf(CMP)).filter((c) => c.orgId === orgId).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).map(cmpView); }
const cmpOwned = async (account, id) => { const c = await store.settings.get(CMP + id); if (!c) throw err(404, 'campaign_not_found'); await orgOwned(account, c.orgId); return c; };
/** Operator or payment hook: the sponsor's money is in the trust account. */
async function fundCampaign(id, { reference } = {}) {
  const c = await store.settings.get(CMP + id); if (!c) throw err(404, 'campaign_not_found'); if (c.status !== 'awaiting_funds') throw err(409, `Campaign is ${c.status}.`);
  c.status = 'active'; c.funded = { at: now(), reference: String(reference || 'sim').slice(0, 60), amount: round2(c.faceValue * c.quantity) }; await saveCmp(c);
  const o = await store.settings.get(ORG + c.orgId); if (o && o.ownerPhone) await tell(o.ownerPhone, 'Kostoma', `${c.name} is funded. You can now issue vouchers.`); return cmpView(c);
}
async function closeCampaign(account, id) { const c = await cmpOwned(account, id); if (['closed'].includes(c.status)) return cmpView(c); c.status = 'closed'; await saveCmp(c); return cmpView(c); }

async function issue(account, campaignId, b = {}) {
  const cfg = await cfgOn(); const c = await cmpOwned(account, campaignId); if (c.status !== 'active') throw err(409, c.status === 'awaiting_funds' ? 'Waiting for the sponsor\'s payment to be confirmed before vouchers can be issued.' : `This campaign is ${c.status}.`);
  const phones = Array.isArray(b.phones) ? b.phones : String(b.phones || '').split(/[\s,;]+/).filter(Boolean); const count = Math.round(Number(b.count) || 0);
  const list = phones.length ? [...new Set(phones.map(dial))] : Array.from({ length: count }, () => null);
  if (!list.length) throw err(422, 'Add phone numbers, or ask for a number of bearer codes.');
  for (const p of list) if (p !== null && !validPhone(p)) throw err(422, `This number is not valid: ${p}`);
  if (list.length > cfg.programs.sponsorship.maxPerBatch) throw err(422, `You can issue at most ${cfg.programs.sponsorship.maxPerBatch} at a time.`);
  if (c.issued - c.voided + list.length > c.quantity) throw err(422, `Only ${c.quantity - (c.issued - c.voided)} vouchers are left in this campaign.`);
  const o = await store.settings.get(ORG + c.orgId); const expiresAt = new Date(Date.now() + c.validDays * 86400000).toISOString(); const out = [];
  for (const phone of list) {
    if (phone && await outreach.isSuppressed(phone)) { out.push({ phone: mask(phone), skipped: 'asked not to be contacted' }); continue; }
    let code = ''; for (let i = 0; i < 20; i++) { code = pick(8); if (!(await store.settings.get(CODE + code))) break; }
    const v = { id: rid('gv'), code, campaignId: c.id, orgId: c.orgId, sponsorName: o.name, phone, faceValue: c.faceValue, currency: c.currency, status: 'issued', attempts: 0, expiresAt, issuedAt: now() };
    await saveGv(v); await store.settings.set(CODE + code, { id: v.id }); c.issued += 1; out.push(gvView(v, c, true));
    if (phone) await sms(phone, `${o.name} has given you a Kostoma gift voucher worth ${c.currency} ${c.faceValue.toFixed(2)} for ${c.purpose}. Code ${fmtCode(code)}. Show it at any Kostoma shop. Valid until ${expiresAt.slice(0, 10)}.`);
  }
  await saveCmp(c); return { issued: out.filter((x) => x.code).length, vouchers: out };
}
async function campaignVouchers(account, id) { const c = await cmpOwned(account, id); return (await allOf(GV)).filter((v) => v.campaignId === id).sort((a, b) => (a.issuedAt < b.issuedAt ? 1 : -1)).map((v) => gvView(v, c, true)); }
async function voidVoucher(account, id) {
  const v = await store.settings.get(GV + id); if (!v) throw err(404, 'voucher_not_found'); const c = await cmpOwned(account, v.campaignId); if (v.status !== 'issued') throw err(409, 'Only an unused voucher can be cancelled.');
  v.status = 'void'; c.voided += 1; await saveGv(v); await saveCmp(c); return gvView(v, c, true);
}
async function myGifts(account) { const out = []; for (const v of (await allOf(GV)).filter((x) => x.phone && x.phone === account.phone).sort((a, b) => (a.issuedAt < b.issuedAt ? 1 : -1))) out.push(gvView(v, await store.settings.get(CMP + v.campaignId), true)); return out; }

// ---- claiming at a shop
async function byCode(raw) { const n = normCode(raw); const r = n.length === 8 && await store.settings.get(CODE + n); const v = r && await store.settings.get(GV + r.id); if (!v) throw err(404, 'That code was not found. Check it and try again.'); return v; }
async function usable(v, shop) {
  const c = await store.settings.get(CMP + v.campaignId);
  if (v.status === 'redeemed') throw err(409, 'This voucher has already been used.'); if (v.status === 'void') throw err(409, 'This voucher was cancelled by the sponsor.');
  if (v.status === 'expired' || Date.now() > Date.parse(v.expiresAt)) throw err(410, 'This voucher has expired.');
  if (!c || c.status !== 'active') throw err(409, 'This campaign is not active.'); if (c.country !== shop.country) throw err(409, `This voucher is only valid in ${c.country === 'GH' ? 'Ghana' : 'Nigeria'}.`); return c;
}
async function lookup(account, shopId, code) {
  await cfgOn(); const shop = await shopOwned(account, shopId); if (shop.status !== 'active') throw err(409, 'The shop must be approved first.');
  const v = await byCode(code); const c = await usable(v, shop);
  return { code: fmtCode(v.code), sponsor: v.sponsorName, purpose: c.purpose, faceValue: v.faceValue, currency: v.currency, categories: c.categories.map((x) => ({ key: x, label: k.CATEGORIES[x] })), brand: c.brand, holder: v.phone ? mask(v.phone) : null, needsHolderCode: !!v.phone, expiresAt: v.expiresAt };
}
function checkItems(items, c, face, shop) {
  const list = (Array.isArray(items) ? items : []).map((i) => ({ name: String(i.name || '').trim().slice(0, 60), category: String(i.category || ''), qty: Math.max(1, Math.round(Number(i.qty) || 1)), price: round2(i.price), brand: String(i.brand || '').trim().slice(0, 40) }));
  if (!list.length || list.length > 15) throw err(422, 'List between 1 and 15 items.');
  for (const i of list) {
    if (!i.name) throw err(422, 'Every item needs a name.'); if (!k.CATEGORIES[i.category]) throw err(422, `Choose a category for ${i.name}.`); if (!(i.price > 0)) throw err(422, `Enter the price of ${i.name}.`);
    if (BLOCKED.test(i.name) || BLOCKED.test(i.brand)) throw err(422, `${i.name}: vouchers cannot be used for alcohol, tobacco, betting, airtime or cash.`);
    { const m = itemRule(i, shop); if (m) throw err(422, m); }
    if (c.categories.length && !c.categories.includes(i.category)) throw err(422, `${i.name}: this voucher covers ${c.categories.map((x) => k.CATEGORIES[x]).join(', ')} only.`);
    if (c.brand && i.brand.toLowerCase() !== c.brand.toLowerCase()) throw err(422, `${i.name}: this voucher is for ${c.brand} products only.`);
  }
  const total = round2(list.reduce((a, i) => a + i.price * i.qty, 0)); if (total > face) throw err(422, `The goods come to ${total.toFixed(2)}, more than the voucher's ${face.toFixed(2)}. Remove something.`);
  return { list, total };
}
async function complete(v, c, shop, list, total) {
  v.status = 'redeemed'; v.pending = null; v.redeemed = { at: now(), shopId: shop.id, shopName: shop.name, items: list, amount: total }; c.redeemed += 1; await saveGv(v); await saveCmp(c);
  const s = { id: rid('set'), voucherId: v.id, campaignId: c.id, shopId: shop.id, shopName: shop.name, wallet: { provider: shop.wallet.provider, number: shop.wallet.number, name: shop.wallet.name }, amount: total, currency: v.currency, status: 'pending', createdAt: now() };
  await store.settings.set(SET + s.id, s);
  if (shop.ownerPhone) await tell(shop.ownerPhone, 'Kostoma', `Gift voucher ${fmtCode(v.code)} redeemed for ${v.currency} ${total.toFixed(2)}. ${v.sponsorName} pays your merchant wallet.`, v.code);
  if (v.phone) await sms(v.phone, `Kostoma: your gift voucher ${fmtCode(v.code)} was used at ${shop.name} for ${v.currency} ${total.toFixed(2)}.`);
  return { ok: true, amount: total, currency: v.currency, sponsor: v.sponsorName, settlementId: s.id, note: `${v.sponsorName} pays your merchant wallet. You will get a text when it is paid.` };
}
async function redeem(account, shopId, { code, items, otp } = {}) {
  await cfgOn(); const shop = await shopOwned(account, shopId); if (shop.status !== 'active') throw err(409, 'The shop must be approved first.');
  const v = await byCode(code); const c = await usable(v, shop);
  if (!v.phone) { const { list, total } = checkItems(items, c, v.faceValue, shop); return complete(v, c, shop, list, total); }
  if (!otp) {
    const { list, total } = checkItems(items, c, v.faceValue, shop); const otpv = String(crypto.randomInt(100000, 1000000));
    v.pending = { hash: sha(otpv + v.id), list, total, shopId, attempts: 0, expiresAt: new Date(Date.now() + 10 * 60000).toISOString() }; await saveGv(v);
    await sms(v.phone, `Kostoma: ${shop.name} wants to use your gift voucher ${fmtCode(v.code)} for ${v.currency} ${total.toFixed(2)}. Share code ${otpv} only when you have your goods. Valid 10 minutes.`);
    return { needsHolderCode: true, to: mask(v.phone), total, currency: v.currency, expiresInMinutes: 10 };
  }
  const p = v.pending; if (!p || p.shopId !== shopId || Date.now() > Date.parse(p.expiresAt)) throw err(410, 'That request timed out. Start again to send a new code.');
  if (p.attempts >= 5) throw err(429, 'Too many wrong codes. Start again.');
  if (sha(String(otp).trim() + v.id) !== p.hash) { p.attempts += 1; await saveGv(v); throw err(422, 'The holder\'s code is not correct.'); }
  return complete(v, c, shop, p.list, p.total);
}
async function shopClaims(account, shopId) {
  await shopOwned(account, shopId); return { claims: (await allOf(SET)).filter((s) => s.shopId === shopId).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).map((s) => ({ id: s.id, amount: s.amount, currency: s.currency, status: s.status, at: s.createdAt, paidAt: s.paidAt || null })) };
}

// ---- operator
async function adminList() {
  return { sponsors: (await allOf(ORG)).map((o) => ({ ...orgView(o), ownerPhone: mask(o.ownerPhone) })), campaigns: (await allOf(CMP)).map(cmpView), settlements: (await allOf(SET)).map((s) => ({ id: s.id, shop: s.shopName, amount: s.amount, currency: s.currency, status: s.status, createdAt: s.createdAt })) };
}
async function paySettlement(id, { reference } = {}) {
  const s = await store.settings.get(SET + id); if (!s) throw err(404, 'settlement_not_found'); if (s.status === 'paid') return s; s.status = 'paid'; s.paidAt = now(); s.reference = String(reference || 'sim').slice(0, 60); await store.settings.set(SET + id, s);
  const shop = await store.settings.get('kostoma:shop:' + s.shopId); if (shop && shop.ownerPhone) await tell(shop.ownerPhone, 'Kostoma', `${s.currency} ${s.amount.toFixed(2)} for a gift voucher has been paid to your merchant wallet.`, id); return s;
}
async function sweep() {
  let expired = 0; for (const v of await allOf(GV)) if (v.status === 'issued' && Date.now() > Date.parse(v.expiresAt)) { v.status = 'expired'; await saveGv(v); expired++; } return { expired };
}

module.exports = { createOrg, myOrgs, approveOrg, createCampaign, myCampaigns, fundCampaign, closeCampaign, issue, campaignVouchers, voidVoucher, myGifts, lookup, redeem, shopClaims, adminList, paySettlement, sweep, fmtCode };
