import assert from 'node:assert/strict';
import test from 'node:test';
import type { DatabasePool } from '../db/postgres';
import { FeatureProvisioningOrchestrator } from '../features/provisioningOrchestrator';
import { validateSchoolProvisioningRequest } from '../schoolProvisioning';
import {
  evaluateApplicationTemplateReadiness,
  PROVISIONABLE_ARCHITECTURES
} from '../../src/data/applicationInstanceConfiguration';
import { SCHOOL_ADMINISTRATION_IDENTITY_TEMPLATE } from '../../packages/shared-types/src/schoolAdministrationTemplate';
import { verifyCommercialAuthorization } from './commercialAuthorizationVerifier';
import {
  assertValidSchoolLifecycleTransition,
  InMemorySchoolProvisioningLifecycleStore,
  validateCloudBuildDeploymentEvidence,
  validateDatabaseProvisioningEvidence,
  validateMigrationVerificationEvidence,
  validateStorageProvisioningEvidence
} from './schoolProvisioningLifecycle';
import {
  buildDisposableSchoolRequest,
  createSimulatedDryRunAdapters,
  runSchoolProvisioningDryRun
} from './schoolProvisioningDryRun';
import { evaluateEndToEndProductionReadiness } from './productionReadinessGates';

function createNoopPool(): DatabasePool {
  const pool: DatabasePool = {
    query: async () => {
      throw new Error('Unexpected direct DB query in unit test.');
    },
    connect: async () => {
      throw new Error('Unexpected direct DB connect in unit test.');
    },
    end: async () => {},
    on: () => pool
  };
  return pool;
}

// =============================================================================
// A. REGISTRATION & ARCHITECTURE SELECTION TESTS
// =============================================================================

test('A1: Registration supports all three approved architectures with strict provider bindings', () => {
  assert.deepEqual(
    [...PROVISIONABLE_ARCHITECTURES],
    ['shared_database', 'dedicated_database', 'dedicated_infrastructure']
  );

  const shared = validateSchoolProvisioningRequest(
    buildDisposableSchoolRequest({ slug: 'reg-shared-1', architecture: 'shared_database' })
  );
  assert.equal(shared.architecture, 'shared_database');
  assert.equal(shared.deployment.databaseProvider, 'supabase_postgres');

  const dedicated = validateSchoolProvisioningRequest(
    buildDisposableSchoolRequest({ slug: 'reg-dedicated-1', architecture: 'dedicated_database' })
  );
  assert.equal(dedicated.architecture, 'dedicated_database');
  assert.equal(dedicated.deployment.databaseProvider, 'cloud_sql_postgres');

  const customerGcp = validateSchoolProvisioningRequest(
    buildDisposableSchoolRequest({
      slug: 'reg-customergcp-1',
      architecture: 'dedicated_infrastructure',
      customerProjectId: 'customer-school-gcp-01'
    })
  );
  assert.equal(customerGcp.architecture, 'dedicated_infrastructure');
  assert.equal(customerGcp.deployment.databaseProvider, 'cloud_sql_postgres');
  assert.equal(customerGcp.deployment.customerProjectId, 'customer-school-gcp-01');
});

test('A2: Registration rejects missing customerProjectId, provider conflicts, and draft templates', () => {
  assert.throws(
    () =>
      validateSchoolProvisioningRequest(
        buildDisposableSchoolRequest({
          slug: 'missing-proj',
          architecture: 'dedicated_infrastructure'
        })
      ),
    /customerProjectId/
  );

  const conflictReq = buildDisposableSchoolRequest({
    slug: 'conflict-provider',
    architecture: 'dedicated_database'
  });
  conflictReq.deployment.databaseProvider = 'supabase_postgres';
  assert.throws(
    () => validateSchoolProvisioningRequest(conflictReq),
    /must never fall back to shared Supabase/
  );

  const draftTemplateReq = buildDisposableSchoolRequest({ slug: 'draft-tpl' });
  draftTemplateReq.templateId = SCHOOL_ADMINISTRATION_IDENTITY_TEMPLATE.templateId;
  draftTemplateReq.templateVersion = SCHOOL_ADMINISTRATION_IDENTITY_TEMPLATE.templateVersion;
  assert.throws(
    () => validateSchoolProvisioningRequest(draftTemplateReq),
    /not provisionable/
  );
});

