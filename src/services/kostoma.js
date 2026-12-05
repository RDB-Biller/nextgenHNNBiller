'use strict';

const crypto = require('crypto');
const https = require('https');
const http = require('http');
const store = require('../store');
const config = require('../config');
const messaging = require('./messaging');
const accounts = require('./patientAccounts');
const outreach = require('./outreach');

/**
 * Kostoma (also written KOSTOMA): voucher-based credit for everyday goods, sold through small retail shops.
 *
 *  - The retailer sells on credit, but what the customer holds is a VOUCHER. Behind it sits a real mobile-money (MoMo)
 *    loan that the lender pays into the CUSTOMER'S wallet, where it is locked to this purchase: it can only move to this
 *    shop's merchant wallet, for the goods named. That "predetermined destination of funds" is the security-by-design
 *    rule (the same one used for health finance vouchers).
 *  - Termination (the final move from the customer's wallet to the shop's wallet) is either
 *      semi-automated: the customer gives the final approval with a one-time code, or
 *      automated: the shop confirms hand-over and it ends by itself. Automated needs two things at once: the country
 *      is switched to it in Master Control (a legal decision, off by default) AND the customer agreed to it.
 *  - The Biller never lends or holds funds. It builds the packet, takes consent, hands it to the lender, and records
 *    the lender's callbacks. This sandbox simulates the lender and the wallets (Master Control -> simulate).
 *  - Optional at a shop: a cash-out point (the shop pays cash and is paid back to its merchant wallet). Voucher loan
 *    money can never be cashed out.
 *  - Optional programs, set up by the operator like Product Lab products: rewards (a bonus on sales of a brand's
 *    products, or for on-time repayment).
 *
 * The lender contract (decision, funded, repayment callbacks, signed push) is HNN's own proposal, not confirmed with
 * any lender. Default limits are placeholders for the operator to set.
 */

const KEY_CFG = 'kostoma:cfg'; const KEY_SECRET = 'kostoma:secret';
const VTOK = 'kostoma:vtok:'; const SHOP = 'kostoma:shop:'; const VCH = 'kostoma:vch:'; const NO = 'kostoma:no:'; const CASH = 'kostoma:cash:'; const REW = 'kostoma:rew:'; const REP = 'kostoma:rep:';
const TEXT_VERSION = 'v1';
const CATEGORIES = { food: 'Food and drinks', soap_hygiene: 'Soap and hygiene', cooking: 'Cooking essentials', baby_care: 'Baby care', school: 'School supplies', household: 'Household goods', health_pharmacy: 'Non-prescription health products', cosmetics: 'Cosmetics and personal care' };
const PHARMACY_ONLY = ['health_pharmacy'];
// Prescription medicines are not sold on a Kostoma voucher: they go through InsureCredit with a clinician's bill. This is a keyword guard; the pharmacy's licence and the operator's approval are the real control.
const RX = /\b(prescription|prescribed|rx|antibiotics?|amoxicillin|ciprofloxacin|insulin|opioids?|codeine|tramadol|morphine|diazepam|controlled drug)\b/i;
const itemRule = (i, shop) => {
  if (RX.test(i.name) || RX.test(i.brand || '')) return `${i.name}: prescription medicines are not sold on a Kostoma voucher. Ask for InsureCredit, which works with the clinician's bill.`;
  if (PHARMACY_ONLY.includes(i.category) && shop.kind !== 'pharmacy') return `${i.name}: only a registered pharmacy can sell non-prescription health products on a voucher.`;
  return null;
};
const BLOCKED = /\b(alcohol|beer|wine|spirit|spirits|liquor|whisky|vodka|gin|tobacco|cigarette|cigarettes|gambl\w*|bet|betting|lotto|airtime|cash)\b/i;
const TERMINAL = ['declined', 'cancelled', 'expired', 'reversed', 'closed', 'defaulted', 'paid'];

const err = (status, message) => { const e = new Error(message); e.status = status; return e; };
const now = () => new Date().toISOString();
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const dial = (raw) => messaging.toDialable(String(raw || '').replace(/[\s().-]/g, ''));
const validPhone = (p) => /^\+\d{8,15}$/.test(p);
const mask = (p) => { const s = String(p || ''); return s.length <= 4 ? s : `${'•'.repeat(s.length - 4)}${s.slice(-4)}`; };
const first = (n) => String(n || '').trim().split(/\s+/)[0] || 'there';
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const TOK = 'abcdefghjkmnpqrstuvwxyz23456789';
const token = (n) => { let t = ''; for (let i = 0; i < n; i++) t += TOK[crypto.randomInt(TOK.length)]; return t; };
const rid = (p) => `${p}_${crypto.randomBytes(6).toString('hex')}`;
const base = () => String(config.messaging.publicBaseUrl || '').replace(/\/$/, '');
const appUrl = () => String(process.env.KOSTOMA_APP_URL || 'https://kostoma-app-production.up.railway.app').replace(/\/$/, '');

// ------------------------------------------------------------------ settings
// HNN's own numbers are always Super Admins (merchant and customer on one number, for testing).
const OWNERS = ['+233593845652', '+233557389017'];
const DEFAULTS = () => ({
  enabled: false, requireVerifiedPhone: true, shopApproval: 'manual', offerTtlHours: 24, releaseWindowHours: 24, disputeHours: 24, tenorDays: 42, maxOpenPerCustomer: 2,
  countries: {
    GH: { currency: 'GHS', min: 5, ladder: { new: 100, trusted: 300, preferred: 1000 }, termination: 'semi', autoAllowed: false },
    NG: { currency: 'NGN', min: 500, ladder: { new: 10000, trusted: 30000, preferred: 100000 }, termination: 'semi', autoAllowed: false },
  },
  lender: { name: 'ConfirmU', pushUrl: '' },
  guest: { enabled: true, maxAmount: { GH: 200, NG: 20000 }, maxAccepted: 2 },
  superAdmins: OWNERS,
  programs: { cashout: { enabled: false, dailyLimit: 2000, feePct: 0 }, rewards: { enabled: false, list: [] }, sponsorship: { enabled: false, maxPerBatch: 200, maxVouchersPerCampaign: 1000, ttlDays: 60 } },
});
async function getConfig() {
  const s = (await store.settings.get(KEY_CFG)) || {}; const d = DEFAULTS(); const countries = {};
  for (const k of Object.keys(d.countries)) countries[k] = { ...d.countries[k], ...((s.countries || {})[k] || {}), ladder: { ...d.countries[k].ladder, ...(((s.countries || {})[k] || {}).ladder || {}) } };
  return { ...d, ...s, countries, guest: { ...d.guest, ...(s.guest || {}), maxAmount: { ...d.guest.maxAmount, ...((s.guest || {}).maxAmount || {}) } }, superAdmins: [...new Set([...OWNERS, ...(s.superAdmins || [])])], lender: { ...d.lender, ...(s.lender || {}) }, programs: { cashout: { ...d.programs.cashout, ...((s.programs || {}).cashout || {}) }, rewards: { ...d.programs.rewards, ...((s.programs || {}).rewards || {}) }, sponsorship: { ...d.programs.sponsorship, ...((s.programs || {}).sponsorship || {}) } } };
}
async function setConfig(p = {}) {
  const next = await getConfig();
  for (const k of ['enabled', 'requireVerifiedPhone']) if (p[k] !== undefined) next[k] = !!p[k];
  if (p.shopApproval !== undefined) { if (!['manual', 'auto'].includes(p.shopApproval)) throw err(422, 'shopApproval must be manual or auto'); next.shopApproval = p.shopApproval; }
  for (const [k, lo, hi] of [['offerTtlHours', 1, 168], ['releaseWindowHours', 1, 168], ['disputeHours', 1, 168], ['tenorDays', 7, 180], ['maxOpenPerCustomer', 1, 10]]) if (p[k] !== undefined) { const v = Number(p[k]); if (!(v >= lo && v <= hi)) throw err(422, `${k} must be between ${lo} and ${hi}`); next[k] = v; }
  if (p.countries) for (const [cc, v] of Object.entries(p.countries)) {
    const c = next.countries[cc]; if (!c) throw err(422, `unknown country: ${cc}`);
    if (v.termination !== undefined) { if (!['semi', 'auto'].includes(v.termination)) throw err(422, 'termination must be semi or auto'); c.termination = v.termination; }
    if (v.autoAllowed !== undefined) c.autoAllowed = !!v.autoAllowed;
    if (c.termination === 'auto' && !c.autoAllowed) throw err(422, `${cc}: automated termination needs autoAllowed (the legal sign-off) to be switched on first`);
    if (v.min !== undefined) { const n = Number(v.min); if (!(n > 0)) throw err(422, 'min must be above zero'); c.min = n; }
    if (v.ladder) for (const l of ['new', 'trusted', 'preferred']) if (v.ladder[l] !== undefined) { const n = Number(v.ladder[l]); if (!(n >= c.min)) throw err(422, `ladder.${l} must be at least ${c.min}`); c.ladder[l] = n; }
    if (!(c.ladder.new <= c.ladder.trusted && c.ladder.trusted <= c.ladder.preferred)) throw err(422, `${cc}: limits must rise from new to preferred`);
  }
  if (p.guest) { const g = p.guest; if (g.enabled !== undefined) next.guest.enabled = !!g.enabled; if (g.maxAccepted !== undefined) { const n = Number(g.maxAccepted); if (!(n >= 0 && n <= 20)) throw err(422, 'maxAccepted must be between 0 and 20'); next.guest.maxAccepted = Math.round(n); } if (g.maxAmount) for (const [cc, v] of Object.entries(g.maxAmount)) { const n = Number(v); if (!(n >= 0)) throw err(422, 'maxAmount must be zero or more'); next.guest.maxAmount[cc] = n; } }
  if (p.superAdmins !== undefined) { if (!Array.isArray(p.superAdmins) || p.superAdmins.length > 50) throw err(422, 'superAdmins must be a list of at most 50 phone numbers'); next.superAdmins = [...new Set(p.superAdmins.map((x) => dial(x)).filter(validPhone))]; }
  if (p.lender) { if (p.lender.name !== undefined) next.lender.name = String(p.lender.name).slice(0, 60); if (p.lender.pushUrl !== undefined) { const u = String(p.lender.pushUrl).trim(); if (u && !/^https:\/\/[^\s]+$/i.test(u)) throw err(422, 'pushUrl must be https'); next.lender.pushUrl = u; } }
  if (p.programs && p.programs.cashout) { const c = p.programs.cashout; const t = next.programs.cashout; if (c.enabled !== undefined) t.enabled = !!c.enabled; if (c.dailyLimit !== undefined) { const n = Number(c.dailyLimit); if (!(n > 0)) throw err(422, 'dailyLimit must be above zero'); t.dailyLimit = n; } if (c.feePct !== undefined) { const n = Number(c.feePct); if (!(n >= 0 && n <= 5)) throw err(422, 'feePct must be between 0 and 5'); t.feePct = n; } }
  if (p.programs && p.programs.sponsorship) {
    const c = p.programs.sponsorship; const t = next.programs.sponsorship; if (c.enabled !== undefined) t.enabled = !!c.enabled;
    for (const [k, lo, hi] of [['maxPerBatch', 1, 1000], ['maxVouchersPerCampaign', 1, 10000], ['ttlDays', 1, 365]]) if (c[k] !== undefined) { const v = Number(c[k]); if (!(v >= lo && v <= hi)) throw err(422, `sponsorship ${k} must be between ${lo} and ${hi}`); t[k] = Math.round(v); }
  }
  if (p.programs && p.programs.rewards) {
    const r = p.programs.rewards; const t = next.programs.rewards; if (r.enabled !== undefined) t.enabled = !!r.enabled;
    if (r.list !== undefined) {
      if (!Array.isArray(r.list) || r.list.length > 30) throw err(422, 'rewards.list must be a list of at most 30 programs');
      t.list = r.list.map((x) => {
        const kind = x.kind; if (!['volume_bonus', 'on_time_bonus'].includes(kind)) throw err(422, 'a reward kind must be volume_bonus or on_time_bonus');
        const pct = Number(x.bonusPct); if (!(pct > 0 && pct <= 20)) throw err(422, 'bonusPct must be above 0 and at most 20');
        return { id: x.id || rid('rw'), name: String(x.name || '').slice(0, 60) || 'Reward', kind, brand: kind === 'volume_bonus' ? String(x.brand || '').trim().slice(0, 40) : '', bonusPct: pct, minAmount: Math.max(0, Number(x.minAmount) || 0), active: x.active !== false };
      });
    }
  }
  await store.settings.set(KEY_CFG, next); return next;
}
async function secret() { let s = await store.settings.get(KEY_SECRET); if (!s) { s = { value: crypto.randomBytes(24).toString('hex'), at: now() }; await store.settings.set(KEY_SECRET, s); } return s.value; }
async function rotateSecret() { const s = { value: crypto.randomBytes(24).toString('hex'), at: now() }; await store.settings.set(KEY_SECRET, s); return s.value; }
async function checkSecret(given) { const s = await secret(); const a = Buffer.from(String(given || '')); const b = Buffer.from(s); return a.length === b.length && crypto.timingSafeEqual(a, b); }
async function hookUrls(baseUrl) { const b = String(baseUrl || base()).replace(/\/$/, ''); const s = await secret(); return { decision: `${b}/kostoma-hooks/${s}/decision`, funded: `${b}/kostoma-hooks/${s}/funded`, repayment: `${b}/kostoma-hooks/${s}/repayment`, packet: `${b}/kostoma-hooks/${s}/applications/{applicationNo}` }; }

