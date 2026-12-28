/**
 * Authoritative Multi-Database Allocation Governance & Bounded Tenant Connection Router.
 *
 * Enforces the platform's canonical three-allocation / two-Cloud-SQL-instance architecture:
 *  1. Central Curriculum Server & `unified-backend` platform data -> Existing Supabase PostgreSQL 17
 *     (Supavisor transaction pooling :6543, migration :5432, verify-full TLS, PG_POOL_MAX <= 3).
 *  2. Shared school instances -> Existing Supabase PostgreSQL allocation (FORCE RLS tenant-isolated).
 *  3. Standalone school instances using dedicated databases -> EastForte dedicated Cloud SQL PG17
 *     (`curriculum-postgres-primary`, provisional until live GCP inventory verification).
 *  4. Customer-owned dedicated school databases -> Customer's approved GCP project Cloud SQL PG17
 *     (never silently routed to EastForte platform instances).
 *  5. SCME secrets & cryptographic management -> Separate dedicated SCME Cloud SQL PG17
 *     (`curriculum-scme-postgres`, database `curriculum_scme`, private IP only).
 *
 * Security & Resource Invariants:
 *  - Exactly TWO EastForte-managed Cloud SQL instances maximum (standalone-school + SCME).
 *  - Never guesses provider from tenant name or hostname — requires an explicit approved allocation record.
 *  - Rejects SCME resources across every non-SCME routing and provisioning path.
 *  - Rejects non-SCME / school resources across SCME routing paths.
 *  - Bounds live connection pools with LRU eviction to prevent connection exhaustion.
 */

import type { DatabasePool, DatabaseProvider } from './postgres';

export type AuthoritativeWorkloadClass =
  | 'central_platform'
  | 'shared_school_instance'
  | 'standalone_school_dedicated'
  | 'customer_owned_dedicated'
  | 'scme_dedicated';

export const AUTHORITATIVE_GCP_PROJECT_ID = 'curious-subject-477114-e4';
export const AUTHORITATIVE_GCP_PROJECT_NUMBER = '797788066041';
export const AUTHORITATIVE_GCP_REGION = 'europe-west1';
export const MAX_EASTFORTE_CLOUD_SQL_INSTANCES = 2;

export const CANONICAL_EASTFORTE_CLOUD_SQL_INSTANCES = Object.freeze({
  standaloneSchool: {
    instanceName: 'curriculum-postgres-primary',
    connectionName: `${AUTHORITATIVE_GCP_PROJECT_ID}:${AUTHORITATIVE_GCP_REGION}:curriculum-postgres-primary`,
    postgresqlVersion: 'PostgreSQL 17',
    provisionalUntilLiveVerified: true,
    historicalAliasesRequiringReconciliation: ['curriculum-postgres-prod'] as const
  },
  scme: {
    instanceName: 'curriculum-scme-postgres',
    connectionName: `${AUTHORITATIVE_GCP_PROJECT_ID}:${AUTHORITATIVE_GCP_REGION}:curriculum-scme-postgres`,
    databaseName: 'curriculum_scme',
    postgresqlVersion: 'PostgreSQL 17',
    provisionalUntilLiveVerified: true,
    runtimeServiceAccount: `scme-runtime@${AUTHORITATIVE_GCP_PROJECT_ID}.iam.gserviceaccount.com`,
    runtimeSecretRef: 'curriculum-scme-postgres-runtime-url',
    migrationSecretRef: 'curriculum-scme-postgres-migration-url'
  }
});

export const CANONICAL_CENTRAL_SUPABASE_SPEC = Object.freeze({
  provider: 'supabase_postgres' as const,
  postgresqlVersion: 'PostgreSQL 17',
  runtimePoolMode: 'supavisor_transaction' as const,
  runtimePort: 6543,
  migrationPort: 5432,
  recommendedPoolMax: 3,
  requiredSslMode: 'verify-full' as const,
  runtimeServiceAccount: `backend-runtime@${AUTHORITATIVE_GCP_PROJECT_ID}.iam.gserviceaccount.com`,
  runtimeSecretRef: 'curriculum-postgres-runtime-url',
  migrationSecretRef: 'curriculum-postgres-migration-url'
});

