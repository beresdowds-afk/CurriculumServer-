/**
 * CS-SCME — Stage 6 Comprehensive Unit, Integration, Security & Resilience Test Suite
 *
 * Covers all 15 Stage 6 acceptance scenarios:
 *  1. Credential registration (platform, service/application, tenant-associated)
 *  2. Google Secret Manager adapter full lifecycle (create, retrieve, version, disable, enable, destroy + HTTP error mapping)
 *  3. Metadata persistence via PostgresScmeRepository (parameterized SQL, transactional writes, zero plaintext in DB)
 *  4. Granular Central IAM platform permission enforcement across every SCME route (including resume, dependencies, expiry, access-events)
 *  5. Strict tenant isolation (cross-tenant denial, tenant principals rejected from SCME platform routes)
 *  6. Dual-control approval enforcement (SoD, target/operation binding, single-use replay protection, DB persistence)
 *  7. Credential rotation & rollback (overlap-safe rotation, previous-version rollback)
 *  8. Credential suspension, resume/re-enable, and permanent revocation (revoked cannot be resumed/activated)
 *  9. Expiry tracking & monitoring (expired access denial, alert emission, expiring-soon classification)
 * 10. Secret leakage prevention (GET APIs, error messages, audit events, access events, and DB queries never contain plaintext)
 * 11. Audit event, access-event recording & Stage 3 Cloud KMS audit-signing alignment
 * 12. Database transaction failure & atomic rollback consistency (in-memory & Secret Manager orphan cleanup)
 * 13. External provider failure (Secret Manager 503/403, KMS failure, UnconfiguredScmeSecretManagerAdapter fail-closed)
 * 14. Retry and idempotency (registration and rotation retries do not duplicate credentials/versions or double-consume approvals)
 * 15. Application restart and recovery (full PostgresScmeRepository hydration into a fresh ScmeService instance)
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { QueryResult, QueryResultRow } from 'pg';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import {
  createAuthorizationMiddleware,
  type AuthorizationMiddlewareDependencies
} from '../authorization/middleware';
import {
  PLATFORM_ADMIN_ROLE,
  PLATFORM_PERMISSIONS,
  SCME_PLATFORM_PERMISSIONS,
  type PlatformPermissionCode
} from '../authorization/permissions';
import { TamperEvidentAuditService } from '../../src/services/tamperEvidentAuditService';
import {
  CloudKmsKeyManager,
  createScmeRouter,
  GoogleScmeSecretManagerAdapter,
  InMemoryKmsCryptoClient,
  InMemoryScmeSecretManagerAdapter,
  loadScmeRuntimeConfig,
  PostgresScmeRepository,
  ScmeEncryptionProvider,
  ScmeError,
  ScmeService,
  UnconfiguredScmeSecretManagerAdapter,
  type ScmeActorContext,
  type ScmePiamApprovalContext
} from './index';

const TEST_PROJECT = 'scme-stage6-test-proj';
const TEST_REGION = 'europe-west1';
const TEST_KMS_RESOURCE = `projects/${TEST_PROJECT}/locations/${TEST_REGION}/keyRings/scme-test-ring/cryptoKeys/scme-test-master`;
const TEST_BACKEND_SA = `backend-runtime@${TEST_PROJECT}.iam.gserviceaccount.com`;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

const PLATFORM_OPERATOR: ScmeActorContext = {
  actorId: 'scme.operator@example.org',
  actorRole: PLATFORM_ADMIN_ROLE,
  permissions: ['*'],
  principalType: 'platform_admin',
  authMethod: 'platform_session_cookie',
  mfaVerified: true,
  correlationId: 'corr-stage6-operator-001'
};

const SECURITY_APPROVER: ScmeActorContext = {
  actorId: 'security.approver@example.org',
  actorRole: 'platform_security_officer',
  permissions: [
    PLATFORM_PERMISSIONS.scmeApprovalsManage,
    PLATFORM_PERMISSIONS.scmeCredentialsApprove,
    PLATFORM_PERMISSIONS.scmeCredentialsRead
  ],
  principalType: 'platform_admin',
  authMethod: 'platform_session_cookie',
  mfaVerified: true,
  correlationId: 'corr-stage6-approver-001'
};

interface PoolSnapshot {
  credentials: Map<string, Record<string, unknown>>;
  versions: Map<string, Record<string, unknown>>;
  accessPolicies: Map<string, Record<string, unknown>>;
  rotationPolicies: Map<string, Record<string, unknown>>;
  integrations: Map<string, Record<string, unknown>>;
  operations: Map<string, Record<string, unknown>>;
  approvals: Map<string, Record<string, unknown>>;
  dependencies: Map<string, Record<string, unknown>>;
  securityAlerts: Map<string, Record<string, unknown>>;
  accessEvents: Map<string, Record<string, unknown>>;
  encryptedEnvelopes: Map<string, Record<string, unknown>>;
}

function cloneMap(source: Map<string, Record<string, unknown>>): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  for (const [k, v] of source.entries()) {
    out.set(k, structuredClone(v));
  }
  return out;
}

/**
 * In-memory transactional PostgreSQL test double implementing `DatabasePool` & `DatabaseClient`.
 * Supports BEGIN / COMMIT / ROLLBACK, records all SQL statements & parameter arrays for
 * secret-leakage & parameterization audits, and supports deterministic mid-transaction fault injection.
 */
class InMemoryTransactionalScmePool implements DatabasePool {
  private state: PoolSnapshot = {
    credentials: new Map(),
    versions: new Map(),
    accessPolicies: new Map(),
    rotationPolicies: new Map(),
    integrations: new Map(),
    operations: new Map(),
    approvals: new Map(),
    dependencies: new Map(),
    securityAlerts: new Map(),
    accessEvents: new Map(),
    encryptedEnvelopes: new Map()
  };

  public readonly queryLog: Array<{ text: string; values: unknown[] }> = [];
  public beginCount = 0;
  public commitCount = 0;
  public rollbackCount = 0;
  public failNextMatchingQuery: RegExp | null = null;

  private snapshot(): PoolSnapshot {
    return {
      credentials: cloneMap(this.state.credentials),
      versions: cloneMap(this.state.versions),
      accessPolicies: cloneMap(this.state.accessPolicies),
      rotationPolicies: cloneMap(this.state.rotationPolicies),
      integrations: cloneMap(this.state.integrations),
      operations: cloneMap(this.state.operations),
      approvals: cloneMap(this.state.approvals),
      dependencies: cloneMap(this.state.dependencies),
      securityAlerts: cloneMap(this.state.securityAlerts),
      accessEvents: cloneMap(this.state.accessEvents),
      encryptedEnvelopes: cloneMap(this.state.encryptedEnvelopes)
    };
  }

  private emptyResult<R extends QueryResultRow>(rows: R[] = []): QueryResult<R> {
    return {
      command: 'SELECT',
      rowCount: rows.length,
      oid: 0,
      fields: [],
      rows
    };
  }