// ------------------------------------------------------------------ helpers
async function sms(to, text) { try { return await messaging.send({ channel: 'sms', to, body: text, tenant: null }); } catch (_e) { return { ok: false }; } }
const addEvent = (v, type, detail) => { (v.history = v.history || []).push({ at: now(), type, ...(detail ? { detail } : {}) }); };
const saveV = (v) => store.settings.set(VCH + v.id, v);
const saveShop = (s) => store.settings.set(SHOP + s.id, s);
async function allOf(prefix) { const out = []; for (const k of await store.settings.keys(prefix)) { const x = await store.settings.get(k); if (x) out.push(x); } return out; }
async function tell(phone, title, message, ref) { await accounts.notifyPhone(phone, { title, message, kind: 'kostoma', ref }).catch(() => {}); await sms(phone, `${title}: ${message}`); }
// Demo offers (made for partner preview links) never count towards a customer's limits or list.
async function vouchersOfCustomer(phone) { return (await allOf(VCH)).filter((v) => v.customer.phone === phone && !v.demo); }
function passportOf(vs, cc, cfg) {
  const repaid = vs.filter((v) => v.status === 'closed').length; const defaults = vs.filter((v) => v.status === 'defaulted').length; const c = cfg.countries[cc];
  const level = defaults > 0 ? 'new' : repaid >= 3 ? 'preferred' : repaid >= 1 ? 'trusted' : 'new';
  return { level, ceiling: c.ladder[level], currency: c.currency, repaid, defaults, open: vs.filter((v) => !TERMINAL.includes(v.status)).length, next: level === 'new' ? 'Repay one voucher on time to reach Trusted and a higher limit.' : level === 'trusted' ? 'Repay three vouchers to reach Preferred.' : 'You are at the highest level.' };
}
// A shop uploaded by Master Control has no owner yet: the person who signs in with a confirmed number equal to the shop's owner number claims it.
async function claimIfOwner(s, account) { if (s && !s.ownerId && s.claimPhone && account.phone && account.phoneVerified !== false && account.phone === s.claimPhone) { s.ownerId = String(account._id); s.ownerPhone = account.phone; await saveShop(s); } return s; }
const shopOwned = async (account, id) => { const s = await claimIfOwner(await store.settings.get(SHOP + id), account); if (!s || s.ownerId !== String(account._id)) throw err(404, 'shop_not_found'); return s; };
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; const shopCode = (s) => { if (!s.code) { let c = ''; const h = crypto.createHash('sha256').update(s.id).digest(); for (let i = 0; i < 6; i++) c += CODE_CHARS[h[i] % CODE_CHARS.length]; s.code = c; } return s.code; };
function shopView(s) { return { payPartner: s.payPartner || 'auto', code: shopCode(s), id: s.id, kind: s.kind || 'store', licence: s.licence || '', name: s.name, area: s.area, country: s.country, status: s.status, wallet: { provider: s.wallet.provider, number: mask(s.wallet.number), name: s.wallet.name }, cashout: s.cashout, stats: s.stats, rate: s.rate || null, itemCount: (s.inventory || []).length, inventoryOnly: !!s.inventoryOnly, createdAt: s.createdAt }; }

// ------------------------------------------------------------------ catalogue
async function catalogue(phone) {
  const cfg = await getConfig(); const ct = (await require('./creditTerms').getTerms()).consumer.kostoma; const out = { enabled: cfg.enabled, categories: CATEGORIES, tenorDays: ct.tenorDays, interest: { standardPct: ct.standardPct, minPct: ct.minPct, maxPct: ct.maxPct, tenorDays: ct.tenorDays }, countries: {} };
  const vs = phone ? await vouchersOfCustomer(phone) : [];
  for (const [cc, c] of Object.entries(cfg.countries)) out.countries[cc] = { currency: c.currency, min: c.min, ladder: c.ladder, termination: c.termination, passport: phone ? passportOf(vs, cc, cfg) : null };
  out.programs = { cashout: cfg.programs.cashout.enabled, rewards: cfg.programs.rewards.enabled, sponsorship: cfg.programs.sponsorship.enabled };
  return out;
}