test('A3: Idempotent replay returns existing operation; conflicting payload for same key fails 409', async () => {
  const orchestrator = new FeatureProvisioningOrchestrator(createNoopPool(), process.env, {
    lifecycleStore: new InMemorySchoolProvisioningLifecycleStore()
  });
  const { adapters } = createSimulatedDryRunAdapters();
  const req = buildDisposableSchoolRequest({
    slug: 'idemp-school',
    paymentReference: 'PAY-DRYRUN-SETTLED-001'
  });

  const first = await orchestrator.initiateSchoolProvisioningLifecycle({
    rawPayload: req,
    idempotencyKey: 'idemp-key-school-001',
    initiatedBy: 'admin@curriculumserver.com.ng',
    executionStrategy: 'async',
    adapters
  });
  assert.equal(first.idempotentReplay, false);
  assert.equal(first.operation.currentState, 'provisioning_queued');

  const replay = await orchestrator.initiateSchoolProvisioningLifecycle({
    rawPayload: req,
    idempotencyKey: 'idemp-key-school-001',
    initiatedBy: 'admin@curriculumserver.com.ng',
    executionStrategy: 'async',
    adapters
  });
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.operation.operationId, first.operation.operationId);
  assert.equal(replay.operation.tenantId, first.operation.tenantId);

  const modifiedReq = buildDisposableSchoolRequest({
    slug: 'idemp-school-different',
    paymentReference: 'PAY-DRYRUN-SETTLED-001'
  });
  await assert.rejects(
    orchestrator.initiateSchoolProvisioningLifecycle({
      rawPayload: modifiedReq,
      idempotencyKey: 'idemp-key-school-001',
      initiatedBy: 'admin@curriculumserver.com.ng',
      executionStrategy: 'async',
      adapters
    }),
    /IDEMPOTENCY_CONFLICT/
  );
});

// =============================================================================
// B. COMMERCIAL AUTHORIZATION TESTS
// =============================================================================

