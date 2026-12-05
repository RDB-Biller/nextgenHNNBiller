'use strict';

const crypto = require('crypto');
const store = require('../store');
const messaging = require('./messaging');
const savings = require('./savingsPlans');

/**
 * Security by Design: predetermined destination of funds.
 *
 * Health money (TrimesterSave / BirthPrep savings) is tagged with where it may go: the hospital and pharmacy network.
 *  - Locked channels: a partner bank or mobile money operator asks HNN before moving tagged money
 *    (check-transfer). Wallet <-> bank moves are allowed only on the saver's own locked path, and the only way out
 *    is to a hospital or pharmacy. Everything else is refused.
 *  - Hospital withdrawals ("hospital ATMs"): the saver asks in the app, sets a PIN, and gets a one-time code by text.
 *    The code works with the PIN, only at that hospital, for a few hours, through any channel the operator has
 *    switched on: a partner bank's ATMs, an ATM network or switch, or the hospital cashier.
 *  - Optional deposits: cash paid in at the hospital (cashier or ATM) is credited to the plan.
 *  - Offline mode: when digital payments are down, the operator switches it on; the apps say "withdraw cash at your
 *    hospital", and the cash limit can be raised.
 * HNN never holds the money. The bank, switch or hospital pays out the cash and settles with the plan's account.
 */
const CFG = 'secure:cfg'; const WD = 'secure:wd:'; const CODE = 'secure:code:'; const EDGE = 'secure:edge:'; const ETX = 'secure:etx:';
const err = (status, message) => Object.assign(new Error(message), { status });
const now = () => new Date().toISOString();
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const rid = (p) => `${p}_${crypto.randomBytes(6).toString('hex')}`;
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const CHANNELS = { bank_atm: 'Partner bank ATM', atm_switch: 'ATM network or switch', hospital_cashier: 'Hospital cashier' };
const allOf = async (prefix) => { const out = []; for (const k of await store.settings.keys(prefix)) { const v = await store.settings.get(k); if (v) out.push(v); } return out; };
const mask = (p) => (p ? String(p).replace(/^(\+?\d{4})\d+(\d{3})$/, '$1•••••$2') : '');

