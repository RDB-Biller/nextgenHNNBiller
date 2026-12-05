'use strict';

const express = require('express');
const sf = require('../services/secureFunds');
const { limiter } = require('../middleware/rateLimit');

// Security by Design: hospital withdrawals, deposits and locked channels (services/secureFunds.js).
const wrap = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (e) {
    if (!e.status) console.error('[secure-funds]', e);
    res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong. Please try again.' });
  }
};

// The saver, from the TrimesterSave app (the plan token is the credential; money moves need a fresh texted code too).
const saver = express.Router();
saver.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*'); res.set('Access-Control-Allow-Methods', 'GET,POST,OPTIONS'); res.set('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end(); next();
});
saver.use(express.json({ limit: '20kb' }));
saver.get('/secure/status', wrap(async (_q, res) => res.json(await sf.publicStatus())));
saver.get('/:token/secure', limiter(60, 60000), wrap(async (req, res) => res.json(await sf.savingsView(req.params.token))));
saver.post('/:token/secure/code', limiter(5, 60000), wrap(async (req, res) => res.json(await sf.sendPlanCode(req.params.token))));
saver.post('/:token/secure/pin', limiter(5, 60000), wrap(async (req, res) => res.json(await sf.setPin(req.params.token, req.body || {}))));
saver.post('/:token/secure/withdrawals', limiter(5, 60000), wrap(async (req, res) => res.status(201).json(await sf.requestWithdrawal(req.params.token, req.body || {}))));
saver.post('/:token/secure/withdrawals/:ref/cancel', limiter(10, 60000), wrap(async (req, res) => res.json(await sf.cancelWithdrawal(req.params.token, req.params.ref))));

// Bank ATMs and ATM switches: the secret in the path is the credential.
const hooks = express.Router();
hooks.use(express.json({ limit: '2mb' })); hooks.use(limiter(240, 60000));
hooks.use('/:channel/:secret', async (req, res, next) => { try { if (!(await sf.checkSecret(req.params.channel, req.params.secret))) return res.status(404).json({ error: 'not_found' }); return next(); } catch (e) { return next(e); } });
hooks.post('/:channel/:secret/redeem', wrap(async (req, res) => res.json(await sf.redeem({ channel: req.params.channel, terminalId: (req.body || {}).terminalId, code: (req.body || {}).code, pin: (req.body || {}).pin, by: (req.body || {}).terminalId }))));
hooks.post('/:channel/:secret/deposit', wrap(async (req, res) => res.json(await sf.deposit({ channel: req.params.channel, ...(req.body || {}) }))));
hooks.post('/:channel/:secret/edge-snapshot', wrap(async (req, res) => res.json(await sf.edgeSnapshotForTerminal(req.params.channel, (req.body || {}).terminalId))));
hooks.post('/:channel/:secret/edge-sync', wrap(async (req, res) => res.json(await sf.edgeSyncForTerminal(req.params.channel, (req.body || {}).terminalId, req.body || {}))));
hooks.post('/:channel/:secret/check-transfer', wrap(async (req, res) => res.json(await sf.checkTransfer(req.body || {}))));

// The hospital cashier (mounted under /api/v1 after tenant auth).
const cashier = express.Router();
cashier.use(express.json({ limit: '2mb' }));
cashier.get('/', wrap(async (req, res) => res.json({ status: await sf.publicStatus(), withdrawals: await sf.facilityList(req.tenant.id) })));
cashier.post('/redeem', limiter(30, 60000), wrap(async (req, res) => res.json(await sf.redeem({ channel: 'hospital_cashier', tenantId: req.tenant.id, code: (req.body || {}).code, pin: (req.body || {}).pin, by: (req.body || {}).cashier || 'cashier' }))));
cashier.get('/edge-snapshot', limiter(10, 60000), wrap(async (req, res) => res.json(await sf.edgeSnapshot(req.tenant.id, { device: 'cashier' }))));
cashier.post('/edge-sync', limiter(10, 60000), wrap(async (req, res) => res.json(await sf.edgeSync(req.tenant.id, { ...(req.body || {}), device: 'cashier' }))));
cashier.post('/deposits', limiter(30, 60000), wrap(async (req, res) => res.json(await sf.deposit({ channel: 'hospital_cashier', tenantId: req.tenant.id, ...(req.body || {}) }))));

// Master Control (behind authPlatform).
const admin = express.Router();
admin.use(express.json({ limit: '200kb' }));
admin.get('/', wrap(async (req, res) => res.json(await sf.adminConfig(`${req.protocol}://${req.get('host')}`))));
admin.put('/', wrap(async (req, res) => res.json({ config: await sf.setConfig(req.body || {}) })));
admin.post('/rotate/:channel', wrap(async (req, res) => { await sf.rotateSecret(req.params.channel); res.json(await sf.adminConfig(`${req.protocol}://${req.get('host')}`)); }));
admin.get('/withdrawals', wrap(async (_q, res) => res.json({ withdrawals: await sf.adminList() })));
admin.get('/edge', wrap(async (_q, res) => res.json({ edge: await sf.edgeLog() })));
admin.post('/check-transfer', wrap(async (req, res) => res.json(await sf.checkTransfer(req.body || {}))));

module.exports = { saver, hooks, cashier, admin };
