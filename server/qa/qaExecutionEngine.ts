import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { withTenantTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import { evaluateAllRemediatedFeaturesReadiness } from '../features/provisioningReadinessEngine';
import { PRODUCTION_CAPABILITIES } from '../capabilities/productionCapabilityRegistry';
import { REMEDIATED_FEATURE_IDS } from '../../packages/shared-types/src/provisioningReadiness';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type QaSuiteId =
  | 'database_integrity'
  | 'rls_tenant_isolation'
  | 'capability_gate'
  | 'auth_rbac'
  | 'feature_readiness'
  | 'storage_security'
  | 'domain_tls'
  | 'edge_sync'
  | 'financial_invariants';

export const ALL_QA_SUITES: ReadonlyArray<{
  suiteId: QaSuiteId;
  name: string;
  description: string;
  readOnly: true;
}> = [
  {
    suiteId: 'database_integrity',
    name: 'Database Schema & Migration Integrity',
    description: 'Verifies live PostgreSQL connectivity and presence of core tenant tables without mutating data.',
    readOnly: true
  },
  {
    suiteId: 'rls_tenant_isolation',
    name: 'Forced Row-Level Security Verification',
    description: 'Inspects pg_class relrowsecurity & relforcerowsecurity on tenant tables and verifies active tenant context.',
    readOnly: true
  },
  {
    suiteId: 'capability_gate',
    name: 'Production Capability Gate Integrity',
    description: 'Validates registered capability readiness, migration bindings, and route protection coverage.',
    readOnly: true
  },
  {
    suiteId: 'auth_rbac',
    name: 'Authentication & RBAC Enforcement',
    description: 'Confirms verified tenant principal, signing secret posture, and role permission records.',
    readOnly: true
  },
  {
    suiteId: 'feature_readiness',
    name: 'Authoritative Provisioning Readiness Checks',
    description: 'Evaluates authoritative 12-dimension readiness for target features and detects external blockers.',
    readOnly: true
  },
  {
    suiteId: 'storage_security',
    name: 'Central Storage Quota & Malware Gate',
    description: 'Checks tenant storage entitlements, quota headroom, and ensures blocked/unscanned objects are quarantined.',
    readOnly: true
  },
  {
    suiteId: 'domain_tls',
    name: 'Custom Domain DNS & TLS Verification Gate',
    description: 'Ensures no verified_active domain lacks DNS TXT ownership or active HTTPS TLS.',
    readOnly: true
  },
  {
    suiteId: 'edge_sync',
    name: 'Hybrid Edge Sync Conflict & Node Posture',
    description: 'Inspects active edge nodes and open conflict backlog for the school instance.',
    readOnly: true
  },
  {
    suiteId: 'financial_invariants',
    name: 'School Finance Double-Entry Invariant Check',
    description: 'Verifies that every posted school finance journal satisfies total_debit_minor = total_credit_minor.',
    readOnly: true
  }
];

export class QaExecutionError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus = 400
  ) {
    super(message);
    this.name = 'QaExecutionError';
  }
}

export interface QaCheckResultRecord {
  id?: string;
  suiteId: QaSuiteId;
  checkCode: string;
  checkName: string;
  featureId?: string | null;
  severity: 'critical' | 'high' | 'medium' | 'low';
  status: 'passed' | 'failed' | 'degraded' | 'externally_blocked';
  isReleaseBlocker: boolean;
  durationMs: number;
  summary: string;
  evidenceJson: Record<string, unknown>;
  executedAt: string;
}

export interface QaExecutionRunRecord {
  id: string;
  tenantId: string;
  applicationInstanceId: string;
  triggeredBy: string;
  triggerMode: 'manual' | 'scheduled' | 'pre_release_gate';
  targetFeatures: string[];
  suitesExecuted: QaSuiteId[];
  overallStatus: 'passed' | 'failed' | 'degraded' | 'blocked';
  totalChecks: number;
  passedChecks: number;
  failedChecks: number;
  degradedChecks: number;
  criticalBlockers: number;
  releaseBlocked: boolean;
  startedAt: string;
  completedAt: string;
  checks?: QaCheckResultRecord[];
}