const DEFAULTS = () => ({
  enabled: false, offlineMode: false,
  locks: { walletToBank: true, bankToWallet: true, healthNetworkOnly: true },
  channels: {
    bank_atm: { enabled: false, name: 'Partner bank', secret: '' },
    atm_switch: { enabled: false, name: 'ATM network', secret: '' },
    hospital_cashier: { enabled: true, name: 'Hospital cashier' },
  },
  withdrawal: { codeTtlHours: 4, maxPerWithdrawal: 2000, offlineMaxPerWithdrawal: 3000, dailyMax: 3000 },
  deposits: { enabled: false, cashier: true, atm: true },
  terminals: [],
  emergency: { active: false, since: null, perSaverCap: 1000, reason: '' },
});
async function getConfig() {
  const s = (await store.settings.get(CFG)) || {}; const d = DEFAULTS(); const ch = {};
  for (const k of Object.keys(d.channels)) ch[k] = { ...d.channels[k], ...((s.channels || {})[k] || {}) };
  for (const k of ['bank_atm', 'atm_switch']) if (!ch[k].secret) ch[k].secret = crypto.randomBytes(18).toString('hex');
  return { ...d, ...s, locks: { ...d.locks, ...(s.locks || {}) }, channels: ch, withdrawal: { ...d.withdrawal, ...(s.withdrawal || {}) }, deposits: { ...d.deposits, ...(s.deposits || {}) }, terminals: s.terminals || [], emergency: { ...d.emergency, ...(s.emergency || {}) } };
}
const num = (v, label, lo, hi) => { const n = Number(v); if (!(n >= lo && n <= hi)) throw err(422, `${label} must be between ${lo} and ${hi}.`); return round2(n); };
async function setConfig(p = {}) {
  const c = await getConfig();
  for (const k of ['enabled', 'offlineMode']) if (p[k] !== undefined) c[k] = !!p[k];
  if (p.locks) for (const k of Object.keys(c.locks)) if (p.locks[k] !== undefined) c.locks[k] = !!p.locks[k];
  if (p.channels) for (const k of Object.keys(CHANNELS)) { const x = p.channels[k]; if (!x) continue; if (x.enabled !== undefined) c.channels[k].enabled = !!x.enabled; if (x.name !== undefined) c.channels[k].name = String(x.name).trim().slice(0, 60) || c.channels[k].name; }
  if (p.withdrawal) { const w = p.withdrawal; if (w.codeTtlHours !== undefined) c.withdrawal.codeTtlHours = num(w.codeTtlHours, 'Code life (hours)', 1, 72); for (const k of ['maxPerWithdrawal', 'offlineMaxPerWithdrawal', 'dailyMax']) if (w[k] !== undefined) c.withdrawal[k] = num(w[k], k, 1, 1000000); }
  if (p.emergency) {
    const e = p.emergency; if (e.perSaverCap !== undefined) c.emergency.perSaverCap = num(e.perSaverCap, 'Emergency cash per saver', 1, 1000000);
    if (e.reason !== undefined) c.emergency.reason = String(e.reason).slice(0, 200);
    if (e.active !== undefined && !!e.active !== c.emergency.active) { c.emergency.active = !!e.active; c.emergency.since = c.emergency.active ? now() : null; }
  }
  if (p.deposits) for (const k of Object.keys(c.deposits)) if (p.deposits[k] !== undefined) c.deposits[k] = !!p.deposits[k];
  if (p.terminals !== undefined) {
    if (!Array.isArray(p.terminals) || p.terminals.length > 500) throw err(422, 'terminals must be a list of at most 500');
    const tenants = new Set((await store.tenants.all()).map((t) => t.id));
    c.terminals = p.terminals.map((t) => { const id = String(t.id || '').trim().slice(0, 40); if (!id) throw err(422, 'Every terminal needs an id.'); if (!['bank_atm', 'atm_switch'].includes(t.channel)) throw err(422, `Terminal ${id}: choose bank_atm or atm_switch.`); if (!tenants.has(t.tenantId)) throw err(422, `Terminal ${id}: choose the hospital it stands in.`); return { id, channel: t.channel, tenantId: t.tenantId, label: String(t.label || '').slice(0, 60) }; });
  }
  await store.settings.set(CFG, c); return adminView(c);
}
async function rotateSecret(channel) { if (!['bank_atm', 'atm_switch'].includes(channel)) throw err(422, 'unknown channel'); const c = await getConfig(); c.channels[channel].secret = crypto.randomBytes(18).toString('hex'); await store.settings.set(CFG, c); return adminView(c); }
const adminView = (c) => ({ ...c, channels: Object.fromEntries(Object.entries(c.channels).map(([k, v]) => [k, { ...v, secret: v.secret ? '••••' + v.secret.slice(-4) : undefined, label: CHANNELS[k] }])) });
async function adminConfig(baseUrl) {
  const c = await getConfig(); await store.settings.set(CFG, c); const root = String(baseUrl || '').replace(/\/$/, '');
  return { config: adminView(c), hookUrls: Object.fromEntries(['bank_atm', 'atm_switch'].map((k) => [k, { redeem: `${root}/secure-cash-hooks/${k}/${c.channels[k].secret}/redeem`, deposit: `${root}/secure-cash-hooks/${k}/${c.channels[k].secret}/deposit`, checkTransfer: `${root}/secure-cash-hooks/${k}/${c.channels[k].secret}/check-transfer` }])) };
}
async function checkSecret(channel, given) { const c = await getConfig(); const s = c.channels[channel] && c.channels[channel].secret; if (!s) return false; const a = Buffer.from(String(given || '')); const b = Buffer.from(s); return a.length === b.length && crypto.timingSafeEqual(a, b); }
async function publicStatus() { const c = await getConfig(); return { enabled: c.enabled, offlineMode: c.offlineMode, channels: Object.entries(c.channels).filter(([, v]) => v.enabled).map(([k, v]) => ({ key: k, label: CHANNELS[k], name: v.name })), deposits: c.deposits.enabled, maxPerWithdrawal: c.offlineMode ? c.withdrawal.offlineMaxPerWithdrawal : c.withdrawal.maxPerWithdrawal, codeTtlHours: c.withdrawal.codeTtlHours, emergency: { active: c.emergency.active, since: c.emergency.since, perSaverCap: c.emergency.perSaverCap } }; }

