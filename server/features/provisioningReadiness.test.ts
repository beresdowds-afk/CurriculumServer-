import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  REMEDIATED_FEATURE_IDS,
  READINESS_DIMENSIONS
} from '../../packages/shared-types/src/provisioningReadiness';
import {
  REMEDIATED_FEATURE_TEMPLATE_REGISTRY,
  validateRemediatedFeatureConfiguration
} from '../../src/data/remediatedFeatureTemplates';
import {
  evaluateAllRemediatedFeaturesReadiness,
  evaluateAuthoritativeFeatureReadiness,
  resolveFeatureDependencyGraph
} from './provisioningReadinessEngine';
import {
  FeatureProvisioningOrchestrator,
  ProvisioningOrchestrationError
} from './provisioningOrchestrator';
import { createVerifiedTenantPrincipal } from '../db/tenantContext';
import type { DatabasePool } from '../db/postgres';

process.env.CONTROL_PLANE_SECRET = 'test_control_plane_secret_provisioning_readiness_32bytes_min!';

function makePrincipal(tenantId = randomUUID(), userId = randomUUID()) {
  const now = Math.floor(Date.now() / 1000);
  return createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId,
      appId: 'app_curriculum_flow',
      schoolName: 'Test School',
      subscriptionTier: 'enterprise',
      status: 'ACTIVE',
      databaseName: 'test_db',
      storageNamespace: `tenants/${tenantId}`,
      issuer: 'CurriculumServer-ControlPlane',
      audience: tenantId,
      role: 'tenant_admin',
      userId,
      email: 'admin@school.edu.ng',
      issuedAt: now,
      expiresAt: now + 300,
      tokenSignature: 'sig',
      permissions: ['features.lifecycle.read', 'features.lifecycle.manage']
    }
  });
}

