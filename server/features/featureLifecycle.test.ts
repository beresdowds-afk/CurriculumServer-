import assert from 'node:assert/strict';
import { test } from 'node:test';
import { REUSABLE_FEATURE_IDS } from '../../packages/shared-types/src/reusableFeatures';
import { REUSABLE_FEATURE_CATALOG } from '../../src/data/reusableFeatureCatalog';
import { FeatureLifecycleError, FeatureLifecycleService, evaluateFeatureReadinessReport } from './featureLifecycleService';
import {
  buildTestPlatformPrincipal,
  buildTestTenantPrincipal,
  createMockReusableFeaturesPool
} from './reusableFeaturesTestHelpers';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const INST_A = 'aaaa1111-1111-4111-8111-111111111111';
const INST_B = 'bbbb2222-2222-4222-8222-222222222222';
const INST_C = 'cccc3333-3333-4333-8333-333333333333';

test('catalog defines 5 independent reusable templates with zero coupling between Remedial and CBT', () => {
  assert.equal(REUSABLE_FEATURE_IDS.length, 5);
  assert.ok(REUSABLE_FEATURE_CATALOG.adaptive_remedial_engine.independentFrom.includes('secure_cbt_lockdown'));
  assert.ok(REUSABLE_FEATURE_CATALOG.secure_cbt_lockdown.independentFrom.includes('adaptive_remedial_engine'));
});

test('independent bundle provisioning allows School A=Remedial only, School B=CBT only, School C=AI+Bursary+ParentHub', async () => {
  const { pool, state } = createMockReusableFeaturesPool();
  const service = new FeatureLifecycleService(pool);
  const platformAdmin = buildTestPlatformPrincipal();

  const schoolAFeatures = await service.provisionFeatureBundleForInstance(platformAdmin, {
    tenantId: TENANT_A,
    applicationInstanceId: INST_A,
    selectedFeatures: ['adaptive_remedial_engine']
  });
  assert.equal(schoolAFeatures.length, 1);
  assert.equal(schoolAFeatures[0].featureId, 'adaptive_remedial_engine');
  assert.equal(schoolAFeatures[0].enabled, true);

  const schoolBFeatures = await service.provisionFeatureBundleForInstance(platformAdmin, {
    tenantId: TENANT_B,
    applicationInstanceId: INST_B,
    selectedFeatures: ['secure_cbt_lockdown']
  });
  assert.equal(schoolBFeatures.length, 1);
  assert.equal(schoolBFeatures[0].featureId, 'secure_cbt_lockdown');
  assert.equal(schoolBFeatures[0].enabled, true);

  const schoolCFeatures = await service.provisionFeatureBundleForInstance(platformAdmin, {
    tenantId: TENANT_C,
    applicationInstanceId: INST_C,
    selectedFeatures: ['ai_curriculum_advisor', 'bursary_psp_multi_split', 'parent_ward_security_hub']
  });
  assert.equal(schoolCFeatures.length, 3);

  // Confirm School A cannot run CBT, School B cannot run Remedial
  const client = await pool.connect();
  try {
    await assert.rejects(
      () => service.assertInstanceFeatureActive(client, TENANT_A, INST_A, 'secure_cbt_lockdown'),
      (err: unknown) => err instanceof FeatureLifecycleError && err.code === 'FEATURE_NOT_ENABLED' && err.httpStatus === 403
    );
    await assert.rejects(
      () => service.assertInstanceFeatureActive(client, TENANT_B, INST_B, 'adaptive_remedial_engine'),
      (err: unknown) => err instanceof FeatureLifecycleError && err.code === 'FEATURE_NOT_ENABLED' && err.httpStatus === 403
    );
  } finally {
    client.release();
  }
  assert.ok(state.instanceFeatureEvents.length >= 15);
});

