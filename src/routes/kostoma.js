'use strict';

const express = require('express');
const kostoma = require('../services/kostoma');
const sponsor = require('../services/kostomaSponsor');
const inventory = require('../services/kostomaInventory');
const groups = require('../services/kostomaGroups');
const baskets = require('../services/kostomaBaskets');
const accounts = require('../services/patientAccounts');
const { limiter } = require('../middleware/rateLimit');

const wrap = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (e) {
    if (!e.status) console.error('[kostoma]', e);
    res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong. Please try again.' });
  }
};
const authed = (fn) => wrap(async (req, res) => fn(req, res, await accounts.authenticate(req.get('authorization'))));

// ---- app API (retailers and customers both use a normal account token). The app holds no rules.
const api = express.Router();
api.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*'); res.set('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS'); res.set('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  if (req.method === 'OPTIONS') return res.status(204).end(); next();
});
api.use((req, res, next) => express.json({ limit: /\/inventory\/import$/.test(req.path) ? '3mb' : '100kb' })(req, res, next));
api.use(limiter(120, 60000));
api.get('/catalogue', wrap(async (req, res) => {
  let phone = null; if (req.get('authorization')) { try { phone = (await accounts.authenticate(req.get('authorization'))).phone; } catch (_e) { /* anonymous */ } }
  res.json({ result: await kostoma.catalogue(phone) });
}));
// customer side
api.get('/vouchers', authed(async (_q, res, a) => res.json({ result: await kostoma.myVouchers(a) })));
api.get('/vouchers/:id', authed(async (req, res, a) => res.json({ result: await kostoma.getMine(a, req.params.id) })));
api.post('/vouchers/:id/accept', limiter(10, 60000), authed(async (req, res, a) => { const b = req.body || {}; await kostoma.accept(a, req.params.id, { agree: b.agree, auto: b.auto, lender: b.lender, ip: req.ip }); res.json({ result: await kostoma.getMine(a, req.params.id) }); }));
// paying an offer through a payment partner (Paystack, Payaza): start, code, "I approved it", cancel
api.post('/vouchers/:id/gateway/:action', limiter(12, 60000), authed(async (req, res, a) => res.json({ result: await kostoma.gateway(a, req.params.id, req.params.action, req.body || {}) })));
api.post('/vouchers/:id/pay', limiter(10, 60000), authed(async (req, res, a) => res.json({ result: await kostoma.payDirect(a, req.params.id, req.body || {}) })));
api.post('/vouchers/:id/pay/undo', authed(async (req, res, a) => res.json({ result: await kostoma.undoClaim(a, req.params.id) })));
api.post('/vouchers/:id/decline', authed(async (req, res, a) => res.json({ result: await kostoma.declineOffer(a, req.params.id) })));
api.post('/vouchers/:id/release', limiter(10, 60000), authed(async (req, res, a) => res.json({ result: await kostoma.release(a, req.params.id, req.body || {}) })));
api.post('/vouchers/:id/dispute', limiter(5, 60000), authed(async (req, res, a) => res.json({ result: await kostoma.dispute(a, req.params.id, req.body || {}) })));
// retailer side
api.get('/shops', authed(async (_q, res, a) => res.json({ result: await kostoma.myShops(a) })));
api.post('/shops', limiter(10, 60000), authed(async (req, res, a) => res.status(201).json({ result: await kostoma.createShop(a, req.body || {}) })));
api.put('/shops/:id', limiter(10, 60000), authed(async (req, res, a) => res.json({ result: await kostoma.updateShop(a, req.params.id, req.body || {}) })));
api.put('/shops/:id/options', authed(async (req, res, a) => res.json({ result: await kostoma.setShopOptions(a, req.params.id, req.body || {}) })));
api.get('/shops/:id/vouchers', authed(async (req, res, a) => res.json({ result: await kostoma.shopVouchers(a, req.params.id) })));
api.get('/shops/:id/inventory', authed(async (req, res, a) => res.json({ result: await inventory.inventoryOf(a, req.params.id) })));
api.post('/shops/:id/inventory', limiter(60, 60000), authed(async (req, res, a) => res.status(201).json({ result: await inventory.saveItem(a, req.params.id, req.body || {}) })));
api.delete('/shops/:id/inventory/:itemId', authed(async (req, res, a) => res.json({ result: await inventory.removeItem(a, req.params.id, req.params.itemId) })));
api.delete('/shops/:id/inventory', authed(async (req, res, a) => res.json({ result: await inventory.clearForShop(a, req.params.id) })));
api.post('/demo', limiter(6, 60000), authed(async (_req, res, a) => res.json({ result: await kostoma.demoFor(a) })));
api.get('/shops/:id/pay-options', authed(async (req, res, a) => res.json({ result: await kostoma.payOptions(a, req.params.id) })));
api.post('/shops/:id/inventory/import', limiter(10, 60000), authed(async (req, res, a) => res.json({ result: await inventory.importForShop(a, req.params.id, req.body || {}) })));
// offers opened from the text message: the token in the link is the credential to look; accepting needs a texted code
api.get('/o/:token', limiter(60, 60000), wrap(async (req, res) => { const pv = req.query.p ? String(req.query.p) : null; const r = await kostoma.guestView(req.params.token, pv); if (pv && req.query.open) await require('../services/payPartners').touchPreview(await kostoma.voucherById(r.id), pv); res.json({ result: r }); }));
api.post('/o/:token/gateway/:action', limiter(12, 60000), wrap(async (req, res) => res.json({ result: await kostoma.guestGateway(req.params.token, req.params.action, req.body || {}) })));
api.post('/o/:token/code', limiter(5, 60000), wrap(async (req, res) => res.json({ result: await kostoma.guestCode(req.params.token) })));
api.post('/o/:token/accept', limiter(10, 60000), wrap(async (req, res) => res.json({ result: await kostoma.guestAccept(req.params.token, { ...(req.body || {}), ip: req.ip }) })));
api.post('/o/:token/decline', limiter(10, 60000), wrap(async (req, res) => res.json({ result: await kostoma.guestDecline(req.params.token) })));
api.post('/o/:token/pay', limiter(10, 60000), wrap(async (req, res) => res.json({ result: await kostoma.guestPayDirect(req.params.token, req.body || {}) })));
api.post('/o/:token/release', limiter(10, 60000), wrap(async (req, res) => res.json({ result: await kostoma.guestRelease(req.params.token, req.body || {}) })));
// customer baskets sent to a shop
api.get('/shop-lookup', limiter(30, 60000), wrap(async (req, res) => res.json({ result: await baskets.lookup(req.query.q) })));
api.get('/baskets', authed(async (_q, res, a) => res.json({ result: await baskets.mine(a) })));
api.post('/baskets', limiter(10, 60000), authed(async (req, res, a) => res.status(201).json({ result: await baskets.create(a, req.body || {}) })));
api.post('/baskets/:id/cancel', authed(async (req, res, a) => res.json({ result: await baskets.cancel(a, req.params.id) })));
api.get('/shops/:id/baskets', authed(async (req, res, a) => res.json({ result: await baskets.forShop(a, req.params.id) })));
api.post('/shops/:id/baskets/:bid/approve', limiter(30, 60000), authed(async (req, res, a) => res.json({ result: await baskets.approve(a, req.params.id, req.params.bid, req.body || {}) })));
api.post('/shops/:id/baskets/:bid/decline', authed(async (req, res, a) => res.json({ result: await baskets.decline(a, req.params.id, req.params.bid, req.body || {}) })));
api.get('/groups', wrap(async (_q, res) => res.json({ result: await groups.openForShops() })));
api.post('/shops/:id/groups', limiter(20, 60000), authed(async (req, res, a) => res.json({ result: await groups.join(a, req.params.id, req.body || {}) })));
api.delete('/shops/:id/groups/:gid', authed(async (req, res, a) => res.json({ result: await groups.leave(a, req.params.id, req.params.gid) })));
api.get('/shops/:id/rewards', authed(async (req, res, a) => res.json({ result: await kostoma.rewardsOf(a, req.params.id) })));
api.post('/shops/:id/cashout', limiter(10, 60000), authed(async (req, res, a) => res.status(201).json({ result: await kostoma.cashoutRequest(a, req.params.id, req.body || {}) })));
api.post('/shops/:id/cashout/:cid/confirm', limiter(15, 60000), authed(async (req, res, a) => res.json({ result: await kostoma.cashoutConfirm(a, req.params.id, req.params.cid, req.body || {}) })));
api.post('/offers', limiter(30, 60000), authed(async (req, res, a) => res.status(201).json({ result: await kostoma.createOffer(a, req.body || {}) })));
api.get('/offers/:id', authed(async (req, res, a) => res.json({ result: await kostoma.getShopVoucher(a, req.params.id) })));
api.post('/offers/:id/cancel', authed(async (req, res, a) => res.json({ result: await kostoma.cancelOffer(a, req.params.id) })));
api.post('/offers/:id/paid', limiter(20, 60000), authed(async (req, res, a) => res.json({ result: await kostoma.shopMarkPaid(a, req.params.id, req.body || {}) })));
api.post('/offers/:id/handover', limiter(20, 60000), authed(async (req, res, a) => res.json({ result: await kostoma.handover(a, req.params.id) })));