test('B1: Commercial authorization enforces published Price Book, rejects draft/tampered/placeholder/untrusted payment flags', async () => {
  const { adapters } = createSimulatedDryRunAdapters();
  const baseReq = buildDisposableSchoolRequest({
    slug: 'comm-school',
    paymentReference: 'PAY-DRYRUN-SETTLED-001'
  });

  // 1. Valid published Price Book + verified backend payment -> verified_paid
  const okPaid = await verifyCommercialAuthorization(baseReq, adapters.commercial, baseReq);
  assert.equal(okPaid.authorized, true);
  assert.equal(okPaid.status, 'verified_paid');

  // 2. Draft Price Book rejected
  const draftEval = await verifyCommercialAuthorization(baseReq, {
    ...adapters.commercial,
    priceBookAuthority: {
      ensureHydrated: async () => {},
      resolveAuthoritativePublicPlanSelection: () => ({
        priceBookVersionId: 'pbv_draft_01',
        versionCode: 'PB-DRAFT',
        priceBookStatus: 'draft',
        plan: { serviceId: 'PLAN_SCHOOL_STANDARD' },
        authoritativeAmountNgn: 120_000
      })
    }
  });
  assert.equal(draftEval.authorized, false);
  assert.equal(draftEval.code, 'DRAFT_PRICE_BOOK_REJECTED');

  // 3. Client price tampering rejected (409)
  const tamperedReq = {
    ...baseReq,
    commercial: { ...baseReq.commercial, agreedAmountMinor: 100 }
  };
  const tamperedEval = await verifyCommercialAuthorization(tamperedReq, adapters.commercial, tamperedReq);
  assert.equal(tamperedEval.authorized, false);
  assert.equal(tamperedEval.code, 'CLIENT_PRICE_TAMPERING_DETECTED');
  assert.equal(tamperedEval.httpStatus, 409);

  // 4. Unsafe placeholder 'manual-approval-required' rejected (422)
  const placeholderReq = buildDisposableSchoolRequest({
    slug: 'comm-placeholder',
    priceReference: 'manual-approval-required',
    paymentReference: 'PAY-DRYRUN-SETTLED-001'
  });
  const placeholderEval = await verifyCommercialAuthorization(placeholderReq, adapters.commercial, placeholderReq);
  assert.equal(placeholderEval.authorized, false);
  assert.equal(placeholderEval.code, 'UNSAFE_COMMERCIAL_PLACEHOLDER_REJECTED');
  assert.equal(placeholderEval.httpStatus, 422);

  // 5. Untrusted browser payment flag ('paid: true') rejected (400)
  const spoofedPayload = { ...baseReq, paid: true };
  const spoofedEval = await verifyCommercialAuthorization(baseReq, adapters.commercial, spoofedPayload);
  assert.equal(spoofedEval.authorized, false);
  assert.equal(spoofedEval.code, 'UNTRUSTED_PAYMENT_CONFIRMATION_FLAG');
  assert.equal(spoofedEval.httpStatus, 400);

  // 6. Unpaid registration halts in commercial_authorization_pending (402)
  const unpaidReq = buildDisposableSchoolRequest({ slug: 'comm-unpaid' });
  const unpaidEval = await verifyCommercialAuthorization(unpaidReq, adapters.commercial, unpaidReq);
  assert.equal(unpaidEval.authorized, false);
  assert.equal(unpaidEval.status, 'commercial_authorization_pending');
  assert.equal(unpaidEval.httpStatus, 402);

  // 7. Authorized deferred/credit arrangement succeeds; expired one fails
  const deferredReq = buildDisposableSchoolRequest({ slug: 'comm-deferred' });
  deferredReq.commercial.deferredPaymentAuthorization = {
    authorizationId: 'CREDIT-AUTH-2026-01',
    authorizedBy: 'finance-director@eastforte.com',
    termsReference: 'NET-30-GOV-SCHOOL',
    expiresAt: new Date(Date.now() + 86_400_000).toISOString()
  };
  const deferredOk = await verifyCommercialAuthorization(deferredReq, adapters.commercial, deferredReq);
  assert.equal(deferredOk.authorized, true);
  assert.equal(deferredOk.status, 'verified_deferred_credit');

  const expiredDeferred = {
    ...deferredReq,
    commercial: {
      ...deferredReq.commercial,
      deferredPaymentAuthorization: {
        ...deferredReq.commercial.deferredPaymentAuthorization,
        expiresAt: '2020-01-01T00:00:00.000Z'
      }
    }
  };
  const deferredBad = await verifyCommercialAuthorization(expiredDeferred, adapters.commercial, expiredDeferred);
  assert.equal(deferredBad.authorized, false);
  assert.equal(deferredBad.code, 'DEFERRED_PAYMENT_AUTHORIZATION_INVALID');
});

// =============================================================================
// C. DATABASE PROVISIONING & BOUNDARY TESTS
// =============================================================================

