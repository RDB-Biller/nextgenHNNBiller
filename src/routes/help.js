'use strict';

const express = require('express');
const help = require('../services/helpRequests');
const ap = require('../services/apRemit');
const accounts = require('../services/patientAccounts');
const { limiter } = require('../middleware/rateLimit');

const wrap = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (e) {
    if (!e.status) console.error('[help]', e);
    res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong. Please try again.' });
  }
};
const authed = (fn) => wrap(async (req, res) => fn(req, res, await accounts.authenticate(req.get('authorization'))));

const api = express.Router();
api.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*'); res.set('Access-Control-Allow-Methods', 'GET,POST,OPTIONS'); res.set('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  if (req.method === 'OPTIONS') return res.status(204).end(); next();
});
api.use(express.json({ limit: '50kb' }));
api.use(limiter(120, 60000));
api.get('/status', wrap(async (_q, res) => res.json({ result: await help.status() })));
// the person asking
api.get('/shops/lookup', limiter(30, 60000), authed(async (req, res, a) => res.json({ result: await help.shopLookup(a, req.query.q) })));
api.get('/requests', authed(async (_q, res, a) => res.json({ result: await help.list(a) })));
api.post('/requests', limiter(10, 60000), authed(async (req, res, a) => res.status(201).json({ result: await help.create(a, req.body || {}) })));
api.get('/requests/:id', authed(async (req, res, a) => res.json({ result: await help.get(a, req.params.id) })));
api.post('/requests/:id/cancel', authed(async (req, res, a) => res.json({ result: await help.cancel(a, req.params.id) })));
api.post('/requests/:id/resend', limiter(5, 60000), authed(async (req, res, a) => res.json({ result: await help.resend(a, req.params.id) })));
api.post('/requests/:id/received', authed(async (req, res, a) => res.json({ result: await help.confirmReceived(a, req.params.id) })));
// the benefactor: the token in the link is the credential
api.get('/b/:token', limiter(60, 60000), wrap(async (req, res) => res.json(await help.bView(req.params.token))));
api.post('/b/:token/quote', limiter(30, 60000), wrap(async (req, res) => res.json(await help.bQuote(req.params.token, req.body || {}))));
api.post('/b/:token/choose', limiter(10, 60000), wrap(async (req, res) => res.json(await help.bChoose(req.params.token, req.body || {}))));
api.post('/b/:token/sandbox-pay', limiter(10, 60000), wrap(async (req, res) => res.json(await help.sandboxPay(req.params.token, (req.body || {}).status))));
// the patient's details page (hospital-started requests): amount and purpose are fixed
api.get('/d/:token', limiter(60, 60000), wrap(async (req, res) => res.json(await help.dView(req.params.token))));
api.post('/d/:token', limiter(10, 60000), wrap(async (req, res) => res.json(await help.dSubmit(req.params.token, req.body || {}))));
// the shop's receipt
api.get('/r/:token', limiter(60, 60000), wrap(async (req, res) => res.json(await help.rView(req.params.token))));
api.post('/r/:token', limiter(10, 60000), wrap(async (req, res) => res.json(await help.submitReceipt(req.params.token, req.body || {}))));

// partner status callbacks: the secret in the path is the credential
const hooks = express.Router();
hooks.use(express.json({ limit: '50kb' })); hooks.use(limiter(120, 60000));
hooks.post('/:secret/status', wrap(async (req, res) => { if (!(await ap.checkSecret(req.params.secret))) return res.status(404).json({ error: 'not_found' }); res.json({ ok: true, status: (await help.onPayment(req.body || {})).status }); }));

const admin = express.Router();
admin.use(express.json({ limit: '50kb' }));
admin.get('/config', wrap(async (req, res) => res.json({ config: ap.view(await ap.getConfig()), hookUrls: await ap.hookUrls(`${req.protocol}://${req.get('host')}`) })));
admin.put('/config', wrap(async (req, res) => res.json({ config: await ap.setConfig(req.body || {}) })));
admin.post('/secret/rotate', wrap(async (req, res) => { await ap.rotateSecret(); res.json({ hookUrls: await ap.hookUrls(`${req.protocol}://${req.get('host')}`) }); }));
admin.get('/requests', wrap(async (_q, res) => res.json(await help.adminList())));

// the hospital, from the Biller (mounted under /api/v1 after tenant auth)
const facility = express.Router();
facility.use(express.json({ limit: '50kb' }));
facility.get('/', wrap(async (req, res) => res.json({ requests: await help.facilityList(req.tenant, req.query.billId ? String(req.query.billId) : null) })));
facility.post('/', limiter(30, 60000), wrap(async (req, res) => res.status(201).json(await help.facilityCreate(req.tenant, req.body || {}))));
facility.get('/:id', wrap(async (req, res) => res.json(await help.facilityGet(req.tenant, req.params.id))));
facility.post('/:id/cancel', wrap(async (req, res) => res.json(await help.facilityCancel(req.tenant, req.params.id))));
facility.post('/:id/resend', limiter(10, 60000), wrap(async (req, res) => res.json(await help.facilityResend(req.tenant, req.params.id))));
module.exports = { api, hooks, admin, facility };
