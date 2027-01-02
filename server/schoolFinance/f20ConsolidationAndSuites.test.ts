import assert from 'node:assert/strict';
import test from 'node:test';
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PaystackBursaryAdapter, FlutterwaveBursaryAdapter, OPayBursaryAdapter } from '../bursary/pspPaymentAdapters';

import {
  CANONICAL_SCHOOL_FEATURES,
  RETIRED_FEATURE_CONSOLIDATION_MAP,
  getCanonicalFeatureDefinition,
  resolveToCanonicalIdentity
} from '../../src/data/canonicalSchoolFeatureCatalog';
import {
  REMEDIATED_FEATURE_TEMPLATE_REGISTRY,
  SCHOOL_FINANCE_REMEDIATED_TEMPLATE,
  validateRemediatedFeatureConfiguration
} from '../../src/data/remediatedFeatureTemplates';
import { SCHOOL_FINANCE_FEATURE_TEMPLATE as RETIRED_F11_TEMPLATE } from '../../src/data/schoolFinanceFeatureTemplate';
import { INITIAL_REGISTERED_FEATURES, deriveFeatureReadiness } from '../../src/data/applicationRegistryData';
import { CANONICAL_MIGRATION_REGISTRY } from '../../packages/shared-types/src/canonicalMigrationRegistry';
import { composeSchoolApplicationProvisioning } from '../../src/data/provisioningCompositionEngine';
import {
  FeatureProvisioningOrchestrator,
  ProvisioningOrchestrationError
} from '../features/provisioningOrchestrator';
import { evaluateAuthoritativeFeatureReadiness } from '../features/provisioningReadinessEngine';
import {
  LegacyF11MigrationError,
  LegacyF11ToF20MigrationService,
  RETIRED_LEGACY_F11_IDENTIFIERS,
  assertLegacyF11NotIndependentlyActivated,
  normalizeLegacySchoolFinanceFeatureList
} from './f11ToF20MigrationService';
import {
  F20PaymentBridgeError,
  F20PaymentProvisioningBridge,
  assertNoRawPaymentSecrets,
  assertSchoolPaymentIsolationBoundaries
} from './f20PaymentProvisioningBridge';
import {
  SchoolFinanceAccountingError,
  SchoolFinanceAccountingService
} from './accountingService';
import { BursaryPspMultiSplitService } from '../bursary/bursaryService';
import { F20SuitePortalError, F20SuitePortalService } from './suitePortalService';
import {
  createMockReusableFeaturesPool,
  buildTestTenantPrincipal
} from '../features/reusableFeaturesTestHelpers';
import type { QueryResult, QueryResultRow } from 'pg';
import type { DatabaseClient, DatabasePool } from '../db/postgres';

const createTestPrincipal = (tenantId: string, role: string, userId = '10000000-0000-4000-8000-000000000001') =>
  buildTestTenantPrincipal(tenantId, userId, role);
const createReusableFeatureMockPool = createMockReusableFeaturesPool;

function createTestMockPool(
  handler: (sql: string, params: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }>
): DatabasePool {
  const client: DatabaseClient = {
    async query<R extends QueryResultRow = QueryResultRow>(
      text: string,
      values: unknown[] = []
    ): Promise<QueryResult<R>> {
      const res = await handler(text, values);
      return {
        rows: res.rows as R[],
        rowCount: res.rowCount,
        command: 'SELECT',
        oid: 0,
        fields: []
      };
    },
    release() {}
  };
  return {
    async connect() { return client; },
    async query<R extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]) {
      return client.query<R>(text, values);
    },
    async end() {},
    on() { return this; }
  } as unknown as DatabasePool;
}

const EXPECTED_F20_MIGRATIONS = [20, 29, 30, 36, 37, 45, 49, 64, 109, 113];

// =============================================================================
// 1. CANONICAL F20 IDENTITY, LEGACY F11 RETIREMENT & CONTROLLED MIGRATION
// =============================================================================

test('F11 School Finance is single canonical identity and obsolete F20_FINANCE_LEGACY alias is retired', () => {
  const f11 = getCanonicalFeatureDefinition('school_finance');
  assert.ok(f11);
  assert.equal(f11.code, 'F11');
  assert.equal(f11.canonicalId, 'school_finance');
  assert.equal(f11.version, '2.1.0');
  assert.equal(f11.provisioningRequirements.templateId, 'school-finance-v1');
  assert.equal(f11.provisioningRequirements.templateVersion, '2.1.0');

  // F11 is canonical school_finance and F20 is exclusively school_legacy_data_migration
  assert.equal(CANONICAL_SCHOOL_FEATURES.some(f => String(f.code) === 'F11' && f.canonicalId === 'school_finance'), true);
  assert.equal(CANONICAL_SCHOOL_FEATURES.some(f => String(f.code) === 'F20' && f.canonicalId === 'school_legacy_data_migration'), true);

  // Retired consolidation map routes F20_FINANCE_LEGACY / feat_bursary_billing / bursary_psp_multi_split -> school_finance
  for (const retiredId of ['F20_FINANCE_LEGACY', 'feat_bursary_billing', 'bursary_psp_multi_split']) {
    const entry = RETIRED_FEATURE_CONSOLIDATION_MAP.find(r => r.previousFeatureId === retiredId);
    assert.ok(entry, `${retiredId} must appear in RETIRED_FEATURE_CONSOLIDATION_MAP`);
    assert.equal(entry.canonicalDestinationId, 'school_finance');
    const resolved = resolveToCanonicalIdentity(retiredId);
    assert.equal(resolved.canonicalId, 'school_finance');
    assert.equal(resolved.wasRetiredAlias, true);
    assert.equal(resolved.independentProvisioningProhibited, true);
  }

  // Legacy draft template is permanently deprecated & non-provisionable
  assert.equal(RETIRED_F11_TEMPLATE.status, 'deprecated');
  assert.equal(RETIRED_F11_TEMPLATE.provisionable, false);
  assert.equal(RETIRED_F11_TEMPLATE.retired, true);
  assert.equal(RETIRED_F11_TEMPLATE.retiredReplacedBy.featureId, 'school_finance');

  // Remediated template registry exposes canonical school_finance (F11, 2.1.0)
  assert.equal(SCHOOL_FINANCE_REMEDIATED_TEMPLATE.featureId, 'school_finance');
  assert.equal(SCHOOL_FINANCE_REMEDIATED_TEMPLATE.featureNumber, 11);
  assert.equal(SCHOOL_FINANCE_REMEDIATED_TEMPLATE.templateId, 'school-finance-v1');
  assert.equal(SCHOOL_FINANCE_REMEDIATED_TEMPLATE.templateVersion, '2.1.0');
  assert.equal(REMEDIATED_FEATURE_TEMPLATE_REGISTRY.school_finance.featureId, 'school_finance');

  // Independent activation/validation of legacy F11 fails closed
  assert.throws(
    () => assertLegacyF11NotIndependentlyActivated('feat_bursary_billing'),
    (err: unknown) => err instanceof LegacyF11MigrationError && err.code === 'RETIRED_FEATURE_ACTIVATION_PROHIBITED'
  );
  const retiredCfgCheck = validateRemediatedFeatureConfiguration('feat_bursary_billing', {});
  assert.equal(retiredCfgCheck.valid, false);
  assert.ok(retiredCfgCheck.errors.some(e => /retired|F20/i.test(e)));

  // Pure deterministic legacy feature list normalization consolidates without duplicates
  const normalized = normalizeLegacySchoolFinanceFeatureList([
    'school_administration',
    'feat_bursary_billing',
    'bursary_psp_multi_split',
    'school_finance'
  ]);
  assert.deepEqual(normalized.canonicalFeatures, ['school_administration', 'school_finance']);
  assert.deepEqual(normalized.migratedLegacyIds.sort(), ['bursary_psp_multi_split', 'feat_bursary_billing']);
  assert.equal(normalized.enableBursaryMultiSplitCapability, true);
});