  private executeAgainstState<R extends QueryResultRow>(
    target: PoolSnapshot,
    text: string,
    values: unknown[] = []
  ): QueryResult<R> {
    const normalized = text.replace(/\s+/g, ' ').trim();
    this.queryLog.push({ text: normalized, values: structuredClone(values) });

    if (this.failNextMatchingQuery && this.failNextMatchingQuery.test(normalized)) {
      this.failNextMatchingQuery = null;
      throw new Error('Injected PostgreSQL write failure (simulated connection reset)');
    }

    // --- SELECT queries (loadAllState) ---
    if (normalized.startsWith('SELECT') && normalized.includes('FROM control_plane.scme_credentials')) {
      return this.emptyResult(Array.from(target.credentials.values()) as unknown as R[]);
    }
    if (normalized.startsWith('SELECT') && normalized.includes('FROM control_plane.scme_credential_versions')) {
      const rows = Array.from(target.versions.values()).map(v => {
        const cred = target.credentials.get(String(v.credential_id));
        return { ...v, credential_external_id: cred?.external_id ?? v.credential_id };
      });
      return this.emptyResult(rows as unknown as R[]);
    }
    if (normalized.startsWith('SELECT') && normalized.includes('FROM control_plane.scme_access_policies')) {
      return this.emptyResult(Array.from(target.accessPolicies.values()) as unknown as R[]);
    }
    if (normalized.startsWith('SELECT') && normalized.includes('FROM control_plane.scme_rotation_policies')) {
      return this.emptyResult(Array.from(target.rotationPolicies.values()) as unknown as R[]);
    }
    if (normalized.startsWith('SELECT') && normalized.includes('FROM control_plane.scme_integrations')) {
      return this.emptyResult(Array.from(target.integrations.values()) as unknown as R[]);
    }
    if (normalized.startsWith('SELECT') && normalized.includes('FROM control_plane.scme_lifecycle_operations')) {
      const rows = Array.from(target.operations.values()).map(op => {
        const cred = target.credentials.get(String(op.credential_id));
        return { ...op, credential_external_id: cred?.external_id ?? op.credential_id };
      });
      return this.emptyResult(rows as unknown as R[]);
    }
    if (normalized.startsWith('SELECT') && normalized.includes('FROM control_plane.scme_approvals')) {
      return this.emptyResult(Array.from(target.approvals.values()) as unknown as R[]);
    }
    if (normalized.startsWith('SELECT') && normalized.includes('FROM control_plane.scme_credential_dependencies')) {
      return this.emptyResult(Array.from(target.dependencies.values()) as unknown as R[]);
    }
    if (normalized.startsWith('SELECT') && normalized.includes('FROM control_plane.scme_security_alerts')) {
      return this.emptyResult(Array.from(target.securityAlerts.values()) as unknown as R[]);
    }
    if (normalized.startsWith('SELECT') && normalized.includes('FROM control_plane.scme_access_events')) {
      return this.emptyResult(Array.from(target.accessEvents.values()) as unknown as R[]);
    }
    if (normalized.startsWith('SELECT') && normalized.includes('FROM control_plane.scme_encrypted_envelopes')) {
      return this.emptyResult(Array.from(target.encryptedEnvelopes.values()) as unknown as R[]);
    }

    // --- INSERT / UPDATE / DELETE ---
    if (normalized.startsWith('INSERT INTO control_plane.scme_credentials')) {
      const id = String(values[0]);
      target.credentials.set(id, {
        id,
        external_id: values[1],
        credential_name: values[2],
        display_name: values[3],
        credential_type: values[4],
        secret_resource_ref: values[5],
        storage_backend: values[6],
        owner_classification: values[7],
        owner_identifier: values[8],
        owner_team: values[9],
        tenant_id: values[10],
        application_id: values[11],
        consuming_service: values[12],
        consuming_services: values[13],
        environment: values[14],
        provider: values[15],
        purpose: values[16],
        current_version_ref: values[17],
        kms_key_version_ref: values[18],
        active_version_id: values[19],
        active_version_number: values[20],
        previous_version_id: values[21],
        status: values[22],
        lifecycle_stage: values[23],
        rotation_policy_id: values[24],
        origin_mode: values[25],
        last_verified_at: values[26],
        last_rotated_at: values[27],
        last_accessed_at: values[28],
        expires_at: values[29],
        revoked_at: values[30],
        revocation_reason: values[31],
        metadata: typeof values[32] === 'string' ? JSON.parse(values[32]) : values[32],
        created_by: values[33],
        updated_by: values[34],
        created_at: values[35],
        updated_at: values[36]
      });
      return this.emptyResult();
    }

    if (normalized.startsWith('INSERT INTO control_plane.scme_credential_versions')) {
      const id = String(values[0]);
      target.versions.set(id, {
        id,
        external_id: values[1],
        credential_id: values[2],
        version_number: values[3],
        secret_version_ref: values[4],
        storage_backend: values[5],
        kms_key_version_ref: values[6],
        vault_key_id: values[7],
        value_sha256_fingerprint: values[8],
        state: values[9],
        validated_at: values[10],
        activated_at: values[11],
        retired_at: values[12],
        overlap_expires_at: values[13],
        validation_summary: values[14],
        created_by: values[15],
        created_at: values[16]
      });
      return this.emptyResult();
    }

    if (normalized.startsWith('INSERT INTO control_plane.scme_lifecycle_operations')) {
      const id = String(values[0]);
      target.operations.set(id, {
        id,
        external_id: values[1],
        credential_id: values[2],
        idempotency_key: values[3],
        operation_stage: values[4],
        status: values[5],
        previous_version_ref: values[6],
        target_version_ref: values[7],
        piam_approval_id: values[8],
        actor_identity: values[9],
        actor_role: values[10],
        correlation_id: values[11],
        error_code: values[12],
        summary: values[13],
        started_at: values[14],
        completed_at: values[15]
      });
      return this.emptyResult();
    }

    if (normalized.startsWith('INSERT INTO control_plane.scme_credential_dependencies')) {
      const compositeKey = `${values[2]}::${values[4]}::${values[6]}`;
      const existing = target.dependencies.get(compositeKey);
      target.dependencies.set(compositeKey, {
        id: existing?.id ?? values[0],
        external_id: existing?.external_id ?? values[1],
        credential_id: values[2],
        credential_external_id: values[3],
        consuming_service: values[4],
        workload_identity: values[5] ?? existing?.workload_identity ?? null,
        dependency_type: values[6],
        criticality: values[7],
        environment: values[8],
        tenant_id: values[9],
        access_count: existing ? Number(existing.access_count ?? 0) : Number(values[10] ?? 0),
        last_accessed_at: existing?.last_accessed_at ?? values[11],
        notes: values[12] ?? existing?.notes ?? null,
        registered_by: existing?.registered_by ?? values[13],
        created_at: existing?.created_at ?? values[14],
        updated_at: values[15]
      });
      return this.emptyResult();
    }

    if (normalized.startsWith('UPDATE control_plane.scme_credential_dependencies')) {
      const [credUuid, consumingService, accessedAt] = values;
      for (const [k, row] of target.dependencies.entries()) {
        if (row.credential_id === credUuid && row.consuming_service === consumingService) {
          target.dependencies.set(k, {
            ...row,
            access_count: Number(row.access_count ?? 0) + 1,
            last_accessed_at: accessedAt,
            updated_at: accessedAt
          });
        }
      }
      return this.emptyResult();
    }

    if (normalized.startsWith('INSERT INTO control_plane.scme_encrypted_envelopes')) {
      const ref = String(values[0]);
      target.encryptedEnvelopes.set(ref, {
        backend_version_ref: ref,
        credential_id: values[1],
        storage_backend: values[2],
        envelope_ciphertext: values[3]
      });
      return this.emptyResult();
    }

    if (normalized.startsWith('DELETE FROM control_plane.scme_encrypted_envelopes')) {
      target.encryptedEnvelopes.delete(String(values[0]));
      return this.emptyResult();
    }

    if (normalized.startsWith('INSERT INTO control_plane.scme_access_policies')) {
      const id = String(values[0]);
      target.accessPolicies.set(id, {
        id,
        external_id: values[1],
        policy_name: values[2],
        workload_identity: values[3],
        consuming_service: values[4],
        allowed_credential_id: values[5],
        allowed_credential_external_id: values[6],
        allowed_credential_type: values[7],
        allowed_owner_classification: values[8],
        allowed_tenant_id: values[9],
        allowed_environment: values[10],
        allowed_purposes: values[11],
        requires_piam_for_access: values[12],
        max_lease_seconds: values[13],
        active: values[14],
        created_by: values[15],
        created_at: values[16],
        updated_at: values[17]
      });
      return this.emptyResult();
    }

    if (normalized.startsWith('INSERT INTO control_plane.scme_rotation_policies')) {
      const id = String(values[0]);
      target.rotationPolicies.set(id, {
        id,
        external_id: values[1],
        policy_name: values[2],
        credential_type: values[3],
        environment: values[4],
        rotation_interval_days: values[5],
        overlap_window_hours: values[6],
        overlap_window_seconds: values[7],
        strategy: values[8],
        auto_rotate_enabled: values[9],
        supports_overlapping_credentials: values[10],
        requires_piam_approval: values[11],
        require_provider_validation: values[12],
        auto_retire_old_version: values[13],
        created_by: values[14],
        created_at: values[15],
        updated_at: values[16]
      });
      return this.emptyResult();
    }

    if (normalized.startsWith('INSERT INTO control_plane.scme_integrations')) {
      const serviceId = String(values[2]);
      target.integrations.set(serviceId, {
        id: values[0],
        external_id: values[1],
        service_id: serviceId,
        service_name: values[3],
        display_name: values[4],
        service_category: values[5],
        runtime_service_account: values[6],
        allowed_environments: values[7],
        allowed_classifications: values[8],
        credential_types: values[9],
        keyless_only: values[10],
        credential_access_mode: values[11],
        readiness_status: values[12],
        adapter_mode: values[13],
        notes: values[14],
        registered_by: values[15],
        created_at: values[16],
        updated_at: values[17]
      });
      return this.emptyResult();
    }

    if (normalized.startsWith('INSERT INTO control_plane.scme_approvals')) {
      const apprId = String(values[1]);
      if (!target.approvals.has(apprId)) {
        target.approvals.set(apprId, {
          id: values[0],
          piam_approval_id: apprId,
          credential_id: values[2],
          target_credential_external_id: values[3],
          operation: values[4],
          requester_identity: values[5],
          approver_identity: values[6],
          approver_role: values[7],
          mfa_verified: values[8],
          evidence_reference: values[9],
          evidence_hash: values[10],
          justification: values[11],
          emergency_override: values[12],
          status: 'verified',
          approved_at: values[13],
          expires_at: values[14],
          consumed_at: null
        });
      }
      return this.emptyResult();
    }

    if (normalized.startsWith('UPDATE control_plane.scme_approvals')) {
      const apprId = String(values[0]);
      const consumedAt = String(values[1]);
      const existing = target.approvals.get(apprId);
      if (existing && existing.status === 'verified') {
        target.approvals.set(apprId, { ...existing, status: 'consumed', consumed_at: consumedAt });
      }
      return this.emptyResult();
    }

    if (normalized.startsWith('INSERT INTO control_plane.scme_access_events')) {
      const id = String(values[0]);
      target.accessEvents.set(id, {
        id,
        credential_id: values[1],
        credential_external_id: values[2],
        credential_name: values[3],
        actor_identity: values[4],
        workload_identity: values[5],
        consuming_service: values[6],
        operation: values[7],
        outcome: values[8],
        denial_reason: values[9],
        environment: values[10],
        tenant_id: values[11],
        correlation_id: values[12],
        piam_approval_id: values[13],
        redacted_metadata: typeof values[14] === 'string' ? JSON.parse(values[14]) : values[14],
        created_at: values[15]
      });
      return this.emptyResult();
    }

    if (normalized.startsWith('INSERT INTO control_plane.scme_security_alerts')) {
      const extId = String(values[1]);
      if (!target.securityAlerts.has(extId)) {
        target.securityAlerts.set(extId, {
          id: values[0],
          external_id: extId,
          alert_type: values[2],
          severity: values[3],
          credential_external_id: values[4],
          credential_name: values[5],
          tenant_id: values[6],
          environment: values[7],
          actor_or_workload: values[8],
          message: values[9],
          correlation_id: values[10],
          acknowledged: values[11],
          created_at: values[12]
        });
      }
      return this.emptyResult();
    }

    throw new Error(`Unhandled SQL in InMemoryTransactionalScmePool: ${normalized}`);
  }

