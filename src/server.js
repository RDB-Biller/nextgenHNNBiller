'use strict';

const path = require('path');
const express = require('express');
const config = require('./config');
const store = require('./store');
const operatingMode = require('./services/operatingMode');
const { authTenant, requireLicense, errorHandler } = require('./middleware/auth');

const billsRoutes = require('./routes/bills');
const { router: paymentsRoutes } = require('./routes/payments');
const claimsRoutes = require('./routes/claims');
const dashboardRoutes = require('./routes/dashboard');
const institutionsRoutes = require('./routes/institutions');
const webhookRoutes = require('./routes/webhooks');
const checkoutRoutes = require('./routes/checkout');
const claimPortalRoutes = require('./routes/claimPortal');
const verifyPortalRoutes = require('./routes/verifyPortal');
const payerApiRoutes = require('./routes/payerApi');
const financingRoutes = require('./routes/financing');
const ledgerRoutes = require('./routes/ledger');
const adminRoutes = require('./routes/admin');
const platformRoutes = require('./routes/platform');
const { authPlatform, requireFeature } = require('./middleware/access');
const claimitRoutes = require('./routes/claimit');
const reportPortalRoutes = require('./routes/reportPortal');
const emrRoutes = require('./routes/emr');
const clinicalRoutes = require('./routes/clinical');
const clinicalPortalRoutes = require('./routes/clinicalPortal');
const registerPortalRoutes = require('./routes/registerPortal');
const smsHooksRoutes = require('./routes/smsHooks');
const solutionsPortalRoutes = require('./routes/solutionsPortal');
const solutionsApiRoutes = require('./routes/solutionsApi');
const creditPortalRoutes = require('./routes/creditPortal');
const creditHooks = require('./routes/creditHooks');
const erheatRoutes = require('./routes/erheat');
const kostomaRoutes = require('./routes/kostoma');
const helpRoutes = require('./routes/help');
const creditTermsRoutes = require('./routes/creditTerms');
const secureFundsRoutes = require('./routes/secureFunds');
const ussdHubRoutes = require('./routes/ussdHub');
const creditTerms = require('./services/creditTerms');
const helpRequests = require('./services/helpRequests');
const kostoma = require('./services/kostoma');
const kostomaSponsor = require('./services/kostomaSponsor');
const partnerRoutes = require('./routes/partners');
const patientAuthAdmin = require('./routes/patientAuthAdmin');
const erheat = require('./services/erheat');
const accountControlAdmin = require('./routes/accountControlAdmin');
const subAdminRoutes = require('./routes/subAdmins');
const currencyRoutes = require('./routes/currency');
const savingsRoutes = require('./routes/savings');
const savingsHooks = require('./routes/savingsHooks');
const patientApi = require('./routes/patientApi');
const i18nApi = require('./routes/i18nApi');
const devChat = require('./routes/devChat');
const platformI18n = require('./routes/platformI18n');
const outreachRoutes = require('./routes/outreach');
const outreach = require('./services/outreach');
const patientAccounts = require('./services/patientAccounts');
const savingsPlans = require('./services/savingsPlans');
const insurecredit = require('./services/insurecredit');
const aiAdjudication = require('./services/aiAdjudication');
const campaigns = require('./services/campaigns');
const claimExpiry = require('./services/claimExpiry');
const settlementBatches = require('./services/settlementBatches');

const app = express();
app.use('/pay-partners', require('./routes/kostoma').payHooks); // before the JSON parser: Paystack's signature covers the raw body
app.use(express.json({ limit: '4mb' })); // 4mb: price-list uploads (up to 20k rows) arrive as JSON
const PUBLIC = path.join(__dirname, '..', 'public');

// insurecredit.hnnworld.com: the same service, shown with its own front page. INSURECREDIT_PUBLIC_URL also makes texted links use that address.
const IC_HOST = String(process.env.INSURECREDIT_HOST || ((() => { try { return new URL(process.env.INSURECREDIT_PUBLIC_URL || '').host; } catch (_e) { return ''; } })()) || 'insurecredit.hnnworld.com').toLowerCase();
app.get('/', (req, res, next) => (String(req.get('host') || '').toLowerCase() === IC_HOST ? res.sendFile(path.join(PUBLIC, 'insurecredit-home.html')) : next()));
app.get('/', (req, res) => res.redirect('/app/dashboard.html'));