test('C1: Database boundary validator blocks silent dedicated->shared fallback, SCME name collisions, and bad migrations', () => {
  const silentFallbackEvidence = {
    architecture: 'dedicated_database' as const,
    databaseProvider: 'supabase_postgres' as const,
    databaseName: 'cf_school_bad',
    schemaName: 'production',
    host: 'db.supabase.invalid',
    port: 5432,
    customerProjectId: null,
    runtimeRoleName: 'cf_runtime_x',
    secretManagerReference: 'projects/p/secrets/s/versions/1',
    postgresqlMajorVersion: 17,
    connectionVerified: true,
    rlsForced: true,
    runtimeNonOwner: true,
    runtimeNoSuperuser: true,
    runtimeNoBypassRls: true,
    crossTenantIsolationVerified: true,
    scmeBoundaryIsolated: true,
    providerResourceId: 'res-1',
    verifiedAt: new Date().toISOString()
  };
  const fallbackCheck = validateDatabaseProvisioningEvidence('dedicated_database', undefined, silentFallbackEvidence);
  assert.equal(fallbackCheck.valid, false);
  assert.ok(fallbackCheck.errors.some(e => e.includes('never fall back')));

  const scmeCollision = {
    ...silentFallbackEvidence,
    databaseProvider: 'cloud_sql_postgres' as const,
    databaseName: 'curriculum_scme'
  };
  const scmeCheck = validateDatabaseProvisioningEvidence('dedicated_database', undefined, scmeCollision);
  assert.equal(scmeCheck.valid, false);
  assert.ok(scmeCheck.errors.some(e => e.includes('reserved for isolated SCME')));

  const badMigration = validateMigrationVerificationEvidence({
    appliedCount: 88,
    highestVersion: 88,
    pendingCount: 1,
    checksumVerified: false,
    schemaHash: 'abc',
    verifiedAt: new Date().toISOString()
  });
  assert.equal(badMigration.valid, false);
  assert.equal(badMigration.errors.length, 3);
});

// =============================================================================
// D. ORCHESTRATION, STATE MACHINE, CFIPRE, PIAM & CONCURRENCY TESTS
// =============================================================================

test('D1: State machine blocks illegal state jumps; CFIPRE & PIAM rejections fail closed; async outbox queues cleanly', async () => {
  assert.throws(
    () => assertValidSchoolLifecycleTransition('registration_received', 'operational'),
    /INVALID_PROVISIONING_LIFECYCLE_TRANSITION/
  );
  assert.throws(
    () => assertValidSchoolLifecycleTransition('admin_invitation_sent', 'operational'),
    /INVALID_PROVISIONING_LIFECYCLE_TRANSITION/
  );

  const orchestrator = new FeatureProvisioningOrchestrator(createNoopPool(), process.env, {
    lifecycleStore: new InMemorySchoolProvisioningLifecycleStore()
  });

  // CFIPRE rejection
  const { adapters: cfipreFailAdapters } = createSimulatedDryRunAdapters();
  cfipreFailAdapters.assessCfipre = async () => ({
    assessed: true,
    approved: false,
    assessmentId: 'cfipre-deny-1',
    eligibleFeatures: [],
    templateId: 'school-standard',
    templateVersion: '1',
    assessedAt: new Date().toISOString(),
    reason: 'Feature readiness gate blocked.'
  });
  const cfipreRes = await orchestrator.initiateSchoolProvisioningLifecycle({
    rawPayload: buildDisposableSchoolRequest({
      slug: 'cfipre-deny',
      paymentReference: 'PAY-DRYRUN-SETTLED-001'
    }),
    idempotencyKey: 'orch-cfipre-deny-01',
    initiatedBy: 'admin@curriculumserver.com.ng',
    executionStrategy: 'sync',
    adapters: cfipreFailAdapters
  });
  assert.equal(cfipreRes.operation.currentState, 'failed');
  assert.equal(cfipreRes.operation.failure?.code, 'CFIPRE_ASSESSMENT_REJECTED');

  // PIAM missing for dedicated_database
  const { adapters: stdAdapters } = createSimulatedDryRunAdapters();
  const piamMissingRes = await orchestrator.initiateSchoolProvisioningLifecycle({
    rawPayload: buildDisposableSchoolRequest({
      slug: 'piam-missing-ded',
      architecture: 'dedicated_database',
      paymentReference: 'PAY-DRYRUN-SETTLED-001'
    }),
    idempotencyKey: 'orch-piam-missing-01',
    initiatedBy: 'admin@curriculumserver.com.ng',
    executionStrategy: 'sync',
    adapters: stdAdapters
  });
  assert.equal(piamMissingRes.operation.currentState, 'failed');
  assert.equal(piamMissingRes.operation.failure?.code, 'PIAM_APPROVAL_REQUIRED');

  // Retry after supplying valid PIAM approval succeeds without losing immutable tenantId!
  const recovered = await orchestrator.retrySchoolProvisioningOperation(
    piamMissingRes.operation.operationId,
    stdAdapters,
    { updatedPiamApprovalId: 'piam-approved-9999' }
  );
  assert.equal(recovered.operation.tenantId, piamMissingRes.operation.tenantId);
  assert.equal(recovered.operation.currentState, 'admin_invitation_sent');
});