// ------------------------------------------------------------------ shops (retailers)
async function createShop(account, b = {}) {
  const cfg = await getConfig(); if (!cfg.enabled) throw err(404, 'Kostoma is not open yet.');
  if (account.quick) throw err(403, 'Finish your account (your name and a password) before you open a shop.');
  const name = String(b.name || '').trim(); if (name.length < 2 || name.length > 60) throw err(422, 'Enter the shop name.');
  const country = String(b.country || 'GH').toUpperCase(); if (!cfg.countries[country]) throw err(422, 'Choose Ghana or Nigeria.');
  const kind = b.kind === 'pharmacy' ? 'pharmacy' : 'store'; const licence = String(b.licence || '').trim().slice(0, 40); if (kind === 'pharmacy' && licence.length < 3) throw err(422, 'Enter your pharmacy licence or registration number.');
  const w = b.wallet || {}; const num = dial(w.number); if (!validPhone(num)) throw err(422, 'Enter the shop\'s mobile money number.');
  const wname = String(w.name || '').trim(); if (wname.length < 2) throw err(422, 'Enter the name registered on that wallet.');
  if ((await allOf(SHOP)).some((s) => s.ownerId === String(account._id) && s.name.toLowerCase() === name.toLowerCase())) throw err(409, 'You already registered a shop with that name.');
  const s = { id: rid('shp'), kind, licence, ownerId: String(account._id), ownerPhone: account.phone || null, name, area: String(b.area || '').trim().slice(0, 80), country, wallet: { provider: String(w.provider || 'MoMo').slice(0, 20), number: num, name: wname },
    status: cfg.shopApproval === 'auto' ? 'active' : 'pending', cashout: { enabled: false }, stats: { sales: 0, volume: 0, rewards: 0 }, createdAt: now() };
  s.groups = b.groups ? await require('./kostomaGroups').resolve(b.groups) : [];
  s.inventory = []; let seeded = null; if (Array.isArray(b.items) && b.items.length) seeded = await require('./kostomaInventory').seedShop(s, b.items);
  await saveShop(s); return { ...shopView(s), groups: await require('./kostomaGroups').groupsOf(s.groups), ...(seeded ? { itemsAdded: seeded.added, itemsSkipped: seeded.skipped } : {}) };
}
/** The owner updates the shop's details. A new wallet number sends a manually approved shop back for approval, because it is where the money goes. */
async function updateShop(account, id, b = {}) {
  const s = await shopOwned(account, id); const cfg = await getConfig(); const before = { name: s.name, area: s.area, wallet: { ...s.wallet } };
  if (b.name !== undefined) { const n = String(b.name).trim(); if (n.length < 2 || n.length > 60) throw err(422, 'Enter the shop name.'); s.name = n; }
  if (b.area !== undefined) s.area = String(b.area).trim().slice(0, 80);
  if (b.kind !== undefined) { s.kind = b.kind === 'pharmacy' ? 'pharmacy' : 'store'; }
  if (b.licence !== undefined) s.licence = String(b.licence).trim().slice(0, 40);
  if (b.payPartner !== undefined) { const ch = await require('./payPartners').paymentChoices(); if (b.payPartner !== 'auto' && !ch.choices.some((x) => x.id === b.payPartner)) throw err(422, 'That payment option is not available.'); s.payPartner = b.payPartner; }
  if (s.kind === 'pharmacy' && (s.licence || '').length < 3) throw err(422, 'Enter your pharmacy licence or registration number.');
  let walletChanged = false;
  if (b.wallet) {
    const num = b.wallet.number !== undefined && !String(b.wallet.number).includes('•') ? dial(b.wallet.number) : s.wallet.number; if (!validPhone(num)) throw err(422, 'Enter the shop\'s mobile money number.');
    const wname = b.wallet.name !== undefined ? String(b.wallet.name).trim() : s.wallet.name; if (wname.length < 2) throw err(422, 'Enter the name registered on that wallet.');
    const prov = b.wallet.provider !== undefined ? String(b.wallet.provider).slice(0, 20) : s.wallet.provider;
    walletChanged = num !== s.wallet.number || wname !== s.wallet.name || prov !== s.wallet.provider; s.wallet = { ...s.wallet, number: num, name: wname, provider: prov };
  }
  (s.changes = s.changes || []).push({ at: now(), by: String(account._id), before, walletChanged });
  let note = 'Saved.';
  if (walletChanged && cfg.shopApproval === 'manual' && s.status === 'active') { s.status = 'pending'; note = 'Saved. Because the wallet changed, the shop waits for approval again before new vouchers.'; }
  await saveShop(s); if (walletChanged && s.ownerPhone) await tell(s.ownerPhone, 'Kostoma', `The payment wallet for ${s.name} was changed to ${s.wallet.provider} ${mask(s.wallet.number)}. If this was not you, contact HNN now.`);
  return { ...shopView(s), note };
}
/** What "Click to Pay" uses at this shop: HNN's default, or a partner the owner picked. */
async function payOptions(account, id) { const s = await shopOwned(account, id); const ch = await require('./payPartners').paymentChoices(); const P2 = require('./payPartners').LIST; return { current: s.payPartner || 'auto', defaultName: P2[ch.default].name, choices: ch.choices }; }
/** Master Control edits any shop: details, the wallet (in full), status, list-only, and the payment option. */
async function adminShop(id) { const s = await store.settings.get(SHOP + id); if (!s) throw err(404, 'shop_not_found'); const ch = await require('./payPartners').paymentChoices({ includePreview: true }); return { ...shopView(s), wallet: { ...s.wallet }, ownerPhone: s.ownerPhone || s.claimPhone || null, payPartner: s.payPartner || 'auto', payChoices: ch.choices, payDefault: ch.default }; }
async function adminUpdateShop(id, b = {}) {
  const s = await store.settings.get(SHOP + id); if (!s) throw err(404, 'shop_not_found');
  if (b.name !== undefined) { const n = String(b.name).trim(); if (n.length < 2 || n.length > 60) throw err(422, 'Enter the shop name.'); s.name = n; }
  if (b.area !== undefined) s.area = String(b.area).trim().slice(0, 80);
  if (b.kind !== undefined) s.kind = b.kind === 'pharmacy' ? 'pharmacy' : 'store';
  if (b.licence !== undefined) s.licence = String(b.licence).trim().slice(0, 40);
  if (b.inventoryOnly !== undefined) s.inventoryOnly = !!b.inventoryOnly;
  if (b.payPartner !== undefined) { if (!['auto', ...Object.keys(require('./payPartners').LIST).filter((k2) => require('./payPartners').LIST[k2].kind === 'payment')].includes(b.payPartner)) throw err(422, 'Unknown payment option.'); s.payPartner = b.payPartner; }
  let walletChanged = false;
  if (b.wallet) { const num = b.wallet.number !== undefined ? dial(b.wallet.number) : s.wallet.number; if (!validPhone(num)) throw err(422, 'Enter a valid wallet number.'); const wn = b.wallet.name !== undefined ? String(b.wallet.name).trim() : s.wallet.name; if (wn.length < 2) throw err(422, 'Enter the name on the wallet.'); const pv2 = b.wallet.provider !== undefined ? String(b.wallet.provider).slice(0, 20) : s.wallet.provider; walletChanged = num !== s.wallet.number || wn !== s.wallet.name || pv2 !== s.wallet.provider; s.wallet = { provider: pv2, number: num, name: wn }; }
  if (b.status !== undefined) { if (!['active', 'pending', 'suspended'].includes(b.status)) throw err(422, 'Unknown status.'); s.status = b.status; }
  (s.changes = s.changes || []).push({ at: now(), by: 'master_control', walletChanged }); await saveShop(s);
  if (walletChanged && s.ownerPhone) await tell(s.ownerPhone, 'Kostoma', `HNN changed the payment wallet for ${s.name} to ${s.wallet.provider} ${mask(s.wallet.number)}. Contact HNN if this is not expected.`);
  return adminShop(id);
}
async function myShops(account) { const all = await allOf(SHOP); for (const s of all) await claimIfOwner(s, account); const G = require('./kostomaGroups'); return Promise.all(all.filter((s) => s.ownerId === String(account._id)).map(async (s) => ({ ...shopView(s), groups: await G.groupsOf(s.groups) }))); }
async function setShopOptions(account, id, b = {}) {
  const s = await shopOwned(account, id); const cfg = await getConfig();
  if (b.cashout && b.cashout.enabled !== undefined) {
    if (b.cashout.enabled && !cfg.programs.cashout.enabled) throw err(403, 'Cash-out points are not offered yet.');
    if (b.cashout.enabled && s.status !== 'active') throw err(409, 'The shop must be approved first.');
    s.cashout = { enabled: !!b.cashout.enabled };
  }
  await saveShop(s); return shopView(s);
}
async function approveShop(id, { approve = true, reason } = {}) {
  const s = await store.settings.get(SHOP + id); if (!s) throw err(404, 'shop_not_found'); s.status = approve ? 'active' : 'suspended'; s.reason = approve ? null : String(reason || '').slice(0, 200); await saveShop(s);
  if (s.ownerPhone) await tell(s.ownerPhone, 'Kostoma', approve ? `${s.name} is approved. You can now give vouchers.` : `${s.name} was not approved.${s.reason ? ' ' + s.reason : ''}`); return shopView(s);
}