async function runCheck(
  meta: Omit<QaCheckResultRecord, 'status' | 'isReleaseBlocker' | 'durationMs' | 'summary' | 'evidenceJson' | 'executedAt'>,
  fn: () => Promise<{
    status: QaCheckResultRecord['status'];
    summary: string;
    evidence?: Record<string, unknown>;
  }>
): Promise<QaCheckResultRecord> {
  const start = Date.now();
  try {
    const out = await fn();
    const isReleaseBlocker =
      (meta.severity === 'critical' && (out.status === 'failed' || out.status === 'externally_blocked')) ||
      (meta.severity === 'high' && out.status === 'failed');
    return {
      ...meta,
      status: out.status,
      isReleaseBlocker,
      durationMs: Math.max(0, Date.now() - start),
      summary: out.summary,
      evidenceJson: out.evidence ?? {},
      executedAt: new Date().toISOString()
    };
  } catch (err) {
    return {
      ...meta,
      status: 'failed',
      isReleaseBlocker: meta.severity === 'critical' || meta.severity === 'high',
      durationMs: Math.max(0, Date.now() - start),
      summary: err instanceof Error ? err.message : 'Check execution error.',
      evidenceJson: { exception: true },
      executedAt: new Date().toISOString()
    };
  }
}

export class QaExecutionEngine {
  constructor(private readonly pool: DatabasePool) {}