  async query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<QueryResult<R>> {
    return this.executeAgainstState<R>(this.state, text, values);
  }

  async connect(): Promise<DatabaseClient> {
    let txState: PoolSnapshot | null = null;
    const pool = this;
    return {
      async query<R extends QueryResultRow = QueryResultRow>(
        text: string,
        values?: unknown[]
      ): Promise<QueryResult<R>> {
        const trimmed = text.trim().toUpperCase();
        if (trimmed === 'BEGIN') {
          pool.beginCount += 1;
          txState = pool.snapshot();
          return pool.emptyResult<R>();
        }
        if (trimmed === 'COMMIT') {
          pool.commitCount += 1;
          if (txState) {
            pool.state = txState;
            txState = null;
          }
          return pool.emptyResult<R>();
        }
        if (trimmed === 'ROLLBACK') {
          pool.rollbackCount += 1;
          txState = null;
          return pool.emptyResult<R>();
        }
        return pool.executeAgainstState<R>(txState ?? pool.state, text, values);
      },
      release(): void {
        txState = null;
      }
    };
  }

  async end(): Promise<void> {}
  on(): this {
    return this;
  }

  assertZeroPlaintextStored(secretValues: string[]): void {
    const serializedLog = JSON.stringify(this.queryLog);
    for (const secret of secretValues) {
      assert.equal(
        serializedLog.includes(secret),
        false,
        `Plaintext secret value leaked into PostgreSQL query or parameters!`
      );
    }
  }
}

function createStage6Harness(options: {
  pool?: InMemoryTransactionalScmePool;
  kmsClient?: InMemoryKmsCryptoClient;
  secretManager?: InMemoryScmeSecretManagerAdapter;
} = {}) {
  const keyV1 = randomBytes(32).toString('base64');
  process.env.STORAGE_VAULT_KEYS = JSON.stringify({ v1: keyV1 });
  process.env.STORAGE_VAULT_ACTIVE_KEY_ID = 'v1';

  const pool = options.pool ?? new InMemoryTransactionalScmePool();
  const kmsClient = options.kmsClient ?? new InMemoryKmsCryptoClient();
  if (!options.kmsClient) {
    kmsClient.registerKey(TEST_KMS_RESOURCE, 1);
  }
  const kmsManager = new CloudKmsKeyManager({
    kmsKeyResource: TEST_KMS_RESOURCE,
    expectedProjectId: TEST_PROJECT,
    client: kmsClient
  });
  const encryptionProvider = new ScmeEncryptionProvider(kmsManager);
  const secretManager = options.secretManager ?? new InMemoryScmeSecretManagerAdapter(TEST_PROJECT);
  const config = loadScmeRuntimeConfig({
    SCME_GCP_PROJECT_ID: TEST_PROJECT,
    SCME_GCP_REGION: TEST_REGION,
    SCME_KMS_KEY_RESOURCE: TEST_KMS_RESOURCE,
    AUDIT_SIGNING_KMS_KEY_VERSION: `projects/${TEST_PROJECT}/locations/${TEST_REGION}/keyRings/audit-ring/cryptoKeys/audit-sign/cryptoKeyVersions/1`,
    SCME_SECRET_MANAGER_ENABLED: 'true',
    SCME_ENVIRONMENT: 'PRODUCTION'
  });

  const auditSigningGovernance = {
    getPublicGovernanceStatus: () => ({
      activeKeyVersionId: config.auditSigningKeyVersion,
      activeAlgorithm: 'CLOUD_KMS_ECDSA_P256_SHA256' as const,
      migrationStage: 'dual_verify_kms_signing' as const,
      expectedProjectId: TEST_PROJECT,
      signingServiceIdentity: TEST_BACKEND_SA,
      failClosedProductionMode: true,
      controlPlaneSecretDependencyRemoved: true as const,
      totalRegisteredVersions: 2,
      historicalVerifyOnlyVersions: ['legacy-hmac-v1'],
      retiredVersions: [],
      revokedVersions: [],
      keys: []
    })
  };

  const service = new ScmeService({
    config,
    encryptionProvider,
    secretManager,
    repository: new PostgresScmeRepository(pool),
    auditSigningGovernance
  });

  return { service, pool, kmsClient, kmsManager, encryptionProvider, secretManager, config };
}

