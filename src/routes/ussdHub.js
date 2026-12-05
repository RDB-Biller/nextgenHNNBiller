'use strict';

const express = require('express');
const hub = require('../services/ussdHub');
const { limiter } = require('../middleware/rateLimit');

// USSD callback for every solution: the secret in the path is the credential (providers cannot send custom headers).
const callback = express.Router();
callback.use(express.urlencoded({ extended: false, limit: '20kb' })); callback.use(express.json({ limit: '20kb' })); callback.use(limiter(600, 60000));
callback.post('/:secret', async (req, res) => {
  try {
    if (!(await hub.checkSecret(req.params.secret))) return res.status(404).send('Not found');
    const c = await hub.getConfig(); const r = await hub.handle(c.provider, req.body || {});
    res.set('Content-Type', r.contentType); res.send(r.body);
  } catch (e) { console.error('[ussd-hub]', e); res.set('Content-Type', 'text/plain'); res.send('END Sorry, something went wrong. Please try again.'); }
});

const admin = express.Router();
admin.use(express.json({ limit: '20kb' }));
const wrap = (fn) => async (req, res) => { try { await fn(req, res); } catch (e) { res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong.' }); if (!e.status) console.error('[ussd-hub]', e); } };
const base = (req) => `${req.protocol}://${req.get('host')}`;
admin.get('/', wrap(async (req, res) => res.json(await hub.adminView(base(req)))));
admin.put('/', wrap(async (req, res) => { await hub.setConfig(req.body || {}); res.json(await hub.adminView(base(req))); }));
admin.post('/rotate', wrap(async (req, res) => { await hub.rotateSecret(); res.json(await hub.adminView(base(req))); }));
admin.post('/simulate', wrap(async (req, res) => res.json(await hub.simulate(req.body || {}))));
module.exports = { callback, admin };