// Addresses the front-end pages need for their "what to do next" links (see public/nextstep.js). Public, no secrets.
app.get('/app/links.json', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    support: process.env.SUPPORT_EMAIL || 'ekforson@hnnworld.com',
    trimestersave: process.env.TRIMESTERSAVE_URL || '',
    kostoma: process.env.KOSTOMA_APP_URL || 'https://kostoma-app-production.up.railway.app',
    erheat: process.env.ERHEAT_APP_URL || 'https://erheat-app-production.up.railway.app',
  });
});

// `sandbox` (settlement's) is kept for any existing caller that only checks that
// one flag; `operatingMode` carries the live, independent state of both rails —
// see services/operatingMode.js. Reflects Master Control's saved setting once
// anything's been saved there, not just the env-var deploy default.
app.get('/health', async (req, res, next) => {
  try {
    const mode = await operatingMode.get();
    res.json({ ok: true, sandbox: mode.settlement.sandbox, operatingMode: mode });
  } catch (e) { next(e); }
});

// Public front ends + their public APIs
app.use('/pay/api', checkoutRoutes);
app.use('/pay', express.static(PUBLIC, { index: 'pay.html' }));
app.use('/claim/api', claimPortalRoutes);
app.use('/claim', express.static(PUBLIC, { index: 'claim.html' }));
app.use('/verify/api', verifyPortalRoutes);
app.use('/verify', express.static(PUBLIC, { index: 'verify.html' }));
// Patient self-service clinical check-in (Product Development Environment /
// VBC) — OTP-verified by phone, not a tenant/payer key; see routes/clinicalPortal.js.
app.use('/clinical/api', clinicalPortalRoutes);
app.use('/clinical', express.static(PUBLIC, { index: 'clinical.html' }));
app.use('/solutions/api', solutionsPortalRoutes);
app.use('/solutions', express.static(PUBLIC, { index: 'solutions.html' }));
// InsureCredit: applicant/funder pages (token links) and the USSD + ConfirmU callbacks (secret-in-path).
// Short links used in SMS/email (long query strings were being broken up in transit).
app.get('/c/:t', (req, res) => res.redirect(`/credit/?t=${encodeURIComponent(req.params.t)}`));
app.get('/n/:t', (req, res) => res.redirect(`/credit/?s=${encodeURIComponent(req.params.t)}`));
app.use('/credit/api', creditPortalRoutes);
app.use('/credit', express.static(PUBLIC, { index: 'credit.html' }));
app.get('/s/:t', (req, res) => res.redirect(`/savings/?t=${encodeURIComponent(req.params.t)}`));
app.use('/savings/api', secureFundsRoutes.saver);
app.use('/savings/api', savingsHooks.api);
app.use('/secure-cash-hooks', secureFundsRoutes.hooks);
app.use('/savings', express.static(PUBLIC, { index: 'savings.html' }));
app.use('/savings-hooks', savingsHooks.hooks);
app.use('/patient-api/v1', patientApi);
app.use('/i18n/api', i18nApi);
app.use('/o', outreachRoutes.pub);
app.use('/chat/api', devChat.api);
app.use('/chat', express.static(PUBLIC, { index: 'devchat.html' }));
app.use('/chat-hooks', devChat.hooks);
app.use('/ussd', creditHooks.ussd);
app.use('/ussd-hub', ussdHubRoutes.callback);
app.use('/insurecredit-hooks', creditHooks.hooks);
app.use('/erheat/api', erheatRoutes.api);
app.use('/erheat', erheatRoutes.pages);
app.use('/erheat-hooks', erheatRoutes.hooks);
app.use('/kostoma/api', kostomaRoutes.api);
app.use('/kostoma/api', creditTermsRoutes.shops);
app.use('/kostoma-hooks', kostomaRoutes.hooks);
app.use('/help/api', helpRoutes.api);
app.use('/ap-remit-hooks', helpRoutes.hooks);
app.get('/details/:t', (_q, res) => res.sendFile(path.join(PUBLIC, 'help-details.html')));
app.get('/give/:t', (req, res) => res.sendFile(path.join(PUBLIC, 'give.html')));
app.get('/receipt/:t', (req, res) => res.sendFile(path.join(PUBLIC, 'receipt.html')));
app.use('/partner-api', partnerRoutes.api);
app.use('/report/api', reportPortalRoutes);
app.use('/report', express.static(PUBLIC, { index: 'report.html' }));
// Public trial sign-up — the link a prospecting campaign's "YES" reply sends
// back (see services/campaigns.js); also reachable directly. No auth, same
// family as /verify and /clinical above.
app.use('/register/api', registerPortalRoutes);
app.use('/register', express.static(PUBLIC, { index: 'register.html' }));
// Master Control has two doors. /app/platformchief.html is the chief administrator's (platform key; keep this address to yourself).
// /app/platform.html is for sub-admins: they sign in with their own password and see only the areas they were given.
const adminPage = (mode) => (req, res, next) => {
  try {
    const html = require('fs').readFileSync(require('path').join(PUBLIC, 'platformchief.html'), 'utf8')
      .replace('<head>', `<head><script>window.ADMIN_MODE=${JSON.stringify(mode)};${mode === 'sub' ? "try{window.SUB_TOKEN=sessionStorage.getItem('hnn.sub')||''}catch(e){}(function(){var f=window.fetch.bind(window);window.fetch=function(u,o){if(!window.SUB_TOKEN&&typeof u==='string'&&u.indexOf('/api/platform')===0)return new Promise(function(){});if(window.SUB_TOKEN&&typeof u==='string'&&u.indexOf('/api/platform')===0){var h=new Headers((o&&o.headers)||{});h.delete('x-platform-key');h.set('Authorization','Bearer '+window.SUB_TOKEN);o=Object.assign({},o||{},{headers:h});}return f(u,o);};})();" : ''}</script>`);
    res.set('Content-Type', 'text/html; charset=utf-8'); res.set('Cache-Control', 'no-store'); res.send(html);
  } catch (e) { next(e); }
};
app.get('/app/platform.html', adminPage('sub'));
app.get('/app/platformchief.html', adminPage('chief'));
app.use('/app', express.static(PUBLIC));