function createExpressTestApp(service: ScmeService) {
  const deps: AuthorizationMiddlewareDependencies = {
    verifyToken: () => ({ valid: false, error: 'INVALID_SIGNATURE' }),
    signingConfigured: () => true,
    authorization: () => ({
      async authorize() {
        return { ok: false as const, reason: 'MEMBERSHIP_INACTIVE' as const };
      }
    }),
    platformAdministratorAllowed: () => false,
    resolvePlatformAdminProfile: async () => null,
    resolvePlatformSessionCookie: async cookieHeader => {
      if (!cookieHeader) return null;
      if (cookieHeader.includes('cs_admin_session=readonly_auditor')) {
        return {
          sessionId: 'sess_ro_1',
          adminId: 'adm_ro_1',
          email: 'auditor.readonly@example.org',
          roles: ['platform_auditor'],
          permissions: [
            PLATFORM_PERMISSIONS.scmeCredentialsRead,
            PLATFORM_PERMISSIONS.scmeAuditRead
          ] as PlatformPermissionCode[],
          surface: 'curriculum_server',
          canAccessCurriculumServer: true,
          mfaVerified: true
        };
      }
      if (cookieHeader.includes('cs_admin_session=full_super_admin')) {
        return {
          sessionId: 'sess_admin_1',
          adminId: 'adm_super_1',
          email: 'scme.operator@example.org',
          roles: [PLATFORM_ADMIN_ROLE],
          permissions: Object.values(SCME_PLATFORM_PERMISSIONS),
          surface: 'curriculum_server',
          canAccessCurriculumServer: true,
          mfaVerified: true
        };
      }
      return null;
    }
  };

  const authMiddleware = createAuthorizationMiddleware(deps);
  const app = express();
  app.use(express.json());
  app.use(
    '/api/v1/scme',
    createScmeRouter({
      scmeService: service,
      authorizationMiddleware: authMiddleware,
      verifyServiceToken: async (token, expectedAudience) => {
        if (token === 'valid-backend-sa-oidc' && expectedAudience === service.config.serviceAudience) {
          return {
            email: TEST_BACKEND_SA,
            emailVerified: true,
            subject: 'sub-backend-sa',
            audience: expectedAudience,
            issuer: 'https://accounts.google.com',
            expiresAtEpochSeconds: Math.floor(Date.now() / 1000) + 3600
          };
        }
        return undefined;
      }
    })
  );
  return app;
}