// sponsored gift vouchers (NGOs and brands fund them; people claim goods at shops)
api.get('/gifts', authed(async (_q, res, a) => res.json({ result: await sponsor.myGifts(a) })));
api.get('/sponsors', authed(async (_q, res, a) => res.json({ result: await sponsor.myOrgs(a) })));
api.post('/sponsors', limiter(10, 60000), authed(async (req, res, a) => res.status(201).json({ result: await sponsor.createOrg(a, req.body || {}) })));
api.get('/sponsors/:id/campaigns', authed(async (req, res, a) => res.json({ result: await sponsor.myCampaigns(a, req.params.id) })));
api.post('/sponsors/:id/campaigns', limiter(20, 60000), authed(async (req, res, a) => res.status(201).json({ result: await sponsor.createCampaign(a, req.params.id, req.body || {}) })));
api.post('/campaigns/:id/close', authed(async (req, res, a) => res.json({ result: await sponsor.closeCampaign(a, req.params.id) })));
api.post('/campaigns/:id/issue', limiter(20, 60000), authed(async (req, res, a) => res.status(201).json({ result: await sponsor.issue(a, req.params.id, req.body || {}) })));
api.get('/campaigns/:id/vouchers', authed(async (req, res, a) => res.json({ result: await sponsor.campaignVouchers(a, req.params.id) })));
api.post('/gifts/:id/void', authed(async (req, res, a) => res.json({ result: await sponsor.voidVoucher(a, req.params.id) })));
api.post('/shops/:id/gift/lookup', limiter(30, 60000), authed(async (req, res, a) => res.json({ result: await sponsor.lookup(a, req.params.id, (req.body || {}).code) })));
api.post('/shops/:id/gift/redeem', limiter(30, 60000), authed(async (req, res, a) => res.json({ result: await sponsor.redeem(a, req.params.id, req.body || {}) })));
api.get('/shops/:id/gift/claims', authed(async (req, res, a) => res.json({ result: await sponsor.shopClaims(a, req.params.id) })));