// Payer API (insurer RX / employer HR systems) — payer key
app.use('/api/payer', payerApiRoutes);
// Admin console API (IT leads) — x-admin-key
app.use('/api/admin', adminRoutes);
// Master control board (SaaS owners) — x-platform-key
app.use('/sms-hooks', smsHooksRoutes);
app.use('/api/platform/i18n', authPlatform, platformI18n);
app.use('/api/platform/outreach', authPlatform, outreachRoutes.admin);
app.use('/api/platform/erheat', authPlatform, erheatRoutes.admin);
app.use('/api/platform/kostoma', authPlatform, kostomaRoutes.admin);
app.use('/api/platform/ap-remit', authPlatform, helpRoutes.admin);
app.use('/api/platform/credit-terms', authPlatform, creditTermsRoutes.admin);
app.use('/api/platform/secure-funds', authPlatform, secureFundsRoutes.admin);
app.use('/api/platform/ussd', authPlatform, ussdHubRoutes.admin);
app.use('/admin-api', subAdminRoutes.api);
app.use('/currency/api', currencyRoutes.api);
app.use('/api/platform/currencies', authPlatform, currencyRoutes.admin);
app.use('/api/platform/price-books', authPlatform, require('./routes/priceBooksAdmin'));
app.use('/api/platform/admins', authPlatform, subAdminRoutes.admin);
app.use('/api/platform/accounts', authPlatform, accountControlAdmin);
app.use('/api/platform/partners', authPlatform, partnerRoutes.admin);
app.use('/api/platform/patient-auth', authPlatform, patientAuthAdmin);
app.use('/api/platform', authPlatform, platformRoutes);
// Collection gateway webhook
app.use('/api/v1/webhooks', webhookRoutes);
// EMR/EHR partner clinical-observation feed (Product Development Environment /
// VBC) — the partner's OWN api_key, not a tenant's; see routes/emr.js.
app.use('/api/v1/emr', emrRoutes);