test('D2: Concurrent execution/retry lock prevents duplicate simultaneous provisioning workers', async () => {
  const store = new InMemorySchoolProvisioningLifecycleStore();
  const orchestrator = new FeatureProvisioningOrchestrator(createNoopPool(), process.env, {
    lifecycleStore: store
  });
  const { adapters } = createSimulatedDryRunAdapters();
  const init = await orchestrator.initiateSchoolProvisioningLifecycle({
    rawPayload: buildDisposableSchoolRequest({
      slug: 'lock-test-school',
      paymentReference: 'PAY-DRYRUN-SETTLED-001'
    }),
    idempotencyKey: 'lock-test-school-001',
    initiatedBy: 'admin@curriculumserver.com.ng',
    executionStrategy: 'async',
    adapters
  });
  assert.equal(init.operation.currentState, 'provisioning_queued');
  assert.ok(init.operation.outboxEvents.some(e => e.eventType === 'school.provisioning.queued' && e.status === 'pending'));

  // Hold lock with worker-A and verify worker-B is rejected with 409
  const locked = await store.acquireLock(init.operation.operationId, 'worker-A');
  assert.equal(locked, true);
  await assert.rejects(
    orchestrator.executeSchoolProvisioningOperation(init.operation.operationId, adapters, { lockOwner: 'worker-B' }),
    /CONCURRENT_PROVISIONING_LOCKED/
  );
  await store.releaseLock(init.operation.operationId, 'worker-A');
});

// =============================================================================
// E & F. TEMPLATE READINESS, CLOUD BUILD DEPLOYMENT & STORAGE TESTS
// =============================================================================

test('E1: Authoritative template readiness evaluates published school-standard + SIRAT (fixing legacy draft bug)', () => {
  const ready = evaluateApplicationTemplateReadiness();
  assert.equal(ready.ready, true);
  assert.equal(ready.templateId, 'school-standard');
  assert.equal(ready.status, 'published');
  assert.equal(ready.provisionable, true);
  assert.equal(ready.authenticationFoundationReady, true);

  const draftCheck = evaluateApplicationTemplateReadiness({
    templateId: SCHOOL_ADMINISTRATION_IDENTITY_TEMPLATE.templateId,
    templateVersion: SCHOOL_ADMINISTRATION_IDENTITY_TEMPLATE.templateVersion
  });
  assert.equal(draftCheck.ready, false);
  assert.equal(draftCheck.status, 'draft');
});

test('E2 & F1: Cloud Build validator rejects :latest tags, topology mismatch, SCME DB access; Storage validator enforces tenant isolation', () => {
  const badDeploy = validateCloudBuildDeploymentEvidence(
    'dedicated_database',
    'school-standard',
    '1',
    ['feat_school_administration_identity'],
    {
      cloudBuildId: 'cb-123',
      templateId: 'school-standard',
      templateVersion: '1',
      topology: 'shared_multi_tenant', // Mismatch for dedicated_database!
      serviceName: 'svc',
      serviceRevision: 'rev-1',
      imageDigest: 'europe-west1-docker.pkg.dev/p/r/curriculum-flow:latest', // Mutable tag!
      provenanceVerified: false,
      runtimeServiceAccount: 'sa@p.iam.gserviceaccount.com',
      scmeSecretBindingsVerified: true,
      scmeDatabaseAccessBlocked: false, // Forbidden SCME DB access!
      endpointUrl: 'https://x.curriculumflow.com.ng',
      domainStatus: 'verified',
      tlsVerified: true,
      healthCheckPassed: false,
      databaseConnectivityVerified: true,
      siratAuthReady: true,
      enabledFeaturesVerified: [],
      deployedAt: new Date().toISOString()
    }
  );
  assert.equal(badDeploy.valid, false);
  assert.ok(badDeploy.errors.some(e => e.includes('@sha256')));
  assert.ok(badDeploy.errors.some(e => e.includes('topology')));
  assert.ok(badDeploy.errors.some(e => e.includes('SCME')));
  assert.ok(badDeploy.errors.some(e => e.includes('health check')));

  const badStorage = validateStorageProvisioningEvidence('tenant-uuid-1234', {
    strategy: 'platform_storage',
    bucketName: 'bucket-1',
    tenantPrefix: 'tenants/other-tenant-9999/',
    region: 'europe-west1',
    privateAccessEnforced: true,
    uniformBucketLevelAccess: true,
    encryptionEnabled: true,
    quotaEnforced: true,
    crossTenantAccessRejected: false,
    verifiedAt: new Date().toISOString()
  });
  assert.equal(badStorage.valid, false);
  assert.ok(badStorage.errors.some(e => e.includes('immutable tenantId')));
  assert.ok(badStorage.errors.some(e => e.includes('Cross-tenant')));
});