test('LegacyF11ToF20MigrationService deterministically and idempotently migrates existing F11 instances while preserving historical records', async () => {
  const tenantId = randomUUID();
  const instanceId = randomUUID();
  const schoolId = randomUUID();
  const principal = createTestPrincipal(tenantId, 'tenant_admin');

  const instanceFeatures = new Map<string, { id: string; feature_id: string; state: string; config: Record<string, unknown> }>();
  const legacyId1 = randomUUID();
  const legacyId2 = randomUUID();
  instanceFeatures.set('feat_bursary_billing', {
    id: legacyId1,
    feature_id: 'feat_bursary_billing',
    state: 'operational',
    config: { currency: 'NGN', allowInstallments: true }
  });
  instanceFeatures.set('bursary_psp_multi_split', {
    id: legacyId2,
    feature_id: 'bursary_psp_multi_split',
    state: 'operational',
    config: { allowMultiSplit: true }
  });

  const mockPool = createTestMockPool(async (sql, params) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/^(BEGIN|COMMIT|ROLLBACK|SELECT set_config)/i.test(s)) return { rows: [], rowCount: 0 };
    if (s.includes('FROM production.instance_feature_states') && s.includes('SELECT')) {
      return {
        rows: [...instanceFeatures.values()],
        rowCount: instanceFeatures.size
      };
    }
    if (s.includes('INSERT INTO production.instance_feature_states')) {
      const fid = String(params[2]);
      const st = String(params[3]);
      const cfg = typeof params[4] === 'string' ? JSON.parse(params[4]) : (params[4] as Record<string, unknown>);
      instanceFeatures.set(fid, { id: randomUUID(), feature_id: fid, state: st, config: cfg });
      return { rows: [], rowCount: 1 };
    }
    if (s.includes('UPDATE production.instance_feature_states')) {
      const targetRowId = String(params[1]);
      for (const v of instanceFeatures.values()) {
        if (v.id === targetRowId) {
          v.state = 'disabled';
        }
      }
      return { rows: [], rowCount: 1 };
    }
    if (s.includes('COUNT(*)::text AS cnt')) {
      return { rows: [{ cnt: '3' }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });

  const svc = new LegacyF11ToF20MigrationService(mockPool);
  const firstRun = await svc.migrateSchoolInstanceToCanonicalF20(principal, {
    applicationInstanceId: instanceId,
    schoolId
  });
  assert.equal(firstRun.migrated, true);
  assert.equal(firstRun.alreadyCanonical, false);
  assert.equal(firstRun.canonicalFeatureId, 'school_finance');
  assert.equal(firstRun.canonicalFeatureCode, 'F11');
  assert.equal(firstRun.preservedBursaryMultiSplitCapability, true);
  assert.equal(firstRun.preservedPaymentRuntimeBindings, 3);
  assert.equal(firstRun.preservedInvoiceCount, 3);
  assert.equal(instanceFeatures.get('school_finance')?.state, 'operational');
  assert.equal(instanceFeatures.get('feat_bursary_billing')?.state, 'disabled');
  assert.equal(instanceFeatures.get('bursary_psp_multi_split')?.state, 'disabled');

  // Idempotent replay succeeds cleanly without creating duplicate records
  const secondRun = await svc.migrateSchoolInstanceToCanonicalF20(principal, {
    applicationInstanceId: instanceId,
    schoolId
  });
  assert.equal(secondRun.alreadyCanonical, true);
  assert.equal(secondRun.migrated, false);
  assert.equal(secondRun.canonicalFeatureId, 'school_finance');
});

// =============================================================================
// 2. CANONICAL MIGRATIONS RECONCILIATION & MIGRATION 113 STATIC SECURITY CHECK
// =============================================================================

test('All F11 School Finance migrations (020..121) are reconciled across catalog, template, and canonical migration registry, and Migration 113 enforces Forced RLS', () => {
  const f11 = getCanonicalFeatureDefinition('school_finance')!;
  const expectedWith121 = [...EXPECTED_F20_MIGRATIONS, 121];
  assert.deepEqual([...f11.dataBoundary.requiredMigrations].sort((a, b) => a - b), expectedWith121);
  assert.deepEqual([...SCHOOL_FINANCE_REMEDIATED_TEMPLATE.requiredMigrations].sort((a, b) => a - b), expectedWith121);

  const registryVersions = new Set(
    CANONICAL_MIGRATION_REGISTRY
      .filter(m => m.features.includes('school_finance'))
      .map(m => m.version)
  );
  for (const v of EXPECTED_F20_MIGRATIONS) {
    assert.ok(registryVersions.has(v), `Canonical migration registry must map migration ${v} to school_finance`);
  }

  // Verify Migration 113 SQL file exists, is additive, includes GL dedup index, Forced RLS & 4-suite permissions
  const sql = readFileSync(
    path.join(process.cwd(), 'src/db/migrations/113_f20_school_finance_consolidation_and_suite_rbac.sql'),
    'utf8'
  );
  assert.match(sql, /ux_school_finance_gl_source_ref/);
  assert.match(sql, /school_finance\.f11_to_f20_migration_audit/);
  assert.match(sql, /ENABLE ROW LEVEL SECURITY/);
  assert.match(sql, /FORCE ROW LEVEL SECURITY/);
  assert.match(sql, /production\.is_verified_tenant_context\(tenant_id\)/);
  assert.match(sql, /REVOKE ALL ON school_finance\.f11_to_f20_migration_audit FROM PUBLIC/);
  assert.match(sql, /school_finance\.management\.overview\.read/);
  assert.match(sql, /school_finance\.student\.self\.read/);
  assert.match(sql, /school_finance\.guardian\.ward\.read/);
  assert.match(sql, /school_finance\.guardian\.ward\.pay/);
});

// =============================================================================
// 3. PROVISIONING COMPOSITION NON-OMISSION, CS-IIME MAPPING & HONEST READINESS
// =============================================================================

test('Provisioning composition retains F20 school_finance without faking production_approved, and fails closed under strict requireProductionApproval', () => {
  // Confirm registry entry does NOT fake production_approved
  const regEntry = INITIAL_REGISTERED_FEATURES.find(f => f.featureId === 'school_finance')!;
  assert.ok(regEntry);
  assert.equal(deriveFeatureReadiness(regEntry).productionReady, false);
  assert.equal(deriveFeatureReadiness(regEntry).reachedStage, 'provisionable');

  // Standard composition with accounts_billing suite retains school_finance in builderConfiguration (zero silent omission)
  const composed = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['accounts_billing'],
    deploymentArchitecture: 'shared_database'
  });
  assert.equal(composed.valid, true, `Expected valid composition, errors: ${composed.errors.join('; ')}`);
  assert.ok(composed.resolvedInstallOrder.includes('school_finance'));
  assert.ok(composed.builderConfiguration, 'builderConfiguration must be generated');
  assert.ok(
    composed.builderConfiguration.enabledCapabilities.includes('school_finance'),
    'F20 school_finance must NEVER be silently omitted from builderConfiguration.enabledCapabilities'
  );
  assert.equal(
    composed.builderConfiguration.enabledCapabilities.includes('feat_bursary_billing'),
    false,
    'Retired feat_bursary_billing must never appear in builderConfiguration'
  );
  assert.ok(composed.pendingProductionApprovalFeatures?.includes('school_finance'));
  assert.ok(composed.migrationWarnings.some(w => /production_approved/i.test(w)));

  // Strict production approval mode fails explicitly rather than silently omitting or faking approval
  const strictComposed = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_suites',
    selectedSuites: ['accounts_billing'],
    deploymentArchitecture: 'shared_database',
    requireProductionApproval: true
  });
  assert.equal(strictComposed.valid, false);
  assert.equal(strictComposed.builderConfiguration, null);
  assert.ok(strictComposed.errors.some(e => /production_approved/i.test(e)));
});