const SCME_FORBIDDEN_RESOURCE_PATTERNS: readonly RegExp[] = [
  /curriculum[-_]scme[-_]postgres/i,
  /\bcurriculum_scme\b/i,
  /\bscme_runtime_user\b/i,
  /\bscme_migration_user\b/i
];

const SCHOOL_CLOUD_SQL_PATTERNS: readonly RegExp[] = [
  /curriculum[-_]postgres[-_]primary/i,
  /curriculum[-_]postgres[-_]prod/i
];

export type DatabaseAllocationErrorCode =
  | 'DB_ALLOCATION_MISSING'
  | 'DB_ALLOCATION_UNAPPROVED'
  | 'DB_CROSS_ALLOCATION_FORBIDDEN'
  | 'DB_SCME_BOUNDARY_VIOLATION'
  | 'DB_CUSTOMER_PROJECT_REQUIRED'
  | 'DB_PROVIDER_MISMATCH'
  | 'DB_THIRD_CLOUD_SQL_FORBIDDEN'
  | 'DB_POOL_LIMIT_EXCEEDED'
  | 'DB_TLS_REQUIRED';

export class DatabaseAllocationError extends Error {
  constructor(
    public readonly code: DatabaseAllocationErrorCode,
    message: string,
    public readonly httpStatus = 403
  ) {
    super(message);
    this.name = 'DatabaseAllocationError';
  }
}

export interface ApprovedDatabaseAllocationRecord {
  readonly allocationId: string;
  readonly workloadClass: AuthoritativeWorkloadClass;
  readonly tenantId: string | null;
  readonly schoolId: string | null;
  readonly applicationInstanceId: string | null;
  readonly provider: Extract<DatabaseProvider, 'supabase_postgres' | 'cloud_sql_postgres'>;
  readonly approvalStatus: 'approved' | 'pending_approval' | 'revoked';
  readonly approvalReference: string;
  readonly gcpProjectId: string | null;
  readonly cloudSqlInstanceName: string | null;
  readonly cloudSqlConnectionName: string | null;
  readonly databaseName: string;
  readonly port: number;
  readonly sslMode: 'verify-full' | 'require' | 'disable';
  readonly poolMax: number;
  readonly secretManagerReference: string;
  readonly runtimeServiceAccount: string;
}

export function isScmeDatabaseResource(input: {
  instanceName?: string | null;
  connectionName?: string | null;
  databaseName?: string | null;
  secretManagerReference?: string | null;
}): boolean {
  const fields = [
    input.instanceName || '',
    input.connectionName || '',
    input.databaseName || '',
    input.secretManagerReference || ''
  ];
  return fields.some(val => SCME_FORBIDDEN_RESOURCE_PATTERNS.some(re => re.test(val)));
}

/**
 * Validates an allocation record against all three database allocation rules and
 * security boundaries. Throws DatabaseAllocationError on any violation (fail closed).
 */