// ------------------------------------------------------------------ vouchers
function consentText(v, auto) {
  return `I agree to a mobile-money loan of ${v.currency} ${v.amount.toFixed(2)} from ${v.lender}. It is paid into my wallet and locked for this purchase only: it can only be paid to ${v.shop.name} for the goods listed. ${auto ? 'The shop confirming hand-over ends the transaction and pays the shop.' : 'I give the final approval before the shop is paid.'} I will repay ${v.currency} ${(v.totalRepay || v.amount).toFixed(2)}${v.ratePct ? ` (the loan plus ${v.ratePct}% interest, ${v.currency} ${(v.interest || 0).toFixed(2)})` : ''} within ${v.tenorDays} days. Kostoma shares this request and my phone number with the lender to assess it.`;
}
async function createOffer(account, b = {}) {
  const cfg = await getConfig(); if (!cfg.enabled) throw err(404, 'Kostoma is not open yet.');
  const shop = await shopOwned(account, b.shopId); if (shop.status !== 'active') throw err(409, 'The shop must be approved before it can give vouchers.');
  const phone = dial(b.customerPhone); if (!validPhone(phone)) throw err(422, 'Enter the customer\'s mobile number.');
  const selfTest = phone === shop.wallet.number || phone === shop.ownerPhone;
  if (selfTest && !(cfg.superAdmins || []).includes(phone)) throw err(422, 'A shop cannot give a voucher to its own number.');
  if (await outreach.isSuppressed(phone)) throw err(409, 'That customer has asked not to be contacted.');
  const inv = new Map((shop.inventory || []).map((x) => [x.id, x]));
  const items = (Array.isArray(b.items) ? b.items : []).map((i0) => { if (i0.inventoryId) { const x = inv.get(i0.inventoryId); if (!x) throw err(422, 'One of the items is no longer on your list. Refresh and try again.'); return { ...i0, name: x.name, category: x.category, price: x.price, brand: x.brand }; } if (shop.inventoryOnly) throw err(422, 'This shop can only offer items from its list. Pick items from your list.'); return i0; }).map((i) => ({ name: String(i.name || '').trim().slice(0, 60), category: String(i.category || ''), qty: Math.max(1, Math.round(Number(i.qty) || 1)), price: round2(i.price), brand: String(i.brand || '').trim().slice(0, 40) }));
  if (!items.length || items.length > 15) throw err(422, 'List between 1 and 15 items.');
  for (const i of items) {
    if (!i.name) throw err(422, 'Every item needs a name.'); if (!CATEGORIES[i.category]) throw err(422, `Choose a category for ${i.name}.`);
    if (!(i.price > 0)) throw err(422, `Enter the price of ${i.name}.`); { const m = itemRule(i, shop); if (m) throw err(422, m); } if (BLOCKED.test(i.name) || BLOCKED.test(i.brand)) throw err(422, `${i.name}: vouchers cannot be used for alcohol, tobacco, betting, airtime or cash. Kostoma is for everyday needs.`);
  }
  const amount = round2(items.reduce((a, i) => a + i.price * i.qty, 0)); const c = cfg.countries[shop.country];
  if (amount < c.min) throw err(422, `The smallest voucher is ${c.currency} ${c.min}.`);
  const existing = await vouchersOfCustomer(phone); const pass = passportOf(existing, shop.country, cfg);
  if (amount > pass.ceiling) throw err(422, `This customer's limit is ${c.currency} ${pass.ceiling} for now (${pass.level} level). Reduce the basket.`);
  if (existing.filter((v) => !TERMINAL.includes(v.status)).length >= cfg.maxOpenPerCustomer) throw err(409, 'This customer already has the most open vouchers allowed. They can take more once those are repaid.');
  const terms = await require('./creditTerms').consumerTerms('kostoma', amount, shop);
  let no = ''; for (let i = 0; i < 20; i++) { no = `KST-${crypto.randomInt(100000, 1000000)}`; if (!(await store.settings.get(NO + no))) break; }
  const v = { id: rid('kv'), voucherNo: no, status: 'offered', shop: { id: shop.id, name: shop.name, ownerPhone: shop.ownerPhone, wallet: { provider: shop.wallet.provider, number: shop.wallet.number, name: shop.wallet.name } }, country: shop.country, currency: c.currency,
    customer: { phone, name: String(b.customerName || '').trim().slice(0, 60) }, items, amount, tenorDays: terms.tenorDays, ratePct: terms.ratePct, interest: terms.interest, totalRepay: terms.totalRepay, lender: cfg.lender.name, autoOffered: !!(c.autoAllowed && c.termination === 'auto'), expiresAt: new Date(Date.now() + cfg.offerTtlHours * 3600000).toISOString(), repayments: [], history: [], createdAt: now() };
  if (selfTest) v.selfTest = true; if (b.basketId) v.basketId = b.basketId;
  v.viewToken = crypto.randomBytes(12).toString('base64url'); addEvent(v, 'offered'); await saveV(v); await store.settings.set(NO + no, { id: v.id }); await store.settings.set(VTOK + v.viewToken, v.id);
  const acct = await accounts.byPhone(phone);
  await sms(phone, `${shop.name} offers you a Kostoma voucher ${no} for ${c.currency} ${amount.toFixed(2)}. See it and accept or decline here: ${appUrl()}/#/o/${v.viewToken}${await ussdHint()}. Valid ${cfg.offerTtlHours} hours.`);
  if (acct) await accounts.notifyPhone(phone, { title: 'Kostoma', message: `${shop.name} offers voucher ${no} for ${c.currency} ${amount.toFixed(2)}.`, kind: 'kostoma', ref: no }).catch(() => {});
  return shopSideView(v);
}
function shopSideView(v) { return { payment: v.payment || null, ratePct: v.ratePct || null, interest: v.interest || null, totalRepay: v.totalRepay || null, tenorDays: v.tenorDays, id: v.id, voucherNo: v.voucherNo, status: v.status, shop: v.shop.name, customer: { name: v.customer.name, phone: mask(v.customer.phone) }, items: v.items, amount: v.amount, currency: v.currency, termination: v.termination || null, expiresAt: v.expiresAt, history: v.history, nextStep: shopNext(v), createdAt: v.createdAt }; }
function shopNext(v) {
  return { payment_claimed: `The customer says they paid by ${v.payment && v.payment.method === 'cash' ? 'cash' : 'mobile money'}. Check you received it, then mark it paid.`, paid: `Paid ${v.payment && v.payment.method === 'cash' ? 'in cash' : 'by mobile money'}${v.payment && v.payment.gateway ? ` through ${v.payment.via} (reference ${v.payment.reference})` : ''}.`, offered: 'Waiting for the customer to choose: credit, mobile money or cash.', accepted: 'Waiting for the lender.', submitted: 'Waiting for the lender.', approved: 'The lender approved. Waiting for the funds to reach the customer\'s wallet.',
    funded: v.termination === 'auto' ? 'Funds are locked in the customer\'s wallet. Hand over the goods, then press "Goods handed over".' : 'Funds are locked in the customer\'s wallet. Hand over the goods; the customer then approves your payment.',
    released: 'You have been paid to your merchant wallet.', closed: 'Repaid. Thank you.', declined: 'The lender declined.', cancelled: 'Cancelled.', expired: 'Expired.', reversed: 'The customer did not approve in time. The loan was returned.', defaulted: 'Not repaid.', disputed: 'The customer raised a problem. It is under review.' }[v.status] || '';
}
const lenderName = (v) => (typeof v.lender === 'string' ? v.lender : (v.lender && v.lender.name) || null);
function customerView(v) {
  return { lenderPartner: v.lenderPartner || null, lenderName: v.lenderPartner ? lenderName(v) : null, demo: !!v.demo, gateway: v.status === 'offered' && v.gateway ? { partner: v.gateway.partner, name: v.gateway.name, status: v.gateway.status, message: v.gateway.message, phone: v.gateway.phone, simulated: v.gateway.simulated } : null, payDirect: ['offered', 'payment_claimed'].includes(v.status) ? { wallet: { provider: v.shop.wallet.provider, number: v.shop.wallet.number, name: v.shop.wallet.name }, amount: v.amount, reference: v.voucherNo } : null, payment: v.payment || null, ratePct: v.ratePct || null, interest: v.interest || null, totalRepay: v.totalRepay || null, id: v.id, voucherNo: v.voucherNo, status: v.status, shop: v.shop.name, shopWallet: { provider: v.shop.wallet.provider, number: mask(v.shop.wallet.number), name: v.shop.wallet.name }, items: v.items, amount: v.amount, currency: v.currency, tenorDays: v.tenorDays, termination: v.termination || null,
    consentText: v.status === 'offered' ? consentText(v, false) : (v.consent && v.consent.text) || null, autoText: v.status === 'offered' && v.autoOffered ? consentText(v, true) : null, expiresAt: v.expiresAt, locked: v.status === 'funded' ? { destination: v.shop.name, purpose: [...new Set(v.items.map((i) => CATEGORIES[i.category]))] } : null,
    repayments: v.repayments, history: v.history, createdAt: v.createdAt, nextStep: customerNext(v) };
}
function customerNext(v) {
  return { payment_claimed: `Waiting for ${v.shop.name} to confirm your ${v.payment && v.payment.method === 'cash' ? 'cash' : 'mobile money'} payment.`, paid: `Paid${v.payment && v.payment.method === 'cash' ? ' in cash' : ' by mobile money'}${v.payment && v.payment.gateway ? ` through ${v.payment.via}` : ''}. No loan.`, offered: 'Choose how to pay: on credit, by mobile money or in cash.', accepted: 'The lender is checking your request.', submitted: 'The lender is checking your request.', approved: 'Approved. The loan is on its way to your wallet.',
    funded: v.termination === 'auto' ? 'The loan is locked in your wallet for this shop. It is paid to the shop when the shop confirms hand-over.' : 'Collect your goods, then approve the payment to the shop with your release code.', released: 'The shop has been paid. Repay on time to raise your limit.', closed: 'Fully repaid. Your limit may now be higher.', declined: 'The lender declined this request.', cancelled: 'Cancelled.', expired: 'This offer expired.', reversed: 'You did not approve in time, so the loan was returned.', defaulted: 'This voucher was not repaid.', disputed: 'Your problem is being reviewed.' }[v.status] || '';
}
const ownV = async (account, id) => { const v = await store.settings.get(VCH + id); if (!v || v.customer.phone !== account.phone) throw err(404, 'voucher_not_found'); return v; };
const shopV = async (account, id) => { const v = await store.settings.get(VCH + id); if (!v) throw err(404, 'voucher_not_found'); await shopOwned(account, v.shop.id); return v; };
/** The customer's view plus the payment and credit partners they may use on this offer (Master Control decides; a preview link can show more). */
async function withPartners(v, pv) { const view = customerView(v); const o = await require('./payPartners').options(v, pv).catch(() => null); if (o) view.partners = o; return view; }
async function myVouchers(account) { return Promise.all((await allOf(VCH)).filter((v) => v.customer.phone === account.phone).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).map((v) => withPartners(v))); }
async function getMine(account, id) { return withPartners(await ownV(account, id)); }
async function shopVouchers(account, shopId) { await shopOwned(account, shopId); return (await allOf(VCH)).filter((v) => v.shop.id === shopId).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).map(shopSideView); }
async function getShopVoucher(account, id) { return shopSideView(await shopV(account, id)); }
async function cancelOffer(account, id) { const v = await shopV(account, id); if (v.status !== 'offered') throw err(409, 'Only an offer the customer has not accepted can be cancelled.'); v.status = 'cancelled'; addEvent(v, 'cancelled'); await saveV(v); return shopSideView(v); }