// =============================================================================
// G. SIRAT INVITATION DELIVERY FIDELITY, ONE-TIME ACTIVATION & REPLAY TESTS
// =============================================================================

test('G1: Invitation delivery tracks bounced/failed states, rejects replay/expired/revoked tokens, and blocks operational until activated', async () => {
  const orchestrator = new FeatureProvisioningOrchestrator(createNoopPool(), process.env, {
    lifecycleStore: new InMemorySchoolProvisioningLifecycleStore()
  });
  const { adapters, counters } = createSimulatedDryRunAdapters();

  // First dispatch bounces!
  let bounceOnce = true;
  adapters.dispatchAdminInvitation = async ({ invitation }) => {
    counters.dispatchAdminInvitation += 1;
    if (bounceOnce) {
      bounceOnce = false;
      return {
        deliveryStatus: 'bounced',
        providerMessageId: `msg-bounce-${invitation.invitationId.slice(0, 6)}`,
        detail: '550 Recipient mailbox rejected.'
      };
    }
    return {
      deliveryStatus: 'delivered',
      providerMessageId: `msg-ok-${invitation.invitationId.slice(0, 6)}`,
      detail: 'Delivered.'
    };
  };

  const first = await orchestrator.initiateSchoolProvisioningLifecycle({
    rawPayload: buildDisposableSchoolRequest({
      slug: 'sirat-bounce-school',
      paymentReference: 'PAY-DRYRUN-SETTLED-001'
    }),
    idempotencyKey: 'sirat-bounce-001',
    initiatedBy: 'admin@curriculumserver.com.ng',
    executionStrategy: 'sync',
    adapters
  });
  assert.equal(first.operation.currentState, 'failed');
  assert.equal(first.operation.failure?.code, 'INVITATION_EMAIL_BOUNCED');
  assert.equal(first.operation.checkpoints.invitation?.deliveryStatus, 'bounced');
  // Prior infra checkpoints must be preserved!
  assert.ok(first.operation.checkpoints.database);
  assert.ok(first.operation.checkpoints.applicationDeployment);

  // Retry succeeds on invitation without re-running DB/migrations/storage/deployment!
  const retried = await orchestrator.retrySchoolProvisioningOperation(first.operation.operationId, adapters);
  assert.equal(retried.operation.currentState, 'admin_invitation_sent');
  assert.equal(retried.operation.checkpoints.invitation?.deliveryStatus, 'delivered');
  assert.equal(counters.provisionDatabase, 1);
  assert.equal(counters.deployApplicationViaCloudBuild, 1);

  // Revoke & reissue: old token must fail with TOKEN_REVOKED, new token activates!
  const oldToken = retried.rawInvitationToken!;
  const reissued = await orchestrator.revokeAndReissueAdminInvitation(retried.operation.operationId, adapters);
  await assert.rejects(
    orchestrator.completeAdministratorActivationAndCommission(
      reissued.operation.operationId,
      { rawToken: oldToken },
      adapters
    ),
    /TOKEN_INVALID/
  );

  // Valid activation commissions school to operational
  const operational = await orchestrator.completeAdministratorActivationAndCommission(
    reissued.operation.operationId,
    { rawToken: reissued.rawInvitationToken },
    adapters
  );
  assert.equal(operational.currentState, 'operational');
  assert.ok(operational.commissionedAt);

  // Replaying already-used activation token MUST be rejected!
  await assert.rejects(
    orchestrator.completeAdministratorActivationAndCommission(
      reissued.operation.operationId,
      { rawToken: reissued.rawInvitationToken },
      adapters
    ),
    /TOKEN_ALREADY_USED/
  );

  // Expired token rejection check using future clock
  const expInit = await orchestrator.initiateSchoolProvisioningLifecycle({
    rawPayload: buildDisposableSchoolRequest({
      slug: 'sirat-expired-school',
      paymentReference: 'PAY-DRYRUN-SETTLED-002'
    }),
    idempotencyKey: 'sirat-expired-002',
    initiatedBy: 'admin@curriculumserver.com.ng',
    executionStrategy: 'sync',
    adapters
  });
  const futureAdapters = {
    ...adapters,
    now: () => new Date(Date.now() + 72 * 60 * 60 * 1000)
  };
  await assert.rejects(
    orchestrator.completeAdministratorActivationAndCommission(
      expInit.operation.operationId,
      { rawToken: expInit.rawInvitationToken! },
      futureAdapters
    ),
    /TOKEN_EXPIRED/
  );
});