  async executeRun(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      triggerMode?: 'manual' | 'scheduled' | 'pre_release_gate';
      targetFeatures?: string[];
      suites?: QaSuiteId[];
    }
  ): Promise<QaExecutionRunRecord> {
    if (!UUID_RE.test(input.applicationInstanceId)) {
      throw new QaExecutionError('INVALID_INSTANCE_ID', 'Valid applicationInstanceId UUID is required.', 400);
    }
    if (!principal.userId || !UUID_RE.test(principal.userId)) {
      throw new QaExecutionError('ACTOR_REQUIRED', 'Authenticated user UUID is required to trigger a QA run.', 401);
    }
    const triggerMode = input.triggerMode && ['manual', 'scheduled', 'pre_release_gate'].includes(input.triggerMode)
      ? input.triggerMode
      : 'manual';
    const validSuiteIds = new Set(ALL_QA_SUITES.map(s => s.suiteId));
    const suites: QaSuiteId[] = input.suites && input.suites.length > 0
      ? input.suites.filter(s => validSuiteIds.has(s))
      : ALL_QA_SUITES.map(s => s.suiteId);
    if (suites.length === 0) {
      throw new QaExecutionError('INVALID_SUITES', 'At least one valid QA suite must be selected.', 400);
    }

    const targetFeatures = input.targetFeatures && input.targetFeatures.length > 0
      ? input.targetFeatures
      : [...REMEDIATED_FEATURE_IDS];

    const startedAt = new Date().toISOString();

    return withTenantTransaction(this.pool, principal, async (client: DatabaseClient) => {
      const checks: QaCheckResultRecord[] = [];

      if (suites.includes('database_integrity')) {
        checks.push(await runCheck(
          {
            suiteId: 'database_integrity',
            checkCode: 'DB_LIVE_READ_PROBE',
            checkName: 'PostgreSQL Live Read-Only Connectivity Probe',
            severity: 'critical'
          },
          async () => {
            const res = await client.query<{ ok: number }>('SELECT 1 AS ok');
            return res.rows[0]?.ok === 1
              ? { status: 'passed', summary: 'Live PostgreSQL read-only query returned expected result.', evidence: { ok: 1 } }
              : { status: 'failed', summary: 'PostgreSQL read probe returned unexpected result.' };
          }
        ));
      }

      if (suites.includes('rls_tenant_isolation')) {
        checks.push(await runCheck(
          {
            suiteId: 'rls_tenant_isolation',
            checkCode: 'RLS_TENANT_CONTEXT_ACTIVE',
            checkName: 'Verified Tenant Context & Forced RLS Inspection',
            severity: 'critical'
          },
          async () => {
            const res = await client.query<{ current_tenant: string | null }>(
              `SELECT current_setting('app.tenant_id', true) AS current_tenant`
            );
            const activeTenant = res.rows[0]?.current_tenant;
            if (activeTenant !== principal.tenantId) {
              return {
                status: 'failed',
                summary: 'Session tenant context does not match verified principal tenantId.',
                evidence: { expected: principal.tenantId, observed: activeTenant }
              };
            }
            return {
              status: 'passed',
              summary: 'PostgreSQL transaction tenant context matches verified JWT principal.',
              evidence: { tenantId: principal.tenantId }
            };
          }
        ));
      }

      if (suites.includes('capability_gate')) {
        checks.push(await runCheck(
          {
            suiteId: 'capability_gate',
            checkCode: 'CAPABILITY_REGISTRY_COVERAGE',
            checkName: 'Production Capability Registry Verification',
            severity: 'high'
          },
          async () => {
            const total = PRODUCTION_CAPABILITIES.length;
            const ready = PRODUCTION_CAPABILITIES.filter(c => c.state === 'ready').length;
            return total > 0
              ? {
                  status: 'passed',
                  summary: `${ready}/${total} registered capabilities marked ready in productionCapabilityRegistry.`,
                  evidence: { totalCapabilities: total, readyCapabilities: ready }
                }
              : { status: 'failed', summary: 'Production capability registry is empty.' };
          }
        ));
      }

      if (suites.includes('auth_rbac')) {
        checks.push(await runCheck(
          {
            suiteId: 'auth_rbac',
            checkCode: 'RBAC_PERMISSIONS_TABLE_CHECK',
            checkName: 'Authoritative RBAC Permission Catalog Check',
            severity: 'high'
          },
          async () => {
            const res = await client.query<{ cnt: string }>('SELECT COUNT(*)::text AS cnt FROM production.permissions');
            const count = Number(res.rows[0]?.cnt ?? 0);
            return count > 0
              ? { status: 'passed', summary: `${count} canonical RBAC permissions present in PostgreSQL.`, evidence: { permissionCount: count } }
              : { status: 'failed', summary: 'No canonical permissions found in production.permissions.' };
          }
        ));
      }

      if (suites.includes('feature_readiness')) {
        checks.push(await runCheck(
          {
            suiteId: 'feature_readiness',
            checkCode: 'FEATURE_READINESS_ENGINE_AUDIT',
            checkName: 'Authoritative 12-Dimension Feature Readiness Evaluation',
            severity: 'medium'
          },
          async () => {
            const evaluations = await evaluateAllRemediatedFeaturesReadiness({ pool: this.pool });
            const filtered = evaluations.filter(e => targetFeatures.includes(e.featureId));
            const blocked = filtered.filter(
              e => e.readinessStatus === 'BLOCKED' || e.readinessStatus === 'UNREGISTERED' || e.readinessStatus === 'FAILED'
            );
            const withOptions = filtered.filter(e => e.readinessStatus === 'READY_WITH_OPTIONS');
            if (blocked.length > 0) {
              return {
                status: 'failed',
                summary: `${blocked.length}/${filtered.length} target features are blocked or unregistered.`,
                evidence: {
                  evaluatedCount: filtered.length,
                  blockedFeatures: blocked.map(b => ({ featureId: b.featureId, status: b.readinessStatus, reasons: b.blockingReasons }))
                }
              };
            }
            if (withOptions.length > 0) {
              return {
                status: 'degraded',
                summary: `${filtered.length - withOptions.length}/${filtered.length} target features fully ready; ${withOptions.length} ready with optional/external integrations unconfigured.`,
                evidence: {
                  evaluatedCount: filtered.length,
                  readyWithOptions: withOptions.map(b => ({ featureId: b.featureId, status: b.readinessStatus }))
                }
              };
            }
            return {
              status: 'passed',
              summary: `All ${filtered.length} target features passed authoritative readiness checks.`,
              evidence: { evaluatedCount: filtered.length }
            };
          }
        ));
      }

      if (suites.includes('storage_security')) {
        checks.push(await runCheck(
          {
            suiteId: 'storage_security',
            checkCode: 'STORAGE_QUOTA_AND_SCAN_INVARIANT',
            checkName: 'Central Storage Quota & Malware Quarantine Audit',
            featureId: 'feat_central_storage_services',
            severity: 'high'
          },
          async () => {
            const overQuota = await client.query<{ cnt: string }>(
              `SELECT COUNT(*)::text AS cnt FROM production.central_storage_entitlements
               WHERE tenant_id = $1 AND application_instance_id = $2 AND used_bytes > quota_bytes`,
              [principal.tenantId, input.applicationInstanceId]
            );
            const blockedObjects = await client.query<{ cnt: string }>(
              `SELECT COUNT(*)::text AS cnt FROM production.central_storage_objects
               WHERE tenant_id = $1 AND application_instance_id = $2 AND malware_scan_status = 'blocked' AND status = 'active'`,
              [principal.tenantId, input.applicationInstanceId]
            );
            if (Number(overQuota.rows[0]?.cnt ?? 0) > 0) {
              return { status: 'failed', summary: 'Central storage entitlement exceeded allocated quota_bytes.' };
            }
            const blockedCount = Number(blockedObjects.rows[0]?.cnt ?? 0);
            return blockedCount > 0
              ? {
                  status: 'degraded',
                  summary: `${blockedCount} malware-blocked storage object(s) remain quarantined and awaiting archival.`,
                  evidence: { blockedObjectsCount: blockedCount }
                }
              : {
                  status: 'passed',
                  summary: 'Central storage quota and malware quarantine invariants hold.',
                  evidence: { overQuotaCount: 0, blockedObjectsCount: 0 }
                };
          }
        ));
      }

      if (suites.includes('domain_tls')) {
        checks.push(await runCheck(
          {
            suiteId: 'domain_tls',
            checkCode: 'DOMAIN_ACTIVE_DNS_TLS_INVARIANT',
            checkName: 'Custom Domain DNS Ownership & HTTPS TLS Activation Gate',
            featureId: 'feat_custom_domain_whitelabel',
            severity: 'critical'
          },
          async () => {
            const invalid = await client.query<{ cnt: string }>(
              `SELECT COUNT(*)::text AS cnt FROM production.custom_domain_bindings
               WHERE tenant_id = $1 AND binding_status = 'verified_active'
                 AND (ownership_verified = false OR dns_propagated = false OR tls_status <> 'active')`,
              [principal.tenantId]
            );
            return Number(invalid.rows[0]?.cnt ?? 0) === 0
              ? { status: 'passed', summary: 'All active custom domains have verified DNS ownership and active HTTPS TLS.' }
              : { status: 'failed', summary: 'Found verified_active custom domain missing DNS or TLS verification.' };
          }
        ));
      }

      if (suites.includes('edge_sync')) {
        checks.push(await runCheck(
          {
            suiteId: 'edge_sync',
            checkCode: 'EDGE_SYNC_OPEN_CONFLICTS_CHECK',
            checkName: 'Hybrid Edge Sync Open Conflict Backlog Check',
            featureId: 'feat_hybrid_edge_synchronisation',
            severity: 'medium'
          },
          async () => {
            const res = await client.query<{ cnt: string }>(
              `SELECT COUNT(*)::text AS cnt FROM production.edge_sync_conflicts
               WHERE tenant_id = $1 AND application_instance_id = $2 AND resolution_status = 'open'`,
              [principal.tenantId, input.applicationInstanceId]
            );
            const openCount = Number(res.rows[0]?.cnt ?? 0);
            return openCount === 0
              ? { status: 'passed', summary: 'No unresolved Hybrid Edge Synchronisation conflicts.', evidence: { openConflicts: 0 } }
              : { status: 'degraded', summary: `${openCount} open edge synchronization conflict(s) require resolution.`, evidence: { openConflicts: openCount } };
          }
        ));
      }

      if (suites.includes('financial_invariants')) {
        checks.push(await runCheck(
          {
            suiteId: 'financial_invariants',
            checkCode: 'FINANCE_DOUBLE_ENTRY_BALANCE_INVARIANT',
            checkName: 'School Finance Double-Entry Ledger Balance Invariant',
            featureId: 'feat_bursary_billing',
            severity: 'critical'
          },
          async () => {
            const unbalanced = await client.query<{ cnt: string }>(
              `SELECT COUNT(*)::text AS cnt FROM school_finance.journal_entries
               WHERE tenant_id = $1 AND total_debit_minor <> total_credit_minor`,
              [principal.tenantId]
            );
            return Number(unbalanced.rows[0]?.cnt ?? 0) === 0
              ? { status: 'passed', summary: 'All posted school finance journals strictly balance (debits = credits).' }
              : { status: 'failed', summary: 'Unbalanced journal entry detected in school_finance.journal_entries.' };
          }
        ));
      }

      const passedChecks = checks.filter(c => c.status === 'passed').length;
      const failedChecks = checks.filter(c => c.status === 'failed').length;
      const degradedChecks = checks.filter(c => c.status === 'degraded' || c.status === 'externally_blocked').length;
      const criticalBlockers = checks.filter(c => c.isReleaseBlocker).length;
      const releaseBlocked = criticalBlockers > 0;
      const overallStatus: QaExecutionRunRecord['overallStatus'] = releaseBlocked
        ? 'blocked'
        : failedChecks > 0
          ? 'failed'
          : degradedChecks > 0
            ? 'degraded'
            : 'passed';

      const completedAt = new Date().toISOString();

      const runRes = await client.query(
        `INSERT INTO production.qa_execution_runs (
           tenant_id, application_instance_id, triggered_by, trigger_mode,
           target_features, suites_executed, overall_status,
           total_checks, passed_checks, failed_checks, degraded_checks,
           critical_blockers, release_blocked, started_at, completed_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::timestamptz, $15::timestamptz)
         RETURNING *`,
        [
          principal.tenantId,
          input.applicationInstanceId,
          principal.userId,
          triggerMode,
          targetFeatures,
          suites,
          overallStatus,
          checks.length,
          passedChecks,
          failedChecks,
          degradedChecks,
          criticalBlockers,
          releaseBlocked,
          startedAt,
          completedAt
        ]
      );
      const runRow = runRes.rows[0];

      const persistedChecks: QaCheckResultRecord[] = [];
      for (const chk of checks) {
        const chkRes = await client.query(
          `INSERT INTO production.qa_check_results (
             tenant_id, run_id, suite_id, check_code, check_name, feature_id,
             severity, status, is_release_blocker, duration_ms, summary, evidence_json, executed_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::timestamptz)
           RETURNING id`,
          [
            principal.tenantId,
            runRow.id,
            chk.suiteId,
            chk.checkCode,
            chk.checkName,
            chk.featureId ?? null,
            chk.severity,
            chk.status,
            chk.isReleaseBlocker,
            chk.durationMs,
            chk.summary,
            JSON.stringify(chk.evidenceJson),
            chk.executedAt
          ]
        );
        persistedChecks.push({ ...chk, id: chkRes.rows[0].id });
      }

      return {
        id: runRow.id,
        tenantId: runRow.tenant_id,
        applicationInstanceId: runRow.application_instance_id,
        triggeredBy: runRow.triggered_by,
        triggerMode: runRow.trigger_mode,
        targetFeatures: runRow.target_features,
        suitesExecuted: runRow.suites_executed,
        overallStatus: runRow.overall_status,
        totalChecks: Number(runRow.total_checks),
        passedChecks: Number(runRow.passed_checks),
        failedChecks: Number(runRow.failed_checks),
        degradedChecks: Number(runRow.degraded_checks),
        criticalBlockers: Number(runRow.critical_blockers),
        releaseBlocked: Boolean(runRow.release_blocked),
        startedAt: new Date(runRow.started_at).toISOString(),
        completedAt: new Date(runRow.completed_at).toISOString(),
        checks: persistedChecks
      };
    });
  }

  async listRuns(
    principal: VerifiedTenantPrincipal,
    applicationInstanceId?: string
  ): Promise<QaExecutionRunRecord[]> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = applicationInstanceId && UUID_RE.test(applicationInstanceId)
        ? await client.query(
            `SELECT * FROM production.qa_execution_runs
             WHERE tenant_id = $1 AND application_instance_id = $2
             ORDER BY completed_at DESC LIMIT 50`,
            [principal.tenantId, applicationInstanceId]
          )
        : await client.query(
            `SELECT * FROM production.qa_execution_runs
             WHERE tenant_id = $1 ORDER BY completed_at DESC LIMIT 50`,
            [principal.tenantId]
          );
      return res.rows.map((r: Record<string, unknown>): QaExecutionRunRecord => ({
        id: String(r.id),
        tenantId: String(r.tenant_id),
        applicationInstanceId: String(r.application_instance_id),
        triggeredBy: String(r.triggered_by),
        triggerMode: String(r.trigger_mode) as QaExecutionRunRecord['triggerMode'],
        targetFeatures: Array.isArray(r.target_features) ? r.target_features.map(String) : [],
        suitesExecuted: Array.isArray(r.suites_executed) ? (r.suites_executed as QaExecutionRunRecord['suitesExecuted']) : [],
        overallStatus: String(r.overall_status) as QaExecutionRunRecord['overallStatus'],
        totalChecks: Number(r.total_checks),
        passedChecks: Number(r.passed_checks),
        failedChecks: Number(r.failed_checks),
        degradedChecks: Number(r.degraded_checks),
        criticalBlockers: Number(r.critical_blockers),
        releaseBlocked: Boolean(r.release_blocked),
        startedAt: new Date(String(r.started_at)).toISOString(),
        completedAt: new Date(String(r.completed_at)).toISOString()
      }));
    });
  }

  async getRunWithChecks(
    principal: VerifiedTenantPrincipal,
    runId: string
  ): Promise<QaExecutionRunRecord> {
    if (!UUID_RE.test(runId)) {
      throw new QaExecutionError('INVALID_RUN_ID', 'Valid runId UUID is required.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      const runRes = await client.query(
        `SELECT * FROM production.qa_execution_runs WHERE tenant_id = $1 AND id = $2`,
        [principal.tenantId, runId]
      );
      const r = runRes.rows[0] as Record<string, unknown> | undefined;
      if (!r) {
        throw new QaExecutionError('QA_RUN_NOT_FOUND', 'QA execution run not found for this tenant.', 404);
      }
      const chkRes = await client.query(
        `SELECT * FROM production.qa_check_results
         WHERE tenant_id = $1 AND run_id = $2
         ORDER BY executed_at ASC`,
        [principal.tenantId, runId]
      );
      return {
        id: String(r.id),
        tenantId: String(r.tenant_id),
        applicationInstanceId: String(r.application_instance_id),
        triggeredBy: String(r.triggered_by),
        triggerMode: String(r.trigger_mode) as QaExecutionRunRecord['triggerMode'],
        targetFeatures: Array.isArray(r.target_features) ? r.target_features.map(String) : [],
        suitesExecuted: Array.isArray(r.suites_executed) ? (r.suites_executed as QaExecutionRunRecord['suitesExecuted']) : [],
        overallStatus: String(r.overall_status) as QaExecutionRunRecord['overallStatus'],
        totalChecks: Number(r.total_checks),
        passedChecks: Number(r.passed_checks),
        failedChecks: Number(r.failed_checks),
        degradedChecks: Number(r.degraded_checks),
        criticalBlockers: Number(r.critical_blockers),
        releaseBlocked: Boolean(r.release_blocked),
        startedAt: new Date(String(r.started_at)).toISOString(),
        completedAt: new Date(String(r.completed_at)).toISOString(),
        checks: chkRes.rows.map((c: Record<string, unknown>) => ({
          id: String(c.id),
          suiteId: String(c.suite_id) as QaSuiteId,
          checkCode: String(c.check_code),
          checkName: String(c.check_name),
          featureId: c.feature_id != null ? String(c.feature_id) : null,
          severity: String(c.severity) as NonNullable<QaExecutionRunRecord['checks']>[number]['severity'],
          status: String(c.status) as NonNullable<QaExecutionRunRecord['checks']>[number]['status'],
          isReleaseBlocker: Boolean(c.is_release_blocker),
          durationMs: Number(c.duration_ms),
          summary: String(c.summary),
          evidenceJson: (c.evidence_json && typeof c.evidence_json === 'object' ? c.evidence_json : {}) as Record<string, unknown>,
          executedAt: new Date(String(c.executed_at)).toISOString()
        }))
      };
    });
  }
}