// Clinic / EHR / EMR API — tenant key
app.use('/api/v1', authTenant);
app.use('/api/v1', requireLicense);  // no-op unless HNN requires a licence
app.use('/api/v1/help-requests', helpRoutes.facility);
app.use('/api/v1/working-capital', creditTermsRoutes.hospital);
app.use('/api/v1/secure-cash', secureFundsRoutes.cashier);
app.use('/api/v1/bills', billsRoutes);
app.use('/api/v1/payments', paymentsRoutes);
app.use('/api/v1/claims', claimsRoutes);
app.use('/api/v1/financing', requireFeature('financing'), financingRoutes);
app.use('/api/v1/savings', savingsRoutes);
app.use('/api/v1/ledger', requireFeature('ledger'), ledgerRoutes);
app.use('/api/v1/claimit', requireFeature('claimit'), claimitRoutes);
// Hospital-side manual entry of clinical indicators — see routes/clinical.js.
app.use('/api/v1/clinical-observations', clinicalRoutes);
app.use('/api/v1/dashboard', dashboardRoutes);
app.use('/api/v1/solutions', solutionsApiRoutes);
app.use('/api/v1', institutionsRoutes);

// No dead ends: a page or address that does not exist answers with where to go next, never a bare error.
app.use(require('./lib/nextPage').notFound);
app.use(errorHandler);

if (require.main === module) {
  store.init().then(() => campaigns.ensureSeedGroup()).then(() => insurecredit.ensureDefaultProduct().catch((e) => console.error('[insurecredit] default product:', e.message)))
    .then(() => aiAdjudication.ensureDefaultProduct().catch((e) => console.error('[aiAdjudication] default product:', e.message)))
    .then(() => savingsPlans.ensureDefaultProduct().catch((e) => console.error('[savings] default product:', e.message))).then(() => operatingMode.get()).then((mode) => app.listen(config.port, () => {
    const rail = (sandbox) => (sandbox ? 'sandbox' : 'LIVE');
    console.log(`Composite Billing Platform on :${config.port} `
      + `(settlement=${rail(mode.settlement.sandbox)}, messaging=${rail(mode.messaging.sandbox)}`
      + `${mode.seededFromEnv ? ', from env defaults — nothing saved in Master Control yet' : ''})`);
    console.log(`  Clinic terminal : http://localhost:${config.port}/app/biller.html`);
    console.log(`  Clinic dashboard: http://localhost:${config.port}/app/dashboard.html`);
    console.log(`  Payer inbox     : http://localhost:${config.port}/app/payers.html`);
    console.log(`  IT-lead console : http://localhost:${config.port}/app/admin.html`);
    console.log(`  Master control  : http://localhost:${config.port}/app/platformchief.html (sub-admins: /app/platform.html)`);
    console.log(`  Clinical check-in: http://localhost:${config.port}/clinical/`);

    // Background sweeps: claim expiry/revert-to-RX and consolidated settlement
    // batches (daily/biweekly cycles). Both are explicitly designed to be safe
    // to call as often as you like -- a claim/group that isn't due yet is just
    // skipped, never double-processed (see their own header comments) -- and
    // each is guarded independently so one failing never stops the other or
    // the server itself. Master Control can also trigger either manually
    // (POST /claim-expiry/run, POST /settlement-batches/run-due) between sweeps.
    const SWEEP_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
    const runSweeps = () => {
      claimExpiry.runExpiryPass().catch((e) => console.error('[claimExpiry] sweep failed:', e));
      settlementBatches.runDue().catch((e) => console.error('[settlementBatches] sweep failed:', e));
      insurecredit.runAutoSend().catch((e) => console.error('[insurecredit] auto-send failed:', e));
      aiAdjudication.runPendingPass().catch((e) => console.error('[aiAdjudication] pending pass failed:', e));
      savingsPlans.runReminders().catch((e) => console.error('[savings] reminders failed:', e));
      patientAccounts.runAppointmentReminders().catch((e) => console.error('[patient-accounts] appointment reminders failed:', e));
      erheat.sweep().catch((e) => console.error('[erheat] sweep failed:', e));
      kostoma.sweep().catch((e) => console.error('[kostoma] sweep failed:', e));
      helpRequests.sweep().catch((e) => console.error('[help] sweep failed:', e));
      creditTerms.sweepAdvances(creditTermsRoutes.hooks).catch((e) => console.error('[credit] sweep failed:', e));
      kostomaSponsor.sweep().catch((e) => console.error('[kostoma] sponsor sweep failed:', e));
      outreach.runDue({ dryRun: false }).catch((e) => console.error('[outreach] sweep failed:', e));
    };
    setTimeout(runSweeps, 60 * 1000);       // first pass shortly after startup, not a full interval away
    setInterval(runSweeps, SWEEP_INTERVAL_MS);
  })).catch((e) => { console.error('Startup failed:', e); process.exit(1); });
}
module.exports = app;