test('Orchestrator rejects retired feat_bursary_billing and CS-IIME never maps F20 school_finance to independent cloud_run_service', async () => {
  const tenantId = randomUUID();
  const instanceId = randomUUID();
  const principal = createTestPrincipal(tenantId, 'tenant_admin');

  const runs = new Map<string, Record<string, unknown>>();
  const mockPool = createTestMockPool(async (sql, params) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/^(BEGIN|COMMIT|ROLLBACK|SELECT set_config)/i.test(s)) return { rows: [], rowCount: 0 };
    if (s.includes('FROM production.feature_provisioning_runs') && s.includes('idempotency_key')) {
      return { rows: [], rowCount: 0 };
    }
    if (s.includes('INSERT INTO production.feature_provisioning_runs')) {
      const id = String(params[1]);
      const row = {
        tenant_id: params[0],
        id,
        application_instance_id: params[2],
        school_id: params[3],
        idempotency_key: params[4],
        requested_features: params[5],
        resolved_install_order: params[6],
        lifecycle_state: params[7],
        requires_human_approval: params[8],
        approval_status: params[9],
        failure_reason: params[10],
        steps_json: typeof params[11] === 'string' ? JSON.parse(params[11]) : params[11],
        created_by: params[12],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      runs.set(id, row);
      return { rows: [row], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });

  const orchestrator = new FeatureProvisioningOrchestrator(mockPool, { NODE_ENV: 'test' });

  // Retired F11 is blocked from provisioning runs
  await assert.rejects(
    () => orchestrator.createProvisioningRun(principal, {
      applicationInstanceId: instanceId,
      requestedFeatures: ['feat_bursary_billing'],
      idempotencyKey: `idem-retired-${randomUUID()}`
    }),
    (err: unknown) => err instanceof ProvisioningOrchestrationError && err.httpStatus === 422 && /Retired legacy School Finance/i.test(err.message)
  );

  // Canonical F20 plan steps map to postgresql_schema (never cloud_run_service)
  const f20Run = await orchestrator.createProvisioningRun(principal, {
    applicationInstanceId: instanceId,
    requestedFeatures: ['school_finance'],
    idempotencyKey: `idem-f20-${randomUUID()}`
  });
  const csiimeSteps = orchestrator.previewCsIimeStepsForRun(f20Run);
  assert.ok(csiimeSteps.length > 0);
  const f20Steps = csiimeSteps.filter(s => (s.expectedConfiguration as Record<string, unknown>).featureId === 'school_finance');
  assert.ok(f20Steps.length > 0);
  for (const step of f20Steps) {
    assert.notEqual(step.resourceType, 'cloud_run_service', 'F20 school_finance must NEVER map to an independent cloud_run_service');
    assert.equal(step.resourceType, 'postgresql_schema');
    assert.equal((step.expectedConfiguration as Record<string, unknown>).executionBoundary, 'unified_backend_application_feature');
  }
});

test('Readiness engine prevents env-var bypass for F20 online payments and enforces executed test evidence when supplied', async () => {
  // Even if PAYSTACK_SECRET_KEY is set in process env, F20 school_finance MUST NOT mark per-school online payments verified
  const envWithKey: NodeJS.ProcessEnv = { NODE_ENV: 'test', PAYSTACK_SECRET_KEY: 'sk_test_fake_env_should_not_bypass' };
  const withoutRuntime = await evaluateAuthoritativeFeatureReadiness('school_finance', {
    env: envWithKey
  });
  assert.equal(withoutRuntime.liveExternalIntegrationVerified, false);
  assert.equal(withoutRuntime.readinessStatus, 'READY_WITH_OPTIONS');

  // When explicit per-school verified runtime attestation is provided, online integration is marked verified
  const withRuntime = await evaluateAuthoritativeFeatureReadiness('school_finance', {
    env: envWithKey,
    schoolPaymentRuntimeVerified: true
  });
  assert.equal(withRuntime.liveExternalIntegrationVerified, true);

  // When executedTestEvidence marks a declared test failed, acceptance blocks cleanly
  const failedExec = await evaluateAuthoritativeFeatureReadiness('school_finance', {
    env: { NODE_ENV: 'test' },
    executedTestEvidence: {
      'server/schoolFinance/f20ConsolidationAndSuites.test.ts': { passed: false }
    }
  });
  assert.equal(failedExec.automatedAcceptanceVerified, false);
  assert.equal(failedExec.readinessStatus, 'IMPLEMENTED');
});

// =============================================================================
// 4. UNIFIED DUAL-LEDGER-TO-GL CONSOLIDATION, BACKFILL & MAKER-CHECKER SOD
// =============================================================================

test('Bursary invoice, fee payment settlement, split allocation, and refund atomically consolidate into authoritative GL and balance Trial Balance / Statements', async () => {
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const instanceId = randomUUID();
  const studentId = randomUUID();
  const principal = createTestPrincipal(tenantId, 'bursar');
  const { pool, state } = createReusableFeatureMockPool();

  // Enable canonical F20 'school_finance' feature on the instance
  state.instanceFeatureStates.push({
    id: randomUUID(),
    tenant_id: tenantId,
    application_instance_id: instanceId,
    feature_id: 'school_finance',
    state: 'operational',
    config: {}
  });

  const paystackSecret = 'sk_test_f20_gl_consolidation_secret';
  const paystackAdapter = new PaystackBursaryAdapter(
    () => paystackSecret,
    (async () => ({
      ok: true,
      json: async () => ({ status: true, data: { authorization_url: 'https://checkout.paystack.com/f20', access_code: 'ac_f20' } })
    })) as unknown as typeof fetch
  );
  const bursary = new BursaryPspMultiSplitService(pool, {
    paystack: paystackAdapter,
    flutterwave: new FlutterwaveBursaryAdapter(() => '', () => ''),
    opay: new OPayBursaryAdapter(() => '', () => '')
  });
  const accounting = new SchoolFinanceAccountingService(pool);

  // 1. Issue invoice (100,000 minor = NGN 1,000.00)
  const invoice = await bursary.issueStudentInvoice(principal, {
    applicationInstanceId: instanceId,
    schoolId,
    studentId,
    academicSession: '2026/2027',
    term: 'First Term',
    dueDate: '2026-10-01',
    currency: 'NGN',
    items: [{ itemCode: 'TUIT-01', description: 'Tuition', quantity: 1, unitAmountMinor: 100_000 }]
  });
  assert.equal(invoice.netAmountMinor, 100_000);

  // Verify invoice journal automatically consolidated into authoritative GL
  assert.equal(state.ledgerJournals.length, 1);
  assert.equal(state.glJournalEntries.length, 1);

  // 2. Create & proprietor-approve multi-beneficiary allocation rule (85/15 split)
  const proprietor = createTestPrincipal(tenantId, 'proprietor', randomUUID());
  const rule = await bursary.createAllocationRule(principal, {
    applicationInstanceId: instanceId,
    schoolId,
    ruleName: 'F20 Tuition 85/15 Split',
    provider: 'paystack',
    splitMode: 'percentage_bps',
    beneficiaries: [
      { beneficiaryCode: 'SCH', beneficiaryName: 'School Operations', subaccountCode: 'ACCT_SCH', shareBps: 8500 },
      { beneficiaryCode: 'PTA', beneficiaryName: 'PTA Fund', subaccountCode: 'ACCT_PTA', shareBps: 1500 }
    ]
  });
  await bursary.approveAllocationRule(proprietor, {
    applicationInstanceId: instanceId,
    schoolId,
    ruleId: rule.id,
    decision: 'approved'
  });

  // 3. Initialize & settle fee payment via HMAC-verified webhook (full 100,000 minor)
  const txn = await bursary.initializePayment(principal, {
    applicationInstanceId: instanceId,
    schoolId,
    invoiceId: invoice.invoiceId,
    allocationRuleId: rule.id,
    amountMinor: 100_000,
    customerEmail: 'parent@school.edu.ng',
    idempotencyKey: `pay-${randomUUID()}`
  });

  const webhookPayload = {
    event: 'charge.success',
    data: {
      id: 9001,
      reference: txn.reference,
      amount: 100_000,
      currency: 'NGN',
      status: 'success'
    }
  };
  const webhookBody = JSON.stringify(webhookPayload);
  const sig = createHmac('sha512', paystackSecret).update(webhookBody).digest('hex');
  await bursary.ingestVerifiedWebhook(principal, {
    schoolId,
    provider: 'paystack',
    externalEventId: '9001',
    eventType: 'charge.success',
    reference: txn.reference,
    rawBody: webhookBody,
    headers: { 'x-paystack-signature': sig },
    payload: webhookPayload
  });

  // Payment settlement created subledger journal AND atomically consolidated into GL
  assert.equal(state.ledgerJournals.length, 2);
  assert.equal(state.glJournalEntries.length, 2);

  // 3. Reconcile subledger -> GL: 0 unposted, 0 variance
  const recon = await accounting.reconcileBursarySubledgerToGeneralLedger(principal, schoolId);
  assert.equal(recon.subledgerJournalCount, 2);
  assert.equal(recon.consolidatedGlJournalCount, 2);
  assert.equal(recon.unpostedSubledgerJournalIds.length, 0);
  assert.equal(recon.varianceMinor, 0);
  assert.equal(recon.reconciled, true);

  // Backfill replay is strictly idempotent (0 new postings, no duplicates)
  const backfillReplay = await accounting.backfillUnpostedSubledgerJournals(principal, schoolId);
  assert.equal(backfillReplay.scannedCount, 0);
  assert.equal(backfillReplay.consolidatedCount, 0);
  assert.equal(state.glJournalEntries.length, 2);

  // 4. Authoritative Trial Balance, Income Statement & Balance Sheet reflect bursary postings & balance strictly
  const tb = await accounting.generateFinancialStatement(principal, schoolId, 'trial_balance');
  assert.equal(tb.balanced, true);
  assert.equal(tb.totalDebitMinor, tb.totalCreditMinor);
  assert.ok(Number(tb.totalDebitMinor) >= 200_000, 'Trial balance must include invoice + payment + revenue recognition postings');

  const incomeStmt = await accounting.generateFinancialStatement(principal, schoolId, 'income_statement');
  assert.equal(incomeStmt.totalRevenueMinor, 100_000, 'Income statement must recognize earned Tuition Revenue from settled fee payment');

  // 5. Simulate legacy pre-consolidation historical subledger row & verify backfill consolidates without altering history
  const legacySubledgerId = randomUUID();
  state.ledgerJournals.push({
    id: legacySubledgerId,
    tenant_id: tenantId,
    school_id: schoolId,
    source_type: 'invoice',
    source_id: randomUUID(),
    description: 'Historical pre-consolidation invoice journal',
    currency: 'NGN',
    total_debit_minor: 50_000,
    total_credit_minor: 50_000,
    posted_at: new Date().toISOString()
  });
  state.ledgerEntries.push(
    {
      id: randomUUID(),
      journal_id: legacySubledgerId,
      tenant_id: tenantId,
      school_id: schoolId,
      account_code: '1100-ACCOUNTS-RECEIVABLE',
      account_name: 'Student Accounts Receivable',
      entry_side: 'debit',
      amount_minor: 50_000,
      currency: 'NGN',
      student_id: studentId,
      beneficiary_code: null
    },
    {
      id: randomUUID(),
      journal_id: legacySubledgerId,
      tenant_id: tenantId,
      school_id: schoolId,
      account_code: '2200-DEFERRED-TUITION',
      account_name: 'Deferred Tuition Liability',
      entry_side: 'credit',
      amount_minor: 50_000,
      currency: 'NGN',
      student_id: studentId,
      beneficiary_code: null
    }
  );

  const reconBefore = await accounting.reconcileBursarySubledgerToGeneralLedger(principal, schoolId);
  assert.equal(reconBefore.unpostedSubledgerJournalIds.length, 1);
  assert.equal(reconBefore.reconciled, false);

  const backfill = await accounting.backfillUnpostedSubledgerJournals(principal, schoolId);
  assert.equal(backfill.scannedCount, 1);
  assert.equal(backfill.consolidatedCount, 1);

  const reconAfter = await accounting.reconcileBursarySubledgerToGeneralLedger(principal, schoolId);
  assert.equal(reconAfter.unpostedSubledgerJournalIds.length, 0);
  assert.equal(reconAfter.reconciled, true);
});

test('Maker-checker Segregation of Duties blocks self-approval on approveExpense while independent approver succeeds', async () => {
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const expenseId = randomUUID();
  const expenseAcctId = randomUUID();
  const bankAcctId = randomUUID();

  const makerUserId = randomUUID();
  const checkerUserId = randomUUID();
  const requester = createTestPrincipal(tenantId, 'bursar', makerUserId);
  const approver = createTestPrincipal(tenantId, 'principal', checkerUserId);

  let expenseRow: Record<string, unknown> = {
    id: expenseId,
    tenant_id: tenantId,
    school_id: schoolId,
    category: 'utilities',
    vendor_name: 'Power Utility',
    description: 'Monthly electricity bill',
    amount_minor: 45_000,
    currency: 'NGN',
    expense_account_id: expenseAcctId,
    payment_account_id: bankAcctId,
    voucher_storage_object_id: null,
    status: 'pending_approval',
    requested_by: makerUserId,
    approved_by: null,
    journal_entry_id: null,
    created_at: new Date().toISOString()
  };

  const mockPool = createTestMockPool(async (sql, params) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/^(BEGIN|COMMIT|ROLLBACK|SELECT set_config)/i.test(s)) return { rows: [], rowCount: 0 };
    if (s.includes('FROM school_finance.expenses')) {
      return { rows: [expenseRow], rowCount: 1 };
    }
    if (s.includes('FROM school_finance.chart_of_accounts')) {
      return {
        rows: [
          { id: expenseAcctId, account_type: 'expense' },
          { id: bankAcctId, account_type: 'asset' }
        ],
        rowCount: 2
      };
    }
    if (s.includes('INSERT INTO school_finance.journal_entries')) {
      return {
        rows: [{
          id: randomUUID(),
          tenant_id: tenantId,
          school_id: schoolId,
          journal_number: 'JE-2026-0001',
          entry_date: '2026-12-31',
          description: String(params[4]),
          source_type: String(params[5]),
          source_reference_id: params[6],
          reverses_journal_id: null,
          total_debit_minor: 45_000,
          total_credit_minor: 45_000,
          currency: 'NGN',
          posted_by: checkerUserId,
          posted_at: new Date().toISOString()
        }],
        rowCount: 1
      };
    }
    if (s.includes('INSERT INTO school_finance.journal_lines')) {
      return {
        rows: [{
          id: randomUUID(),
          account_id: params[3],
          debit_minor: params[4],
          credit_minor: params[5],
          memo: params[6] ?? null
        }],
        rowCount: 1
      };
    }
    if (s.includes('UPDATE school_finance.expenses')) {
      expenseRow = {
        ...expenseRow,
        status: 'approved',
        approved_by: String(params[2]),
        journal_entry_id: params[3]
      };
      return { rows: [expenseRow], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });

  const accounting = new SchoolFinanceAccountingService(mockPool);

  // Same user trying to approve own expense is blocked with 403 SEGREGATION_OF_DUTIES_VIOLATION
  await assert.rejects(
    () => accounting.approveExpense(requester, expenseId, 'approved'),
    (err: unknown) =>
      err instanceof SchoolFinanceAccountingError &&
      err.code === 'SEGREGATION_OF_DUTIES_VIOLATION' &&
      err.httpStatus === 403
  );

  // Independent approver succeeds and posts balanced GL entry
  const approved = await accounting.approveExpense(approver, expenseId, 'approved');
  assert.equal(approved.expense.status, 'approved');
  assert.equal(approved.expense.approvedBy, checkerUserId);
  assert.ok(approved.journalEntry);
});

// =============================================================================
// 5. F20 PAYMENT PROVISIONING BRIDGE & ISOLATION BOUNDARIES
// =============================================================================

test('F20PaymentProvisioningBridge enforces manual-only optional mode, active provisioning, raw-secret blocking, and platform billing isolation', async () => {
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const instanceId = randomUUID();
  const principal = createTestPrincipal(tenantId, 'tenant_admin');

  // Guard checks
  assert.throws(
    () => assertNoRawPaymentSecrets({ nested: { secretKey: 'sk_live_forbidden' } }),
    (err: unknown) => err instanceof F20PaymentBridgeError && err.code === 'RAW_SECRET_PROHIBITED'
  );
  assert.throws(
    () => assertSchoolPaymentIsolationBoundaries({ rawManifestPath: 'deploy/cloud-run/school-payment-provider-runtime-job.yaml' }),
    (err: unknown) => err instanceof F20PaymentBridgeError && err.code === 'TEMPLATE_MANIFEST_DIRECT_APPLY_PROHIBITED'
  );
  assert.throws(
    () => assertSchoolPaymentIsolationBoundaries({ targetServiceName: 'curriculum-payment-provider-provisioner' }),
    (err: unknown) => err instanceof F20PaymentBridgeError && err.code === 'PLATFORM_BILLING_SEPARATION_VIOLATION'
  );
  assert.throws(
    () => assertSchoolPaymentIsolationBoundaries({ targetServiceName: 'billing.subscription_invoices' }),
    (err: unknown) => err instanceof F20PaymentBridgeError && err.code === 'PLATFORM_BILLING_SEPARATION_VIOLATION'
  );

  // Manual-only school: core F20 ready, online checkout intentionally disabled
  const manualBridge = new F20PaymentProvisioningBridge();
  const manualReport = await manualBridge.provisionAndVerifyForSchool(principal, {
    tenantId,
    schoolId,
    schoolInstanceId: instanceId,
    schoolSlug: 'greenfield-academy',
    onlinePaymentsEnabled: false,
    requestedProviders: []
  });
  assert.equal(manualReport.status, 'optional_manual_only');
  assert.equal(manualReport.readyForCoreSchoolFinance, true);
  assert.equal(manualReport.readyForOnlineCheckout, false);
  assert.equal(manualReport.platformBillingIsolated, true);
  assert.equal(manualReport.centralProvisionerExcluded, true);

  // Online-enabled school wired to SchoolInstancePaymentProvisioningService
  const activeBridge = new F20PaymentProvisioningBridge(undefined, {
    async provisionJob(contract) {
      assert.equal(contract.requestedFeature, 'school_finance');
      assert.equal(contract.featureVersion, '2.1.0');
      return {
        idempotentReplay: false,
        auditEventId: `audit-${randomUUID()}`,
        orchestratorMode: 'in_memory_dry_run',
        scmeSynchronized: true,
        record: {
          recordId: randomUUID(),
          tenantId: contract.tenantId,
          schoolId: contract.schoolId,
          schoolInstanceId: contract.schoolInstanceId,
          schoolSlug: contract.schoolSlug,
          deploymentEnvironment: contract.deploymentEnvironment,
          providerEnvironment: contract.providerEnvironment,
          requestedFeature: 'school_finance',
          requestedCapability: 'school_payment_provider_management',
          featureVersion: contract.featureVersion,
          featureInstallationState: 'active',
          jobLifecycleStatus: 'active',
          billingGateSatisfied: true,
          scmeOwnershipRef: contract.scmeOwnershipRef,
          scmePolicyRef: contract.scmePolicyRef,
          scmeBindingId: 'scme-binding-001',
          jobSpec: {
            cloudRunJobName: `school-payment-runtime-${contract.schoolSlug}`,
            cloudRunJobResourceRef: `projects/${contract.projectId}/locations/${contract.region}/jobs/school-payment-runtime-${contract.schoolSlug}`,
            projectId: contract.projectId,
            region: contract.region,
            runtimeServiceAccountEmail: contract.runtimeServiceAccountEmail,
            runtimeImageDigest: contract.runtimeImageDigest,
            timeoutSeconds: 300,
            maxRetries: 1,
            cpuLimit: '1',
            memoryLimit: '512Mi',
            batchSize: 25
          },
          allowedProviders: contract.allowedProviders,
          allowedOperations: contract.allowedOperations,
          financialApprovalState: {
            settlementAccountApprovalRequired: true,
            settlementAccountApproved: true,
            payoutActivationApproved: true,
            bankChangeControlApproved: true
          },
          lastOperationId: contract.operationId,
          lastIdempotencyKey: contract.idempotencyKey,
          lastCorrelationId: contract.correlationId,
          provisionedBy: contract.requestedBy,
          lastReason: null,
          orchestratorGeneration: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          suspendedAt: null,
          deprovisionedAt: null
        }
      };
    }
  });
  const activeReport = await activeBridge.provisionAndVerifyForSchool(principal, {
    tenantId,
    schoolId,
    schoolInstanceId: instanceId,
    schoolSlug: 'greenfield-academy',
    onlinePaymentsEnabled: true,
    requestedProviders: ['paystack', 'flutterwave']
  });
  assert.equal(activeReport.status, 'provisioned_active');
  assert.equal(activeReport.readyForOnlineCheckout, true);
  assert.equal(activeReport.scmePolicySynchronized, true);
  assert.equal(activeReport.runtimeHealthVerified, true);
  assert.deepEqual(activeReport.enabledProviders, ['paystack', 'flutterwave']);
});

// =============================================================================
// 6. FOUR-SUITE AUTHORIZATION, STUDENT SELF-ISOLATION & GUARDIAN ANTI-IDOR
// =============================================================================

test('F20 Suite 3 Student portal enforces strict self-isolation and blocks cross-student access with 403', async () => {
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const ownStudentId = randomUUID();
  const otherStudentId = randomUUID();
  const studentPrincipal = createTestPrincipal(tenantId, 'student', randomUUID());

  const mockPool = createTestMockPool(async (sql) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/^(BEGIN|COMMIT|ROLLBACK|SELECT set_config)/i.test(s)) return { rows: [], rowCount: 0 };
    if (s.includes('FROM production.students')) {
      return { rows: [{ id: ownStudentId }], rowCount: 1 };
    }
    if (s.includes('FROM school_finance.student_invoices')) {
      return {
        rows: [{
          id: randomUUID(),
          invoice_number: 'INV-2026-001',
          student_id: ownStudentId,
          academic_session: '2026/2027',
          term: 'First Term',
          currency: 'NGN',
          gross_amount_minor: 50_000,
          net_amount_minor: 50_000,
          paid_amount_minor: 20_000,
          balance_minor: 30_000,
          status: 'partially_paid',
          due_date: '2026-10-01',
          created_at: new Date().toISOString()
        }],
        rowCount: 1
      };
    }
    return { rows: [], rowCount: 0 };
  });

  const portal = new F20SuitePortalService(mockPool);

  // Own summary succeeds
  const ownSummary = await portal.getStudentSelfFinanceSummary(studentPrincipal, schoolId);
  assert.equal(ownSummary.suite, 'student_facing');
  assert.equal(ownSummary.canonicalFeatureCode, 'F20');
  assert.equal(ownSummary.studentId, ownStudentId);
  assert.equal(ownSummary.totals.totalOutstandingMinor, 30_000);

  // Attempting to request another student's ID fails closed with 403 STUDENT_SELF_ISOLATION_VIOLATION
  await assert.rejects(
    () => portal.getStudentSelfFinanceSummary(studentPrincipal, schoolId, otherStudentId),
    (err: unknown) =>
      err instanceof F20SuitePortalError &&
      err.code === 'STUDENT_SELF_ISOLATION_VIOLATION' &&
      err.httpStatus === 403
  );
});