// ---- lender hooks: the secret in the path is the credential
const hooks = express.Router();
hooks.use(express.json({ limit: '100kb' }));
hooks.use(limiter(120, 60000));
hooks.use('/:secret', async (req, res, next) => { try { if (!(await kostoma.checkSecret(req.params.secret))) return res.status(404).json({ error: 'not_found' }); return next(); } catch (e) { return next(e); } });
hooks.post('/:secret/decision', wrap(async (req, res) => res.json(await kostoma.recordDecision(req.body || {}))));
hooks.post('/:secret/funded', wrap(async (req, res) => res.json(await kostoma.recordFunded(req.body || {}))));
hooks.post('/:secret/repayment', wrap(async (req, res) => res.json(await kostoma.recordRepayment(req.body || {}))));
hooks.get('/:secret/applications/:no', wrap(async (req, res) => res.json(await kostoma.packetByNo(req.params.no))));

// ---- Master Control
const admin = express.Router();
admin.use(express.json({ limit: '3mb' }));
// payment and credit partners, and the preview links that show them before they go live
const partners = require('../services/payPartners');
admin.get('/partners', wrap(async (req, res) => res.json(await partners.adminConfig(`${req.protocol}://${req.get('host')}`))));
admin.put('/partners', wrap(async (req, res) => res.json(await partners.setConfig(req.body || {}))));
admin.get('/previews', wrap(async (_q, res) => res.json({ previews: await partners.listPreviews() })));
admin.post('/previews', wrap(async (req, res) => res.status(201).json({ preview: await partners.createPreview(req.body || {}, req.principal && (req.principal.email || req.principal.id)) })));
admin.post('/previews/:token/revoke', wrap(async (req, res) => res.json({ preview: await partners.revokePreview(req.params.token) })));
admin.get('/config', wrap(async (req, res) => res.json({ config: await kostoma.getConfig(), categories: kostoma.CATEGORIES, hookUrls: await kostoma.hookUrls(`${req.protocol}://${req.get('host')}`) })));
admin.put('/config', wrap(async (req, res) => res.json({ config: await kostoma.setConfig(req.body || {}) })));
admin.post('/secret/rotate', wrap(async (req, res) => { await kostoma.rotateSecret(); res.json({ hookUrls: await kostoma.hookUrls(`${req.protocol}://${req.get('host')}`) }); }));
admin.get('/vouchers', wrap(async (req, res) => res.json(await kostoma.listAll(req.query))));
admin.get('/vouchers/:id', wrap(async (req, res) => res.json(await kostoma.adminGet(req.params.id))));
admin.post('/vouchers/:id/simulate', wrap(async (req, res) => res.json(await kostoma.simulate(req.params.id, req.body || {}))));
admin.get('/shops', wrap(async (_q, res) => res.json(await kostoma.adminShops())));
admin.post('/shops/:id/approve', wrap(async (req, res) => res.json({ result: await kostoma.approveShop(req.params.id, req.body || {}) })));
admin.post('/shops/bulk', wrap(async (req, res) => res.json(await inventory.bulkShops(req.body || {}))));
admin.get('/shops/:id', wrap(async (req, res) => res.json({ shop: await kostoma.adminShop(req.params.id) })));
admin.put('/shops/:id', wrap(async (req, res) => res.json({ shop: await kostoma.adminUpdateShop(req.params.id, req.body || {}) })));
admin.post('/shops/:id/inventory', wrap(async (req, res) => res.json({ item: await inventory.adminSaveItem(req.params.id, req.body || {}) })));
admin.delete('/shops/:id/inventory', wrap(async (req, res) => res.json(await inventory.adminClearItems(req.params.id))));
admin.delete('/shops/:id/inventory/:itemId', wrap(async (req, res) => res.json(await inventory.adminRemoveItem(req.params.id, req.params.itemId))));
admin.get('/shops/:id/inventory', wrap(async (req, res) => res.json(await inventory.adminShopInventory(req.params.id))));
admin.post('/shops/:id/inventory/import', wrap(async (req, res) => res.json(await inventory.adminImportShop(req.params.id, req.body || {}))));
admin.get('/price-lists', wrap(async (_q, res) => res.json({ lists: await inventory.priceLists() })));
admin.post('/price-lists', wrap(async (req, res) => res.json(await inventory.setPriceList(req.body || {}))));
admin.delete('/price-lists/:id', wrap(async (req, res) => res.json(await inventory.deletePriceList(req.params.id))));
admin.post('/price-lists/:id/apply', wrap(async (req, res) => res.json(await inventory.applyPriceList(req.params.id, req.body || {}))));
admin.get('/overview', wrap(async (_q, res) => res.json(await require('../services/kostomaOverview').overview())));
admin.post('/demo-seed', wrap(async (req, res) => { if (!(req.principal && req.principal.sandboxed)) return res.status(403).json({ error: 'Sample shops are only for demo and evaluation logins.' }); res.json(await require('../services/kostomaOverview').seedDemo()); }));
admin.post('/super-admins', wrap(async (req, res) => res.json(await kostoma.setSuperAdmin((req.body || {}).phone, (req.body || {}).on !== false, (req.body || {}).shopId))));
admin.get('/groups', wrap(async (_q, res) => res.json({ groups: await groups.list() })));
admin.post('/groups', wrap(async (req, res) => res.json({ group: await groups.save(req.body || {}) })));
admin.delete('/groups/:id', wrap(async (req, res) => res.json(await groups.remove(req.params.id))));
admin.get('/groups/:id/members', wrap(async (req, res) => res.json({ members: await groups.members(req.params.id) })));
admin.post('/groups/shops', wrap(async (req, res) => res.json(await groups.adminSet((req.body || {}).shopIds, req.body || {}))));
admin.get('/sponsors', wrap(async (_q, res) => res.json(await sponsor.adminList())));
admin.post('/sponsors/:id/approve', wrap(async (req, res) => res.json({ result: await sponsor.approveOrg(req.params.id, req.body || {}) })));
admin.post('/campaigns/:id/fund', wrap(async (req, res) => res.json({ result: await sponsor.fundCampaign(req.params.id, req.body || {}) })));
admin.post('/settlements/:id/pay', wrap(async (req, res) => res.json({ result: await sponsor.paySettlement(req.params.id, req.body || {}) })));
// ---- payment partners calling HNN. Paystack signs its body (raw body needed, so this is mounted before the JSON parser).
const payHooks = express.Router();
payHooks.post('/paystack/webhook', express.raw({ type: '*/*', limit: '200kb' }), limiter(300, 60000), wrap(async (req, res) => res.json(await partners.paystackWebhook(Buffer.isBuffer(req.body) ? req.body : Buffer.from(''), req.get('x-paystack-signature')))));
payHooks.post('/:secret/:id/callback', express.json({ limit: '100kb' }), limiter(300, 60000), wrap(async (req, res) => res.json(await partners.genericCallback(req.params.secret, req.params.id, req.body || {}))));
module.exports = { api, hooks, admin, payHooks };