let _post = (url, body, headers) => new Promise((resolve, reject) => {
  const u = new URL(url); const lib = u.protocol === 'https:' ? https : http; const data = JSON.stringify(body);
  const rq = lib.request({ method: 'POST', hostname: u.hostname, port: u.port || undefined, path: u.pathname + u.search, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...headers }, timeout: 12000 }, (res) => { res.resume(); res.on('end', () => resolve({ status: res.statusCode })); });
  rq.on('timeout', () => rq.destroy(new Error('timeout'))); rq.on('error', reject); rq.end(data);
});
function _setPostImplForTests(fn) { _post = fn || _post; }
function packet(v) { return { applicationNo: v.voucherNo, amount: v.amount, currency: v.currency, tenorDays: v.tenorDays, ratePct: v.ratePct || null, interest: v.interest || null, totalRepay: v.totalRepay || null, customer: { phone: v.customer.phone, name: v.customer.name }, merchant: { name: v.shop.name, wallet: v.shop.wallet.number, walletName: v.shop.wallet.name }, purpose: [...new Set(v.items.map((i) => CATEGORIES[i.category]))], items: v.items, destination: 'locked to merchant wallet', termination: v.termination, consent: v.consent && { at: v.consent.at, textVersion: v.consent.textVersion }, passport: v.passport }; }
async function accept(account, id, { agree, auto, ip, lender, pv } = {}) {
  const v = await ownV(account, id); const cfg = await getConfig();
  if (v.status !== 'offered') throw err(409, 'This voucher is not waiting for you.'); if (Date.now() > Date.parse(v.expiresAt)) { v.status = 'expired'; addEvent(v, 'expired'); await saveV(v); throw err(410, 'This offer expired.'); }
  if (!agree || agree === 'false') throw err(422, 'Please agree to continue.');
  if (cfg.requireVerifiedPhone && !account.phoneVerified && !account.phone_verified) throw err(403, 'Please verify your phone number first.');
  // Light accounts (signed in with an SMS code only) stay within the first-time limits, like customers on an SMS link.
  if (account.quick && !v.demo) { const g = guestRoom(await vouchersOfCustomer(v.customer.phone), v, cfg); if (!g.ok) throw err(403, g.reason.replace(/Create a free account/g, 'Finish your account').replace('need a free account', 'need a full account')); v.guest = true; }
  if (lender && lender !== 'default') { const ch = await require('./payPartners').creditChoice(v, String(lender), pv); v.lender = ch.name; v.lenderPartner = ch.id; v.ratePct = ch.ratePct; v.interest = ch.interest; v.totalRepay = ch.totalRepay; v.tenorDays = ch.tenorDays; }
  if (v.gateway) v.gateway = null;
  const c = cfg.countries[v.country]; const wantsAuto = !!auto && auto !== 'false'; if (wantsAuto && !(c.autoAllowed && c.termination === 'auto')) throw err(422, 'Automatic payment to the shop is not available yet. You will approve it yourself.');
  v.termination = c.autoAllowed && c.termination === 'auto' ? (wantsAuto ? 'auto' : 'semi') : 'semi';
  v.consent = { at: now(), textVersion: TEXT_VERSION, text: consentText(v, v.termination === 'auto'), ipHash: sha(ip || '').slice(0, 16) };
  v.status = 'submitted'; v.passport = passportOf(await vouchersOfCustomer(v.customer.phone), v.country, cfg); addEvent(v, 'accepted'); addEvent(v, 'submitted'); v.lenderPush = { pushed: false };
  const target = await lenderOf(v, cfg);
  if (target.pushUrl) {
    const body = { event: 'application', packet: packet(v), callbacks: await hookUrls() };
    try { const r = await _post(target.pushUrl, body, await signed(target, body)); v.lenderPush = { pushed: r.status >= 200 && r.status < 300, httpStatus: r.status, at: now() }; if (!v.lenderPush.pushed) addEvent(v, 'push_failed', String(r.status)); }
    catch (_e) { v.lenderPush = { pushed: false, error: 'unreachable', at: now() }; addEvent(v, 'push_failed', 'unreachable'); }
  }
  await saveV(v); if (v.shop.ownerPhone) await tell(v.shop.ownerPhone, 'Kostoma', `${first(v.customer.name) || mask(v.customer.phone)} accepted voucher ${v.voucherNo}. Waiting for ${v.lenderPartner ? v.lender : 'the lender'}.`, v.voucherNo);
  // A credit partner in test mode decides at once, so a preview shows the whole journey (approval, funds locked, release code).
  if (target.simulate && target.autoApprove) { await recordDecision({ applicationNo: v.voucherNo, decision: 'approved', reference: 'sim-partner' }); await recordFunded({ applicationNo: v.voucherNo, reference: 'sim-partner' }); return customerView(await store.settings.get(VCH + v.id)); }
  return customerView(v);
}
/** Where lender messages go: the credit partner the customer chose, or the standard Kostoma lender. */
async function lenderOf(v, cfg) { if (v.demo) return { pushUrl: '', signingSecret: null, simulate: true, autoApprove: true }; const t = await require('./payPartners').lenderTarget(v); if (t) return { pushUrl: t.pushUrl, signingSecret: t.signingSecret, simulate: t.connection === 'simulate', autoApprove: t.autoApprove }; return { pushUrl: (cfg || await getConfig()).lender.pushUrl, signingSecret: null, simulate: false, autoApprove: false }; }
async function signed(target, body) { return { 'x-kostoma-signature': `sha256=${crypto.createHmac('sha256', target.signingSecret || await secret()).update(JSON.stringify(body)).digest('hex')}` }; }
async function declineOffer(account, id) { const v = await ownV(account, id); if (v.status !== 'offered') throw err(409, 'This voucher is not waiting for you.'); v.status = 'declined'; v.declineReason = 'customer'; addEvent(v, 'declined_by_customer'); await saveV(v); return customerView(v); }

// ------------------------------------------------------------------ offers opened from the text message (no account needed to look)
// The SMS link carries a private token. Anyone holding it can SEE the offer; accepting needs a code texted to the customer's
// phone. People without an account can accept up to a limit (amount and number), then they create a free account.
const ussdHint = async () => { try { const u = await require('./ussdHub').getConfig(); return u.enabled && u.serviceCode && u.products.kostoma ? ` No data? Dial ${u.serviceCode}.` : ''; } catch (_e) { return ''; } };
async function byViewToken(t) { const id = await store.settings.get(VTOK + String(t || '')); const v = id && await store.settings.get(VCH + id); if (!v) throw err(404, 'This link is not valid.'); return v; }
async function guestView(t, pv) {
  const v = await byViewToken(t); const cfg = await getConfig(); const acct = await accounts.byPhone(v.customer.phone).catch(() => null); const g = guestRoom(await vouchersOfCustomer(v.customer.phone), v, cfg);
  return { ...(await withPartners(v, pv)), phoneHint: mask(v.customer.phone), hasAccount: !!acct, guest: { allowed: !!acct || g.ok, reason: acct ? null : g.reason, maxAmount: g.maxAmount, maxAccepted: cfg.guest.maxAccepted } };
}
function guestRoom(all, v, cfg) {
  const maxAmount = (cfg.guest.maxAmount || {})[v.country] || 0; const used = all.filter((x) => x.guest && !['offered', 'declined', 'cancelled', 'expired'].includes(x.status)).length;
  if (!cfg.guest.enabled) return { ok: false, maxAmount, reason: 'Create a free account to accept offers.' };
  if (v.amount > maxAmount) return { ok: false, maxAmount, reason: `Offers above ${v.currency} ${maxAmount} need a free account.` };
  if (used >= cfg.guest.maxAccepted) return { ok: false, maxAmount, reason: `You have used your ${cfg.guest.maxAccepted} offers without an account. Create a free account to continue.` };
  return { ok: true, maxAmount };
}
async function guestCode(t) { const v = await byViewToken(t); const r = await require('./savingsPlans').startVerification(v.customer.phone); return { sent: !!r.sent, to: mask(v.customer.phone), ...(r.codeSandbox ? { codeSandbox: r.codeSandbox } : {}) }; }
async function guestAccept(t, { code, agree, ip, lender, pv } = {}) {
  const v = await byViewToken(t); const cfg = await getConfig(); const acct = await accounts.byPhone(v.customer.phone).catch(() => null);
  if (!acct) { const g = guestRoom(await vouchersOfCustomer(v.customer.phone), v, cfg); if (!g.ok) throw err(403, g.reason); }
  await require('./savingsPlans').checkVerification(v.customer.phone, code);
  if (!acct) { v.guest = true; await saveV(v); }
  await accept({ phone: v.customer.phone, phoneVerified: true }, v.id, { agree, ip, lender, pv }); return guestView(t, pv);
}
async function guestDecline(t) { const v = await byViewToken(t); await declineOffer({ phone: v.customer.phone }, v.id); return guestView(t); }
async function guestRelease(t, { code } = {}) { const v = await byViewToken(t); await release({ phone: v.customer.phone }, v.id, { code }); return guestView(t); }
/** USSD and SMS: the network vouches for the number. Customers without an account stay within the first-time limits. */
async function acceptByPhone(phone, id) {
  const v = await store.settings.get(VCH + id); if (!v || v.customer.phone !== phone) throw err(404, 'voucher_not_found'); const cfg = await getConfig();
  const acct = await accounts.byPhone(phone).catch(() => null);
  if (!acct) { const g = guestRoom(await vouchersOfCustomer(phone), v, cfg); if (!g.ok) throw err(403, g.reason); v.guest = true; await saveV(v); }
  return accept({ phone, phoneVerified: true }, id, { agree: true, ip: 'ussd' });
}
/* ---- paying an offer directly, without a loan: mobile money to the shop's wallet, or cash at the counter.
 * The customer says how they paid; the shop confirms it received the money. HNN never holds it. */