export function validateDatabaseAllocationRecord(record: ApprovedDatabaseAllocationRecord): void {
  if (record.approvalStatus !== 'approved' || !record.approvalReference.trim()) {
    throw new DatabaseAllocationError(
      'DB_ALLOCATION_UNAPPROVED',
      `Database allocation '${record.allocationId}' is not explicitly approved (status='${record.approvalStatus}').`,
      403
    );
  }

  if (record.sslMode === 'disable') {
    throw new DatabaseAllocationError(
      'DB_TLS_REQUIRED',
      `Database allocation '${record.allocationId}' must enforce encrypted TLS connections.`,
      400
    );
  }

  if (!Number.isInteger(record.poolMax) || record.poolMax < 1 || record.poolMax > 5) {
    throw new DatabaseAllocationError(
      'DB_POOL_LIMIT_EXCEEDED',
      `Database allocation '${record.allocationId}' poolMax (${record.poolMax}) exceeds safe Cloud Run connection budget.`,
      400
    );
  }

  const targetsScme = isScmeDatabaseResource({
    instanceName: record.cloudSqlInstanceName,
    connectionName: record.cloudSqlConnectionName,
    databaseName: record.databaseName,
    secretManagerReference: record.secretManagerReference
  });

  if (record.workloadClass !== 'scme_dedicated' && targetsScme) {
    throw new DatabaseAllocationError(
      'DB_SCME_BOUNDARY_VIOLATION',
      `Non-SCME workload '${record.workloadClass}' is unconditionally forbidden from routing to SCME database resources.`,
      403
    );
  }

  switch (record.workloadClass) {
    case 'central_platform':
    case 'shared_school_instance': {
      if (record.provider !== 'supabase_postgres') {
        throw new DatabaseAllocationError(
          'DB_PROVIDER_MISMATCH',
          `Workload '${record.workloadClass}' must remain on Supabase PostgreSQL, not '${record.provider}'.`,
          403
        );
      }
      if (record.cloudSqlInstanceName || record.cloudSqlConnectionName) {
        throw new DatabaseAllocationError(
          'DB_CROSS_ALLOCATION_FORBIDDEN',
          `Workload '${record.workloadClass}' cannot bind to a Cloud SQL instance.`,
          403
        );
      }
      break;
    }

    case 'standalone_school_dedicated': {
      if (record.provider !== 'cloud_sql_postgres') {
        throw new DatabaseAllocationError(
          'DB_PROVIDER_MISMATCH',
          'Standalone dedicated school databases must use EastForte Cloud SQL PostgreSQL.',
          403
        );
      }
      if (record.gcpProjectId !== AUTHORITATIVE_GCP_PROJECT_ID) {
        throw new DatabaseAllocationError(
          'DB_CROSS_ALLOCATION_FORBIDDEN',
          `EastForte standalone school allocation must target project '${AUTHORITATIVE_GCP_PROJECT_ID}'.`,
          403
        );
      }
      if (record.cloudSqlInstanceName !== CANONICAL_EASTFORTE_CLOUD_SQL_INSTANCES.standaloneSchool.instanceName) {
        throw new DatabaseAllocationError(
          'DB_THIRD_CLOUD_SQL_FORBIDDEN',
          `EastForte standalone schools must target canonical instance '${CANONICAL_EASTFORTE_CLOUD_SQL_INSTANCES.standaloneSchool.instanceName}' (creating a third Cloud SQL instance or using unverified alias '${record.cloudSqlInstanceName ?? 'none'}' is forbidden).`,
          403
        );
      }
      if (!record.tenantId) {
        throw new DatabaseAllocationError(
          'DB_ALLOCATION_MISSING',
          'Standalone school allocation requires an explicit tenantId.',
          400
        );
      }
      break;
    }

    case 'customer_owned_dedicated': {
      if (record.provider !== 'cloud_sql_postgres') {
        throw new DatabaseAllocationError(
          'DB_PROVIDER_MISMATCH',
          'Customer-owned dedicated infrastructure must use Cloud SQL PostgreSQL.',
          403
        );
      }
      if (!record.gcpProjectId || record.gcpProjectId === AUTHORITATIVE_GCP_PROJECT_ID) {
        throw new DatabaseAllocationError(
          'DB_CUSTOMER_PROJECT_REQUIRED',
          'Customer-owned dedicated school databases must target the customer GCP project and must not be silently allocated to EastForte platform instances.',
          403
        );
      }
      if (!record.tenantId) {
        throw new DatabaseAllocationError(
          'DB_ALLOCATION_MISSING',
          'Customer-owned dedicated allocation requires an explicit tenantId.',
          400
        );
      }
      break;
    }

    case 'scme_dedicated': {
      if (record.provider !== 'cloud_sql_postgres') {
        throw new DatabaseAllocationError(
          'DB_PROVIDER_MISMATCH',
          'SCME must run on its own dedicated Cloud SQL PostgreSQL instance (zero Supabase fallback).',
          403
        );
      }
      const hitsSchoolInstance = SCHOOL_CLOUD_SQL_PATTERNS.some(
        re => re.test(record.cloudSqlInstanceName || '') || re.test(record.cloudSqlConnectionName || '')
      );
      if (
        hitsSchoolInstance ||
        record.cloudSqlInstanceName !== CANONICAL_EASTFORTE_CLOUD_SQL_INSTANCES.scme.instanceName ||
        record.databaseName !== CANONICAL_EASTFORTE_CLOUD_SQL_INSTANCES.scme.databaseName
      ) {
        throw new DatabaseAllocationError(
          'DB_SCME_BOUNDARY_VIOLATION',
          `SCME must exclusively target '${CANONICAL_EASTFORTE_CLOUD_SQL_INSTANCES.scme.instanceName}/${CANONICAL_EASTFORTE_CLOUD_SQL_INSTANCES.scme.databaseName}'.`,
          403
        );
      }
      if (record.runtimeServiceAccount !== CANONICAL_EASTFORTE_CLOUD_SQL_INSTANCES.scme.runtimeServiceAccount) {
        throw new DatabaseAllocationError(
          'DB_SCME_BOUNDARY_VIOLATION',
          `SCME database connections must use dedicated service account '${CANONICAL_EASTFORTE_CLOUD_SQL_INSTANCES.scme.runtimeServiceAccount}'.`,
          403
        );
      }
      break;
    }
  }
}