test('F20 Suite 4 Guardian portal enforces verified guardian-ward relationship and can_view_finance anti-IDOR boundary', async () => {
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const instanceId = randomUUID();
  const linkedWardId = randomUUID();
  const unlinkedStudentId = randomUUID();
  const guardianPrincipal = createTestPrincipal(tenantId, 'parent', randomUUID());

  const mockPool = createTestMockPool(async (sql, params) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/^(BEGIN|COMMIT|ROLLBACK|SELECT set_config)/i.test(s)) return { rows: [], rowCount: 0 };
    if (s.includes('FROM production.guardian_identity_bindings')) {
      return {
        rows: [{
          student_id: linkedWardId,
          ward_name: 'Verified Ward A',
          can_view_finance: true
        }],
        rowCount: 1
      };
    }
    if (s.includes('FROM school_finance.student_invoices')) {
      const sid = String(params[2] ?? linkedWardId);
      return {
        rows: [{
          id: randomUUID(),
          invoice_number: 'INV-WARD-001',
          student_id: sid,
          academic_session: '2026/2027',
          term: 'First Term',
          currency: 'NGN',
          gross_amount_minor: 80_000,
          net_amount_minor: 80_000,
          paid_amount_minor: 0,
          balance_minor: 80_000,
          status: 'issued',
          due_date: '2026-10-01',
          created_at: new Date().toISOString()
        }],
        rowCount: 1
      };
    }
    return { rows: [], rowCount: 0 };
  });

  const portal = new F20SuitePortalService(mockPool);

  // Linked finance-authorized ward succeeds
  const wardsResult = await portal.getGuardianWardsFinance(guardianPrincipal, schoolId);
  assert.equal(wardsResult.suite, 'guardian_facing');
  assert.equal(wardsResult.canonicalFeatureCode, 'F20');
  assert.equal(wardsResult.wards.length, 1);
  assert.equal(wardsResult.wards[0].studentId, linkedWardId);
  assert.equal(wardsResult.wards[0].totals.totalOutstandingMinor, 80_000);

  // Unlinked student read fails closed with 403 GUARDIAN_WARD_ACCESS_DENIED (anti-IDOR)
  await assert.rejects(
    () => portal.getGuardianSingleWardFinance(guardianPrincipal, schoolId, unlinkedStudentId),
    (err: unknown) =>
      err instanceof F20SuitePortalError &&
      err.code === 'GUARDIAN_WARD_ACCESS_DENIED' &&
      err.httpStatus === 403
  );

  // Unlinked student payment initiation also fails closed with 403 GUARDIAN_WARD_ACCESS_DENIED
  await assert.rejects(
    () => portal.initializeGuardianWardPayment(guardianPrincipal, {
      applicationInstanceId: instanceId,
      schoolId,
      studentId: unlinkedStudentId,
      invoiceId: randomUUID(),
      provider: 'paystack',
      amountMinor: 80_000,
      customerEmail: 'guardian@school.edu.ng',
      idempotencyKey: `guard-pay-${randomUUID()}`
    }),
    (err: unknown) =>
      err instanceof F20SuitePortalError &&
      err.code === 'GUARDIAN_WARD_ACCESS_DENIED' &&
      err.httpStatus === 403
  );
});

