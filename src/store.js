'use strict';

/**
 * Async repository. Two interchangeable backends behind one API:
 *   - Postgres (when DATABASE_URL is set) — survives restarts, scales to many instances.
 *   - In-memory (otherwise) — zero-infra local/demo, used by the test harness.
 *
 * Domain objects keep their exact shape; queryable fields are mirrored into
 * columns, the whole object lives in a JSONB `data` column. Money-moving paths
 * use tx() with row locks (FOR UPDATE) in Postgres to stay correct across instances.
 */
const seed = require('./seed');

const usePg = !!process.env.DATABASE_URL;
let pool = null;

// ----------------------------------------------------------------------------
// Postgres backend
// ----------------------------------------------------------------------------
function pgInit() {
  const { Pool } = require('pg');
  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: parseInt(process.env.PG_POOL_MAX || '10', 10),
    ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : false,
  });
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tenants (id text PRIMARY KEY, api_key text UNIQUE, data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS payers (id text PRIMARY KEY, api_key text UNIQUE, data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS financiers (id text PRIMARY KEY, api_key text, data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS bills (id text PRIMARY KEY, tenant_id text, status text, created_at timestamptz DEFAULT now(), data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS claims (id text PRIMARY KEY, tenant_id text, payer_id text, bill_id text, status text, token text UNIQUE, created_at timestamptz DEFAULT now(), data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS payments (id text PRIMARY KEY, bill_id text, status text, created_at timestamptz DEFAULT now(), data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS financings (id text PRIMARY KEY, tenant_id text, bill_id text, status text, created_at timestamptz DEFAULT now(), data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS reports (id text PRIMARY KEY, tenant_id text, bill_id text, share_token text UNIQUE, created_at timestamptz DEFAULT now(), data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS verifications (id text PRIMARY KEY, tenant_id text, bill_id text, status text, token text UNIQUE, created_at timestamptz DEFAULT now(), data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS prior_approvals (id text PRIMARY KEY, payer_id text, member_id text, status text, created_at timestamptz DEFAULT now(), data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS notifications (id text PRIMARY KEY, bill_id text, created_at timestamptz DEFAULT now(), data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS ledger (id text PRIMARY KEY, tenant_id text, bill_id text, type text, amount numeric, currency text, cash_movement boolean, created_at timestamptz DEFAULT now(), data jsonb NOT NULL);
ALTER TABLE IF EXISTS payers ADD COLUMN IF NOT EXISTS tenant_id text;
CREATE INDEX IF NOT EXISTS idx_payers_tenant ON payers(tenant_id);
ALTER TABLE IF EXISTS tenants ADD COLUMN IF NOT EXISTS edition text;
CREATE TABLE IF NOT EXISTS users (id text PRIMARY KEY, api_key text UNIQUE, role text, org_type text, org_id text, status text, created_at timestamptz DEFAULT now(), data jsonb NOT NULL);
CREATE INDEX IF NOT EXISTS idx_users_org ON users(org_type, org_id);
CREATE TABLE IF NOT EXISTS licenses (key text PRIMARY KEY, edition text, status text, org_id text, created_at timestamptz DEFAULT now(), data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS emr_partners (id text PRIMARY KEY, api_key text UNIQUE, data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS settings (key text PRIMARY KEY, data jsonb NOT NULL, updated_at timestamptz DEFAULT now());
CREATE TABLE IF NOT EXISTS networks (id text PRIMARY KEY, payer_id text, tenant_id text, status text, updated_at timestamptz DEFAULT now(), data jsonb NOT NULL);
CREATE INDEX IF NOT EXISTS idx_networks_payer ON networks(payer_id);
CREATE INDEX IF NOT EXISTS idx_networks_tenant ON networks(tenant_id);
CREATE TABLE IF NOT EXISTS pricing_rules (id text PRIMARY KEY, tenant_id text, type text, data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS claimit (id text PRIMARY KEY, tenant_id text, bill_id text, status text, created_at timestamptz DEFAULT now(), data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS idempotency_keys (scope text, key text, request_hash text, status text, response_status int, response_body jsonb, created_at timestamptz DEFAULT now(), PRIMARY KEY (scope, key));
-- Product Development Environment (services/products.js, metricsLibrary.js, incentives.js):
-- a payer-built VBC / promotional-campaign / loyalty "product", the clinical
-- observations an EMR/EHR partner feeds in to measure it, and the incentive/
-- penalty/cashback figures the engine accrues against it.
CREATE TABLE IF NOT EXISTS clinical_observations (id text PRIMARY KEY, payer_id text, member_id text, tenant_id text, emr_partner_id text, condition text, type text, recorded_at timestamptz, created_at timestamptz DEFAULT now(), data jsonb NOT NULL);
CREATE INDEX IF NOT EXISTS idx_observations_payer_cond ON clinical_observations(payer_id, condition);
CREATE INDEX IF NOT EXISTS idx_observations_member ON clinical_observations(payer_id, member_id);
-- Manual/self-service clinical entry (services/clinicalLinks.js): an OTP-verified
-- binding of a phone number to a payer+member, used both to gate the patient
-- self-entry web portal and to attribute inbound SMS/WhatsApp readings
-- (routes/webhooks.js) to the right member without a bill or EMR feed in play.
CREATE TABLE IF NOT EXISTS clinical_links (id text PRIMARY KEY, payer_id text, member_id text, phone_normalized text, status text, created_at timestamptz DEFAULT now(), data jsonb NOT NULL);
CREATE INDEX IF NOT EXISTS idx_clinical_links_member ON clinical_links(payer_id, member_id);
CREATE INDEX IF NOT EXISTS idx_clinical_links_phone ON clinical_links(phone_normalized, status);
CREATE TABLE IF NOT EXISTS products (id text PRIMARY KEY, type text, payer_id text, status text, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(), data jsonb NOT NULL);
CREATE INDEX IF NOT EXISTS idx_products_payer ON products(payer_id);
CREATE INDEX IF NOT EXISTS idx_products_type ON products(type);
-- Append-only, same convention as 'ledger' (no UPDATE/DELETE -- corrections are new entries).
CREATE TABLE IF NOT EXISTS incentive_accruals (id text PRIMARY KEY, product_id text, payer_id text, beneficiary_type text, beneficiary_id text, amount numeric, currency text, kind text, created_at timestamptz DEFAULT now(), data jsonb NOT NULL);
CREATE INDEX IF NOT EXISTS idx_accruals_product ON incentive_accruals(product_id);
CREATE INDEX IF NOT EXISTS idx_accruals_payer ON incentive_accruals(payer_id);
CREATE INDEX IF NOT EXISTS idx_accruals_beneficiary ON incentive_accruals(beneficiary_type, beneficiary_id);
CREATE INDEX IF NOT EXISTS idx_bills_tenant ON bills(tenant_id);
CREATE INDEX IF NOT EXISTS idx_claims_tenant ON claims(tenant_id);
CREATE INDEX IF NOT EXISTS idx_claims_payer ON claims(payer_id);
ALTER TABLE IF EXISTS claims ADD COLUMN IF NOT EXISTS bill_id text;
CREATE INDEX IF NOT EXISTS idx_claims_bill ON claims(bill_id);
CREATE INDEX IF NOT EXISTS idx_notifications_bill ON notifications(bill_id);
CREATE INDEX IF NOT EXISTS idx_verifications_bill ON verifications(bill_id);
CREATE INDEX IF NOT EXISTS idx_verifications_tenant ON verifications(tenant_id);
CREATE INDEX IF NOT EXISTS idx_prior_approvals_payer ON prior_approvals(payer_id);
CREATE INDEX IF NOT EXISTS idx_prior_approvals_member ON prior_approvals(member_id);
CREATE INDEX IF NOT EXISTS idx_ledger_tenant ON ledger(tenant_id);
CREATE INDEX IF NOT EXISTS idx_ledger_bill ON ledger(bill_id);
CREATE INDEX IF NOT EXISTS idx_pricing_tenant ON pricing_rules(tenant_id);
CREATE INDEX IF NOT EXISTS idx_claimit_tenant ON claimit(tenant_id);
-- Claims automation / settlement-flexibility gaps (services/claimsAutomation.js,
-- claimExpiry.js, settlementBatches.js, funders.js): funders are the lightweight
-- "who this disbursement is really on behalf of" entities for TPA-style multi-
-- funder settlement (e.g. a payer settling on behalf of a named trust fund);
-- settlement_batches record one consolidated A2A transfer covering several
-- claims for the same tenant+payer on a non-immediate settlement cycle.
CREATE TABLE IF NOT EXISTS funders (id text PRIMARY KEY, created_at timestamptz DEFAULT now(), data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS settlement_batches (id text PRIMARY KEY, tenant_id text, payer_id text, status text, created_at timestamptz DEFAULT now(), data jsonb NOT NULL);
CREATE INDEX IF NOT EXISTS idx_settlement_batches_tenant ON settlement_batches(tenant_id);
CREATE INDEX IF NOT EXISTS idx_settlement_batches_payer ON settlement_batches(payer_id);
-- Prospecting campaigns (Master Control "Campaigns" tab, services/campaigns.js):
-- a named group of contacts (e.g. the seeded Ghana health-provider list), the
-- contacts in it, each bulk send run against a group, and the per-recipient
-- outcome of that run. Phone matching for inbound "YES" replies uses the
-- JSONB phoneNormalized field, same trade-off already made for verifications
-- and clinical_links -- fine at this scale, no dedicated column/index.
CREATE TABLE IF NOT EXISTS campaign_groups (id text PRIMARY KEY, created_at timestamptz DEFAULT now(), data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS campaign_contacts (id text PRIMARY KEY, group_id text, created_at timestamptz DEFAULT now(), data jsonb NOT NULL);
CREATE INDEX IF NOT EXISTS idx_campaign_contacts_group ON campaign_contacts(group_id);
CREATE TABLE IF NOT EXISTS campaigns (id text PRIMARY KEY, group_id text, status text, created_at timestamptz DEFAULT now(), data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS campaign_sends (id text PRIMARY KEY, campaign_id text, status text, created_at timestamptz DEFAULT now(), data jsonb NOT NULL);
CREATE INDEX IF NOT EXISTS idx_campaign_sends_campaign ON campaign_sends(campaign_id);
CREATE TABLE IF NOT EXISTS sms_log (id text PRIMARY KEY, status text, created_at timestamptz DEFAULT now(), data jsonb NOT NULL);
CREATE INDEX IF NOT EXISTS idx_sms_log_provider ON sms_log((data->>'providerMessageId'));
CREATE TABLE IF NOT EXISTS pharmacy_quotes (id text PRIMARY KEY, upload_id text, created_at timestamptz DEFAULT now(), data jsonb NOT NULL);
CREATE INDEX IF NOT EXISTS idx_pharmacy_quotes_upload ON pharmacy_quotes(upload_id);
CREATE TABLE IF NOT EXISTS sms_inbox (id text PRIMARY KEY, created_at timestamptz DEFAULT now(), data jsonb NOT NULL);
-- InsureCredit micro-loan applications (services/insurecredit.js). app_no is the
-- numeric application number given to the client (also dialled on USSD), and token is
-- the unguessable part of the SMS link. Funder shares live inside the JSONB.
CREATE TABLE IF NOT EXISTS credit_applications (id text PRIMARY KEY, app_no text UNIQUE, token text UNIQUE, status text, tenant_id text, created_at timestamptz DEFAULT now(), data jsonb NOT NULL);
CREATE INDEX IF NOT EXISTS idx_credit_applications_tenant ON credit_applications(tenant_id);
CREATE INDEX IF NOT EXISTS idx_credit_applications_bill ON credit_applications((data->>'billId'));
-- AI adjudication verdicts (services/aiAdjudication.js): one row per scoring of a claim,
-- later stamped with the human/rules/AI outcome. That stream is the benchmark and the
-- training set, so it is kept even after the claim is settled.
CREATE TABLE IF NOT EXISTS ai_adjudications (id text PRIMARY KEY, claim_id text, payer_id text, product_id text, recommendation text, outcome text, decided_by text, created_at timestamptz DEFAULT now(), data jsonb NOT NULL);
CREATE INDEX IF NOT EXISTS idx_ai_adjudications_claim ON ai_adjudications(claim_id);
CREATE INDEX IF NOT EXISTS idx_ai_adjudications_product ON ai_adjudications(product_id);
CREATE INDEX IF NOT EXISTS idx_ai_adjudications_payer ON ai_adjudications(payer_id);
-- BirthPrep savings plans (services/savingsPlans.js): plan_no is given to the patient; token is the link.
CREATE TABLE IF NOT EXISTS savings_plans (id text PRIMARY KEY, plan_no text UNIQUE, token text UNIQUE, tenant_id text, status text, created_at timestamptz DEFAULT now(), data jsonb NOT NULL);
CREATE INDEX IF NOT EXISTS idx_savings_plans_tenant ON savings_plans(tenant_id);
-- Public trial sign-ups (register.html / routes/registerPortal.js), whether
-- from the campaign "YES" reply link or a direct visit to /register/.
CREATE TABLE IF NOT EXISTS trial_registrations (id text PRIMARY KEY, org_type text, status text, created_at timestamptz DEFAULT now(), data jsonb NOT NULL);
`;

// Build a repo whose queries run through `exec` (the pool, or a tx client).
function pgRepo(exec) {
  const one = async (text, params) => (await exec(text, params)).rows[0]?.data || null;
  const many = async (text, params) => (await exec(text, params)).rows.map((r) => r.data);
  const upsert = (table, cols) => {
    const names = ['id', ...cols, 'data'];
    const ph = names.map((_, i) => `$${i + 1}`).join(', ');
    const set = [...cols, 'data'].map((c) => `${c}=EXCLUDED.${c}`).join(', ');
    return `INSERT INTO ${table} (${names.join(', ')}) VALUES (${ph}) ON CONFLICT (id) DO UPDATE SET ${set}`;
  };

  return {
    tenants: {
      byApiKey: (k) => one('SELECT data FROM tenants WHERE api_key=$1', [k]),
      get: (id) => one('SELECT data FROM tenants WHERE id=$1', [id]),
      all: () => many('SELECT data FROM tenants', []),
      save: (o) => exec(upsert('tenants', ['api_key', 'edition']), [o.id, o.apiKey, o.edition || null, o]),
    },
    payers: {
      byApiKey: (k) => one('SELECT data FROM payers WHERE api_key=$1', [k]),
      get: (id) => one('SELECT data FROM payers WHERE id=$1', [id]),
      all: () => many('SELECT data FROM payers', []),
      // Global payers (tenant_id NULL) plus this facility's own programmed slots.
      listForTenant: (t) => many('SELECT data FROM payers WHERE tenant_id IS NULL OR tenant_id=$1', [t]),
      listSlots: (t) => many('SELECT data FROM payers WHERE tenant_id=$1', [t]),
      save: (o) => exec(upsert('payers', ['api_key', 'tenant_id']), [o.id, o.apiKey, o.tenantId || null, o]),
    },
    financiers: {
      byApiKey: (k) => one('SELECT data FROM financiers WHERE api_key=$1', [k]),
      get: (id) => one('SELECT data FROM financiers WHERE id=$1', [id]),
      save: (o) => exec(upsert('financiers', ['api_key']), [o.id, o.apiKey || null, o]),
    },
    funders: {
      get: (id) => one('SELECT data FROM funders WHERE id=$1', [id]),
      all: () => many('SELECT data FROM funders ORDER BY created_at', []),
      save: (o) => exec(upsert('funders', []), [o.id, o]),
    },
    settlementBatches: {
      get: (id) => one('SELECT data FROM settlement_batches WHERE id=$1', [id]),
      insert: (b) => exec(upsert('settlement_batches', ['tenant_id', 'payer_id', 'status']), [b.id, b.tenantId, b.payerId, b.status, b]),
      update: (b) => exec(upsert('settlement_batches', ['tenant_id', 'payer_id', 'status']), [b.id, b.tenantId, b.payerId, b.status, b]),
      listByTenant: (t) => many('SELECT data FROM settlement_batches WHERE tenant_id=$1 ORDER BY created_at DESC', [t]),
      all: (limit = 500) => many('SELECT data FROM settlement_batches ORDER BY created_at DESC LIMIT $1', [limit]),
    },
    bills: {
      get: (id, o = {}) => one(`SELECT data FROM bills WHERE id=$1${o.forUpdate ? ' FOR UPDATE' : ''}`, [id]),
      insert: (b) => exec(upsert('bills', ['tenant_id', 'status']), [b.id, b.tenantId, b.status, b]),
      update: (b) => exec(upsert('bills', ['tenant_id', 'status']), [b.id, b.tenantId, b.status, b]),
      listByTenant: (t) => many('SELECT data FROM bills WHERE tenant_id=$1 ORDER BY created_at', [t]),
      // Cross-tenant scan for services/pharmacyPricing.js (gap: cross-pharmacy price
      // comparison) -- the only reader that needs bills from MORE than one tenant at once.
      all: (limit = 3000) => many('SELECT data FROM bills ORDER BY created_at DESC LIMIT $1', [limit]),
    },
    claims: {
      get: (id, o = {}) => one(`SELECT data FROM claims WHERE id=$1${o.forUpdate ? ' FOR UPDATE' : ''}`, [id]),
      byToken: (t) => one('SELECT data FROM claims WHERE token=$1', [t]),
      insert: (c) => exec(upsert('claims', ['tenant_id', 'payer_id', 'bill_id', 'status', 'token']), [c.id, c.tenantId, c.payerId, c.billId, c.status, c.token, c]),
      update: (c) => exec(upsert('claims', ['tenant_id', 'payer_id', 'bill_id', 'status', 'token']), [c.id, c.tenantId, c.payerId, c.billId, c.status, c.token, c]),
      listByTenant: (t) => many('SELECT data FROM claims WHERE tenant_id=$1 ORDER BY created_at', [t]),
      listByPayer: (p) => many('SELECT data FROM claims WHERE payer_id=$1 ORDER BY created_at', [p]),
      listByBill: (b) => many('SELECT data FROM claims WHERE bill_id=$1 ORDER BY created_at', [b]),
      all: (limit = 500) => many('SELECT data FROM claims ORDER BY created_at DESC LIMIT $1', [limit]),
      byStatus: (st, limit = 500) => many('SELECT data FROM claims WHERE status=$1 ORDER BY created_at DESC LIMIT $2', [st, limit]),
    },
    payments: {
      get: (id) => one('SELECT data FROM payments WHERE id=$1', [id]),
      insert: (p) => exec(upsert('payments', ['bill_id', 'status']), [p.id, p.billId, p.status, p]),
      update: (p) => exec(upsert('payments', ['bill_id', 'status']), [p.id, p.billId, p.status, p]),
    },
    financings: {
      get: (id) => one('SELECT data FROM financings WHERE id=$1', [id]),
      insert: (f) => exec(upsert('financings', ['tenant_id', 'bill_id', 'status']), [f.id, f.tenantId, f.billId, f.status, f]),
      update: (f) => exec(upsert('financings', ['tenant_id', 'bill_id', 'status']), [f.id, f.tenantId, f.billId, f.status, f]),
    },
    reports: {
      get: (id) => one('SELECT data FROM reports WHERE id=$1', [id]),
      byToken: (t) => one('SELECT data FROM reports WHERE share_token=$1', [t]),
      insert: (r) => exec(upsert('reports', ['tenant_id', 'bill_id', 'share_token']), [r.id, r.tenantId, r.billId, r.shareToken, r]),
    },
    verifications: {
      get: (id) => one('SELECT data FROM verifications WHERE id=$1', [id]),
      byToken: (t) => one('SELECT data FROM verifications WHERE token=$1', [t]),
      byBill: (b) => one('SELECT data FROM verifications WHERE bill_id=$1', [b]),
      listByTenant: (t) => many('SELECT data FROM verifications WHERE tenant_id=$1 ORDER BY created_at', [t]),
      // Phone-matching for inbound SMS/WhatsApp replies (services/verification.js
      // handleInboundReply). No dedicated column/index, same trade-off already
      // made for claimit.byClaimNumber's JSONB lookup — fine at this scale.
      listPendingByPhone: (p) => many(
        "SELECT data FROM verifications WHERE status='pending' AND data->>'phoneNormalized'=$1 ORDER BY created_at", [p]),
      insert: (v) => exec(upsert('verifications', ['tenant_id', 'bill_id', 'status', 'token']), [v.id, v.tenantId, v.billId, v.status, v.token, v]),
      update: (v) => exec(upsert('verifications', ['tenant_id', 'bill_id', 'status', 'token']), [v.id, v.tenantId, v.billId, v.status, v.token, v]),
    },
    priorApprovals: {
      get: (id) => one('SELECT data FROM prior_approvals WHERE id=$1', [id]),
      listByPayer: (p) => many('SELECT data FROM prior_approvals WHERE payer_id=$1 ORDER BY created_at DESC', [p]),
      insert: (pa) => exec(upsert('prior_approvals', ['payer_id', 'member_id', 'status']), [pa.id, pa.payerId, pa.memberId, pa.status, pa]),
      update: (pa) => exec(upsert('prior_approvals', ['payer_id', 'member_id', 'status']), [pa.id, pa.payerId, pa.memberId, pa.status, pa]),
    },
    notifications: {
      insert: (n) => exec(upsert('notifications', ['bill_id']), [n.id, n.billId, n]),
      listByTenant: (t) => many(
        'SELECT n.data FROM notifications n JOIN bills b ON b.id = n.bill_id WHERE b.tenant_id=$1 ORDER BY n.created_at', [t]),
    },
    settings: {
      get: (k) => one('SELECT data FROM settings WHERE key=$1', [k]),
      // Always JSON-encode: the pg driver sends a bare string as text (not JSON) and an array as a Postgres array, both of which a json column rejects.
      set: (k, v) => exec('INSERT INTO settings (key,data) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET data=EXCLUDED.data, updated_at=now()', [k, JSON.stringify(v === undefined ? null : v)]),
      keys: async (prefix) => (await exec('SELECT key FROM settings WHERE left(key, length($1)) = $1', [prefix])).rows.map((r) => r.key),
    },
    networks: {
      get: (payerId, tenantId) => one('SELECT data FROM networks WHERE id=$1', [`${payerId}:${tenantId}`]),
      listByPayer: (p) => many('SELECT data FROM networks WHERE payer_id=$1 ORDER BY updated_at DESC', [p]),
      listByTenant: (t) => many('SELECT data FROM networks WHERE tenant_id=$1', [t]),
      save: (n) => exec(
        `INSERT INTO networks (id,payer_id,tenant_id,status,data) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status, data=EXCLUDED.data, updated_at=now()`,
        [`${n.payerId}:${n.tenantId}`, n.payerId, n.tenantId, n.status, n]),
    },
    users: {
      byApiKey: (k) => one('SELECT data FROM users WHERE api_key=$1', [k]),
      get: (id) => one('SELECT data FROM users WHERE id=$1', [id]),
      all: () => many('SELECT data FROM users ORDER BY created_at DESC', []),
      listByOrg: (t, o) => many('SELECT data FROM users WHERE org_type=$1 AND org_id=$2', [t, o]),
      save: (u) => exec(
        `INSERT INTO users (id,api_key,role,org_type,org_id,status,data) VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (id) DO UPDATE SET api_key=EXCLUDED.api_key, role=EXCLUDED.role,
           org_type=EXCLUDED.org_type, org_id=EXCLUDED.org_id, status=EXCLUDED.status, data=EXCLUDED.data`,
        [u.id, u.apiKey, u.role, u.orgType, u.orgId, u.status, u]),
    },
    licenses: {
      get: (k) => one('SELECT data FROM licenses WHERE key=$1', [k]),
      all: () => many('SELECT data FROM licenses ORDER BY created_at DESC', []),
      save: (l) => exec(
        `INSERT INTO licenses (key,edition,status,org_id,data) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (key) DO UPDATE SET edition=EXCLUDED.edition, status=EXCLUDED.status,
           org_id=EXCLUDED.org_id, data=EXCLUDED.data`,
        [l.key, l.edition, l.status, l.orgId || null, l]),
    },
    emrPartners: {
      byApiKey: (k) => one('SELECT data FROM emr_partners WHERE api_key=$1', [k]),
      get: (id) => one('SELECT data FROM emr_partners WHERE id=$1', [id]),
      all: () => many('SELECT data FROM emr_partners', []),
      save: (p) => exec(
        `INSERT INTO emr_partners (id,api_key,data) VALUES ($1,$2,$3)
         ON CONFLICT (id) DO UPDATE SET api_key=EXCLUDED.api_key, data=EXCLUDED.data`,
        [p.id, p.apiKey, p]),
    },
    pricing: {
      get: (tenantId, type) => one('SELECT data FROM pricing_rules WHERE id=$1', [`${tenantId}:${type}`]),
      listByTenant: (t) => many('SELECT data FROM pricing_rules WHERE tenant_id=$1 ORDER BY type', [t]),
      save: (r) => exec(
        `INSERT INTO pricing_rules (id,tenant_id,type,data) VALUES ($1,$2,$3,$4)
         ON CONFLICT (id) DO UPDATE SET tenant_id=EXCLUDED.tenant_id, type=EXCLUDED.type, data=EXCLUDED.data`,
        [`${r.tenantId}:${r.type}`, r.tenantId, r.type, r]),
    },
    claimit: {
      get: (id) => one('SELECT data FROM claimit WHERE id=$1', [id]),
      insert: (c) => exec(
        `INSERT INTO claimit (id,tenant_id,bill_id,status,data) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status, data=EXCLUDED.data`,
        [c.id, c.tenantId, c.billId, c.status, c]),
      update: (c) => exec(
        `INSERT INTO claimit (id,tenant_id,bill_id,status,data) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status, data=EXCLUDED.data`,
        [c.id, c.tenantId, c.billId, c.status, c]),
      listByTenant: (t) => many('SELECT data FROM claimit WHERE tenant_id=$1 ORDER BY created_at DESC', [t]),
      byClaimNumber: (t, num) => one("SELECT data FROM claimit WHERE tenant_id=$1 AND data->>'nhisClaimNumber'=$2", [t, num]),
    },
    // Append-only money ledger (no UPDATE/DELETE — corrections are new entries).
    ledger: {
      insert: (e) => exec(
        'INSERT INTO ledger (id,tenant_id,bill_id,type,amount,currency,cash_movement,data) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
        [e.id, e.tenantId, e.billId, e.type, e.amount, e.currency, e.cashMovement, e]),
      listByTenant: (t, limit = 100) => many('SELECT data FROM ledger WHERE tenant_id=$1 ORDER BY created_at DESC LIMIT $2', [t, limit]),
      listByBill: (b) => many('SELECT data FROM ledger WHERE bill_id=$1 ORDER BY created_at', [b]),
      all: (limit = 5000) => many('SELECT data FROM ledger ORDER BY created_at DESC LIMIT $1', [limit]),
      // payer_id comes from refs.payerId on the entry itself (fees.js) — not a
      // real column, extracted from the jsonb data so revenue can be sliced by
      // payer (insurer/employer) as well as by client, with no migration.
      revenueAll: async () => (await exec(
        `SELECT tenant_id, type, data->'refs'->>'payerId' AS payer_id, count(*)::int AS n, COALESCE(SUM(amount),0) AS total
         FROM ledger WHERE type LIKE 'platform_fee_%' GROUP BY tenant_id, type, data->'refs'->>'payerId'`, [])).rows,
      summary: async (t) => (await exec(
        'SELECT type, count(*)::int AS n, COALESCE(SUM(amount) FILTER (WHERE cash_movement),0) AS cash, COALESCE(SUM(amount),0) AS total FROM ledger WHERE tenant_id=$1 GROUP BY type', [t])).rows,
    },
    // ---- Product Development Environment ----------------------------------
    observations: {
      get: (id) => one('SELECT data FROM clinical_observations WHERE id=$1', [id]),
      listByPayer: (payerId) => many(
        'SELECT data FROM clinical_observations WHERE payer_id=$1 ORDER BY recorded_at', [payerId]),
      listByPayerCondition: (payerId, condition) => many(
        'SELECT data FROM clinical_observations WHERE payer_id=$1 AND condition=$2 ORDER BY recorded_at', [payerId, condition]),
      listByMember: (payerId, memberId) => many(
        'SELECT data FROM clinical_observations WHERE payer_id=$1 AND member_id=$2 ORDER BY recorded_at', [payerId, memberId]),
      insert: (o) => exec(
        `INSERT INTO clinical_observations (id,payer_id,member_id,tenant_id,emr_partner_id,condition,type,recorded_at,data)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [o.id, o.payerId, o.memberId, o.tenantId || null, o.emrPartnerId || null, o.condition || null, o.type, o.recordedAt, o]),
    },
    clinicalLinks: {
      get: (id) => one('SELECT data FROM clinical_links WHERE id=$1', [id]),
      listActiveByPhone: (p) => many("SELECT data FROM clinical_links WHERE phone_normalized=$1 AND status='active' ORDER BY created_at DESC", [p]),
      listPendingByPhone: (p) => many("SELECT data FROM clinical_links WHERE phone_normalized=$1 AND status='pending' ORDER BY created_at DESC", [p]),
      insert: (l) => exec(upsert('clinical_links', ['payer_id', 'member_id', 'phone_normalized', 'status']),
        [l.id, l.payerId, l.memberId, l.phoneNormalized, l.status, l]),
      update: (l) => exec(upsert('clinical_links', ['payer_id', 'member_id', 'phone_normalized', 'status']),
        [l.id, l.payerId, l.memberId, l.phoneNormalized, l.status, l]),
    },
    products: {
      get: (id) => one('SELECT data FROM products WHERE id=$1', [id]),
      all: () => many('SELECT data FROM products ORDER BY created_at DESC', []),
      listByPayer: (p) => many('SELECT data FROM products WHERE payer_id=$1 ORDER BY created_at DESC', [p]),
      listByType: (t) => many('SELECT data FROM products WHERE type=$1 ORDER BY created_at DESC', [t]),
      save: (p) => exec(
        `INSERT INTO products (id,type,payer_id,status,data) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (id) DO UPDATE SET type=EXCLUDED.type, payer_id=EXCLUDED.payer_id,
           status=EXCLUDED.status, data=EXCLUDED.data, updated_at=now()`,
        [p.id, p.type, p.payerId, p.status, p]),
    },
    accruals: {
      insert: (a) => exec(
        `INSERT INTO incentive_accruals (id,product_id,payer_id,beneficiary_type,beneficiary_id,amount,currency,kind,data)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [a.id, a.productId, a.payerId, a.beneficiaryType, a.beneficiaryId, a.amount, a.currency, a.kind, a]),
      listByProduct: (productId, limit = 500) => many(
        'SELECT data FROM incentive_accruals WHERE product_id=$1 ORDER BY created_at DESC LIMIT $2', [productId, limit]),
      listByBeneficiary: (beneficiaryType, beneficiaryId, limit = 500) => many(
        'SELECT data FROM incentive_accruals WHERE beneficiary_type=$1 AND beneficiary_id=$2 ORDER BY created_at DESC LIMIT $3',
        [beneficiaryType, beneficiaryId, limit]),
      listByPayer: (payerId, limit = 1000) => many(
        'SELECT data FROM incentive_accruals WHERE payer_id=$1 ORDER BY created_at DESC LIMIT $2', [payerId, limit]),
    },
    // ---- Prospecting campaigns ----------------------------------------------
    campaignGroups: {
      get: (id) => one('SELECT data FROM campaign_groups WHERE id=$1', [id]),
      all: () => many('SELECT data FROM campaign_groups ORDER BY created_at', []),
      save: (g) => exec(upsert('campaign_groups', []), [g.id, g]),
    },
    campaignContacts: {
      get: (id) => one('SELECT data FROM campaign_contacts WHERE id=$1', [id]),
      listByGroup: (groupId) => many('SELECT data FROM campaign_contacts WHERE group_id=$1 ORDER BY created_at', [groupId]),
      insert: (c) => exec(upsert('campaign_contacts', ['group_id']), [c.id, c.groupId, c]),
      update: (c) => exec(upsert('campaign_contacts', ['group_id']), [c.id, c.groupId, c]),
      countByGroup: async (groupId) => {
        const r = await exec('SELECT count(*)::int AS n FROM campaign_contacts WHERE group_id=$1', [groupId]);
        return r.rows[0]?.n || 0;
      },
    },
    campaigns: {
      get: (id) => one('SELECT data FROM campaigns WHERE id=$1', [id]),
      all: () => many('SELECT data FROM campaigns ORDER BY created_at DESC', []),
      insert: (c) => exec(upsert('campaigns', ['group_id', 'status']), [c.id, c.groupId, c.status, c]),
      update: (c) => exec(upsert('campaigns', ['group_id', 'status']), [c.id, c.groupId, c.status, c]),
    },
    campaignSends: {
      insert: (s) => exec(upsert('campaign_sends', ['campaign_id', 'status']), [s.id, s.campaignId, s.status, s]),
      listByCampaign: (campaignId) => many('SELECT data FROM campaign_sends WHERE campaign_id=$1 ORDER BY created_at', [campaignId]),
      listSentByPhone: (phoneNormalized) => many(
        "SELECT data FROM campaign_sends WHERE status='sent' AND data->>'phoneNormalized'=$1 ORDER BY created_at DESC", [phoneNormalized]),
    },
    pharmacyQuotes: {
      insert: (q) => exec(upsert('pharmacy_quotes', ['upload_id']), [q.id, q.uploadId, q]),
      all: (limit = 50000) => many('SELECT data FROM pharmacy_quotes ORDER BY created_at DESC LIMIT $1', [limit]),
      deleteByUpload: async (uploadId) => (await exec('DELETE FROM pharmacy_quotes WHERE upload_id=$1', [uploadId])).rowCount || 0,
    },
    smsLog: {
      insert: (m) => exec(upsert('sms_log', ['status']), [m.id, m.status, m]),
      update: (m) => exec(upsert('sms_log', ['status']), [m.id, m.status, m]),
      get: (id) => one('SELECT data FROM sms_log WHERE id=$1', [id]),
      byProviderId: (pid) => one("SELECT data FROM sms_log WHERE data->>'providerMessageId'=$1 ORDER BY created_at DESC LIMIT 1", [pid]),
      all: (limit = 5000) => many('SELECT data FROM sms_log ORDER BY created_at DESC LIMIT $1', [limit]),
    },
    credits: {
      get: (id) => one('SELECT data FROM credit_applications WHERE id=$1', [id]),
      byAppNo: (n) => one('SELECT data FROM credit_applications WHERE app_no=$1', [n]),
      byToken: (tk) => one('SELECT data FROM credit_applications WHERE token=$1', [tk]),
      byShareToken: (tk) => one('SELECT data FROM credit_applications WHERE data->\'shares\' @> $1::jsonb', [JSON.stringify([{ token: tk }])]),
      byBill: (billId) => many("SELECT data FROM credit_applications WHERE data->>'billId'=$1 ORDER BY created_at DESC", [billId]),
      insert: (a) => exec(upsert('credit_applications', ['app_no', 'token', 'status', 'tenant_id']), [a.id, a.appNo, a.token, a.status, a.tenantId || null, a]),
      update: (a) => exec(upsert('credit_applications', ['app_no', 'token', 'status', 'tenant_id']), [a.id, a.appNo, a.token, a.status, a.tenantId || null, a]),
      all: (limit = 5000) => many('SELECT data FROM credit_applications ORDER BY created_at DESC LIMIT $1', [limit]),
    },
    savingsPlans: {
      get: (id) => one('SELECT data FROM savings_plans WHERE id=$1', [id]),
      byPlanNo: (n) => one('SELECT data FROM savings_plans WHERE plan_no=$1', [n]),
      byToken: (t) => one('SELECT data FROM savings_plans WHERE token=$1', [t]),
      insert: (r) => exec(upsert('savings_plans', ['plan_no', 'token', 'tenant_id', 'status']), [r.id, r.planNo, r.token, r.tenantId, r.status, r]),
      update: (r) => exec(upsert('savings_plans', ['plan_no', 'token', 'tenant_id', 'status']), [r.id, r.planNo, r.token, r.tenantId, r.status, r]),
      all: (limit = 5000) => many('SELECT data FROM savings_plans ORDER BY created_at DESC LIMIT $1', [limit]),
    },
    aiAdjudications: {
      get: (id) => one('SELECT data FROM ai_adjudications WHERE id=$1', [id]),
      byClaim: (c) => one('SELECT data FROM ai_adjudications WHERE claim_id=$1 ORDER BY created_at DESC LIMIT 1', [c]),
      insert: (r) => exec(upsert('ai_adjudications', ['claim_id', 'payer_id', 'product_id', 'recommendation', 'outcome', 'decided_by']), [r.id, r.claimId, r.payerId, r.productId, r.recommendation, r.outcome || null, r.decidedBy || null, r]),
      update: (r) => exec(upsert('ai_adjudications', ['claim_id', 'payer_id', 'product_id', 'recommendation', 'outcome', 'decided_by']), [r.id, r.claimId, r.payerId, r.productId, r.recommendation, r.outcome || null, r.decidedBy || null, r]),
      listByProduct: (p, limit = 5000) => many('SELECT data FROM ai_adjudications WHERE product_id=$1 ORDER BY created_at DESC LIMIT $2', [p, limit]),
      listByPayer: (p, limit = 5000) => many('SELECT data FROM ai_adjudications WHERE payer_id=$1 ORDER BY created_at DESC LIMIT $2', [p, limit]),
      all: (limit = 5000) => many('SELECT data FROM ai_adjudications ORDER BY created_at DESC LIMIT $1', [limit]),
    },
    smsInbox: {
      insert: (m) => exec(upsert('sms_inbox', []), [m.id, m]),
      all: (limit = 5000) => many('SELECT data FROM sms_inbox ORDER BY created_at DESC LIMIT $1', [limit]),
    },
    trialRegistrations: {
      get: (id) => one('SELECT data FROM trial_registrations WHERE id=$1', [id]),
      all: () => many('SELECT data FROM trial_registrations ORDER BY created_at DESC', []),
      listByPhone: (phoneNormalized) => many(
        "SELECT data FROM trial_registrations WHERE data->>'phoneNormalized'=$1 ORDER BY created_at DESC", [phoneNormalized]),
      insert: (r) => exec(upsert('trial_registrations', ['org_type', 'status']), [r.id, r.orgType, r.status, r]),
      update: (r) => exec(upsert('trial_registrations', ['org_type', 'status']), [r.id, r.orgType, r.status, r]),
    },
    idempotency: {
      begin: async (scope, key, hash) => {
        const ins = await exec(
          "INSERT INTO idempotency_keys (scope,key,request_hash,status) VALUES ($1,$2,$3,'in_progress') ON CONFLICT (scope,key) DO NOTHING", [scope, key, hash]);
        if (ins.rowCount > 0) return { claimed: true };
        const ex = await exec('SELECT request_hash,status,response_status,response_body FROM idempotency_keys WHERE scope=$1 AND key=$2', [scope, key]);
        return { claimed: false, existing: ex.rows[0] };
      },
      complete: (scope, key, status, body) => exec(
        "UPDATE idempotency_keys SET status='completed', response_status=$3, response_body=$4 WHERE scope=$1 AND key=$2", [scope, key, status, body]),
      release: (scope, key) => exec('DELETE FROM idempotency_keys WHERE scope=$1 AND key=$2', [scope, key]),
    },
  };
}

async function pgTx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(pgRepo((t, p) => client.query(t, p)));
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

// ----------------------------------------------------------------------------
// In-memory backend (single process)
// ----------------------------------------------------------------------------
function memRepo(M) {
  const list = (map, pred) => [...map.values()].filter(pred);
  return {
    tenants: {
      byApiKey: async (k) => list(M.tenants, (t) => t.apiKey === k)[0] || null,
      get: async (id) => M.tenants.get(id) || null,
      all: async () => [...M.tenants.values()],
      save: async (o) => M.tenants.set(o.id, o),
    },
    payers: {
      byApiKey: async (k) => list(M.payers, (p) => p.apiKey === k)[0] || null,
      get: async (id) => M.payers.get(id) || null,
      all: async () => [...M.payers.values()],
      listForTenant: async (t) => list(M.payers, (p) => !p.tenantId || p.tenantId === t),
      listSlots: async (t) => list(M.payers, (p) => p.tenantId === t),
      save: async (o) => M.payers.set(o.id, o),
    },
    financiers: {
      byApiKey: async (k) => list(M.financiers, (f) => f.apiKey === k)[0] || null,
      get: async (id) => M.financiers.get(id) || null,
      save: async (o) => M.financiers.set(o.id, o),
    },
    funders: {
      get: async (id) => M.funders.get(id) || null,
      all: async () => [...M.funders.values()],
      save: async (o) => M.funders.set(o.id, o),
    },
    settlementBatches: {
      get: async (id) => M.settlementBatches.get(id) || null,
      insert: async (b) => M.settlementBatches.set(b.id, b),
      update: async (b) => M.settlementBatches.set(b.id, b),
      listByTenant: async (t) => list(M.settlementBatches, (b) => b.tenantId === t).reverse(),
      all: async (limit = 500) => [...M.settlementBatches.values()].reverse().slice(0, limit),
    },
    bills: {
      get: async (id) => M.bills.get(id) || null,
      insert: async (b) => M.bills.set(b.id, b),
      update: async (b) => M.bills.set(b.id, b),
      listByTenant: async (t) => list(M.bills, (b) => b.tenantId === t),
      all: async (limit = 3000) => [...M.bills.values()].reverse().slice(0, limit),
    },
    claims: {
      get: async (id) => M.claims.get(id) || null,
      byToken: async (t) => M.claims.get(M.claimTokens.get(t)) || null,
      insert: async (c) => { M.claims.set(c.id, c); if (c.token) M.claimTokens.set(c.token, c.id); },
      update: async (c) => M.claims.set(c.id, c),
      listByTenant: async (t) => list(M.claims, (c) => c.tenantId === t),
      listByPayer: async (p) => list(M.claims, (c) => c.payerId === p),
      listByBill: async (b) => list(M.claims, (c) => c.billId === b),
      all: async (limit = 500) => [...M.claims.values()].reverse().slice(0, limit),
      byStatus: async (st, limit = 500) => [...M.claims.values()].reverse().filter((c) => c.status === st).slice(0, limit),
    },
    payments: {
      get: async (id) => M.payments.get(id) || null,
      insert: async (p) => M.payments.set(p.id, p),
      update: async (p) => M.payments.set(p.id, p),
    },
    financings: {
      get: async (id) => M.financings.get(id) || null,
      insert: async (f) => M.financings.set(f.id, f),
      update: async (f) => M.financings.set(f.id, f),
    },
    reports: {
      get: async (id) => M.reports.get(id) || null,
      byToken: async (t) => M.reports.get(M.reportTokens.get(t)) || null,
      insert: async (r) => { M.reports.set(r.id, r); if (r.shareToken) M.reportTokens.set(r.shareToken, r.id); },
    },
    verifications: {
      get: async (id) => M.verifications.get(id) || null,
      byToken: async (t) => M.verifications.get(M.verifyTokens.get(t)) || null,
      byBill: async (b) => list(M.verifications, (v) => v.billId === b)[0] || null,
      listByTenant: async (t) => list(M.verifications, (v) => v.tenantId === t),
      listPendingByPhone: async (p) => list(M.verifications, (v) => v.status === 'pending' && v.phoneNormalized === p),
      insert: async (v) => { M.verifications.set(v.id, v); if (v.token) M.verifyTokens.set(v.token, v.id); },
      update: async (v) => M.verifications.set(v.id, v),
    },
    priorApprovals: {
      get: async (id) => M.priorApprovals.get(id) || null,
      listByPayer: async (p) => list(M.priorApprovals, (pa) => pa.payerId === p).reverse(),
      insert: async (pa) => M.priorApprovals.set(pa.id, pa),
      update: async (pa) => M.priorApprovals.set(pa.id, pa),
    },
    notifications: {
      insert: async (n) => { M.notifications.push(n); },
      listByTenant: async (t) => {
        const ids = new Set(list(M.bills, (b) => b.tenantId === t).map((b) => b.id));
        return M.notifications.filter((n) => ids.has(n.billId));
      },
    },
    settings: {
      get: async (k) => M.settings.get(k) || null,
      set: async (k, v) => M.settings.set(k, v),
      keys: async (prefix) => [...M.settings.keys()].filter((k) => k.startsWith(prefix)),
    },
    networks: {
      get: async (payerId, tenantId) => M.networks.get(`${payerId}:${tenantId}`) || null,
      listByPayer: async (p) => [...M.networks.values()].filter((n) => n.payerId === p),
      listByTenant: async (t) => [...M.networks.values()].filter((n) => n.tenantId === t),
      save: async (n) => M.networks.set(`${n.payerId}:${n.tenantId}`, n),
    },
    users: {
      byApiKey: async (k) => list(M.users, (u) => u.apiKey === k)[0] || null,
      get: async (id) => M.users.get(id) || null,
      all: async () => [...M.users.values()].reverse(),
      listByOrg: async (t, o) => list(M.users, (u) => u.orgType === t && u.orgId === o),
      save: async (u) => M.users.set(u.id, u),
    },
    licenses: {
      get: async (k) => M.licenses.get(k) || null,
      all: async () => [...M.licenses.values()].reverse(),
      save: async (l) => M.licenses.set(l.key, l),
    },
    emrPartners: {
      byApiKey: async (k) => list(M.emrPartners, (p) => p.apiKey === k)[0] || null,
      get: async (id) => M.emrPartners.get(id) || null,
      all: async () => [...M.emrPartners.values()],
      save: async (p) => M.emrPartners.set(p.id, p),
    },
    pricing: {
      get: async (tenantId, type) => M.pricing.get(`${tenantId}:${type}`) || null,
      listByTenant: async (t) => [...M.pricing.values()].filter((r) => r.tenantId === t),
      save: async (r) => M.pricing.set(`${r.tenantId}:${r.type}`, r),
    },
    claimit: {
      get: async (id) => M.claimit.get(id) || null,
      insert: async (c) => M.claimit.set(c.id, c),
      update: async (c) => M.claimit.set(c.id, c),
      listByTenant: async (t) => [...M.claimit.values()].filter((c) => c.tenantId === t).reverse(),
      byClaimNumber: async (t, num) =>
        [...M.claimit.values()].find((c) => c.tenantId === t && c.nhisClaimNumber && c.nhisClaimNumber === num) || null,
    },
    ledger: {
      insert: async (e) => { M.ledger.push(e); },
      listByTenant: async (t, limit = 100) => M.ledger.filter((e) => e.tenantId === t).slice(-limit).reverse(),
      listByBill: async (b) => M.ledger.filter((e) => e.billId === b),
      all: async (limit = 5000) => [...M.ledger].reverse().slice(0, limit),
      revenueAll: async () => {
        const out = {};
        for (const e of M.ledger) {
          if (!String(e.type).startsWith('platform_fee_')) continue;
          const payerId = e.refs?.payerId || null;
          const k = `${e.tenantId}|${e.type}|${payerId}`;
          (out[k] = out[k] || { tenant_id: e.tenantId, type: e.type, payer_id: payerId, n: 0, total: 0 });
          out[k].n++; out[k].total += Number(e.amount);
        }
        return Object.values(out);
      },
      summary: async (t) => {
        const by = {};
        for (const e of M.ledger.filter((x) => x.tenantId === t)) {
          const g = by[e.type] || (by[e.type] = { type: e.type, n: 0, cash: 0, total: 0 });
          g.n++; g.total += e.amount; if (e.cashMovement) g.cash += e.amount;
        }
        return Object.values(by);
      },
    },
    // ---- Product Development Environment ----------------------------------
    observations: {
      get: async (id) => M.observations.get(id) || null,
      listByPayer: async (payerId) =>
        list(M.observations, (o) => o.payerId === payerId).sort((a, b) => new Date(a.recordedAt) - new Date(b.recordedAt)),
      listByPayerCondition: async (payerId, condition) =>
        list(M.observations, (o) => o.payerId === payerId && o.condition === condition)
          .sort((a, b) => new Date(a.recordedAt) - new Date(b.recordedAt)),
      listByMember: async (payerId, memberId) =>
        list(M.observations, (o) => o.payerId === payerId && o.memberId === memberId)
          .sort((a, b) => new Date(a.recordedAt) - new Date(b.recordedAt)),
      insert: async (o) => { M.observations.set(o.id, o); },
    },
    clinicalLinks: {
      get: async (id) => M.clinicalLinks.get(id) || null,
      listActiveByPhone: async (p) => list(M.clinicalLinks, (l) => l.phoneNormalized === p && l.status === 'active').reverse(),
      listPendingByPhone: async (p) => list(M.clinicalLinks, (l) => l.phoneNormalized === p && l.status === 'pending').reverse(),
      insert: async (l) => { M.clinicalLinks.set(l.id, l); },
      update: async (l) => { M.clinicalLinks.set(l.id, l); },
    },
    products: {
      get: async (id) => M.products.get(id) || null,
      all: async () => [...M.products.values()].reverse(),
      listByPayer: async (p) => list(M.products, (x) => x.payerId === p).reverse(),
      listByType: async (t) => list(M.products, (x) => x.type === t).reverse(),
      save: async (p) => M.products.set(p.id, p),
    },
    accruals: {
      insert: async (a) => { M.accruals.push(a); },
      listByProduct: async (productId, limit = 500) =>
        M.accruals.filter((a) => a.productId === productId).slice(-limit).reverse(),
      listByBeneficiary: async (beneficiaryType, beneficiaryId, limit = 500) =>
        M.accruals.filter((a) => a.beneficiaryType === beneficiaryType && a.beneficiaryId === beneficiaryId).slice(-limit).reverse(),
      listByPayer: async (payerId, limit = 1000) =>
        M.accruals.filter((a) => a.payerId === payerId).slice(-limit).reverse(),
    },
    // ---- Prospecting campaigns ----------------------------------------------
    campaignGroups: {
      get: async (id) => M.campaignGroups.get(id) || null,
      all: async () => [...M.campaignGroups.values()],
      save: async (g) => M.campaignGroups.set(g.id, g),
    },
    campaignContacts: {
      get: async (id) => M.campaignContacts.get(id) || null,
      listByGroup: async (groupId) => list(M.campaignContacts, (c) => c.groupId === groupId),
      insert: async (c) => { M.campaignContacts.set(c.id, c); },
      update: async (c) => { M.campaignContacts.set(c.id, c); },
      countByGroup: async (groupId) => list(M.campaignContacts, (c) => c.groupId === groupId).length,
    },
    campaigns: {
      get: async (id) => M.campaigns.get(id) || null,
      all: async () => [...M.campaigns.values()].reverse(),
      insert: async (c) => M.campaigns.set(c.id, c),
      update: async (c) => M.campaigns.set(c.id, c),
    },
    campaignSends: {
      insert: async (s) => { M.campaignSends.set(s.id, s); },
      listByCampaign: async (campaignId) => list(M.campaignSends, (s) => s.campaignId === campaignId),
      listSentByPhone: async (phoneNormalized) =>
        list(M.campaignSends, (s) => s.status === 'sent' && s.phoneNormalized === phoneNormalized).reverse(),
    },
    pharmacyQuotes: {
      insert: async (q) => { M.pharmacyQuotes.set(q.id, q); },
      all: async (limit = 50000) => [...M.pharmacyQuotes.values()].reverse().slice(0, limit),
      deleteByUpload: async (uploadId) => {
        let n = 0; for (const [k, v] of M.pharmacyQuotes) if (v.uploadId === uploadId) { M.pharmacyQuotes.delete(k); n++; } return n;
      },
    },
    smsLog: {
      insert: async (m) => { M.smsLog.set(m.id, m); },
      update: async (m) => { M.smsLog.set(m.id, m); },
      get: async (id) => M.smsLog.get(id) || null,
      byProviderId: async (pid) => [...M.smsLog.values()].reverse().find((m) => m.providerMessageId === pid) || null,
      all: async (limit = 5000) => [...M.smsLog.values()].reverse().slice(0, limit),
    },
    credits: {
      get: async (id) => M.credits.get(id) || null,
      byAppNo: async (n) => [...M.credits.values()].find((a) => a.appNo === n) || null,
      byToken: async (tk) => [...M.credits.values()].find((a) => a.token === tk) || null,
      byShareToken: async (tk) => [...M.credits.values()].find((a) => (a.shares || []).some((s) => s.token === tk)) || null,
      byBill: async (billId) => [...M.credits.values()].filter((a) => a.billId === billId).reverse(),
      insert: async (a) => { M.credits.set(a.id, a); },
      update: async (a) => { M.credits.set(a.id, a); },
      all: async (limit = 5000) => [...M.credits.values()].reverse().slice(0, limit),
    },
    savingsPlans: {
      get: async (id) => M.savingsPlans.get(id) || null,
      byPlanNo: async (n) => [...M.savingsPlans.values()].find((r) => r.planNo === n) || null,
      byToken: async (t) => [...M.savingsPlans.values()].find((r) => r.token === t) || null,
      insert: async (r) => { M.savingsPlans.set(r.id, r); },
      update: async (r) => { M.savingsPlans.set(r.id, r); },
      all: async (limit = 5000) => [...M.savingsPlans.values()].reverse().slice(0, limit),
    },
    aiAdjudications: {
      get: async (id) => M.aiAdjudications.get(id) || null,
      byClaim: async (c) => [...M.aiAdjudications.values()].reverse().find((r) => r.claimId === c) || null,
      insert: async (r) => { M.aiAdjudications.set(r.id, r); },
      update: async (r) => { M.aiAdjudications.set(r.id, r); },
      listByProduct: async (p, limit = 5000) => [...M.aiAdjudications.values()].filter((r) => r.productId === p).reverse().slice(0, limit),
      listByPayer: async (p, limit = 5000) => [...M.aiAdjudications.values()].filter((r) => r.payerId === p).reverse().slice(0, limit),
      all: async (limit = 5000) => [...M.aiAdjudications.values()].reverse().slice(0, limit),
    },
    smsInbox: {
      insert: async (m) => { M.smsInbox.set(m.id, m); },
      all: async (limit = 5000) => [...M.smsInbox.values()].reverse().slice(0, limit),
    },
    trialRegistrations: {
      get: async (id) => M.trialRegistrations.get(id) || null,
      all: async () => [...M.trialRegistrations.values()].reverse(),
      listByPhone: async (phoneNormalized) => list(M.trialRegistrations, (r) => r.phoneNormalized === phoneNormalized).reverse(),
      insert: async (r) => M.trialRegistrations.set(r.id, r),
      update: async (r) => M.trialRegistrations.set(r.id, r),
    },
    idempotency: {
      begin: async (scope, key, hash) => {
        const k = `${scope}\u0000${key}`;
        if (M.idem.has(k)) return { claimed: false, existing: M.idem.get(k) };
        M.idem.set(k, { request_hash: hash, status: 'in_progress', response_status: null, response_body: null });
        return { claimed: true };
      },
      complete: async (scope, key, status, body) => {
        const r = M.idem.get(`${scope}\u0000${key}`);
        if (r) { r.status = 'completed'; r.response_status = status; r.response_body = body; }
      },
      release: async (scope, key) => { M.idem.delete(`${scope}\u0000${key}`); },
    },
  };
}

function newMaps() {
  return {
    tenants: new Map(), payers: new Map(), financiers: new Map(),
    bills: new Map(), claims: new Map(), claimTokens: new Map(),
    payments: new Map(), financings: new Map(),
    reports: new Map(), reportTokens: new Map(),
    verifications: new Map(), verifyTokens: new Map(), priorApprovals: new Map(), notifications: [],
    ledger: [], idem: new Map(), pricing: new Map(), claimit: new Map(),
    users: new Map(), licenses: new Map(), emrPartners: new Map(), networks: new Map(), settings: new Map(),
    observations: new Map(), products: new Map(), accruals: [], clinicalLinks: new Map(),
    campaignGroups: new Map(), campaignContacts: new Map(), campaigns: new Map(),
    campaignSends: new Map(), trialRegistrations: new Map(), smsLog: new Map(), smsInbox: new Map(), pharmacyQuotes: new Map(), credits: new Map(), aiAdjudications: new Map(), savingsPlans: new Map(),
    funders: new Map(), settlementBatches: new Map(),
  };
}

// A trivial async mutex so tx() bodies don't interleave in the single-process
// memory backend (Postgres uses real row locks instead).
function makeMutex() {
  let chain = Promise.resolve();
  return (fn) => {
    const run = chain.then(() => fn());
    chain = run.catch(() => {});
    return run;
  };
}

// ----------------------------------------------------------------------------
// Wire up the chosen backend
// ----------------------------------------------------------------------------
let repo, tx, init;

if (usePg) {
  pgInit();
  repo = pgRepo((t, p) => pool.query(t, p));
  tx = pgTx;
  init = async () => {
    // Run schema statements one at a time, tables first, so a single ordering
    // issue can't abort the whole boot. All statements are IF NOT EXISTS / IF EXISTS,
    // so this is safe to re-run on an existing database.
    // Strip -- comment lines first: a ';' inside a comment must never split a statement.
    const statements = SCHEMA.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n').split(';').map((s) => s.trim()).filter(Boolean);
    const isTable = (s) => /^CREATE TABLE/i.test(s);
    const ordered = [...statements.filter(isTable), ...statements.filter((s) => !isTable(s))];
    for (const stmt of ordered) {
      try {
        await pool.query(stmt);
      } catch (e) {
        // Never let one DDL statement (e.g. an index on a not-yet-present table)
        // take down startup; log and continue. Tables are created first above.
        console.warn(`Schema step skipped (${e.code || 'err'}): ${stmt.slice(0, 60)}…`);
      }
    }
    await seedInto(repo);
    console.log('Store: PostgreSQL (persistent)');
  };
} else {
  const M = newMaps();
  repo = memRepo(M);
  const mutex = makeMutex();
  tx = (fn) => mutex(() => fn(repo)); // same repo, serialized
  init = async () => { await seedInto(repo); console.log('Store: in-memory (non-persistent)'); };
}

async function seedInto(r) {
  for (const t of seed.tenants) if (!(await r.tenants.get(t.id))) await r.tenants.save(t);
  for (const p of seed.payers) if (!(await r.payers.get(p.id))) await r.payers.save(p);
  for (const f of seed.financiers) if (!(await r.financiers.get(f.id))) await r.financiers.save(f);
}

// ----------------------------------------------------------------------------
// Private scratch copies for demo visitors
// ----------------------------------------------------------------------------
// A demo or evaluator visitor works on their own throw-away in-memory copy (the seeded configuration data only).
// While their request runs, every store call below is answered by that copy, so what they change is visible to them
// alone and nothing reaches the real data. Scratch copies are dropped after SCRATCH_TTL_MS without use.
const { AsyncLocalStorage } = require('async_hooks');
const als = new AsyncLocalStorage();
const SCRATCH_TTL_MS = 2 * 60 * 60 * 1000; const SCRATCH_MAX = 150;
const scratches = new Map();
async function scratchFor(id) {
  const now = Date.now();
  for (const [k, v] of scratches) if (now - v.last > SCRATCH_TTL_MS) scratches.delete(k);
  let sc = scratches.get(id);
  if (!sc) {
    if (scratches.size >= SCRATCH_MAX) { const oldest = [...scratches.entries()].sort((x, y) => x[1].last - y[1].last)[0]; if (oldest) scratches.delete(oldest[0]); }
    const r = memRepo(newMaps()); await seedInto(r); const mutex = makeMutex();
    sc = { repo: r, tx: (fn) => mutex(() => fn(r)), last: now, id }; scratches.set(id, sc);
  }
  sc.last = now; return sc;
}
const inScratch = () => !!als.getStore();
const runInScratch = (sc, fn) => als.run(sc, fn);
const dispatch = Object.fromEntries(Object.keys(repo).map((k) => {
  const v = repo[k];
  if (v && typeof v === 'object') return [k, new Proxy({}, { get: (_t, m) => (...args) => ((als.getStore() || { repo }).repo[k])[m](...args) })];
  if (typeof v === 'function') return [k, (...args) => ((als.getStore() || { repo }).repo[k])(...args)];
  return [k, v];
}));

module.exports = {
  ...dispatch, init,
  tx: (fn) => { const sc = als.getStore(); return sc ? sc.tx(fn) : tx(fn); },
  inScratch, runInScratch, scratchFor, scratchCount: () => scratches.size,
  get pool() { return als.getStore() ? null : pool; },
};