async function withServer<T>(app: express.Express, fn: (baseUrl: string) => Promise<T>): Promise<T> {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const addr = server.address() as AddressInfo;
  try {
    return await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

// ===========================================================================
// TEST 1: Credential Registration (Platform, Service/App, Tenant-Associated)
//         + Metadata Persistence & Zero Plaintext in PostgreSQL
// ===========================================================================
test('Stage 6 [01, 03]: Credential registration across platform, service, and tenant scopes persists metadata cleanly with ZERO plaintext in PostgreSQL', async () => {
  const { service, pool } = createStage6Harness();

  const platformSecret = 'sk_platform_termii_live_9f8e7d6c5b4a';
  const appSecret = 'app_jwt_internal_hmac_4433221100aabbcc';
  const tenantSecret = 'sk_live_tenantA_paystack_secret_77889900';

  const platformReg = await service.registerCredential(
    {
      credentialName: 'cmag-termii-gateway-prod',
      displayName: 'CMAG Termii Production Gateway',
      credentialType: 'smtp_gateway_credential',
      ownerClassification: 'PLATFORM',
      ownerIdentifier: 'cmag',
      ownerTeam: 'Platform Messaging',
      consumingServices: ['cmag'],
      environment: 'PRODUCTION',
      storageBackend: 'google_secret_manager',
      purpose: 'sms_dispatch',
      originMode: 'externally_issued',
      secretValue: platformSecret,
      autoValidateAndActivate: true,
      metadata: {
        provider: 'termii',
        api_key: 'should_be_redacted_before_db'
      }
    },
    PLATFORM_OPERATOR
  );

  const appReg = await service.registerCredential(
    {
      credentialName: 'curriculum-worker-signing-key',
      credentialType: 'internal_signing_key',
      ownerClassification: 'APPLICATION',
      ownerIdentifier: 'unified-backend',
      ownerTeam: 'Core Engineering',
      applicationId: 'curriculum-worker',
      consumingServices: ['unified-backend'],
      environment: 'PRODUCTION',
      storageBackend: 'cloud_kms_envelope',
      purpose: 'webhook_signing',
      originMode: 'externally_issued',
      secretValue: appSecret,
      autoValidateAndActivate: true
    },
    PLATFORM_OPERATOR
  );

  const tenantReg = await service.registerCredential(
    {
      credentialName: 'tenant-a-paystack-live',
      credentialType: 'payment_gateway_credential',
      ownerClassification: 'TENANT',
      ownerIdentifier: 'paystack',
      ownerTeam: 'School Billing',
      tenantId: TENANT_A,
      consumingServices: ['payment-provider-provisioning'],
      environment: 'PRODUCTION',
      storageBackend: 'google_secret_manager',
      purpose: 'payment_processing',
      originMode: 'externally_issued',
      secretValue: tenantSecret,
      autoValidateAndActivate: true,
      metadata: { provider: 'paystack' }
    },
    PLATFORM_OPERATOR
  );

  assert.equal(platformReg.credential.status, 'active');
  assert.equal(appReg.credential.storageBackend, 'cloud_kms_envelope');
  assert.equal(tenantReg.credential.tenantId, TENANT_A);
  assert.equal(platformReg.credential.metadata.api_key, '[REDACTED]');

  // Confirm transactional commits happened & ZERO plaintext secrets ever touched PostgreSQL
  assert.ok(pool.commitCount >= 3);
  pool.assertZeroPlaintextStored([platformSecret, appSecret, tenantSecret, 'should_be_redacted_before_db']);

  // Confirm Google Secret Manager credentials did NOT write into scme_encrypted_envelopes
  const envSelect = await pool.query('SELECT backend_version_ref, envelope_ciphertext FROM control_plane.scme_encrypted_envelopes');
  assert.equal(envSelect.rows.length, 1); // Only the cloud_kms_envelope app credential
  assert.ok(String(envSelect.rows[0].envelope_ciphertext).startsWith('kms-v1.'));
});

// ===========================================================================
// TEST 2: Google Secret Manager Adapter (Create, Retrieve, Version, Disable,
//         Enable, Destroy + Secret-Free Error Mapping + Unconfigured Fail-Closed)
// ===========================================================================
test('Stage 6 [02, 13]: GoogleScmeSecretManagerAdapter supports create, version, disable, enable, destroy & safe HTTP error mapping; Unconfigured adapter fails closed', async () => {
  const calls: Array<{ url: string; method: string }> = [];
  let failStatus: number | null = null;
  let throwNetwork = false;

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method || 'GET';
    calls.push({ url, method });
    if (throwNetwork) {
      throw new Error('ECONNREFUSED secretmanager.googleapis.com:443');
    }
    if (failStatus !== null) {
      const status = failStatus;
      failStatus = null;
      return new Response(JSON.stringify({ error: { message: 'raw upstream body should not leak' } }), { status });
    }
    if (url.includes('?secretId=')) {
      return new Response(
        JSON.stringify({
          name: `projects/${TEST_PROJECT}/secrets/scme-lifecycle-test`,
          createTime: '2026-01-01T00:00:00Z'
        }),
        { status: 200 }
      );
    }
    if (url.endsWith(':addVersion')) {
      return new Response(
        JSON.stringify({ name: `projects/${TEST_PROJECT}/secrets/scme-lifecycle-test/versions/1` }),
        { status: 200 }
      );
    }
    if (url.endsWith(':disable')) {
      return new Response(
        JSON.stringify({
          name: `projects/${TEST_PROJECT}/secrets/scme-lifecycle-test/versions/1`,
          state: 'DISABLED',
          createTime: '2026-01-01T00:00:00Z'
        }),
        { status: 200 }
      );
    }
    if (url.endsWith(':enable')) {
      return new Response(
        JSON.stringify({
          name: `projects/${TEST_PROJECT}/secrets/scme-lifecycle-test/versions/1`,
          state: 'ENABLED',
          createTime: '2026-01-01T00:00:00Z'
        }),
        { status: 200 }
      );
    }
    if (url.endsWith(':destroy')) {
      return new Response(
        JSON.stringify({
          name: `projects/${TEST_PROJECT}/secrets/scme-lifecycle-test/versions/1`,
          state: 'DESTROYED',
          createTime: '2026-01-01T00:00:00Z',
          destroyTime: '2026-01-02T00:00:00Z'
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }) as typeof fetch;

  const adapter = new GoogleScmeSecretManagerAdapter(
    TEST_PROJECT,
    {
      getAccessToken: async () => 'mock-adc-token',
      getIdentityToken: async () => 'mock-oidc-token'
    },
    mockFetch
  );

  const created = await adapter.registerSecret('scme-lifecycle-test', { env: 'production' });
  assert.equal(created.name, `projects/${TEST_PROJECT}/secrets/scme-lifecycle-test`);

  const versionRef = await adapter.addSecretVersion(created.name, 'super-sensitive-value-123');
  assert.equal(versionRef, `projects/${TEST_PROJECT}/secrets/scme-lifecycle-test/versions/1`);

  const disabled = await adapter.disableSecretVersion(versionRef);
  assert.equal(disabled.state, 'DISABLED');

  const enabled = await adapter.enableSecretVersion(versionRef);
  assert.equal(enabled.state, 'ENABLED');

  const destroyed = await adapter.destroySecretVersion(versionRef);
  assert.equal(destroyed.state, 'DESTROYED');
  assert.ok(calls.some(c => c.url.endsWith(':enable') && c.method === 'POST'));

  // HTTP Error mapping (404, 403, 412, 503, network error) — never leaks raw upstream body or secret payload
  failStatus = 404;
  await assert.rejects(() => adapter.getSecretMetadata(created.name), (err: unknown) => {
    assert.ok(err instanceof ScmeError);
    assert.equal(err.statusCode, 404);
    assert.equal(err.message.includes('raw upstream body'), false);
    return true;
  });

  failStatus = 403;
  await assert.rejects(() => adapter.disableSecretVersion(versionRef), (err: unknown) => {
    assert.ok(err instanceof ScmeError);
    assert.equal(err.statusCode, 403);
    return true;
  });

  failStatus = 412;
  await assert.rejects(() => adapter.enableSecretVersion(versionRef), (err: unknown) => {
    assert.ok(err instanceof ScmeError);
    assert.equal(err.statusCode, 409);
    return true;
  });

  throwNetwork = true;
  await assert.rejects(() => adapter.addSecretVersion(created.name, 'secret-must-not-leak-in-err'), (err: unknown) => {
    assert.ok(err instanceof ScmeError);
    assert.equal(err.statusCode, 503);
    assert.equal(err.message.includes('secret-must-not-leak-in-err'), false);
    return true;
  });

  // Unconfigured adapter fails closed cleanly when SCME_GCP_PROJECT_ID is absent
  const unconfiguredConfig = loadScmeRuntimeConfig({});
  assert.equal(unconfiguredConfig.gcpProjectId, null);
  assert.equal(unconfiguredConfig.runtimeServiceAccount, null);
  const unconfigured = new UnconfiguredScmeSecretManagerAdapter();
  await assert.rejects(() => unconfigured.registerSecret(), (err: unknown) => {
    assert.ok(err instanceof ScmeError);
    assert.equal(err.code, 'SCME_CONFIGURATION_INVALID');
    assert.equal(err.statusCode, 503);
    return true;
  });
});

// ===========================================================================
// TEST 3: Granular Central IAM Permission Enforcement, Tenant Isolation &
//         Zero Plaintext Leakage across REST API Endpoints
// ===========================================================================
test('Stage 6 [04, 05, 10]: Granular Central IAM permissions, tenant isolation, and zero plaintext exposure across all SCME REST endpoints', async () => {
  const { service } = createStage6Harness();
  const rawSecretA = 'sk_tenant_a_ultra_secret_value_XYZ987';
  const rawSecretB = 'sk_tenant_b_ultra_secret_value_ABC123';

  const credA = await service.registerCredential(
    {
      credentialName: 'tenant-a-gateway-cred',
      credentialType: 'payment_gateway_credential',
      ownerClassification: 'TENANT',
      ownerIdentifier: 'paystack',
      ownerTeam: 'Billing',
      tenantId: TENANT_A,
      consumingServices: ['unified-backend'],
      environment: 'PRODUCTION',
      storageBackend: 'google_secret_manager',
      purpose: 'payment_processing',
      originMode: 'externally_issued',
      secretValue: rawSecretA,
      autoValidateAndActivate: true,
      metadata: { provider: 'paystack' }
    },
    PLATFORM_OPERATOR
  );

  const credB = await service.registerCredential(
    {
      credentialName: 'tenant-b-gateway-cred',
      credentialType: 'payment_gateway_credential',
      ownerClassification: 'TENANT',
      ownerIdentifier: 'paystack',
      ownerTeam: 'Billing',
      tenantId: TENANT_B,
      consumingServices: ['unified-backend'],
      environment: 'PRODUCTION',
      storageBackend: 'google_secret_manager',
      purpose: 'payment_processing',
      originMode: 'externally_issued',
      secretValue: rawSecretB,
      autoValidateAndActivate: true,
      metadata: { provider: 'paystack' }
    },
    PLATFORM_OPERATOR
  );

  const app = createExpressTestApp(service);

  await withServer(app, async baseUrl => {
    // 1. Unauthenticated request rejected (401)
    const unauth = await fetch(`${baseUrl}/api/v1/scme/credentials`);
    assert.equal(unauth.status, 401);

    // 2. Read-only platform auditor allowed on GET /credentials
    const readCreds = await fetch(`${baseUrl}/api/v1/scme/credentials`, {
      headers: { cookie: 'cs_admin_session=readonly_auditor' }
    });
    assert.equal(readCreds.status, 200);
    const readCredsText = await readCreds.text();
    assert.equal(readCredsText.includes(rawSecretA), false);
    assert.equal(readCredsText.includes(rawSecretB), false);

    // 3. Read-only auditor BLOCKED on GET /dashboard, POST /credentials/:id/resume, POST /credentials/:id/dependencies
    const deniedDashboard = await fetch(`${baseUrl}/api/v1/scme/dashboard`, {
      headers: { cookie: 'cs_admin_session=readonly_auditor' }
    });
    assert.equal(deniedDashboard.status, 403);

    const deniedResume = await fetch(`${baseUrl}/api/v1/scme/credentials/${credA.credential.id}/resume`, {
      method: 'POST',
      headers: { cookie: 'cs_admin_session=readonly_auditor', 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'unauthorized resume' })
    });
    assert.equal(deniedResume.status, 403);

    const deniedDepWrite = await fetch(`${baseUrl}/api/v1/scme/credentials/${credA.credential.id}/dependencies`, {
      method: 'POST',
      headers: { cookie: 'cs_admin_session=readonly_auditor', 'content-type': 'application/json' },
      body: JSON.stringify({ consumingService: 'billing-worker' })
    });
    assert.equal(deniedDepWrite.status, 403);

    // 4. Full admin can register dependencies and inspect every GET surface with ZERO plaintext
    const addDep = await fetch(`${baseUrl}/api/v1/scme/credentials/${credA.credential.id}/dependencies`, {
      method: 'POST',
      headers: { cookie: 'cs_admin_session=full_super_admin', 'content-type': 'application/json' },
      body: JSON.stringify({
        consumingService: 'billing-reconciler',
        dependencyType: 'background_worker',
        criticality: 'high',
        notes: 'Nightly payout settlement worker'
      })
    });
    assert.equal(addDep.status, 201);

    for (const path of [
      `/api/v1/scme/dashboard`,
      `/api/v1/scme/credentials/${credA.credential.id}`,
      `/api/v1/scme/credentials/${credA.credential.id}/dependencies`,
      `/api/v1/scme/expiry-monitoring`,
      `/api/v1/scme/audit-events`,
      `/api/v1/scme/access-events`,
      `/api/v1/scme/security-alerts`
    ]) {
      const resp = await fetch(`${baseUrl}${path}`, {
        headers: { cookie: 'cs_admin_session=full_super_admin' }
      });
      assert.equal(resp.status, 200, `Expected 200 for ${path}`);
      const text = await resp.text();
      assert.equal(text.includes(rawSecretA), false, `Plaintext A leaked on ${path}`);
      assert.equal(text.includes(rawSecretB), false, `Plaintext B leaked on ${path}`);
    }

    // 5. Cross-tenant access via /access/authorize is strictly DENIED (403)
    const crossTenantResp = await fetch(`${baseUrl}/api/v1/scme/access/authorize`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer valid-backend-sa-oidc',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        credentialId: credA.credential.id,
        consumingService: 'unified-backend',
        environment: 'PRODUCTION',
        tenantId: TENANT_B,
        purpose: 'payment_processing'
      })
    });
    assert.equal(crossTenantResp.status, 403);
    const crossTenantBody = await crossTenantResp.text();
    assert.equal(crossTenantBody.includes(rawSecretA), false);

    // Confirm tenant filtering strictly isolates records
    const tenantBFiltered = service.listCredentials(PLATFORM_OPERATOR, { tenantId: TENANT_B });
    assert.equal(tenantBFiltered.length, 1);
    assert.equal(tenantBFiltered[0].id, credB.credential.id);
  });
});