// ------------------------------------------------------------------ balances
const open = (w) => w.status === 'issued' && Date.now() <= Date.parse(w.expiresAt);
async function withdrawalsOf(planNo) { return (await allOf(WD)).filter((w) => w.planNo === planNo); }
async function balanceOf(record) {
  const ws = await withdrawalsOf(record.planNo); const withdrawn = round2(ws.filter((w) => w.status === 'paid').reduce((a, w) => a + w.amount, 0)); const reserved = round2(ws.filter(open).reduce((a, w) => a + w.amount, 0));
  return { saved: round2(record.saved), withdrawn, reserved, available: Math.max(0, round2(record.saved - withdrawn - reserved)) };
}
const wView = (w) => ({ ref: w.ref, amount: w.amount, currency: w.currency, facility: w.facility, status: open(w) ? 'issued' : w.status === 'issued' ? 'expired' : w.status, channels: w.channels.map((k) => CHANNELS[k]), expiresAt: w.expiresAt, paidAt: w.paidAt || null, paidVia: w.paidVia ? CHANNELS[w.paidVia] : null, createdAt: w.createdAt });
async function savingsView(token) {
  const record = await savings.byTokenOrThrow(token); const st = await publicStatus();
  return { status: st, balance: await balanceOf(record), pinSet: !!(record.secure && record.secure.pinHash), withdrawals: (await withdrawalsOf(record.planNo)).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).slice(0, 20).map(wView), facility: record.facility };
}
/** Text a one-time code to the plan's own phone (the app never needs to know the number). */
async function sendPlanCode(token) { const record = await savings.byTokenOrThrow(token); const r = await savings.startVerification(record.patient.phone); return { sent: !!r.sent, sandbox: !!r.sandbox, to: mask(record.patient.phone), ...(r.codeSandbox ? { codeSandbox: r.codeSandbox } : {}) }; }
const validPin = (p) => /^\d{4,6}$/.test(String(p || ''));
const weak = (p) => /^(\d)\1+$/.test(p) || '0123456789'.includes(p) || '9876543210'.includes(p);
/** The saver sets (or changes) the PIN used with withdrawal codes. Needs a fresh code texted to the plan's phone. */
async function setPin(token, { code, pin } = {}) {
  const record = await savings.byTokenOrThrow(token); await savings.checkVerification(record.patient.phone, code);
  if (!validPin(pin) || weak(String(pin))) throw err(422, 'Choose a 4 to 6 digit PIN that is not a simple sequence like 1234 or 1111.');
  record.secure = { ...(record.secure || {}), pinHash: sha(`${record.planNo}|${pin}`), pinSetAt: now(), failed: 0 }; record.updatedAt = now(); await store.savingsPlans.update(record); return { ok: true };
}
const newCode = async () => { for (let i = 0; i < 30; i++) { const c = String(crypto.randomInt(10000000, 100000000)); if (!(await store.settings.get(CODE + c))) return c; } throw err(500, 'no_code'); };