const METHODS = ['momo', 'cash'];
async function claimPaid(v, method, via) {
  if (!METHODS.includes(method)) throw err(422, 'Choose mobile money or cash.');
  if (!['offered', 'payment_claimed'].includes(v.status)) throw err(409, 'This offer can no longer be paid directly.');
  if (v.demo) { await markPaid(v, { method, claimedAt: now(), confirmedAt: now(), via }, 'paid_direct', `Demo: HNN demo shop confirmed your ${method === 'cash' ? 'cash' : 'mobile money'} payment for ${v.voucherNo}. No real money moved.`); return v; }
  v.status = 'payment_claimed'; v.payment = { method, claimedAt: now(), via }; addEvent(v, 'payment_claimed', method); await saveV(v);
  if (v.shop.ownerPhone) await tell(v.shop.ownerPhone, 'Kostoma', `${first(v.customer.name) || mask(v.customer.phone)} says they paid ${v.currency} ${v.amount.toFixed(2)} ${method === 'cash' ? 'in cash' : 'by mobile money'} for ${v.voucherNo}. Check it, then mark it paid in My shop.`, v.voucherNo);
  return v;
}
async function payDirect(account, id, { method } = {}) { const v = await ownV(account, id); await claimPaid(v, method, 'app'); return customerView(v); }
async function guestPayDirect(t, { method } = {}) { const v = await byViewToken(t); await claimPaid(v, method, 'link'); return guestView(t); }
async function payDirectByPhone(phone, id, method) { const v = await store.settings.get(VCH + id); if (!v || v.customer.phone !== phone) throw err(404, 'voucher_not_found'); await claimPaid(v, method, 'ussd'); return customerView(v); }
async function undoClaim(account, id) { const v = await ownV(account, id); if (v.status !== 'payment_claimed') throw err(409, 'Nothing to undo.'); v.status = 'offered'; v.payment = null; addEvent(v, 'payment_claim_withdrawn'); await saveV(v); return withPartners(v); }
/** The shop confirms it received the money (also straight from an open offer, for cash at the counter). */
async function shopMarkPaid(account, id, { method } = {}) {
  const v = await shopV(account, id); if (!['offered', 'payment_claimed'].includes(v.status)) throw err(409, 'This offer cannot be marked paid now.');
  const m = METHODS.includes(method) ? method : (v.payment && v.payment.method) || 'cash';
  await markPaid(v, { ...(v.payment || {}), method: m, confirmedAt: now() }, 'paid_direct', `${v.shop.name} confirmed your ${m === 'cash' ? 'cash' : 'mobile money'} payment of ${v.currency} ${v.amount.toFixed(2)} (${v.voucherNo}). Thank you.`);
  return shopSideView(v);
}
async function markPaid(v, payment, event, customerText) {
  v.status = 'paid'; v.payment = payment; v.gateway = null; addEvent(v, event, payment.via && payment.gateway ? payment.via : payment.method); await saveV(v);
  const sh = await store.settings.get(SHOP + v.shop.id); if (sh) { sh.stats.sales += 1; sh.stats.volume = round2(sh.stats.volume + v.amount); await saveShop(sh); }
  await tell(v.customer.phone, 'Kostoma', customerText, v.voucherNo);
  if (v.basketId) { const b = await store.settings.get('kostoma:bsk:' + v.basketId); if (b) { b.paid = true; await store.settings.set('kostoma:bsk:' + v.basketId, b); } }
}
/* ---- paying through a payment partner (Paystack, Payaza): payPartners talks to the partner; these record the result. */
async function gatewayUpdate(v, g) { v.gateway = g; addEvent(v, g ? `gateway_${g.status}` : 'gateway_cleared', g ? g.name : undefined); await saveV(v); return v; }
async function gatewayPaid(v, { partner, name, reference, simulated }) {
  if (v.status === 'paid') return v; if (v.status !== 'offered') throw err(409, 'This offer can no longer be paid.');
  await markPaid(v, { method: 'momo', via: name, gateway: partner, reference, simulated: !!simulated, confirmedAt: now() }, 'paid_gateway', `Your payment of ${v.currency} ${v.amount.toFixed(2)} to ${v.shop.name} through ${name} is confirmed (${v.voucherNo}).${simulated ? ' Test mode: no real money moved.' : ''} Collect your goods.`);
  if (v.shop.ownerPhone) await tell(v.shop.ownerPhone, 'Kostoma', `${v.voucherNo} is paid: ${v.currency} ${v.amount.toFixed(2)} by mobile money through ${name} (reference ${reference}).${simulated ? ' Test mode: no real money moved.' : ''} Hand over the goods.`, v.voucherNo);
  return v;
}
const P = () => require('./payPartners');
const gw = { start: (v, b) => P().startPayment(v, b), otp: (v, b) => P().submitOtp(v, b), check: (v) => P().checkPayment(v), cancel: (v) => P().cancelPayment(v) };
async function gateway(account, id, action, b = {}) { if (!gw[action]) throw err(404, 'not_found'); const v = await ownV(account, id); await gw[action](v, b); return withPartners(await store.settings.get(VCH + v.id)); }
async function guestGateway(t, action, b = {}) { if (!gw[action]) throw err(404, 'not_found'); const v = await byViewToken(t); await gw[action](v, b); return guestView(t, b.pv); }
/* ---- demo offers for partner preview links: a sample basket at HNN's own demo shop, never counted towards limits. */
const DEMO_SHOP = 'shp_hnn_demo';
async function createDemoOffer(phone, days = 7) {
  const cfg = await getConfig(); let shop = await store.settings.get(SHOP + DEMO_SHOP);
  if (!shop) { shop = { id: DEMO_SHOP, kind: 'store', licence: '', ownerId: null, ownerPhone: null, name: 'HNN demo shop', area: 'Accra', country: 'GH', wallet: { provider: 'MoMo', number: OWNERS[0], name: 'HNN demo' }, status: 'active', cashout: { enabled: false }, stats: { sales: 0, volume: 0, rewards: 0 }, groups: [], inventory: [], demo: true, createdAt: now() }; await saveShop(shop); }
  const items = [{ name: 'Rice 5kg', category: 'food', qty: 1, price: 62.5, brand: '' }, { name: 'Bar soap', category: 'soap_hygiene', qty: 3, price: 8, brand: '' }];
  const amount = round2(items.reduce((a, i) => a + i.price * i.qty, 0)); const c = cfg.countries.GH; const terms = await require('./creditTerms').consumerTerms('kostoma', amount, shop);
  let no = ''; for (let i = 0; i < 20; i++) { no = `KST-${crypto.randomInt(100000, 1000000)}`; if (!(await store.settings.get(NO + no))) break; }
  const v = { id: rid('kv'), voucherNo: no, status: 'offered', demo: true, shop: { id: shop.id, name: shop.name, ownerPhone: null, wallet: { ...shop.wallet } }, country: 'GH', currency: c.currency, customer: { phone, name: '' }, items, amount, tenorDays: terms.tenorDays, ratePct: terms.ratePct, interest: terms.interest, totalRepay: terms.totalRepay, lender: cfg.lender.name, autoOffered: false, expiresAt: new Date(Date.now() + days * 86400000).toISOString(), repayments: [], history: [], createdAt: now() };
  v.viewToken = crypto.randomBytes(12).toString('base64url'); addEvent(v, 'offered', 'demo for a partner preview'); await saveV(v); await store.settings.set(NO + no, { id: v.id }); await store.settings.set(VTOK + v.viewToken, v.id); return v;
}
/** A demo offer to try (quick access and anyone who asks): one open demo per number at a time. */
async function demoFor(account) { const open = (await allOf(VCH)).find((v) => v.demo && v.customer.phone === account.phone && ['offered', 'submitted', 'funded', 'payment_claimed'].includes(v.status)); const v = open || await createDemoOffer(account.phone, 7); return withPartners(v); }
async function voucherById(id) { const v = await store.settings.get(VCH + id); if (!v) throw err(404, 'voucher_not_found'); return v; }
async function voucherByNo(no) { const r = await store.settings.get(NO + String(no || '').toUpperCase()); const v = r && await store.settings.get(VCH + r.id); if (!v) throw err(404, `No offer with number ${no}.`); return v; }
async function setSuperAdmin(phone, on, shopId) { const cfg = await getConfig(); if (shopId) { const sh = await store.settings.get(SHOP + shopId); if (!sh) throw err(404, 'shop_not_found'); phone = sh.ownerPhone || sh.claimPhone; } const ph = dial(phone); if (!validPhone(ph)) throw err(422, 'Enter a valid phone number.'); const list = new Set(cfg.superAdmins || []); if (on) list.add(ph); else list.delete(ph); await setConfig({ superAdmins: [...list] }); return { superAdmins: [...list] }; }