test('enforces all 9 lifecycle states, valid/invalid transitions, settings validation, and deprovision retention', async () => {
  const { pool } = createMockReusableFeaturesPool();
  const service = new FeatureLifecycleService(pool);
  const tenantAdmin = buildTestTenantPrincipal(TENANT_A);

  // Cannot enable before install/entitle
  await assert.rejects(
    () => service.transitionFeature(tenantAdmin, { applicationInstanceId: INST_A, featureId: 'adaptive_remedial_engine', action: 'enable' }),
    (err: unknown) => err instanceof FeatureLifecycleError && err.code === 'INVALID_TRANSITION' && err.httpStatus === 409
  );

  // 1. Install
  const installed = await service.transitionFeature(tenantAdmin, {
    applicationInstanceId: INST_A,
    featureId: 'adaptive_remedial_engine',
    action: 'install'
  });
  assert.equal(installed.lifecycleState, 'installed');
  assert.equal(installed.entitled, false);

  // Invalid settings rejected
  await assert.rejects(
    () => service.transitionFeature(tenantAdmin, {
      applicationInstanceId: INST_A,
      featureId: 'adaptive_remedial_engine',
      action: 'configure',
      settings: { masteryThresholdPercent: 150 }
    }),
    (err: unknown) => err instanceof FeatureLifecycleError && err.code === 'VALIDATION_ERROR' && err.httpStatus === 400
  );

  // 2. Configure
  const configured = await service.transitionFeature(tenantAdmin, {
    applicationInstanceId: INST_A,
    featureId: 'adaptive_remedial_engine',
    action: 'configure',
    settings: {
      masteryThresholdPercent: 75,
      maxAttemptsBeforeEscalation: 3,
      requireTeacherInterventionApproval: true,
      enableAiInterventionDrafts: true,
      reassessmentCooldownHours: 12,
      allowMasteryOverrideWithAudit: true
    }
  });
  assert.equal(configured.lifecycleState, 'configured');

  // Cannot enable before entitle
  await assert.rejects(
    () => service.transitionFeature(tenantAdmin, { applicationInstanceId: INST_A, featureId: 'adaptive_remedial_engine', action: 'enable' }),
    (err: unknown) => err instanceof FeatureLifecycleError && err.code === 'INVALID_TRANSITION'
  );

  // 3. Entitle -> 4. Enable -> 5. Degrade -> 6. Suspend -> 7. Enable -> 8. Disable -> 9. Deprovision (available + data retained)
  const entitled = await service.transitionFeature(tenantAdmin, {
    applicationInstanceId: INST_A,
    featureId: 'adaptive_remedial_engine',
    action: 'entitle'
  });
  assert.equal(entitled.lifecycleState, 'entitled');
  assert.equal(entitled.entitled, true);

  const enabled = await service.transitionFeature(tenantAdmin, {
    applicationInstanceId: INST_A,
    featureId: 'adaptive_remedial_engine',
    action: 'enable'
  });
  assert.ok(['enabled', 'operational', 'degraded'].includes(enabled.lifecycleState));
  assert.equal(enabled.enabled, true);

  const degraded = await service.transitionFeature(tenantAdmin, {
    applicationInstanceId: INST_A,
    featureId: 'adaptive_remedial_engine',
    action: 'mark_degraded',
    reason: 'AI drafting dependency offline'
  });
  assert.equal(degraded.lifecycleState, 'degraded');

  const suspended = await service.transitionFeature(tenantAdmin, {
    applicationInstanceId: INST_A,
    featureId: 'adaptive_remedial_engine',
    action: 'suspend',
    reason: 'Subscription hold'
  });
  assert.equal(suspended.lifecycleState, 'suspended');
  assert.equal(suspended.enabled, false);

  const reenabled = await service.transitionFeature(tenantAdmin, {
    applicationInstanceId: INST_A,
    featureId: 'adaptive_remedial_engine',
    action: 'enable'
  });
  assert.equal(reenabled.enabled, true);

  const disabled = await service.transitionFeature(tenantAdmin, {
    applicationInstanceId: INST_A,
    featureId: 'adaptive_remedial_engine',
    action: 'disable',
    reason: 'Manual turn off'
  });
  assert.equal(disabled.lifecycleState, 'disabled');

  const deprovisioned = await service.transitionFeature(tenantAdmin, {
    applicationInstanceId: INST_A,
    featureId: 'adaptive_remedial_engine',
    action: 'deprovision'
  });
  assert.equal(deprovisioned.lifecycleState, 'available');
  assert.equal(deprovisioned.retentionPolicyOnDisable, 'preserve_tenant_data_read_locked');

  const events = await service.listFeatureEvents(tenantAdmin, INST_A, 'adaptive_remedial_engine');
  assert.equal(events.length, 9);
});

test('readiness report honestly marks missing GEMINI_API_KEY / PSP credentials as degraded while keeping CBT operational', async () => {
  const { pool } = createMockReusableFeaturesPool();
  const baseEnv = { CONTROL_PLANE_SECRET: 'test-control-plane-signing-secret-32chars' } as NodeJS.ProcessEnv;

  const aiReport = await evaluateFeatureReadinessReport('ai_curriculum_advisor', { pool, env: baseEnv });
  assert.equal(aiReport.operationalState, 'degraded');
  assert.ok(aiReport.externalDependencies.some(d => d.status === 'unconfigured'));

  const bursaryReport = await evaluateFeatureReadinessReport('bursary_psp_multi_split', { pool, env: baseEnv });
  assert.equal(bursaryReport.operationalState, 'degraded');

  const cbtReport = await evaluateFeatureReadinessReport('secure_cbt_lockdown', { pool, env: baseEnv });
  assert.equal(cbtReport.operationalState, 'operational');
  assert.ok(cbtReport.honestLimitations.some(l => l.toLowerCase().includes('managed kiosk')));

  const cbtMissingSecret = await evaluateFeatureReadinessReport('secure_cbt_lockdown', { pool, env: {} as NodeJS.ProcessEnv });
  assert.equal(cbtMissingSecret.operationalState, 'degraded');
});