/** The saver asks for cash at her hospital. Needs a code texted to her phone; returns the withdrawal, the code goes by text only. */
async function requestWithdrawal(token, { amount, code } = {}) {
  const c = await getConfig(); if (!c.enabled) throw err(404, 'Hospital withdrawals are not open yet.');
  if (c.emergency.active) throw err(409, 'Emergency mode: online withdrawals are paused. Go to your own hospital and withdraw with your PIN.');
  const channels = Object.keys(CHANNELS).filter((k) => c.channels[k].enabled); if (!channels.length) throw err(409, 'No withdrawal point is switched on yet.');
  const record = await savings.byTokenOrThrow(token); if (record.status === 'closed') throw err(409, 'This plan is closed.');
  if (!(record.secure && record.secure.pinHash)) throw err(409, 'Set your withdrawal PIN first.');
  await savings.checkVerification(record.patient.phone, code);
  return issueWithdrawal(record, amount);
}
async function issueWithdrawal(record, amount) {
  const c = await getConfig(); if (!c.enabled) throw err(404, 'Hospital withdrawals are not open yet.');
  if (c.emergency.active) throw err(409, 'Emergency mode: online withdrawals are paused. Go to your own hospital and withdraw with your PIN.');
  const channels = Object.keys(CHANNELS).filter((k) => c.channels[k].enabled); if (!channels.length) throw err(409, 'No withdrawal point is switched on yet.');
  const amt = round2(amount); const cap = c.offlineMode ? c.withdrawal.offlineMaxPerWithdrawal : c.withdrawal.maxPerWithdrawal;
  if (!(amt > 0)) throw err(422, 'Enter the amount you need.'); if (amt > cap) throw err(422, `The most you can take at once is GHS ${cap}.`);
  const bal = await balanceOf(record); if (amt > bal.available) throw err(422, `You have GHS ${bal.available.toFixed(2)} available.`);
  const today = (await withdrawalsOf(record.planNo)).filter((w) => (w.status === 'paid' || open(w)) && w.createdAt.slice(0, 10) === now().slice(0, 10)).reduce((a, w) => a + w.amount, 0);
  if (today + amt > c.withdrawal.dailyMax) throw err(422, `The daily limit is GHS ${c.withdrawal.dailyMax}.`);
  const otc = await newCode();
  const w = { id: rid('wd'), ref: `WD-${crypto.randomInt(100000, 1000000)}`, planNo: record.planNo, tenantId: record.tenantId, facility: record.facility, amount: amt, currency: 'GHS', codeHash: sha(otc), channels, status: 'issued', attempts: 0,
    expiresAt: new Date(Date.now() + c.withdrawal.codeTtlHours * 3600000).toISOString(), createdAt: now(), history: [{ at: now(), type: 'issued' }] };
  await store.settings.set(WD + w.id, w); await store.settings.set(CODE + otc, w.id);
  await messaging.send({ channel: 'sms', to: record.patient.phone, body: `${record.programme || 'BirthPrep'}: your cash withdrawal code is ${otc} for GHS ${amt.toFixed(2)} at ${record.facility}. Use it with your PIN within ${c.withdrawal.codeTtlHours} hours. Never share your PIN.`, tenant: null }).catch(() => {});
  return wView(w);
}
/** USSD: the network vouches for the phone; the saver's PIN is the second factor. The withdrawal code still goes by text. */
async function requestWithdrawalByPin(planNo, phone, { amount, pin } = {}) {
  const record = await store.savingsPlans.byPlanNo(String(planNo)); if (!record || messaging.normalizePhone(record.patient.phone) !== messaging.normalizePhone(phone)) throw err(404, 'plan_not_found');
  if (!(record.secure && record.secure.pinHash)) throw err(409, 'Set your withdrawal PIN in the app first.');
  if (record.secure.pinHash !== sha(`${record.planNo}|${pin}`)) throw err(401, 'Wrong PIN.');
  return issueWithdrawal(record, amount);
}
async function cancelWithdrawal(token, ref) { const record = await savings.byTokenOrThrow(token); const w = (await withdrawalsOf(record.planNo)).find((x) => x.ref === ref); if (!w || !open(w)) throw err(409, 'This withdrawal cannot be cancelled.'); w.status = 'cancelled'; w.history.push({ at: now(), type: 'cancelled' }); await store.settings.set(WD + w.id, w); return wView(w); }

