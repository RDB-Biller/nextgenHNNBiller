'use strict';

const express = require('express');
const kosotoma = require('../services/kosotoma');
const accounts = require('../services/patientAccounts');
const { limiter } = require('../middleware/rateLimit');

const wrap = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (e) {
    if (!e.status) console.error('[kosotoma]', e);
    res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong. Please try again.' });
  }
};
const authed = (fn) => wrap(async (req, res) => fn(req, res, await accounts.authenticate(req.get('authorization'))));

// ---- app API (retailers and customers both use a normal account token). The app holds no rules.
const api = express.Router();
api.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*'); res.set('Access-Control-Allow-Methods', 'GET,POST,PUT,OPTIONS'); res.set('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  if (req.method === 'OPTIONS') return res.status(204).end(); next();
});
api.use(express.json({ limit: '100kb' }));
api.use(limiter(120, 60000));
api.get('/catalogue', wrap(async (req, res) => {
  let phone = null; if (req.get('authorization')) { try { phone = (await accounts.authenticate(req.get('authorization'))).phone; } catch (_e) { /* anonymous */ } }
  res.json({ result: await kosotoma.catalogue(phone) });
}));
// customer side
api.get('/vouchers', authed(async (_q, res, a) => res.json({ result: await kosotoma.myVouchers(a) })));
api.get('/vouchers/:id', authed(async (req, res, a) => res.json({ result: await kosotoma.getMine(a, req.params.id) })));
api.post('/vouchers/:id/accept', limiter(10, 60000), authed(async (req, res, a) => res.json({ result: await kosotoma.accept(a, req.params.id, { agree: (req.body || {}).agree, auto: (req.body || {}).auto, ip: req.ip }) })));
api.post('/vouchers/:id/decline', authed(async (req, res, a) => res.json({ result: await kosotoma.declineOffer(a, req.params.id) })));
api.post('/vouchers/:id/release', limiter(10, 60000), authed(async (req, res, a) => res.json({ result: await kosotoma.release(a, req.params.id, req.body || {}) })));
api.post('/vouchers/:id/dispute', limiter(5, 60000), authed(async (req, res, a) => res.json({ result: await kosotoma.dispute(a, req.params.id, req.body || {}) })));
// retailer side
api.get('/shops', authed(async (_q, res, a) => res.json({ result: await kosotoma.myShops(a) })));
api.post('/shops', limiter(10, 60000), authed(async (req, res, a) => res.status(201).json({ result: await kosotoma.createShop(a, req.body || {}) })));
api.put('/shops/:id/options', authed(async (req, res, a) => res.json({ result: await kosotoma.setShopOptions(a, req.params.id, req.body || {}) })));
api.get('/shops/:id/vouchers', authed(async (req, res, a) => res.json({ result: await kosotoma.shopVouchers(a, req.params.id) })));
api.get('/shops/:id/rewards', authed(async (req, res, a) => res.json({ result: await kosotoma.rewardsOf(a, req.params.id) })));
api.post('/shops/:id/cashout', limiter(10, 60000), authed(async (req, res, a) => res.status(201).json({ result: await kosotoma.cashoutRequest(a, req.params.id, req.body || {}) })));
api.post('/shops/:id/cashout/:cid/confirm', limiter(15, 60000), authed(async (req, res, a) => res.json({ result: await kosotoma.cashoutConfirm(a, req.params.id, req.params.cid, req.body || {}) })));
api.post('/offers', limiter(30, 60000), authed(async (req, res, a) => res.status(201).json({ result: await kosotoma.createOffer(a, req.body || {}) })));
api.get('/offers/:id', authed(async (req, res, a) => res.json({ result: await kosotoma.getShopVoucher(a, req.params.id) })));
api.post('/offers/:id/cancel', authed(async (req, res, a) => res.json({ result: await kosotoma.cancelOffer(a, req.params.id) })));
api.post('/offers/:id/handover', limiter(20, 60000), authed(async (req, res, a) => res.json({ result: await kosotoma.handover(a, req.params.id) })));

// ---- lender hooks: the secret in the path is the credential
const hooks = express.Router();
hooks.use(express.json({ limit: '100kb' }));
hooks.use(limiter(120, 60000));
hooks.use('/:secret', async (req, res, next) => { try { if (!(await kosotoma.checkSecret(req.params.secret))) return res.status(404).json({ error: 'not_found' }); return next(); } catch (e) { return next(e); } });
hooks.post('/:secret/decision', wrap(async (req, res) => res.json(await kosotoma.recordDecision(req.body || {}))));
hooks.post('/:secret/funded', wrap(async (req, res) => res.json(await kosotoma.recordFunded(req.body || {}))));
hooks.post('/:secret/repayment', wrap(async (req, res) => res.json(await kosotoma.recordRepayment(req.body || {}))));
hooks.get('/:secret/applications/:no', wrap(async (req, res) => res.json(await kosotoma.packetByNo(req.params.no))));

// ---- Master Control
const admin = express.Router();
admin.use(express.json({ limit: '100kb' }));
admin.get('/config', wrap(async (req, res) => res.json({ config: await kosotoma.getConfig(), categories: kosotoma.CATEGORIES, hookUrls: await kosotoma.hookUrls(`${req.protocol}://${req.get('host')}`) })));
admin.put('/config', wrap(async (req, res) => res.json({ config: await kosotoma.setConfig(req.body || {}) })));
admin.post('/secret/rotate', wrap(async (req, res) => { await kosotoma.rotateSecret(); res.json({ hookUrls: await kosotoma.hookUrls(`${req.protocol}://${req.get('host')}`) }); }));
admin.get('/vouchers', wrap(async (req, res) => res.json(await kosotoma.listAll(req.query))));
admin.get('/vouchers/:id', wrap(async (req, res) => res.json(await kosotoma.adminGet(req.params.id))));
admin.post('/vouchers/:id/simulate', wrap(async (req, res) => res.json(await kosotoma.simulate(req.params.id, req.body || {}))));
admin.get('/shops', wrap(async (_q, res) => res.json(await kosotoma.adminShops())));
admin.post('/shops/:id/approve', wrap(async (req, res) => res.json({ result: await kosotoma.approveShop(req.params.id, req.body || {}) })));
module.exports = { api, hooks, admin };