function createMockOrchestratorPool(): DatabasePool {
  const runs = new Map<string, Record<string, unknown>>();
  const client = {
    async query(sql: string, params: unknown[] = []) {
      const s = sql.trim();
      if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK' || s.startsWith('SELECT set_config')) {
        return { rows: [], rowCount: 0 };
      }
      if (s.includes('FROM production.feature_provisioning_runs') && s.includes('idempotency_key = $2')) {
        const match = [...runs.values()].find(r => r.tenant_id === params[0] && r.idempotency_key === params[1]);
        return { rows: match ? [match] : [], rowCount: match ? 1 : 0 };
      }
      if (s.startsWith('INSERT INTO production.feature_provisioning_runs')) {
        const now = new Date().toISOString();
        const row = {
          tenant_id: params[0],
          id: params[1],
          application_instance_id: params[2],
          school_id: params[3],
          idempotency_key: params[4],
          requested_features: params[5],
          resolved_install_order: params[6],
          lifecycle_state: params[7],
          requires_human_approval: params[8],
          approval_status: params[9],
          approved_by: null,
          approved_at: null,
          failure_reason: params[10],
          retry_count: 0,
          steps_json: JSON.parse(String(params[11])),
          created_by: params[12],
          created_at: now,
          updated_at: now
        };
        runs.set(`${row.tenant_id}:${row.id}`, row);
        return { rows: [row], rowCount: 1 };
      }
      if (s.includes('FROM production.feature_provisioning_runs') && s.includes('WHERE tenant_id = $1 AND id = $2')) {
        const row = runs.get(`${params[0]}:${params[1]}`);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (s.startsWith('UPDATE production.feature_provisioning_runs') && s.includes('approval_status = $3')) {
        const row = runs.get(`${params[0]}:${params[1]}`);
        if (!row) return { rows: [], rowCount: 0 };
        row.approval_status = params[2];
        row.approved_by = params[3];
        row.approved_at = new Date().toISOString();
        row.lifecycle_state = params[4];
        row.failure_reason = params[2] === 'rejected' ? 'Rejected by human approver' : null;
        row.updated_at = new Date().toISOString();
        return { rows: [row], rowCount: 1 };
      }
      if (s.startsWith('UPDATE production.feature_provisioning_runs') && s.includes("lifecycle_state = 'ROLLBACK_PENDING'")) {
        const row = runs.get(`${params[0]}:${params[1]}`);
        if (!row) return { rows: [], rowCount: 0 };
        row.lifecycle_state = 'ROLLBACK_PENDING';
        row.steps_json = JSON.parse(String(params[2]));
        row.failure_reason = params[3];
        row.updated_at = new Date().toISOString();
        return { rows: [row], rowCount: 1 };
      }
      if (s.startsWith('UPDATE production.feature_provisioning_runs') && s.includes('lifecycle_state = $3')) {
        const row = runs.get(`${params[0]}:${params[1]}`);
        if (!row) return { rows: [], rowCount: 0 };
        row.lifecycle_state = params[2];
        row.steps_json = JSON.parse(String(params[3]));
        row.failure_reason = params[4];
        row.retry_count = params[5];
        row.updated_at = new Date().toISOString();
        return { rows: [row], rowCount: 1 };
      }
      if (s.includes('FROM production.feature_provisioning_runs') && s.includes('ORDER BY created_at DESC')) {
        const rows = [...runs.values()].filter(r => r.tenant_id === params[0]);
        return { rows, rowCount: rows.length };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {}
  };
  return {
    connect: async () => client,
    query: client.query,
    end: async () => {}
  } as unknown as DatabasePool;
}

test('all 12 remediated features have independent, versioned templates with strict validation rejecting embedded secrets', () => {
  assert.equal(REMEDIATED_FEATURE_IDS.length, 12);
  for (const id of REMEDIATED_FEATURE_IDS) {
    const tpl = REMEDIATED_FEATURE_TEMPLATE_REGISTRY[id];
    assert.ok(tpl, `Missing template for ${id}`);
    assert.equal(tpl.featureId, id);
    assert.match(tpl.templateVersion, /^\d+\.\d+\.\d+$/);
    assert.ok(tpl.requiredMigrations.length > 0);
    assert.ok(tpl.requiredPermissions.length > 0);

    const defaultCheck = validateRemediatedFeatureConfiguration(id, tpl.defaultSettings);
    assert.equal(defaultCheck.valid, true, `Default settings failed for ${id}: ${defaultCheck.errors.join(', ')}`);

    const secretCheck = validateRemediatedFeatureConfiguration(id, {
      ...(tpl.defaultSettings as Record<string, unknown>),
      leakedKey: 'sk_live_never_embed_secrets_in_template_config'
    });
    assert.equal(secretCheck.valid, false, `Template validator for ${id} must reject embedded secrets`);
  }
});

test('dependency graph resolver produces deterministic topological order and allows independent subset provisioning (School A without transport)', () => {
  // School A provisions ONLY Gate Security + Digital Library + QA (no transport, no GPS, no boarding)
  const schoolAPlan = resolveFeatureDependencyGraph([
    'feat_logistics_gate_security',
    'feat_logistics_elibrary',
    'feat_quality_assurance'
  ]);
  assert.equal(schoolAPlan.valid, true);
  assert.ok(schoolAPlan.resolvedInstallOrder.includes('feat_central_storage_services'), 'Digital Library pulls in Central Storage dependency');
  assert.ok(!schoolAPlan.resolvedInstallOrder.includes('feat_logistics_transportation'), 'School A must NOT be forced to provision School Transport');
  assert.ok(!schoolAPlan.resolvedInstallOrder.includes('feat_logistics_boarding_house'), 'School A must NOT be forced to provision Boarding House');

  const storageIdx = schoolAPlan.resolvedInstallOrder.indexOf('feat_central_storage_services');
  const libraryIdx = schoolAPlan.resolvedInstallOrder.indexOf('feat_logistics_elibrary');
  assert.ok(storageIdx < libraryIdx, 'Central Storage must be installed before Digital Library');
});

test('dependency graph resolver detects missing features and blocks invalid selections', () => {
  const plan = resolveFeatureDependencyGraph(['feat_nonexistent_module']);
  assert.equal(plan.valid, false);
  assert.ok(plan.errors.some(e => e.includes('feat_nonexistent_module')));
});

test('authoritative readiness engine evaluates all 12 dimensions for all 12 features and never fabricates live external readiness', async () => {
  const cleanEnv: NodeJS.ProcessEnv = { NODE_ENV: 'test' };
  const evaluations = await evaluateAllRemediatedFeaturesReadiness({ pool: undefined, env: cleanEnv });
  assert.equal(evaluations.length, 12);

  for (const ev of evaluations) {
    assert.equal(ev.dimensions.length, READINESS_DIMENSIONS.length);
    assert.ok(ev.dimensions.every(d => d.evidence.length > 0));
    assert.equal(ev.productionInfraConfigured, false, `${ev.featureId} must NOT claim productionInfraConfigured without live DATABASE_URL`);
  }

  // Features requiring live external credentials must honestly report READY_WITH_OPTIONS and liveExternalIntegrationVerified=false
  for (const extFeatureId of ['feat_custom_domain_whitelabel', 'feat_payment_provider_connectivity', 'feat_central_storage_services', 'school_finance', 'feat_logistics_elibrary']) {
    const extEval = evaluations.find(e => e.featureId === extFeatureId)!;
    assert.equal(extEval.liveExternalIntegrationVerified, false, `${extFeatureId} must report unverified live external integration`);
    assert.equal(extEval.readinessStatus, 'READY_WITH_OPTIONS', `${extFeatureId} must NOT claim full READY without external credentials`);
  }

  // Retired legacy F11 identifier must fail closed as BLOCKED and non-provisionable
  const retiredF11Eval = await evaluateAuthoritativeFeatureReadiness('feat_bursary_billing', { pool: undefined, env: cleanEnv });
  assert.equal(retiredF11Eval.readinessStatus, 'BLOCKED');
  assert.equal(retiredF11Eval.independentlyProvisionable, false);

  // School Transport works without GPS (optional external integration), so it reports READY_WITH_OPTIONS with central_traccar_gps unavailable
  const transportEval = evaluations.find(e => e.featureId === 'feat_logistics_transportation')!;
  assert.equal(transportEval.readinessStatus, 'READY_WITH_OPTIONS');
  assert.equal(
    transportEval.optionalCapabilitiesStatus.some(c => c.capability === 'central_traccar_gps' && c.available === false),
    true
  );

  // Verify parent bundle does not grant automatic readiness to an unknown child
  const unknownEval = await evaluateAuthoritativeFeatureReadiness('feat_unknown_child', { pool: undefined, env: cleanEnv });
  assert.equal(unknownEval.readinessStatus, 'UNREGISTERED');
  assert.equal(unknownEval.independentlyProvisionable, false);
});

test('17-state orchestrator automates standard features without human approval and enforces approval ONLY for GCP project / billing / payment connectivity', async () => {
  const pool = createMockOrchestratorPool();
  const orchestrator = new FeatureProvisioningOrchestrator(pool, { NODE_ENV: 'test' });
  const principal = makePrincipal();
  const instanceId = randomUUID();

  // 1. Standard non-privileged feature subset (Gate Security + QA) runs end-to-end without human approval gate
  const standardRun = await orchestrator.createProvisioningRun(principal, {
    applicationInstanceId: instanceId,
    requestedFeatures: ['feat_logistics_gate_security', 'feat_quality_assurance'],
    idempotencyKey: 'idem-standard-subset-001'
  });
  assert.equal(standardRun.requiresHumanApproval, false);
  assert.equal(standardRun.approvalStatus, 'not_required');
  assert.equal(standardRun.lifecycleState, 'PLAN');

  // Idempotency replay returns exact same run
  const replayRun = await orchestrator.createProvisioningRun(principal, {
    applicationInstanceId: instanceId,
    requestedFeatures: ['feat_logistics_gate_security', 'feat_quality_assurance'],
    idempotencyKey: 'idem-standard-subset-001'
  });
  assert.equal(replayRun.runId, standardRun.runId);

  const executed = await orchestrator.executeRun(principal, standardRun.runId);
  assert.equal(executed.lifecycleState, 'ACTIVATE');

  // Rollback supported cleanly
  const rolledBack = await orchestrator.rollbackRun(principal, standardRun.runId, 'Smoke test rollback');
  assert.equal(rolledBack.lifecycleState, 'ROLLBACK_PENDING');

  // 2. Payment Provider Connectivity triggers narrow human-approval gate
  const paymentRun = await orchestrator.createProvisioningRun(principal, {
    applicationInstanceId: instanceId,
    requestedFeatures: ['feat_payment_provider_connectivity'],
    idempotencyKey: 'idem-payment-connectivity-002'
  });
  assert.equal(paymentRun.requiresHumanApproval, true);
  assert.equal(paymentRun.lifecycleState, 'APPROVAL');
  assert.equal(paymentRun.approvalStatus, 'pending');

  // Executing before approval fails closed
  await assert.rejects(
    () => orchestrator.executeRun(principal, paymentRun.runId),
    (err: unknown) => err instanceof ProvisioningOrchestrationError && err.code === 'APPROVAL_REQUIRED'
  );

  // Approving transitions to PLAN and allows execution
  const approved = await orchestrator.approveRun(principal, paymentRun.runId, 'approved', 'proprietor@school.edu.ng');
  assert.equal(approved.approvalStatus, 'approved');
  assert.equal(approved.lifecycleState, 'PLAN');

  // 3. Cross-tenant isolation: Tenant B cannot inspect or execute Tenant A's run
  const tenantBPrincipal = makePrincipal();
  await assert.rejects(
    () => orchestrator.executeRun(tenantBPrincipal, approved.runId),
    (err: unknown) => err instanceof ProvisioningOrchestrationError && err.code === 'NOT_FOUND'
  );
});