/** A channel pays the cash: the code, the saver's PIN, and where the machine or cashier is. */
async function redeem({ channel, tenantId, terminalId, code, pin, by }) {
  const c = await getConfig(); if (!c.enabled) throw err(404, 'Hospital withdrawals are not open.');
  if (!c.channels[channel] || !c.channels[channel].enabled) throw err(403, 'This withdrawal channel is switched off.');
  let where = tenantId;
  if (channel !== 'hospital_cashier') { const t = c.terminals.find((x) => x.id === String(terminalId || '') && x.channel === channel); if (!t) throw err(403, 'This terminal is not registered with HNN.'); where = t.tenantId; }
  const id = await store.settings.get(CODE + String(code || '').replace(/\D/g, '')); const w = id && await store.settings.get(WD + id);
  if (!w) throw err(404, 'This code is not valid.');
  if (!open(w)) throw err(409, w.status === 'paid' ? 'This code has already been used.' : 'This code has expired or was cancelled.');
  if (w.tenantId !== where) throw err(403, `This code can only be used at ${w.facility}.`);
  const record = await store.savingsPlans.byPlanNo(w.planNo);
  if (!record || !record.secure || record.secure.pinHash !== sha(`${record.planNo}|${pin}`)) {
    w.attempts++; w.history.push({ at: now(), type: 'wrong_pin', channel }); if (w.attempts >= 3) { w.status = 'blocked'; w.history.push({ at: now(), type: 'blocked' }); }
    await store.settings.set(WD + w.id, w); if (w.status === 'blocked' && record) await messaging.send({ channel: 'sms', to: record.patient.phone, body: `${record.programme || 'BirthPrep'}: withdrawal ${w.ref} was blocked after 3 wrong PINs. If this was not you, call your hospital.`, tenant: null }).catch(() => {});
    throw err(401, w.status === 'blocked' ? 'Wrong PIN three times. The code is now blocked.' : 'Wrong PIN.');
  }
  w.status = 'paid'; w.paidAt = now(); w.paidVia = channel; w.terminalId = terminalId || null; w.paidBy = by || null; w.history.push({ at: now(), type: 'paid', channel, terminalId: terminalId || null });
  await store.settings.set(WD + w.id, w);
  record.events.push({ at: now(), type: 'hospital_withdrawal', amount: w.amount, channel, ref: w.ref }); record.updatedAt = now(); await store.savingsPlans.update(record);
  await messaging.send({ channel: 'sms', to: record.patient.phone, body: `${record.programme || 'BirthPrep'}: GHS ${w.amount.toFixed(2)} was paid to you in cash at ${w.facility} (${w.ref}).`, tenant: null }).catch(() => {});
  return { ok: true, ref: w.ref, amount: w.amount, currency: w.currency, facility: w.facility, saver: (record.patient.name || '').split(' ')[0], paidVia: CHANNELS[channel] };
}

/** Optional cash deposits at the hospital, credited to the plan. */
async function deposit({ channel, tenantId, terminalId, planNo, amount, reference, by }) {
  const c = await getConfig(); if (!c.enabled || !c.deposits.enabled) throw err(404, 'Deposits at the hospital are not open.');
  if (channel === 'hospital_cashier' ? !c.deposits.cashier : !c.deposits.atm) throw err(403, 'Deposits through this channel are switched off.');
  if (!c.channels[channel] || !c.channels[channel].enabled) throw err(403, 'This channel is switched off.');
  let where = tenantId; if (channel !== 'hospital_cashier') { const t = c.terminals.find((x) => x.id === String(terminalId || '') && x.channel === channel); if (!t) throw err(403, 'This terminal is not registered with HNN.'); where = t.tenantId; }
  const record = await store.savingsPlans.byPlanNo(String(planNo || '').replace(/\D/g, '')); if (!record) throw err(404, 'No plan has that number.');
  if (record.tenantId !== where) throw err(403, `This plan saves with ${record.facility}. Deposit there.`);
  const ref = reference ? String(reference).slice(0, 60) : `${channel}-${rid('dep')}`;
  await savings.contribute(record, { amount, via: channel === 'hospital_cashier' ? 'hospital_cash' : 'atm_cash', reference: ref, by: by || channel });
  await messaging.send({ channel: 'sms', to: record.patient.phone, body: `${record.programme || 'BirthPrep'}: GHS ${round2(amount).toFixed(2)} cash was added to your plan ${record.planNo} at ${record.facility}.`, tenant: null }).catch(() => {});
  return { ok: true, planNo: record.planNo, saved: record.saved, reference: ref };
}

/**
 * Locked channels. A bank or mobile money operator asks before moving money tagged for health.
 * from/to: { kind: 'wallet'|'bank'|'hospital'|'pharmacy'|'merchant'|'person', id }
 */
