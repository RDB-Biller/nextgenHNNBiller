'use strict';

const express = require('express');
const ct = require('../services/creditTerms');
const store = require('../store');
const k = require('../services/kostoma');
const accounts = require('../services/patientAccounts');
const { limiter } = require('../middleware/rateLimit');

const wrap = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (e) {
    if (!e.status) console.error('[credit-terms]', e);
    res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong. Please try again.' });
  }
};
const { shopOwned, tell } = k._internal;
const hooks = require('../services/creditTermsHooks');
const shopInstitution = (s) => ({ kind: 'shop', id: s.id, name: s.name, currency: s.country === 'NG' ? 'NGN' : 'GHS', phone: s.ownerPhone || null, payTo: { provider: s.wallet.provider, number: s.wallet.number, name: s.wallet.name } });
const hospitalInstitution = (t) => ({ kind: 'hospital', id: t.id, name: t.name, currency: t.currency || 'GHS', phone: (t.contact && t.contact.phone) || null, payTo: { account: (t.sbg && (t.sbg.destinationAccount || t.sbg.account)) || null } });

// Master Control (mounted behind authPlatform)
const admin = express.Router();
admin.use(express.json({ limit: '50kb' }));
admin.get('/', wrap(async (_q, res) => res.json({ terms: await ct.adminView() })));
admin.put('/', wrap(async (req, res) => res.json({ terms: await ct.setTerms(req.body || {}) })));
admin.get('/variations', wrap(async (_q, res) => res.json({ variations: await ct.adminVariations() })));
admin.post('/variations/:id/decide', wrap(async (req, res) => res.json({ variation: await ct.decideVariation(req.params.id, req.body || {}, hooks) })));
admin.get('/advances', wrap(async (_q, res) => res.json({ advances: await ct.adminAdvances() })));
admin.post('/advances/:id/status', wrap(async (req, res) => res.json({ advance: await ct.setAdvanceStatus(req.params.id, (req.body || {}).status, req.body || {}, hooks) })));

// Kostoma app: shops (mounted under /kostoma/api, which already handles CORS and JSON)
const shops = express.Router();
const authed = (fn) => wrap(async (req, res) => fn(req, res, await accounts.authenticate(req.get('authorization'))));
shops.get('/credit-terms', wrap(async (_q, res) => res.json({ result: await ct.publicTerms() })));
shops.get('/shops/:id/rate', authed(async (req, res, a) => { const s = await shopOwned(a, req.params.id); const t = await ct.consumerTerms('kostoma', 100, s); res.json({ result: { ratePct: t.ratePct, source: t.source, tenorDays: t.tenorDays, range: t.range, allowVariation: (await ct.getTerms()).consumer.kostoma.allowShopVariation, requests: await ct.variationsOf(s.id) } }); }));
shops.post('/shops/:id/rate', limiter(5, 60000), authed(async (req, res, a) => res.status(201).json({ result: await ct.requestVariation(await shopOwned(a, req.params.id), req.body || {}) })));
shops.get('/shops/:id/advances', authed(async (req, res, a) => { const s = await shopOwned(a, req.params.id); res.json({ result: { terms: (await ct.publicTerms()).b2b, advances: await ct.advancesOf('shop', s.id) } }); }));
shops.post('/shops/:id/advances', limiter(5, 60000), authed(async (req, res, a) => { const s = await shopOwned(a, req.params.id); if (s.status !== 'active') throw Object.assign(new Error('The shop must be approved first.'), { status: 409 }); res.status(201).json({ result: await ct.requestAdvance(shopInstitution(s), req.body || {}) }); }));

// Hospitals on the Biller (mounted under /api/v1 after tenant auth)
const hospital = express.Router();
hospital.use(express.json({ limit: '50kb' }));
hospital.get('/', wrap(async (req, res) => res.json({ terms: (await ct.publicTerms()).b2b, advances: await ct.advancesOf('hospital', req.tenant.id) })));
hospital.post('/quote', wrap(async (req, res) => res.json(await ct.advanceQuote((req.body || {}).amount))));
hospital.post('/', limiter(5, 60000), wrap(async (req, res) => res.status(201).json(await ct.requestAdvance(hospitalInstitution(req.tenant), req.body || {}))));

module.exports = { admin, shops, hospital, hooks };