// =============================================================================
// H. DRY-RUN MODE & 7-GATE HONEST PRODUCTION READINESS TESTS
// =============================================================================

test('H1: Explicit Dry-Run Mode runs full simulated lifecycle, labels real infra UNVERIFIED, and refuses live mutation env', async () => {
  const report = await runSchoolProvisioningDryRun({});
  assert.equal(report.allScenariosPassed, true);
  assert.equal(report.executionMode, 'DRY_RUN_SIMULATED');
  assert.equal(report.realInfrastructureVerified, false);
  assert.equal(report.productionDeploymentVerified, false);
  assert.equal(report.liveGcpResourcesCreated, false);
  assert.equal(report.verdictLabel, 'SIMULATED_LIFECYCLE_PASSED_REAL_INFRA_UNVERIFIED');
  assert.equal(report.scenarios.length, 4);

  await assert.rejects(
    runSchoolProvisioningDryRun({ PRODUCTION_LIVE_MUTATIONS: 'true' }),
    /DRY_RUN_SAFETY_GUARD/
  );
});

test('H2: 7-Gate Production Readiness Evaluator returns honest CONDITIONALLY READY when live GCP gates are unverified', () => {
  const evalLocal = evaluateEndToEndProductionReadiness({
    ciTypecheckAndLintPassed: true,
    migrationsStaticPassed: true,
    shellGovernancePassed: true,
    dryRunPassed: true
  });
  assert.equal(evalLocal.gates.length, 7);
  assert.equal(evalLocal.verdict, 'CONDITIONALLY READY');
  assert.equal(evalLocal.totals.failed, 0);
  assert.ok(evalLocal.totals.codeVerifiedPendingLiveGcp > 0);

  const evalAllLive = evaluateEndToEndProductionReadiness({
    ciTypecheckAndLintPassed: true,
    migrationsStaticPassed: true,
    shellGovernancePassed: true,
    dryRunPassed: true,
    liveCentralSupabaseVerified: true,
    liveScmeCloudSqlVerified: true,
    liveSchoolCloudSqlVerified: true,
    livePaymentSettlementVerified: true,
    liveCloudBuildDeploymentVerified: true,
    liveEmailDeliveryVerified: true,
    liveOperationalCommissioningVerified: true
  });
  assert.equal(evalAllLive.verdict, 'PRODUCTION READY');
  assert.equal(evalAllLive.totals.verifiedLive, 7);
});