async function checkTransfer({ planNo, phone, from = {}, to = {} } = {}) {
  const c = await getConfig();
  let record = planNo ? await store.savingsPlans.byPlanNo(String(planNo)) : null;
  if (!record && phone) { const ph = messaging.normalizePhone(phone); record = (await store.savingsPlans.all(5000)).find((r) => messaging.normalizePhone(r.patient.phone) === ph && r.status !== 'closed') || null; }
  if (!record) return { allowed: true, tagged: false, reason: 'No health savings are tagged to this account.' };
  if (!c.enabled || !c.locks.healthNetworkOnly) return { allowed: true, tagged: true, reason: 'Locks are switched off by the operator.' };
  const k = to.kind; const own = (x) => !x.id || messaging.normalizePhone(x.id) === messaging.normalizePhone(record.patient.phone) || x.id === record.planNo;
  if (from.kind === 'wallet' && k === 'bank') return own(to) && c.locks.walletToBank ? { allowed: true, tagged: true, reason: 'The saver\'s own locked path to the bank.' } : { allowed: !c.locks.walletToBank, tagged: true, reason: 'Wallet to bank is locked to the saver\'s own health account.' };
  if (from.kind === 'bank' && k === 'wallet') return own(to) && c.locks.bankToWallet ? { allowed: true, tagged: true, reason: 'The saver\'s own locked path to the wallet.' } : { allowed: !c.locks.bankToWallet, tagged: true, reason: 'Bank to wallet is locked to the saver\'s own wallet.' };
  if (k === 'hospital') { const ok = !!(to.id && await store.tenants.get(to.id)); return { allowed: ok, tagged: true, reason: ok ? 'A hospital on the HNN network.' : 'This hospital is not on the HNN network.' }; }
  if (k === 'pharmacy') { const s = to.id && await store.settings.get('kostoma:shop:' + to.id); const ok = !!(s && s.kind === 'pharmacy' && s.status === 'active'); return { allowed: ok, tagged: true, reason: ok ? 'A pharmacy on the HNN network.' : 'This pharmacy is not on the HNN network.' }; }
  return { allowed: false, tagged: true, reason: 'Health savings can only go to a hospital or pharmacy on the HNN network.' };
}

async function adminList() { return (await allOf(WD)).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).slice(0, 300).map((w) => ({ ...wView(w), planNo: w.planNo, terminalId: w.terminalId || null, attempts: w.attempts })); }
async function facilityList(tenantId) { return (await allOf(WD)).filter((w) => w.tenantId === tenantId).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).slice(0, 100).map(wView); }

/* ------------------------------------------------------------------ edge computing (state of emergency)
 * When online systems are about to go down, each hospital's ATMs and cash office download a signed EDGE LIST: its own
 * savers only, each with an emergency allowance (what is available, up to a cap) and her PIN check. With the network
 * down, a saver can withdraw or deposit at HER hospital against that list, by PIN, and nowhere else: no other ATM
 * holds her allowance, so the same money cannot be taken twice in two places while nothing is reconciled.
 * When systems are back, each device pushes its offline transactions (edge sync); they are applied once, and any
 * withdrawal beyond the allowance is flagged for review. */
