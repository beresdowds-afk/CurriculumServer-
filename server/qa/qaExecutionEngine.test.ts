import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ALL_QA_SUITES, QaExecutionEngine } from './qaExecutionEngine';
import { createVerifiedTenantPrincipal } from '../db/tenantContext';
import type { DatabasePool } from '../db/postgres';

process.env.CONTROL_PLANE_SECRET = 'test_control_plane_secret_qa_execution_engine_32bytes!';

function makePrincipal(tenantId = randomUUID(), userId = randomUUID()) {
  const now = Math.floor(Date.now() / 1000);
  return createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId,
      appId: 'app_curriculum_flow',
      schoolName: 'QA Test School',
      subscriptionTier: 'enterprise',
      status: 'ACTIVE',
      databaseName: 'db',
      storageNamespace: `tenants/${tenantId}`,
      issuer: 'CurriculumServer-ControlPlane',
      audience: tenantId,
      role: 'tenant_admin',
      userId,
      email: 'qa@school.edu.ng',
      issuedAt: now,
      expiresAt: now + 300,
      tokenSignature: 'sig',
      permissions: ['qa.runs.read', 'qa.runs.execute']
    }
  });
}

function createMockQaPool(tenantId: string, options?: { simulateUnbalancedLedger?: boolean }): DatabasePool {
  const runs = new Map<string, Record<string, unknown>>();
  const checkRows: Record<string, unknown>[] = [];

  const client = {
    async query(sql: string, params: unknown[] = []) {
      const s = sql.trim();
      if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK' || s.startsWith('SELECT set_config')) {
        return { rows: [], rowCount: 0 };
      }
      if (s === 'SELECT 1 AS ok') return { rows: [{ ok: 1 }], rowCount: 1 };
      if (s.includes('to_regclass(tbl)')) {
        const tables = Array.isArray(params[0]) ? params[0] : [];
        return { rows: tables.map(tbl => ({ regclass: String(tbl) })), rowCount: tables.length };
      }
      if (s.includes("current_setting('app.tenant_id'")) return { rows: [{ current_tenant: tenantId }], rowCount: 1 };
      if (s.includes('FROM production.permissions')) return { rows: [{ cnt: '95' }], rowCount: 1 };
      if (s.includes('FROM production.central_storage_entitlements')) return { rows: [{ cnt: '0' }], rowCount: 1 };
      if (s.includes('FROM production.central_storage_objects')) return { rows: [{ cnt: '0' }], rowCount: 1 };
      if (s.includes('FROM production.custom_domain_bindings')) return { rows: [{ cnt: '0' }], rowCount: 1 };
      if (s.includes('FROM production.edge_sync_conflicts')) return { rows: [{ cnt: '0' }], rowCount: 1 };
      if (s.includes('FROM school_finance.journal_entries')) {
        return { rows: [{ cnt: options?.simulateUnbalancedLedger ? '1' : '0' }], rowCount: 1 };
      }
      if (s.startsWith('INSERT INTO production.qa_execution_runs')) {
        const row = {
          tenant_id: params[0],
          id: randomUUID(),
          application_instance_id: params[1],
          triggered_by: params[2],
          trigger_mode: params[3],
          target_features: params[4],
          suites_executed: params[5],
          overall_status: params[6],
          total_checks: params[7],
          passed_checks: params[8],
          failed_checks: params[9],
          degraded_checks: params[10],
          critical_blockers: params[11],
          release_blocked: params[12],
          started_at: params[13],
          completed_at: params[14]
        };
        runs.set(`${row.tenant_id}:${row.id}`, row);
        return { rows: [row], rowCount: 1 };
      }
      if (s.startsWith('INSERT INTO production.qa_check_results')) {
        const row = {
          tenant_id: params[0],
          id: randomUUID(),
          run_id: params[1],
          suite_id: params[2],
          check_code: params[3],
          check_name: params[4],
          feature_id: params[5],
          severity: params[6],
          status: params[7],
          is_release_blocker: params[8],
          duration_ms: params[9],
          summary: params[10],
          evidence_json: JSON.parse(String(params[11])),
          executed_at: params[12]
        };
        checkRows.push(row);
        return { rows: [row], rowCount: 1 };
      }
      if (s.includes('FROM production.qa_execution_runs WHERE tenant_id = $1 AND id = $2')) {
        const row = runs.get(`${params[0]}:${params[1]}`);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (s.includes('FROM production.qa_check_results')) {
        const matching = checkRows.filter(c => c.tenant_id === params[0] && c.run_id === params[1]);
        return { rows: matching, rowCount: matching.length };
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

test('QaExecutionEngine runs real read-only suites, persists immutable runs, and flags critical release blockers on invariant failures', async () => {
  const tenantId = randomUUID();
  const principal = makePrincipal(tenantId);
  const instanceId = randomUUID();

  // Healthy invariants
  const healthyPool = createMockQaPool(tenantId, { simulateUnbalancedLedger: false });
  const engine = new QaExecutionEngine(healthyPool);
  const run = await engine.executeRun(principal, {
    applicationInstanceId: instanceId,
    triggerMode: 'pre_release_gate',
    suites: ALL_QA_SUITES.map(s => s.suiteId)
  });

  assert.equal(run.totalChecks, ALL_QA_SUITES.length);
  assert.equal(run.failedChecks, 0);
  assert.equal(run.releaseBlocked, false);
  assert.ok(run.checks && run.checks.length === ALL_QA_SUITES.length);

  // Retrieve persisted run
  const fetched = await engine.getRunWithChecks(principal, run.id);
  assert.equal(fetched.id, run.id);
  assert.equal(fetched.checks?.length, ALL_QA_SUITES.length);

  // Critical invariant failure triggers releaseBlocked = true
  const brokenPool = createMockQaPool(tenantId, { simulateUnbalancedLedger: true });
  const brokenEngine = new QaExecutionEngine(brokenPool);
  const blockedRun = await brokenEngine.executeRun(principal, {
    applicationInstanceId: instanceId,
    suites: ['financial_invariants']
  });
  assert.equal(blockedRun.overallStatus, 'blocked');
  assert.equal(blockedRun.releaseBlocked, true);
  assert.equal(blockedRun.criticalBlockers, 1);
});

test('QualityAssuranceTab UI contains zero setTimeout fabricated pass simulations', () => {
  const uiSource = readFileSync('src/components/QualityAssuranceTab.tsx', 'utf8');
  assert.ok(!uiSource.includes('setTimeout'), 'QualityAssuranceTab must not fabricate pass results with setTimeout');
  assert.ok(uiSource.includes('/api/v1/qa/runs'), 'QualityAssuranceTab must invoke real /api/v1/qa/runs endpoints');
});