// ------------------------------------------------------------------ lender callbacks (secret path) and the sandbox simulator
const byNo = async (no) => { const r = await store.settings.get(NO + String(no || '').toUpperCase()); const v = r && await store.settings.get(VCH + r.id); if (!v) throw err(404, 'application_not_found'); return v; };
async function packetByNo(no) { return packet(await byNo(no)); }
const seen = async (key) => { if (await store.settings.get(REP + key)) return true; await store.settings.set(REP + key, { at: now() }); return false; };
async function recordDecision({ applicationNo, decision, approvedAmount, reference, reason } = {}) {
  const v = await byNo(applicationNo); if (!['submitted', 'approved'].includes(v.status)) throw err(409, `Voucher is ${v.status}.`);
  if (!['approved', 'declined'].includes(decision)) throw err(422, 'decision must be approved or declined');
  if (decision === 'declined') { v.status = 'declined'; v.declineReason = String(reason || '').slice(0, 200); addEvent(v, 'declined'); await saveV(v); await tell(v.customer.phone, 'Kostoma', `Voucher ${v.voucherNo} was not approved by the lender. You can still ask a relative or well-wisher to pay the shop for you: open Kostoma and choose Ask someone to help.`, v.voucherNo); if (v.shop.ownerPhone) await tell(v.shop.ownerPhone, 'Kostoma', `Voucher ${v.voucherNo} was not approved. Do not hand over goods on credit.`, v.voucherNo); return customerView(v); }
  const amt = approvedAmount === undefined ? v.amount : round2(approvedAmount); if (!(amt > 0) || amt > v.amount) throw err(422, `approvedAmount must be above zero and at most ${v.amount}`);
  if (v.status === 'approved') return customerView(v); v.approvedAmount = amt; v.status = 'approved'; v.lenderDecision = { reference: reference || null, at: now() }; addEvent(v, 'approved', String(amt)); await saveV(v); return customerView(v);
}
/** The lender has paid the loan into the customer's wallet. It is now locked to this shop. */
async function recordFunded({ applicationNo, reference } = {}) {
  const v = await byNo(applicationNo); if (v.status === 'funded') return customerView(v); if (v.status !== 'approved') throw err(409, `Voucher is ${v.status}.`);
  const code = String(crypto.randomInt(100000, 1000000)); v.status = 'funded'; v.fundedAt = now(); v.funding = { reference: reference || null, lockedTo: v.shop.wallet.number, amount: v.approvedAmount || v.amount };
  v.release = v.termination === 'auto' ? null : { codeHash: sha(code + v.voucherNo), attempts: 0, byDate: new Date(Date.now() + 0).toISOString() };
  const cfg = await getConfig(); if (v.release) v.release.byDate = new Date(Date.now() + cfg.releaseWindowHours * 3600000).toISOString();
  addEvent(v, 'funded', 'locked to merchant wallet'); await saveV(v);
  if (v.termination === 'auto') { await tell(v.customer.phone, 'Kostoma', `${v.currency} ${v.funding.amount.toFixed(2)} is locked in your wallet for ${v.shop.name}. It is paid when the shop confirms hand-over.`, v.voucherNo); }
  else await sms(v.customer.phone, `Kostoma: ${v.currency} ${v.funding.amount.toFixed(2)} is locked in your wallet for ${v.shop.name}. Collect your goods, then approve payment in the app with release code ${code}. Valid ${cfg.releaseWindowHours} hours. Never share this code before you have your goods.`);
  await accounts.notifyPhone(v.customer.phone, { title: 'Kostoma', message: `Funds locked for ${v.shop.name}. ${customerNext(v)}`, kind: 'kostoma', ref: v.voucherNo }).catch(() => {});
  if (v.shop.ownerPhone) await tell(v.shop.ownerPhone, 'Kostoma', `Voucher ${v.voucherNo} is funded. ${shopNext(v)}`, v.voucherNo); return customerView(v);
}
async function rewardsFor(v) {
  const cfg = await getConfig(); if (!cfg.programs.rewards.enabled) return 0; let total = 0;
  for (const r of cfg.programs.rewards.list.filter((x) => x.active && x.kind === 'volume_bonus' && v.amount >= x.minAmount)) {
    const vol = v.items.filter((i) => i.brand && i.brand.toLowerCase() === r.brand.toLowerCase()).reduce((a, i) => a + i.price * i.qty, 0); if (vol > 0) { const b = round2(vol * r.bonusPct / 100); total += b; await addReward(v.shop.id, { programId: r.id, name: r.name, voucherNo: v.voucherNo, amount: b }); }
  }
  return round2(total);
}
async function addReward(shopId, e) { const k = REW + shopId; const l = (await store.settings.get(k)) || { entries: [] }; l.entries.push({ at: now(), ...e }); await store.settings.set(k, l); const s = await store.settings.get(SHOP + shopId); if (s) { s.stats.rewards = round2(s.stats.rewards + e.amount); await saveShop(s); } }
async function rewardsOf(account, shopId) { await shopOwned(account, shopId); const l = (await store.settings.get(REW + shopId)) || { entries: [] }; const cfg = await getConfig(); return { enabled: cfg.programs.rewards.enabled, total: round2(l.entries.reduce((a, e) => a + e.amount, 0)), entries: l.entries.slice(-50).reverse(), programs: cfg.programs.rewards.enabled ? cfg.programs.rewards.list.filter((x) => x.active).map((x) => ({ name: x.name, kind: x.kind, brand: x.brand, bonusPct: x.bonusPct })) : [] }; }
/** Termination: the locked funds move from the customer's wallet to the shop's merchant wallet. */
async function terminate(v, how) {
  v.status = 'released'; v.settled = { at: now(), how, to: v.shop.wallet.number, amount: v.funding.amount, reference: `term:${v.voucherNo}` }; addEvent(v, 'released', how); v.release = null;
  const s = await store.settings.get(SHOP + v.shop.id); if (s) { s.stats.sales += 1; s.stats.volume = round2(s.stats.volume + v.funding.amount); await saveShop(s); }
  v.reward = await rewardsFor(v); await saveV(v);
  const tg = await lenderOf(v); if (tg.pushUrl) { try { const body = { event: 'terminated', applicationNo: v.voucherNo, amount: v.funding.amount, to: v.shop.wallet.number, how }; await _post(tg.pushUrl, body, await signed(tg, body)); } catch (_e) { addEvent(v, 'terminate_notice_failed'); await saveV(v); } }
  if (v.shop.ownerPhone) await tell(v.shop.ownerPhone, 'Kostoma', `${v.currency} ${v.funding.amount.toFixed(2)} for voucher ${v.voucherNo} has been paid to your merchant wallet.${v.reward ? ` Reward earned: ${v.currency} ${v.reward.toFixed(2)}.` : ''}`, v.voucherNo);
  await tell(v.customer.phone, 'Kostoma', `${v.shop.name} has been paid for voucher ${v.voucherNo}. Repay ${v.currency} ${(v.totalRepay || v.amount).toFixed(2)} within ${v.tenorDays} days.`, v.voucherNo);
}
/** Semi-automated termination: the customer's final approval, with the release code sent to them. */
async function release(account, id, { code } = {}) {
  const v = await ownV(account, id); if (v.status !== 'funded' || v.termination === 'auto') throw err(409, 'There is nothing to approve on this voucher.');
  if (Date.now() > Date.parse(v.release.byDate)) throw err(410, 'The approval window has passed. The loan will be returned.');
  if (v.release.attempts >= 5) throw err(429, 'Too many wrong codes. The loan will be returned if it is not approved in time.');
  if (sha(String(code || '').trim() + v.voucherNo) !== v.release.codeHash) { v.release.attempts += 1; await saveV(v); throw err(422, 'The release code is not correct.'); }
  await terminate(v, 'customer_approval'); return customerView(v);
}
/** Automated termination: only where the country is switched to it AND this customer agreed at acceptance. */
async function handover(account, id) {
  const v = await shopV(account, id); if (v.status !== 'funded') throw err(409, 'The funds are not in the customer\'s wallet yet.'); if (v.termination !== 'auto') throw err(409, 'This customer approves the payment themselves, with their release code.');
  const cfg = await getConfig(); const c = cfg.countries[v.country]; if (!(c.autoAllowed && c.termination === 'auto')) throw err(409, 'Automatic payment is switched off for this country. The customer approves instead.');
  v.autoWindowUntil = new Date(Date.now() + cfg.disputeHours * 3600000).toISOString(); await terminate(v, 'shop_handover'); return shopSideView(v);
}
async function dispute(account, id, { reason } = {}) {
  const v = await ownV(account, id); if (v.status !== 'released' || !v.autoWindowUntil) throw err(409, 'There is nothing to dispute on this voucher.'); if (Date.now() > Date.parse(v.autoWindowUntil)) throw err(410, 'The time to raise a problem has passed.');
  v.status = 'disputed'; v.dispute = { at: now(), reason: String(reason || '').slice(0, 300) }; addEvent(v, 'disputed'); await saveV(v); return customerView(v);
}
async function recordRepayment({ applicationNo, amount, reference, outstanding, event } = {}) {
  const v = await byNo(applicationNo);
  if (event === 'default') { if (v.status !== 'defaulted') { v.status = 'defaulted'; addEvent(v, 'defaulted'); await saveV(v); } return customerView(v); }
  if (!['released', 'repaying', 'disputed'].includes(v.status)) throw err(409, `Voucher is ${v.status}.`);
  const amt = round2(amount); if (!(amt > 0)) throw err(422, 'amount must be above zero'); if (reference && await seen(`${v.id}:${reference}`)) return customerView(v);
  v.repayments.push({ at: now(), amount: amt, reference: reference || null }); if (v.status === 'released') v.status = 'repaying';
  if (outstanding !== undefined && Number(outstanding) <= 0) {
    v.status = 'closed'; addEvent(v, 'closed'); const due = Date.parse(v.settled.at) + v.tenorDays * 86400000; v.onTime = Date.now() <= due; await saveV(v);
    if (v.onTime) { const cfg = await getConfig(); if (cfg.programs.rewards.enabled) for (const r of cfg.programs.rewards.list.filter((x) => x.active && x.kind === 'on_time_bonus' && v.amount >= x.minAmount)) await addReward(v.shop.id, { programId: r.id, name: r.name, voucherNo: v.voucherNo, amount: round2(v.amount * r.bonusPct / 100) }); }
    await tell(v.customer.phone, 'Kostoma', `Voucher ${v.voucherNo} is fully repaid. Your limit may now be higher.`, v.voucherNo); return customerView(v);
  }
  addEvent(v, 'repayment', String(amt)); await saveV(v); return customerView(v);
}