async function edgeSnapshot(tenantId, { device } = {}) {
  const c = await getConfig(); if (!c.enabled) throw err(404, 'Hospital withdrawals are not open.');
  const tenant = await store.tenants.get(tenantId); if (!tenant) throw err(404, 'hospital_not_found');
  const plans = (await store.savingsPlans.all(5000)).filter((r) => r.tenantId === tenantId && r.status !== 'closed' && r.secure && r.secure.pinHash);
  const entries = []; for (const r of plans) { const b = await balanceOf(r); entries.push({ planNo: r.planNo, firstName: (r.patient.name || '').split(' ')[0], pinCheck: r.secure.pinHash, allowance: round2(Math.min(b.available, c.emergency.perSaverCap)) }); }
  const snap = { snapshotId: rid('edge'), hospital: { id: tenant.id, name: tenant.name }, device: device || null, issuedAt: now(), emergency: c.emergency.active, perSaverCap: c.emergency.perSaverCap, pinCheck: 'sha256(planNo|PIN)', entries };
  const key = c.channels.bank_atm.secret + c.channels.atm_switch.secret; snap.signature = crypto.createHmac('sha256', key).update(JSON.stringify({ ...snap, signature: undefined })).digest('hex');
  await store.settings.set(EDGE + snap.snapshotId, { snapshotId: snap.snapshotId, tenantId, device: snap.device, issuedAt: snap.issuedAt, allowances: Object.fromEntries(entries.map((e) => [e.planNo, e.allowance])), synced: 0, flags: 0 });
  return snap;
}
/** A device back online sends what it did offline: [{ localRef, type: 'withdrawal'|'deposit', planNo, amount, at }]. Applied once each. */
async function edgeSync(tenantId, { snapshotId, transactions = [], device } = {}) {
  const snap = await store.settings.get(EDGE + String(snapshotId || '')); if (!snap || snap.tenantId !== tenantId) throw err(404, 'Unknown edge list for this hospital.');
  if (!Array.isArray(transactions) || transactions.length > 5000) throw err(422, 'transactions must be a list of at most 5000');
  const out = { applied: 0, duplicates: 0, rejected: [], flagged: [] }; const spent = {};
  for (const t of transactions) {
    const ref = String(t.localRef || '').slice(0, 80); if (!ref) { out.rejected.push({ localRef: null, reason: 'missing localRef' }); continue; }
    if (await store.settings.get(ETX + snapshotId + ':' + ref)) { out.duplicates++; continue; }
    const record = await store.savingsPlans.byPlanNo(String(t.planNo || '')); const amt = round2(t.amount);
    if (!record || record.tenantId !== tenantId) { out.rejected.push({ localRef: ref, reason: 'plan not at this hospital' }); continue; }
    if (!(amt > 0)) { out.rejected.push({ localRef: ref, reason: 'bad amount' }); continue; }
    if (t.type === 'withdrawal') {
      const w = { id: rid('wd'), ref: `WD-E${crypto.randomInt(100000, 1000000)}`, planNo: record.planNo, tenantId, facility: record.facility, amount: amt, currency: 'GHS', codeHash: null, channels: ['edge'], status: 'paid', attempts: 0, expiresAt: now(), createdAt: t.at || now(), paidAt: t.at || now(), paidVia: 'edge', terminalId: device || snap.device || null, history: [{ at: now(), type: 'edge_synced', snapshotId }] };
      spent[record.planNo] = round2((spent[record.planNo] || 0) + amt);
      if (spent[record.planNo] > (snap.allowances[record.planNo] || 0) + 0.005) { w.flag = 'over_allowance'; out.flagged.push({ localRef: ref, planNo: record.planNo, spent: spent[record.planNo], allowance: snap.allowances[record.planNo] || 0 }); }
      await store.settings.set(WD + w.id, w); record.events.push({ at: now(), type: 'edge_withdrawal', amount: amt, ref: w.ref }); await store.savingsPlans.update(record);
    } else if (t.type === 'deposit') {
      await savings.contribute(record, { amount: amt, via: 'edge_cash', reference: `edge-${snapshotId}-${ref}`, by: device || 'edge' });
    } else { out.rejected.push({ localRef: ref, reason: 'type must be withdrawal or deposit' }); continue; }
    await store.settings.set(ETX + snapshotId + ':' + ref, { at: now() }); out.applied++;
  }
  snap.synced += out.applied; snap.flags += out.flagged.length; snap.lastSyncAt = now(); await store.settings.set(EDGE + snapshotId, snap);
  return out;
}
async function edgeSnapshotForTerminal(channel, terminalId, device) { const c = await getConfig(); const t = c.terminals.find((x) => x.id === String(terminalId || '') && x.channel === channel); if (!t) throw err(403, 'This terminal is not registered with HNN.'); return edgeSnapshot(t.tenantId, { device: device || t.id }); }
async function edgeSyncForTerminal(channel, terminalId, body) { const c = await getConfig(); const t = c.terminals.find((x) => x.id === String(terminalId || '') && x.channel === channel); if (!t) throw err(403, 'This terminal is not registered with HNN.'); return edgeSync(t.tenantId, { ...body, device: t.id }); }
async function edgeLog() { return (await allOf(EDGE)).sort((a, b) => (a.issuedAt < b.issuedAt ? 1 : -1)).slice(0, 200).map((x) => ({ snapshotId: x.snapshotId, tenantId: x.tenantId, device: x.device, issuedAt: x.issuedAt, savers: Object.keys(x.allowances).length, synced: x.synced, flags: x.flags, lastSyncAt: x.lastSyncAt || null })); }

module.exports = { requestWithdrawalByPin, edgeSnapshot, edgeSync, edgeSnapshotForTerminal, edgeSyncForTerminal, edgeLog, sendPlanCode, CHANNELS, getConfig, setConfig, adminConfig, rotateSecret, checkSecret, publicStatus, savingsView, setPin, requestWithdrawal, cancelWithdrawal, redeem, deposit, checkTransfer, balanceOf, adminList, facilityList };
