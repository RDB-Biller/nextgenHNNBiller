'use strict';

// What happens around a credit-terms decision: an approved shop rate is written to the shop, and people are texted.
const store = require('../store');
const k = require('./kostoma');

const SHOP = 'kostoma:shop:';
module.exports = {
  applyRate: async (shopId, pct) => { const s = await store.settings.get(SHOP + shopId); if (s) { s.rate = { pct, approvedAt: new Date().toISOString() }; await store.settings.set(SHOP + shopId, s); } },
  tell: async (phone, msg) => { await k._internal.tell(phone, 'HNN', msg).catch(() => {}); },
};