// ------------------------------------------------------------------ cash-out point (optional, per shop)
const cashRate = new Map();
async function cashoutRequest(account, shopId, { customerPhone, amount } = {}) {
  const s = await shopOwned(account, shopId); const cfg = await getConfig(); if (!cfg.programs.cashout.enabled || !s.cashout.enabled) throw err(403, 'This shop does not offer cash-out.');
  const phone = dial(customerPhone); if (!validPhone(phone)) throw err(422, 'Enter the customer\'s mobile number.'); if (phone === s.wallet.number || phone === s.ownerPhone) throw err(422, 'A shop cannot cash out its own number.');
  const amt = round2(amount); if (!(amt >= 1)) throw err(422, 'Enter the amount.');
  const today = (await allOf(CASH)).filter((c) => c.shopId === shopId && c.status === 'paid' && c.paidAt.slice(0, 10) === now().slice(0, 10)).reduce((a, c) => a + c.amount, 0);
  if (today + amt > cfg.programs.cashout.dailyLimit) throw err(422, `This shop's cash-out limit for today is ${cfg.programs.cashout.dailyLimit}. ${Math.max(0, cfg.programs.cashout.dailyLimit - today)} left.`);
  const code = String(crypto.randomInt(100000, 1000000)); const c = { id: rid('co'), shopId, shopName: s.name, customerPhone: phone, amount: amt, fee: round2(amt * cfg.programs.cashout.feePct / 100), codeHash: sha(code + shopId), attempts: 0, status: 'asked', createdAt: now(), expiresAt: new Date(Date.now() + 15 * 60000).toISOString() };
  await store.settings.set(CASH + c.id, c); await sms(phone, `Kostoma: ${s.name} asks to give you ${amt.toFixed(2)} in cash from your wallet. Only share code ${code} when you hold the cash. Valid 15 minutes. Voucher loan money cannot be cashed out.`);
  return { id: c.id, amount: c.amount, fee: c.fee, customer: mask(phone), expiresAt: c.expiresAt };
}
async function cashoutConfirm(account, shopId, id, { code } = {}) {
  const s = await shopOwned(account, shopId); const c = await store.settings.get(CASH + id); if (!c || c.shopId !== shopId) throw err(404, 'cashout_not_found'); if (c.status !== 'asked') throw err(409, `This cash-out is ${c.status}.`);
  if (Date.now() > Date.parse(c.expiresAt)) { c.status = 'expired'; await store.settings.set(CASH + id, c); throw err(410, 'This cash-out expired.'); }
  const k = `${shopId}:${id}`; const hits = (cashRate.get(k) || 0); if (hits >= 5) throw err(429, 'Too many wrong codes.');
  if (sha(String(code || '').trim() + shopId) !== c.codeHash) { cashRate.set(k, hits + 1); throw err(422, 'The customer\'s code is not correct.'); }
  c.status = 'paid'; c.paidAt = now(); await store.settings.set(CASH + id, c); await sms(c.customerPhone, `Kostoma: ${c.amount.toFixed(2)} was taken from your wallet and paid out in cash at ${s.name}.`);
  return { ok: true, amount: c.amount, fee: c.fee, reimbursedTo: mask(s.wallet.number), note: 'The shop\'s merchant wallet is reimbursed with the amount and the shop fee.' };
}

// ------------------------------------------------------------------ operator tools
async function listAll({ status, limit = 100 } = {}) { const out = []; for (const v of (await allOf(VCH)).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))) { if (status && v.status !== status) continue; out.push({ id: v.id, voucherNo: v.voucherNo, status: v.status, shop: v.shop.name, customer: mask(v.customer.phone), amount: v.amount, currency: v.currency, termination: v.termination, createdAt: v.createdAt }); if (out.length >= limit) break; } return { count: out.length, vouchers: out }; }
async function adminGet(id) { const v = await store.settings.get(VCH + id); if (!v) throw err(404, 'voucher_not_found'); const { release: _r, consent, ...rest } = v; return { ...rest, customer: { name: v.customer.name, phone: mask(v.customer.phone) }, consent: consent && { at: consent.at, textVersion: consent.textVersion } }; }
async function adminShops() { const sa = (await getConfig()).superAdmins || []; return { superAdmins: sa.map(mask), shops: (await allOf(SHOP)).map((s) => ({ ...shopView(s), ownerPhone: mask(s.ownerPhone), superAdmin: sa.includes(s.ownerPhone), groups: s.groups || [] })) }; }
/** Sandbox only: play the lender and the wallet provider. Actions: approve, decline, fund, repay, default. */
async function simulate(id, { action, amount } = {}) {
  const v = await store.settings.get(VCH + id); if (!v) throw err(404, 'voucher_not_found'); const no = v.voucherNo;
  if (action === 'approve') return recordDecision({ applicationNo: no, decision: 'approved', reference: 'sim' });
  if (action === 'decline') return recordDecision({ applicationNo: no, decision: 'declined', reason: 'Simulated decline' });
  if (action === 'fund') return recordFunded({ applicationNo: no, reference: 'sim' });
  if (action === 'repay') { const amt = amount === undefined ? v.amount : amount; const paid = v.repayments.reduce((a, r) => a + r.amount, 0) + Number(amt); return recordRepayment({ applicationNo: no, amount: amt, reference: `sim-${v.repayments.length + 1}`, outstanding: Math.max(0, round2(v.amount - paid)) }); }
  if (action === 'default') return recordRepayment({ applicationNo: no, event: 'default' });
  throw err(422, 'action must be approve, decline, fund, repay or default');
}
async function sweep() {
  let expired = 0; let reversed = 0; const cfg = await getConfig();
  for (const v of await allOf(VCH)) {
    if (v.status === 'offered' && Date.now() > Date.parse(v.expiresAt)) { v.status = 'expired'; addEvent(v, 'expired'); await saveV(v); expired++; }
    else if (v.status === 'funded' && v.release && Date.now() > Date.parse(v.release.byDate)) {
      v.status = 'reversed'; v.release = null; addEvent(v, 'reversed', 'customer did not approve in time'); await saveV(v); reversed++;
      const tg = await lenderOf(v, cfg); if (tg.pushUrl) { try { const body = { event: 'reversed', applicationNo: v.voucherNo }; await _post(tg.pushUrl, body, await signed(tg, body)); } catch (_e) { /* the lender sees it in the packet */ } }
      await tell(v.customer.phone, 'Kostoma', `Voucher ${v.voucherNo} was not approved in time, so the loan was returned.`, v.voucherNo); if (v.shop.ownerPhone) await tell(v.shop.ownerPhone, 'Kostoma', `Voucher ${v.voucherNo} was reversed. The customer did not approve in time, so you were not paid.`, v.voucherNo);
    }
  }
  return { expired, reversed };
}

module.exports = { demoFor, payOptions, adminShop, adminUpdateShop, gateway, guestGateway, gatewayUpdate, gatewayPaid, createDemoOffer, voucherById, voucherByNo, appUrl, consentFor: (v) => consentText(v, false), payDirect, guestPayDirect, payDirectByPhone, undoClaim, shopMarkPaid, updateShop, acceptByPhone, guestView, guestCode, guestAccept, guestDecline, guestRelease, setSuperAdmin, _internal: { shopCode, itemRule, PHARMACY_ONLY, err, now, round2, dial, validPhone, mask, sha, rid, allOf, shopOwned, tell, sms, BLOCKED, first }, CATEGORIES, getConfig, setConfig, rotateSecret, checkSecret, hookUrls, catalogue, createShop, myShops, setShopOptions, approveShop, createOffer, myVouchers, getMine, shopVouchers, getShopVoucher, cancelOffer, accept, declineOffer,
  recordDecision, recordFunded, recordRepayment, packetByNo, release, handover, dispute, rewardsOf, cashoutRequest, cashoutConfirm, listAll, adminGet, adminShops, simulate, sweep, _setPostImplForTests };