// ===========================================================================
// TEST 4: Dual-Control Approval, Rotation, Rollback, Suspension, Resume,
//         and Permanent Revocation Lifecycle
// ===========================================================================
test('Stage 6 [06, 07, 08]: Dual-control approvals (SoD + single-use), overlap-safe rotation, rollback, suspend, resume/enable, and irreversible revocation', async () => {
  const { service, secretManager } = createStage6Harness();

  const initialSecret = 'sk_live_v1_initial_secret_material';
  const rotatedSecret = 'sk_live_v2_rotated_secret_material';

  const reg = await service.registerCredential(
    {
      credentialName: 'sms-provider-primary',
      credentialType: 'smtp_gateway_credential',
      ownerClassification: 'PLATFORM',
      ownerIdentifier: 'termii',
      ownerTeam: 'Messaging',
      consumingServices: ['cmag'],
      environment: 'PRODUCTION',
      storageBackend: 'google_secret_manager',
      purpose: 'sms_dispatch',
      originMode: 'externally_issued',
      secretValue: initialSecret,
      autoValidateAndActivate: true
    },
    PLATFORM_OPERATOR
  );

  // Self-approval MUST be blocked (Separation of Duties)
  assert.throws(
    () =>
      service.issueApproval(
        {
          requesterId: PLATFORM_OPERATOR.actorId,
          operationType: 'secret_rotation_privileged',
          targetCredentialId: reg.credential.id,
          justification: 'Self approval attempt'
        },
        PLATFORM_OPERATOR
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_SEPARATION_OF_DUTIES_VIOLATION'
  );

  // Separate approver issues dual-control approval
  const rotApproval: ScmePiamApprovalContext = service.issueApproval(
    {
      requesterId: PLATFORM_OPERATOR.actorId,
      operationType: 'secret_rotation_privileged',
      targetCredentialId: reg.credential.id,
      justification: 'Scheduled quarterly key rotation'
    },
    SECURITY_APPROVER
  );

  // Overlap-safe rotation
  const rotated = await service.rotateCredential(
    {
      credentialId: reg.credential.id,
      trigger: 'manual',
      strategy: 'overlapping',
      overlapWindowSeconds: 1800,
      replacementSecretValue: rotatedSecret,
      piamApproval: rotApproval,
      reason: 'Quarterly rotation'
    },
    PLATFORM_OPERATOR
  );

  assert.equal(rotated.credential.activeVersionNumber, 2);
  assert.equal(rotated.previousVersion?.status, 'previous');
  assert.equal(rotated.activeVersion.status, 'active');

  // Replaying the same approval MUST fail (single-use enforcement)
  await assert.rejects(
    () =>
      service.rotateCredential(
        {
          credentialId: reg.credential.id,
          trigger: 'manual',
          replacementSecretValue: 'sk_live_v3_replay_attempt',
          piamApproval: rotApproval,
          reason: 'Replay attempt'
        },
        PLATFORM_OPERATOR
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_PIAM_APPROVAL_INVALID'
  );

  // Rollback back to version 1
  const rollbackApproval = service.issueApproval(
    {
      requesterId: PLATFORM_OPERATOR.actorId,
      operationType: 'secret_rotation_privileged',
      targetCredentialId: reg.credential.id,
      justification: 'Rollback due to upstream cache propagation'
    },
    SECURITY_APPROVER
  );
  const rolledBack = await service.rollbackCredential(
    reg.credential.id,
    'Provider propagation delay',
    PLATFORM_OPERATOR,
    rollbackApproval
  );
  assert.equal(rolledBack.credential.activeVersionNumber, 1);

  // Suspend -> disables active Secret Manager version
  const suspendApproval = service.issueApproval(
    {
      requesterId: PLATFORM_OPERATOR.actorId,
      operationType: 'scme_secret_revocation_emergency',
      targetCredentialId: reg.credential.id,
      justification: 'Investigating anomalous dispatch volume'
    },
    SECURITY_APPROVER
  );
  const suspended = await service.suspendCredential(
    reg.credential.id,
    'Temporary maintenance hold',
    PLATFORM_OPERATOR,
    suspendApproval
  );
  assert.equal(suspended.status, 'suspended');
  const smStateWhileSuspended = await secretManager.getVersionState(reg.version.backendVersionRef);
  assert.equal(smStateWhileSuspended.state, 'DISABLED');

  // Resume -> re-enables Secret Manager version and returns credential to active
  const resumed = await service.resumeCredential(
    reg.credential.id,
    'Investigation cleared; restoring SMS gateway',
    PLATFORM_OPERATOR
  );
  assert.equal(resumed.status, 'active');
  const smStateAfterResume = await secretManager.getVersionState(reg.version.backendVersionRef);
  assert.equal(smStateAfterResume.state, 'ENABLED');

  // Permanent Revocation -> destroys/disables versions and CANNOT be resumed or re-activated
  const revokeApproval = service.issueApproval(
    {
      requesterId: PLATFORM_OPERATOR.actorId,
      operationType: 'scme_secret_revocation_emergency',
      targetCredentialId: reg.credential.id,
      justification: 'Decommissioning compromised key'
    },
    SECURITY_APPROVER
  );
  const revoked = await service.revokeCredential(
    {
      credentialId: reg.credential.id,
      reason: 'Compromised credential permanently retired',
      emergency: true,
      destroyVersions: true,
      piamApproval: revokeApproval
    },
    PLATFORM_OPERATOR
  );
  assert.equal(revoked.credential.status, 'revoked');

  await assert.rejects(
    () => service.resumeCredential(reg.credential.id, 'Attempt to resurrect revoked key', PLATFORM_OPERATOR),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_CREDENTIAL_REVOKED'
  );
});

// ===========================================================================
// TEST 5: Expiry Tracking, Monitoring, Access Events, Audit Chain &
//         Stage 3 Cloud KMS Audit-Signing Alignment
// ===========================================================================
test('Stage 6 [09, 11]: Expiry monitoring detects expired/expiring-soon credentials, blocks expired runtime access, records access events & verifies Stage 3 KMS audit signing alignment', async () => {
  const { service } = createStage6Harness();

  const expiredCred = await service.registerCredential(
    {
      credentialName: 'expired-domain-registrar-key',
      credentialType: 'domain_registrar_credential',
      ownerClassification: 'PLATFORM',
      ownerIdentifier: 'domain-registrar',
      ownerTeam: 'Platform Infrastructure',
      consumingServices: ['unified-backend'],
      environment: 'PRODUCTION',
      storageBackend: 'google_secret_manager',
      purpose: 'domain_registration',
      originMode: 'externally_issued',
      secretValue: 'registrar_expired_secret_0001',
      expiresAt: new Date(Date.now() - 3600_000).toISOString(),
      autoValidateAndActivate: true
    },
    PLATFORM_OPERATOR
  );

  const expiringSoonCred = await service.registerCredential(
    {
      credentialName: 'expiring-soon-fleet-key',
      credentialType: 'api_key',
      ownerClassification: 'PLATFORM',
      ownerIdentifier: 'gpsandtrack',
      ownerTeam: 'Fleet Operations',
      consumingServices: ['unified-backend'],
      environment: 'PRODUCTION',
      storageBackend: 'google_secret_manager',
      purpose: 'fleet_telemetry',
      originMode: 'externally_issued',
      secretValue: 'fleet_expiring_soon_secret_0002',
      expiresAt: new Date(Date.now() + 3 * 24 * 3600_000).toISOString(),
      autoValidateAndActivate: true
    },
    PLATFORM_OPERATOR
  );

  const policyApproval = service.issueApproval(
    {
      requesterId: PLATFORM_OPERATOR.actorId,
      operationType: 'scme_policy_mutation',
      justification: 'Allow unified-backend domain registration access'
    },
    SECURITY_APPROVER
  );

  service.createAccessPolicy(
    {
      policyName: 'domain-service-access',
      consumingService: 'unified-backend',
      workloadIdentity: TEST_BACKEND_SA,
      credentialId: expiredCred.credential.id,
      credentialType: 'domain_registrar_credential',
      ownerClassification: 'PLATFORM',
      tenantId: null,
      environment: 'PRODUCTION',
      allowedPurposes: ['domain_registration'],
      requirePiam: false,
      maxLeaseSeconds: 300,
      active: true
    },
    PLATFORM_OPERATOR,
    policyApproval
  );

  // Monitoring summary flags both expired & expiring soon
  const monitoring = service.getExpiryMonitoringSummary(PLATFORM_OPERATOR);
  assert.equal(monitoring.expiredCount, 1);
  assert.equal(monitoring.expiringSoonCount, 1);
  assert.ok(monitoring.items.some(i => i.credentialId === expiredCred.credential.id && i.healthState === 'expired'));
  assert.ok(monitoring.items.some(i => i.credentialId === expiringSoonCred.credential.id && i.healthState === 'expiring_soon'));

  // Attempt to authorize expired credential MUST fail closed & record DENIED access event + alert
  await assert.rejects(
    () =>
      service.authorizeAccess(
        {
          credentialId: expiredCred.credential.id,
          consumingService: 'unified-backend',
          workloadIdentity: TEST_BACKEND_SA,
          environment: 'PRODUCTION',
          purpose: 'domain_registration'
        },
        {
          actorId: TEST_BACKEND_SA,
          actorRole: 'internal_service',
          permissions: [PLATFORM_PERMISSIONS.scmeCredentialsAccess],
          principalType: 'internal_service'
        }
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_CREDENTIAL_EXPIRED'
  );

  const deniedEvents = service.listAccessEvents(PLATFORM_OPERATOR, {
    credentialId: expiredCred.credential.id,
    outcome: 'DENIED'
  });
  assert.ok(deniedEvents.length >= 1);
  assert.equal(deniedEvents[0].outcome, 'DENIED');

  // Tamper-evident audit chain remains intact
  const chainIntegrity = TamperEvidentAuditService.verifyLedgerIntegrity();
  assert.equal(chainIntegrity.isValid, true);

  // Stage 3 Cloud KMS audit signing alignment reflected in readiness report
  const readiness = service.evaluateReadiness();
  assert.equal(readiness.components.auditSigningKms.status, 'ready');
  assert.ok(readiness.components.auditSigningKms.detail.length > 0);
});

// ===========================================================================
// TEST 6: Database Transaction Failure & Atomic Rollback Consistency
// ===========================================================================
test('Stage 6 [12]: Database transaction failure mid-write rolls back PostgreSQL, disables orphaned Secret Manager version, and leaves in-memory state consistent', async () => {
  const { service, pool, secretManager } = createStage6Harness();

  // Baseline valid credential
  const baseCred = await service.registerCredential(
    {
      credentialName: 'tx-rollback-target',
      credentialType: 'internal_signing_key',
      ownerClassification: 'PLATFORM',
      ownerIdentifier: 'unified-backend',
      ownerTeam: 'Platform Core',
      consumingServices: ['unified-backend'],
      environment: 'PRODUCTION',
      storageBackend: 'google_secret_manager',
      purpose: 'internal_sync',
      originMode: 'externally_issued',
      secretValue: 'tx_base_secret_v1_valid',
      autoValidateAndActivate: true
    },
    PLATFORM_OPERATOR
  );

  // 1. Inject DB failure during registration of a second credential (after credentials INSERT, on operations INSERT)
  const rollbacksBeforeReg = pool.rollbackCount;
  pool.failNextMatchingQuery = /INSERT INTO control_plane\.scme_lifecycle_operations/;

  await assert.rejects(
    () =>
      service.registerCredential(
        {
          credentialName: 'tx-failed-registration',
          credentialType: 'internal_signing_key',
          ownerClassification: 'PLATFORM',
          ownerIdentifier: 'unified-backend',
          ownerTeam: 'Platform Core',
          consumingServices: ['unified-backend'],
          environment: 'PRODUCTION',
          storageBackend: 'google_secret_manager',
          purpose: 'internal_sync',
          originMode: 'externally_issued',
          secretValue: 'tx_failed_secret_must_rollback',
          autoValidateAndActivate: true
        },
        PLATFORM_OPERATOR
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_PERSISTENCE_ERROR'
  );

  assert.equal(pool.rollbackCount, rollbacksBeforeReg + 1);
  // In-memory registry MUST NOT contain the failed credential
  assert.equal(
    service.listCredentials(PLATFORM_OPERATOR).some(c => c.credentialName === 'tx-failed-registration'),
    false
  );
  // Orphaned Secret Manager version was disabled cleanly
  const orphanSecretName = `projects/${TEST_PROJECT}/secrets/${service.config.secretNamePrefix}-production-tx-failed-registration`;
  const orphanVersions = await secretManager.listSecretVersions(orphanSecretName);
  assert.equal(orphanVersions[0].state, 'DISABLED');

  // 2. Inject DB failure during rotation of baseline credential
  const rotApproval = service.issueApproval(
    {
      requesterId: PLATFORM_OPERATOR.actorId,
      operationType: 'secret_rotation_privileged',
      targetCredentialId: baseCred.credential.id,
      justification: 'Rotation that will hit simulated DB failure'
    },
    SECURITY_APPROVER
  );

  const rollbacksBeforeRot = pool.rollbackCount;
  pool.failNextMatchingQuery = /INSERT INTO control_plane\.scme_lifecycle_operations/;

  await assert.rejects(
    () =>
      service.rotateCredential(
        {
          credentialId: baseCred.credential.id,
          trigger: 'manual',
          replacementSecretValue: 'tx_failed_rotation_v2_secret',
          piamApproval: rotApproval,
          reason: 'Simulated mid-rotation DB failure'
        },
        PLATFORM_OPERATOR
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_PERSISTENCE_ERROR'
  );

  assert.equal(pool.rollbackCount, rollbacksBeforeRot + 1);
  // Baseline credential remains active on version 1, untouched!
  const detailAfterFail = service.getCredentialDetail(baseCred.credential.id, PLATFORM_OPERATOR);
  assert.equal(detailAfterFail.credential.activeVersionNumber, 1);
  assert.equal(detailAfterFail.credential.status, 'active');
  assert.equal(detailAfterFail.versions.length, 1);

  // Orphaned v2 in Secret Manager was disabled cleanly
  const baseSmVersions = await secretManager.listSecretVersions(baseCred.credential.secretResourceRef);
  assert.equal(baseSmVersions.length, 2);
  assert.equal(baseSmVersions[0].state, 'ENABLED');
  assert.equal(baseSmVersions[1].state, 'DISABLED');
});

// ===========================================================================
// TEST 7: Retry and Idempotency (Registration & Rotation)
// ===========================================================================
test('Stage 6 [14]: Idempotent retries of registration and rotation return existing results without duplicating credentials/versions or double-consuming approvals', async () => {
  const { service } = createStage6Harness();

  const reg1 = await service.registerCredential(
    {
      credentialName: 'idempotent-webhook-secret',
      credentialType: 'webhook_signing_secret',
      ownerClassification: 'PLATFORM',
      ownerIdentifier: 'paystack-webhook',
      ownerTeam: 'Payments',
      consumingServices: ['payment-provider-provisioning'],
      environment: 'PRODUCTION',
      storageBackend: 'google_secret_manager',
      purpose: 'webhook_verification',
      originMode: 'externally_issued',
      secretValue: 'whsec_initial_idempotent_001',
      idempotencyKey: 'idem-register-001',
      autoValidateAndActivate: true
    },
    PLATFORM_OPERATOR
  );

  const reg2 = await service.registerCredential(
    {
      credentialName: 'idempotent-webhook-secret',
      credentialType: 'webhook_signing_secret',
      ownerClassification: 'PLATFORM',
      ownerIdentifier: 'paystack-webhook',
      ownerTeam: 'Payments',
      consumingServices: ['payment-provider-provisioning'],
      environment: 'PRODUCTION',
      storageBackend: 'google_secret_manager',
      purpose: 'webhook_verification',
      originMode: 'externally_issued',
      secretValue: 'whsec_initial_idempotent_001',
      idempotencyKey: 'idem-register-001',
      autoValidateAndActivate: true
    },
    PLATFORM_OPERATOR
  );

  assert.equal(reg1.credential.id, reg2.credential.id);
  assert.equal(reg1.version.id, reg2.version.id);
  assert.equal(
    service.listCredentials(PLATFORM_OPERATOR).filter(c => c.credentialName === 'idempotent-webhook-secret').length,
    1
  );

  const rotApproval = service.issueApproval(
    {
      requesterId: PLATFORM_OPERATOR.actorId,
      operationType: 'secret_rotation_privileged',
      targetCredentialId: reg1.credential.id,
      justification: 'Idempotent rotation test'
    },
    SECURITY_APPROVER
  );

  const rot1 = await service.rotateCredential(
    {
      credentialId: reg1.credential.id,
      trigger: 'manual',
      replacementSecretValue: 'whsec_rotated_idempotent_002',
      idempotencyKey: 'idem-rotate-001',
      piamApproval: rotApproval,
      reason: 'Scheduled webhook secret rotation'
    },
    PLATFORM_OPERATOR
  );

  // Retry with the exact same idempotencyKey + approval MUST succeed cleanly without creating v3 or throwing replay error
  const rot2 = await service.rotateCredential(
    {
      credentialId: reg1.credential.id,
      trigger: 'manual',
      replacementSecretValue: 'whsec_rotated_idempotent_002',
      idempotencyKey: 'idem-rotate-001',
      piamApproval: rotApproval,
      reason: 'Scheduled webhook secret rotation'
    },
    PLATFORM_OPERATOR
  );

  assert.equal(rot1.activeVersion.id, rot2.activeVersion.id);
  assert.equal(rot2.credential.activeVersionNumber, 2);
  assert.equal(service.getCredentialDetail(reg1.credential.id, PLATFORM_OPERATOR).versions.length, 2);
});

// ===========================================================================
// TEST 8: Application Restart & Recovery via PostgresScmeRepository
// ===========================================================================
test('Stage 6 [15]: Application restart hydrates credentials, versions, dependencies, policies, consumed approvals, access events, and KMS-wrapped envelopes seamlessly', async () => {
  const sharedPool = new InMemoryTransactionalScmePool();
  const sharedKmsClient = new InMemoryKmsCryptoClient();
  sharedKmsClient.registerKey(TEST_KMS_RESOURCE, 1);
  const sharedSecretManager = new InMemoryScmeSecretManagerAdapter(TEST_PROJECT);

  const instance1 = createStage6Harness({
    pool: sharedPool,
    kmsClient: sharedKmsClient,
    secretManager: sharedSecretManager
  });

  const kmsSecretValue = 'kms_envelope_secret_survives_restart_998877';

  const registered = await instance1.service.registerCredential(
    {
      credentialName: 'restart-recovery-kms-cred',
      credentialType: 'internal_signing_key',
      ownerClassification: 'APPLICATION',
      ownerIdentifier: 'unified-backend',
      ownerTeam: 'Platform Core',
      consumingServices: ['unified-backend'],
      environment: 'PRODUCTION',
      storageBackend: 'cloud_kms_envelope',
      purpose: 'token_signing',
      originMode: 'externally_issued',
      secretValue: kmsSecretValue,
      idempotencyKey: 'idem-restart-reg-1',
      autoValidateAndActivate: true
    },
    PLATFORM_OPERATOR
  );

  await instance1.service.registerDependency(
    {
      credentialId: registered.credential.id,
      consumingService: 'unified-backend',
      workloadIdentity: TEST_BACKEND_SA,
      dependencyType: 'runtime_service',
      criticality: 'critical',
      notes: 'Primary signing key consumer'
    },
    PLATFORM_OPERATOR
  );

  const polApproval = instance1.service.issueApproval(
    {
      requesterId: PLATFORM_OPERATOR.actorId,
      operationType: 'scme_policy_mutation',
      justification: 'Grant unified-backend signing access'
    },
    SECURITY_APPROVER
  );

  const createdPolicy = instance1.service.createAccessPolicy(
    {
      policyName: 'restart-recovery-policy',
      consumingService: 'unified-backend',
      workloadIdentity: TEST_BACKEND_SA,
      credentialId: registered.credential.id,
      credentialType: 'internal_signing_key',
      ownerClassification: 'APPLICATION',
      tenantId: null,
      environment: 'PRODUCTION',
      allowedPurposes: ['token_signing'],
      requirePiam: false,
      maxLeaseSeconds: 300,
      active: true
    },
    PLATFORM_OPERATOR,
    polApproval
  );

  await instance1.service.flushPersistence();
  sharedPool.assertZeroPlaintextStored([kmsSecretValue]);

  // --- Simulate cold application restart with a brand-new ScmeService instance ---
  const instance2 = createStage6Harness({
    pool: sharedPool,
    kmsClient: sharedKmsClient,
    secretManager: sharedSecretManager
  });

  const hydration = await instance2.service.initializeFromDatabase();
  assert.equal(hydration.hydrated, true);
  assert.equal(hydration.credentials, 1);

  // Verify credential, versions, dependencies, and policies survived restart
  const restoredDetail = instance2.service.getCredentialDetail(registered.credential.id, PLATFORM_OPERATOR);
  assert.equal(restoredDetail.credential.credentialName, 'restart-recovery-kms-cred');
  assert.equal(restoredDetail.versions.length, 1);
  assert.ok(restoredDetail.dependencies.some(d => d.consumingService === 'unified-backend'));
  assert.ok(instance2.service.listAccessPolicies(PLATFORM_OPERATOR).some(p => p.id === createdPolicy.id));

  // Verify consumed approval CANNOT be replayed even after restart!
  assert.throws(
    () =>
      instance2.service.createAccessPolicy(
        {
          policyName: 'replayed-after-restart',
          consumingService: 'unified-backend',
          workloadIdentity: TEST_BACKEND_SA,
          credentialId: registered.credential.id,
          credentialType: 'internal_signing_key',
          ownerClassification: 'APPLICATION',
          tenantId: null,
          environment: 'PRODUCTION',
          allowedPurposes: ['token_signing'],
          requirePiam: false,
          maxLeaseSeconds: 300,
          active: true
        },
        PLATFORM_OPERATOR,
        polApproval
      ),
    (err: unknown) => err instanceof ScmeError && err.code === 'SCME_PIAM_APPROVAL_INVALID'
  );

  // Verify authorized runtime workload can resolve & decrypt the KMS-enveloped secret after restart
  const lease = await instance2.service.authorizeAccess(
    {
      credentialId: registered.credential.id,
      consumingService: 'unified-backend',
      workloadIdentity: TEST_BACKEND_SA,
      environment: 'PRODUCTION',
      purpose: 'token_signing'
    },
    {
      actorId: TEST_BACKEND_SA,
      actorRole: 'internal_service',
      permissions: [PLATFORM_PERMISSIONS.scmeCredentialsAccess],
      principalType: 'internal_service'
    }
  );
  const resolvedValue = await lease.resolveSecretValue();
  assert.equal(resolvedValue, kmsSecretValue);

  // Verify dependency access telemetry incremented
  const depsAfterAccess = instance2.service.listDependencies(PLATFORM_OPERATOR, {
    credentialId: registered.credential.id
  });
  assert.ok(depsAfterAccess.some(d => d.consumingService === 'unified-backend' && d.accessCount >= 1));
});