export interface BoundedPoolEntry {
  readonly allocation: ApprovedDatabaseAllocationRecord;
  readonly pool: DatabasePool;
  lastUsedAtMs: number;
}

export interface AuthoritativeDatabaseRouterOptions {
  maxActiveTenantPools?: number;
  poolFactory: (allocation: ApprovedDatabaseAllocationRecord) => DatabasePool;
  nowFn?: () => number;
}

/**
 * Explicit-allocation database router with bounded LRU pool lifecycle management.
 * Distinguishes central Supabase platform connections from dedicated school Cloud SQL
 * connections and enforces strict rejection of SCME cross-allocation access.
 */
export class AuthoritativeDatabaseRouter {
  private readonly allocationsByKey = new Map<string, ApprovedDatabaseAllocationRecord>();
  private readonly activePools = new Map<string, BoundedPoolEntry>();
  private readonly maxActiveTenantPools: number;
  private readonly poolFactory: (allocation: ApprovedDatabaseAllocationRecord) => DatabasePool;
  private readonly nowFn: () => number;

  constructor(options: AuthoritativeDatabaseRouterOptions) {
    this.maxActiveTenantPools = Math.max(2, Math.min(64, options.maxActiveTenantPools ?? 16));
    this.poolFactory = options.poolFactory;
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  private keyFor(workloadClass: AuthoritativeWorkloadClass, tenantId: string | null): string {
    return `${workloadClass}::${tenantId ?? 'central'}`;
  }

  registerApprovedAllocation(record: ApprovedDatabaseAllocationRecord): void {
    validateDatabaseAllocationRecord(record);
    const key = this.keyFor(record.workloadClass, record.tenantId);
    this.allocationsByKey.set(key, Object.freeze({ ...record }));
  }

  resolveAllocation(input: {
    callerService: 'unified-backend' | 'curriculum-scme';
    workloadClass: AuthoritativeWorkloadClass;
    tenantId?: string | null;
  }): ApprovedDatabaseAllocationRecord {
    // Enforce strict service-to-allocation boundary
    if (input.callerService === 'unified-backend' && input.workloadClass === 'scme_dedicated') {
      throw new DatabaseAllocationError(
        'DB_SCME_BOUNDARY_VIOLATION',
        'unified-backend must never connect directly to the SCME Cloud SQL database; call curriculum-scme via authenticated Google OIDC.',
        403
      );
    }
    if (input.callerService === 'curriculum-scme' && input.workloadClass !== 'scme_dedicated') {
      throw new DatabaseAllocationError(
        'DB_SCME_BOUNDARY_VIOLATION',
        'curriculum-scme runtime must not connect to non-SCME central or school databases.',
        403
      );
    }

    const key = this.keyFor(input.workloadClass, input.tenantId ?? null);
    const record = this.allocationsByKey.get(key);
    if (!record) {
      throw new DatabaseAllocationError(
        'DB_ALLOCATION_MISSING',
        `No explicit approved database allocation registered for workload '${input.workloadClass}' (tenant='${input.tenantId ?? 'central'}'). Hostname/name guessing is forbidden.`,
        404
      );
    }
    validateDatabaseAllocationRecord(record);
    return record;
  }

  async getPoolForAllocation(input: {
    callerService: 'unified-backend' | 'curriculum-scme';
    workloadClass: AuthoritativeWorkloadClass;
    tenantId?: string | null;
  }): Promise<{ allocation: ApprovedDatabaseAllocationRecord; pool: DatabasePool }> {
    const allocation = this.resolveAllocation(input);
    const key = this.keyFor(allocation.workloadClass, allocation.tenantId);
    const existing = this.activePools.get(key);
    if (existing) {
      existing.lastUsedAtMs = this.nowFn();
      return { allocation: existing.allocation, pool: existing.pool };
    }

    // Evict least-recently-used non-central pool if pool ceiling is reached
    if (this.activePools.size >= this.maxActiveTenantPools) {
      let oldestKey: string | null = null;
      let oldestTs = Infinity;
      for (const [k, entry] of this.activePools.entries()) {
        if (entry.allocation.workloadClass === 'central_platform') continue;
        if (entry.lastUsedAtMs < oldestTs) {
          oldestTs = entry.lastUsedAtMs;
          oldestKey = k;
        }
      }
      if (oldestKey) {
        const evicted = this.activePools.get(oldestKey)!;
        this.activePools.delete(oldestKey);
        await evicted.pool.end().catch(() => {});
      }
    }

    const pool = this.poolFactory(allocation);
    this.activePools.set(key, {
      allocation,
      pool,
      lastUsedAtMs: this.nowFn()
    });
    return { allocation, pool };
  }

  getActivePoolCount(): number {
    return this.activePools.size;
  }

  async closeAll(): Promise<void> {
    const entries = Array.from(this.activePools.values());
    this.activePools.clear();
    await Promise.allSettled(entries.map(e => e.pool.end()));
  }
}

export interface DatabaseConnectivityMatrixEntry {
  readonly id: number;
  readonly source: string;
  readonly target: string;
  readonly authMechanism: string;
  readonly expectedOutcome: 'allow' | 'deny';
  readonly canonicalNotes: string;
}

export function buildDatabaseConnectivityMatrix(): readonly DatabaseConnectivityMatrixEntry[] {
  return Object.freeze([
    {
      id: 1,
      source: 'unified-backend (backend-runtime SA)',
      target: 'Central Supabase PostgreSQL 17 (Supavisor :6543, verify-full TLS, PG_POOL_MAX=3)',
      authMechanism: 'Secret Manager (curriculum-postgres-runtime-url)',
      expectedOutcome: 'allow',
      canonicalNotes: 'Authoritative central platform and shared-school store; never migrated to Cloud SQL.'
    },
    {
      id: 2,
      source: 'unified-backend (backend-runtime SA)',
      target: 'EastForte Standalone-School Cloud SQL PG17 (curriculum-postgres-primary — provisional)',
      authMechanism: 'Explicit approved allocation record + Cloud SQL IAM / Secret Manager',
      expectedOutcome: 'allow',
      canonicalNotes: 'Reconcile historical curriculum-postgres-prod alias against live GCP inventory before live activation.'
    },
    {
      id: 3,
      source: 'unified-backend (explicit customer allocation)',
      target: 'Customer-Owned Dedicated Cloud SQL PG17 (customer GCP project)',
      authMechanism: 'Customer-project approved allocation record + scoped Secret Manager ref',
      expectedOutcome: 'allow',
      canonicalNotes: 'Never silently routed to EastForte platform Cloud SQL instances.'
    },
    {
      id: 4,
      source: 'curriculum-scme (scme-runtime SA)',
      target: 'Dedicated SCME Cloud SQL PG17 (curriculum-scme-postgres / curriculum_scme)',
      authMechanism: 'Private IP / Unix socket + Secret Manager (curriculum-scme-postgres-runtime-url)',
      expectedOutcome: 'allow',
      canonicalNotes: 'Zero Supabase fallback; isolated from school databases.'
    },
    {
      id: 5,
      source: 'unified-backend (backend-runtime SA)',
      target: 'curriculum-scme Cloud Run (internal ingress)',
      authMechanism: 'Google OIDC ID token (aud = https://curriculum-scme-797788066041.europe-west1.run.app)',
      expectedOutcome: 'allow',
      canonicalNotes: 'Browser and school-instance direct calls to SCME are blocked.'
    },
    {
      id: 6,
      source: 'unified-backend OR standalone-school runtime -> curriculum-scme-postgres; SCME -> school/Supabase DB',
      target: 'Cross-allocation database boundary',
      authMechanism: 'AuthoritativeDatabaseRouter fail-closed guard',
      expectedOutcome: 'deny',
      canonicalNotes: 'Unconditionally rejected with DB_SCME_BOUNDARY_VIOLATION / DB_CROSS_ALLOCATION_FORBIDDEN.'
    }
  ]);
}