// =============================================================================
// 10. WORKSTREAM C3 — COMPLETE RETIRED F11 COVERAGE & FAIL-CLOSED PRESERVATION
// =============================================================================

test('Workstream C3.1: ALL 6 declared retired school_finance legacy identifiers are guarded against independent activation and migrated from single source of truth', async () => {
  assert.deepEqual(
    [...RETIRED_LEGACY_F11_IDENTIFIERS],
    ['F20_FINANCE_LEGACY', 'feat_bursary_billing', 'bursary_psp_multi_split', 'bursary_finance', 'tpl_school_finance', 'school-finance']
  );

  // Every single retired identifier including bursary_psp_multi_split must fail closed on independent activation
  for (const retiredId of RETIRED_LEGACY_F11_IDENTIFIERS) {
    assert.throws(
      () => assertLegacyF11NotIndependentlyActivated(retiredId),
      (err: unknown) =>
        err instanceof LegacyF11MigrationError &&
        err.code === 'RETIRED_FEATURE_ACTIVATION_PROHIBITED' &&
        err.httpStatus === 400,
      `Independent activation of '${retiredId}' must be prohibited`
    );
  }

  // Test migration of F11, tpl_school_finance, school-finance, and bursary_psp_multi_split together
  const tenantId = randomUUID();
  const instanceId = randomUUID();
  const principal = createTestPrincipal(tenantId, 'tenant_admin');

  const rows = new Map<string, { id: string; feature_id: string; state: string; config: Record<string, unknown> }>();
  for (const retiredId of RETIRED_LEGACY_F11_IDENTIFIERS) {
    rows.set(retiredId, {
      id: randomUUID(),
      feature_id: retiredId,
      state: 'operational',
      config: { legacySource: retiredId }
    });
  }

  let queriedFeatureFilter: string[] = [];
  const mockPool = createTestMockPool(async (sql, params) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/^(BEGIN|COMMIT|ROLLBACK|SELECT set_config)/i.test(s)) return { rows: [], rowCount: 0 };
    if (s.includes('FROM production.instance_feature_states') && s.includes('SELECT')) {
      queriedFeatureFilter = (params[2] as string[]) ?? [];
      const matching = [...rows.values()].filter(r => queriedFeatureFilter.includes(r.feature_id));
      return { rows: matching, rowCount: matching.length };
    }
    if (s.includes('INSERT INTO production.instance_feature_states')) {
      const fid = String(params[2]);
      const st = String(params[3]);
      const cfg = typeof params[4] === 'string' ? JSON.parse(params[4]) : (params[4] as Record<string, unknown>);
      rows.set(fid, { id: randomUUID(), feature_id: fid, state: st, config: cfg });
      return { rows: [], rowCount: 1 };
    }
    if (s.includes('UPDATE production.instance_feature_states')) {
      const rowId = String(params[1]);
      for (const r of rows.values()) {
        if (r.id === rowId) r.state = 'disabled';
      }
      return { rows: [], rowCount: 1 };
    }
    if (s.includes('COUNT(*)::text AS cnt')) {
      return { rows: [{ cnt: '0' }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });

  const svc = new LegacyF11ToF20MigrationService(mockPool);
  const res = await svc.migrateSchoolInstanceToCanonicalF20(principal, {
    applicationInstanceId: instanceId
  });

  // SQL query MUST have queried school_finance plus ALL 6 retired identifiers
  for (const retiredId of RETIRED_LEGACY_F11_IDENTIFIERS) {
    assert.ok(queriedFeatureFilter.includes(retiredId), `SQL lookup must include '${retiredId}'`);
    assert.equal(rows.get(retiredId)?.state, 'disabled', `Retired row '${retiredId}' must be disabled`);
  }

  assert.equal(res.migrated, true);
  assert.equal(res.migratedFromLegacyIds.length, RETIRED_LEGACY_F11_IDENTIFIERS.length);
  assert.equal(res.preservedBursaryMultiSplitCapability, true);
  // Zero-record preservation succeeds cleanly (0 is a valid verified count, NOT an error)
  assert.equal(res.preservedPaymentRuntimeBindings, 0);
  assert.equal(res.preservedFeePolicyCount, 0);
  assert.equal(res.preservedInvoiceCount, 0);
  assert.equal(res.preservedSubledgerJournalCount, 0);
  assert.equal(res.preservedGeneralLedgerJournalCount, 0);

  // Idempotent replay succeeds cleanly
  const replay = await svc.migrateSchoolInstanceToCanonicalF20(principal, {
    applicationInstanceId: instanceId
  });
  assert.equal(replay.migrated, false);
  assert.equal(replay.alreadyCanonical, true);
});

test('Workstream C3.2: Failed or partial preservation count SQL queries fail closed with category diagnostics and trigger transaction ROLLBACK', async () => {
  const tenantId = randomUUID();
  const instanceId = randomUUID();
  const principal = createTestPrincipal(tenantId, 'tenant_admin');

  const txCommands: string[] = [];
  const mockPool = createTestMockPool(async (sql) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/^(BEGIN|COMMIT|ROLLBACK)/i.test(s)) {
      txCommands.push(s.toUpperCase());
      return { rows: [], rowCount: 0 };
    }
    if (/^SELECT set_config/i.test(s)) return { rows: [], rowCount: 0 };
    if (s.includes('FROM production.instance_feature_states') && s.includes('SELECT')) {
      return {
        rows: [{ id: randomUUID(), feature_id: 'tpl_school_finance', state: 'operational', config: {} }],
        rowCount: 1
      };
    }
    if (s.includes('INSERT INTO production.instance_feature_states') || s.includes('UPDATE production.instance_feature_states')) {
      return { rows: [], rowCount: 1 };
    }
    // Fail two specific preservation tables (partial preservation verification failure)
    if (s.includes('school_finance.student_invoices')) {
      throw new Error('permission denied for table student_invoices');
    }
    if (s.includes('school_finance.journal_entries')) {
      throw new Error('relation "school_finance.journal_entries" does not exist');
    }
    if (s.includes('COUNT(*)::text AS cnt')) {
      return { rows: [{ cnt: '4' }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });

  const svc = new LegacyF11ToF20MigrationService(mockPool);
  let caught: unknown = null;
  try {
    await svc.migrateSchoolInstanceToCanonicalF20(principal, { applicationInstanceId: instanceId });
  } catch (err) {
    caught = err;
  }

  assert.ok(caught instanceof LegacyF11MigrationError);
  assert.equal(caught.code, 'PRESERVATION_VERIFICATION_FAILED');
  assert.equal(caught.httpStatus, 500);
  assert.match(caught.message, /student_invoices/);
  assert.match(caught.message, /general_ledger_journals/);
  assert.equal(caught.details?.failedCategories?.length, 2);
  assert.ok(caught.details?.failedCategories?.some(f => f.category === 'student_invoices'));
  assert.ok(caught.details?.failedCategories?.some(f => f.category === 'general_ledger_journals'));
  // Transaction MUST have rolled back and MUST NOT have committed
  assert.ok(txCommands.includes('ROLLBACK'), 'Failed preservation verification must trigger transaction ROLLBACK');
  assert.equal(txCommands.includes('COMMIT'), false, 'Failed preservation verification must never COMMIT');
});

