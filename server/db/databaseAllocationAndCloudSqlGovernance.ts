/**
 * Canonical Database Allocation Policy & Cloud SQL Instance Reconciliation Engine (DB-04 & DB-05).
 *
 * Enforces the non-negotiable Curriculum Server architectural allocation decisions:
 *   1. `central_curriculum_server`       -> Supabase PostgreSQL 17 ONLY (never EastForte Cloud SQL)
 *   2. `curriculum_flow_standalone_school` -> Approved EastForte corporate Cloud SQL PG17 or approved Supabase dedicated
 *   3. `customer_owned_standalone_school`  -> Customer-owned GCP project Cloud SQL PG17 (explicit approved customerProjectId)
 *   4. `eastforte_organisational_project`  -> Separate EastForte corporate Cloud SQL allocation/identity/ownership
 *   - Rentmaikar is EXPLICITLY EXCLUDED from EastForte Cloud SQL allocation.
 *   - `curriculum_platform` is EXPLICITLY FORBIDDEN as a Cloud SQL production database default.
 *   - Cloud SQL instance naming discrepancy (`curriculum-postgres-prod` vs `curriculum-postgres-primary`)
 *     is tracked explicitly in one canonical configuration source without silently guessing or auto-selecting one.
 */

export type CanonicalDeploymentCategory =
  | 'central_curriculum_server'
  | 'scme_secrets_management'
  | 'curriculum_flow_standalone_school'
  | 'customer_owned_standalone_school'
  | 'eastforte_organisational_project';

export const CANONICAL_DEPLOYMENT_CATEGORIES: readonly CanonicalDeploymentCategory[] = Object.freeze([
  'central_curriculum_server',
  'scme_secrets_management',
  'curriculum_flow_standalone_school',
  'customer_owned_standalone_school',
  'eastforte_organisational_project'
]);

export type CanonicalDatabaseProvider =
  | 'supabase_postgres'
  | 'cloud_sql_postgres'
  | 'standard_postgres';

export type CanonicalDatabaseStrategy =
  | 'shared_schema_isolated'
  | 'dedicated_scme_cloud_sql_instance'
  | 'dedicated_database'
  | 'dedicated_customer_gcp_project'
  | 'organisational_dedicated_database';

export interface DatabaseAllocationRequest {
  readonly deploymentCategory: CanonicalDeploymentCategory;
  readonly databaseProvider: CanonicalDatabaseProvider;
  readonly databaseStrategy: CanonicalDatabaseStrategy;
  readonly gcpProjectId?: string | null;
  readonly cloudSqlInstanceName?: string | null;
  readonly databaseName: string;
  readonly tenantOrOrgOwner: string;
  readonly region: string;
  readonly postgresqlVersion: string;
  readonly workloadName?: string | null;
  readonly customerProjectApproved?: boolean;
  readonly environment?: 'production' | 'staging' | 'ci';
}

export interface DatabaseAllocationValidationResult {
  readonly allowed: boolean;
  readonly deploymentCategory: CanonicalDeploymentCategory | null;
  readonly effectiveProvider: CanonicalDatabaseProvider | null;
  readonly violations: readonly string[];
}

export interface CanonicalCloudSqlConfigurationRegistry {
  readonly authoritativeGcpProjectId: string;
  readonly authoritativeRegion: string;
  readonly requiredDatabaseVersion: 'POSTGRES_17';
  readonly requiredAvailabilityType: 'REGIONAL';
  readonly requiredSslMode: 'ENCRYPTED_ONLY';
  readonly requiredDeletionProtection: true;
  readonly requiredPointInTimeRecovery: true;
  readonly minRetainedBackupsCount: number;
  readonly requiredStorageAutoResize: true;
  readonly forbiddenDatabaseNamesOnCloudSql: readonly string[];
  readonly forbiddenWorkloadsOnEastForteCloudSql: readonly string[];
  readonly recordedInstanceNameDiscrepancy: {
    readonly resolved: false;
    readonly legacyDeploymentScriptName: 'curriculum-postgres-prod';
    readonly phase1ArchitectureDocName: 'curriculum-postgres-primary';
    readonly policy: string;
  };
  readonly authorizedServiceIdentities: readonly string[];
}

export interface CanonicalScmeCloudSqlRegistry {
  readonly authoritativeGcpProjectId: string;
  readonly authoritativeProjectNumber: string;
  readonly authoritativeRegion: string;
  readonly proposedInstanceName: 'curriculum-scme-postgres';
  readonly proposedConnectionName: 'curious-subject-477114-e4:europe-west1:curriculum-scme-postgres';
  readonly canonicalDatabaseName: 'curriculum_scme';
  readonly requiredDatabaseVersion: 'POSTGRES_17';
  readonly requiredAvailabilityType: 'REGIONAL';
  readonly requiredSslMode: 'ENCRYPTED_ONLY';
  readonly privateIpOnly: true;
  readonly publicIpProhibited: true;
  readonly requiredDeletionProtection: true;
  readonly requiredPointInTimeRecovery: true;
  readonly minRetainedBackupsCount: number;
  readonly requiredStorageAutoResize: true;
  readonly runtimeServiceAccount: 'scme-runtime@curious-subject-477114-e4.iam.gserviceaccount.com';
  readonly backendCallerServiceAccount: 'backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com';
  readonly expectedOidcAudience: 'https://curriculum-scme-797788066041.europe-west1.run.app';
  readonly applicationKmsKeyResource: 'projects/curious-subject-477114-e4/locations/europe-west1/keyRings/curriculum-scme-ring/cryptoKeys/curriculum-scme-master-key';
  readonly proposedCloudSqlCmekKeyResource: 'projects/curious-subject-477114-e4/locations/europe-west1/keyRings/curriculum-scme-ring/cryptoKeys/curriculum-scme-cloudsql-cmek';
  readonly runtimeDatabaseRole: 'scme_runtime_user';
  readonly migrationDatabaseRole: 'scme_migrator';
  readonly runtimeSecretName: 'curriculum-scme-postgres-runtime-url';
  readonly migrationSecretName: 'curriculum-scme-postgres-migration-url';
  readonly prohibitedSharedInstanceNames: readonly string[];
  readonly prohibitedExternalWorkloads: readonly string[];
}

export const CANONICAL_SCME_CLOUD_SQL_CONFIG: CanonicalScmeCloudSqlRegistry = Object.freeze({
  authoritativeGcpProjectId: 'curious-subject-477114-e4',
  authoritativeProjectNumber: '797788066041',
  authoritativeRegion: 'europe-west1',
  proposedInstanceName: 'curriculum-scme-postgres',
  proposedConnectionName: 'curious-subject-477114-e4:europe-west1:curriculum-scme-postgres',
  canonicalDatabaseName: 'curriculum_scme',
  requiredDatabaseVersion: 'POSTGRES_17',
  requiredAvailabilityType: 'REGIONAL',
  requiredSslMode: 'ENCRYPTED_ONLY',
  privateIpOnly: true,
  publicIpProhibited: true,
  requiredDeletionProtection: true,
  requiredPointInTimeRecovery: true,
  minRetainedBackupsCount: 30,
  requiredStorageAutoResize: true,
  runtimeServiceAccount: 'scme-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
  backendCallerServiceAccount: 'backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
  expectedOidcAudience: 'https://curriculum-scme-797788066041.europe-west1.run.app',
  applicationKmsKeyResource:
    'projects/curious-subject-477114-e4/locations/europe-west1/keyRings/curriculum-scme-ring/cryptoKeys/curriculum-scme-master-key',
  proposedCloudSqlCmekKeyResource:
    'projects/curious-subject-477114-e4/locations/europe-west1/keyRings/curriculum-scme-ring/cryptoKeys/curriculum-scme-cloudsql-cmek',
  runtimeDatabaseRole: 'scme_runtime_user',
  migrationDatabaseRole: 'scme_migrator',
  runtimeSecretName: 'curriculum-scme-postgres-runtime-url',
  migrationSecretName: 'curriculum-scme-postgres-migration-url',
  prohibitedSharedInstanceNames: Object.freeze([
    'curriculum-postgres-prod',
    'curriculum-postgres-primary',
    'curriculum-flow-postgres',
    'curriculum-flow-prod'
  ]),
  prohibitedExternalWorkloads: Object.freeze([
    'central_curriculum_server',
    'curriculum_flow_standalone_school',
    'customer_owned_standalone_school',
    'eastforte_organisational_project',
    'rentmaikar',
    'rentmycar'
  ])
});

export interface CanonicalTeachersSuiteCloudSqlRegistry {
  readonly authoritativeGcpProjectId: string;
  readonly authoritativeRegion: string;
  readonly proposedInstanceName: 'curriculum-teachers-suite-postgres';
  readonly proposedConnectionName: 'curious-subject-477114-e4:europe-west1:curriculum-teachers-suite-postgres';
  readonly canonicalDatabaseName: 'curriculum_teachers_suite';
  readonly requiredDatabaseVersion: 'POSTGRES_17';
  readonly requiredAvailabilityType: 'REGIONAL';
  readonly requiredSslMode: 'ENCRYPTED_ONLY';
  readonly privateIpOnly: true;
  readonly publicIpProhibited: true;
  readonly requiredDeletionProtection: true;
  readonly requiredPointInTimeRecovery: true;
  readonly approvalStatus: 'APPROVAL_GATED_NOT_PROVISIONED';
  readonly runtimeServiceAccount: 'backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com';
  readonly prohibitedSharedDatabases: readonly string[];
}

export const CANONICAL_TEACHERS_SUITE_CLOUD_SQL_CONFIG: CanonicalTeachersSuiteCloudSqlRegistry = Object.freeze({
  authoritativeGcpProjectId: 'curious-subject-477114-e4',
  authoritativeRegion: 'europe-west1',
  proposedInstanceName: 'curriculum-teachers-suite-postgres',
  proposedConnectionName: 'curious-subject-477114-e4:europe-west1:curriculum-teachers-suite-postgres',
  canonicalDatabaseName: 'curriculum_teachers_suite',
  requiredDatabaseVersion: 'POSTGRES_17',
  requiredAvailabilityType: 'REGIONAL',
  requiredSslMode: 'ENCRYPTED_ONLY',
  privateIpOnly: true,
  publicIpProhibited: true,
  requiredDeletionProtection: true,
  requiredPointInTimeRecovery: true,
  approvalStatus: 'APPROVAL_GATED_NOT_PROVISIONED',
  runtimeServiceAccount: 'backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
  prohibitedSharedDatabases: Object.freeze([
    'curriculum_scme',
    'curriculum_platform',
    'rentmaikar',
    'rentmycar'
  ])
});

export const CANONICAL_CLOUD_SQL_CONFIG: CanonicalCloudSqlConfigurationRegistry = Object.freeze({
  authoritativeGcpProjectId: 'curious-subject-477114-e4',
  authoritativeRegion: 'europe-west1',
  requiredDatabaseVersion: 'POSTGRES_17',
  requiredAvailabilityType: 'REGIONAL',
  requiredSslMode: 'ENCRYPTED_ONLY',
  requiredDeletionProtection: true,
  requiredPointInTimeRecovery: true,
  minRetainedBackupsCount: 14,
  requiredStorageAutoResize: true,
  forbiddenDatabaseNamesOnCloudSql: Object.freeze([
    'curriculum_platform',
    'rentmaikar',
    'rentmaikar_prod',
    'rentmaikar_db',
    'rentmycar',
    'rentmycar_prod',
    'rentmycar_db'
  ]),
  forbiddenWorkloadsOnEastForteCloudSql: Object.freeze([
    'central_curriculum_server',
    'curriculum-server-central',
    'rentmaikar',
    'rentmycar'
  ]),
  recordedInstanceNameDiscrepancy: Object.freeze({
    resolved: false as const,
    legacyDeploymentScriptName: 'curriculum-postgres-prod' as const,
    phase1ArchitectureDocName: 'curriculum-postgres-primary' as const,
    policy:
      'Operators MUST pass an explicit, live-verified Cloud SQL instance name; automated tooling must never guess between curriculum-postgres-prod and curriculum-postgres-primary. SCME uses its own separate dedicated instance (curriculum-scme-postgres).'
  }),
  authorizedServiceIdentities: Object.freeze([
    'curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com',
    'backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
    'provisioning-agent-runtime@curious-subject-477114-e4.iam.gserviceaccount.com'
  ])
});

const GCP_PROJECT_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const GCP_REGION_RE = /^[a-z]+-[a-z]+\d$/;
const PG_IDENT_RE = /^[a-z][a-z0-9_]{1,62}$/;
const CLOUD_SQL_INSTANCE_RE = /^[a-z][a-z0-9-]{2,62}$/;
const RENTMAIKAR_RE = /rentmaikar|rentmycar/i;
const SCME_INSTANCE_RE = /(?:^|-)scme(?:-|$)/i;

export function validateDatabaseAllocation(
  input: DatabaseAllocationRequest
): DatabaseAllocationValidationResult {
  const violations: string[] = [];
  const env = input.environment ?? 'production';

  if (!CANONICAL_DEPLOYMENT_CATEGORIES.includes(input.deploymentCategory)) {
    violations.push(
      `AMBIGUOUS_OR_UNSUPPORTED_DEPLOYMENT_CATEGORY: '${String(input.deploymentCategory)}' is not a supported deployment category.`
    );
  }

  const dbName = (input.databaseName || '').trim().toLowerCase();
  const owner = (input.tenantOrOrgOwner || '').trim();
  const workload = (input.workloadName || '').trim();
  const region = (input.region || '').trim();
  const pgVersion = (input.postgresqlVersion || '').trim();
  const instanceName = (input.cloudSqlInstanceName || '').trim().toLowerCase();
  const projectId = (input.gcpProjectId || '').trim();

  if (!dbName || !PG_IDENT_RE.test(dbName)) {
    violations.push(
      `INVALID_DATABASE_NAME: Explicit PostgreSQL database name matching ${PG_IDENT_RE.source} is required.`
    );
  }
  if (!owner) {
    violations.push('MISSING_OWNER: Explicit tenant or organisational owner is required.');
  }
  if (!GCP_REGION_RE.test(region)) {
    violations.push(`INVALID_REGION: Region '${region}' must be a valid cloud region (e.g. europe-west1).`);
  }
  if (pgVersion !== '17' && pgVersion !== 'POSTGRES_17' && pgVersion !== 'PostgreSQL 17') {
    violations.push(
      `UNSUPPORTED_POSTGRESQL_VERSION: Production target requires PostgreSQL 17 (received '${pgVersion || '<unset>'}').`
    );
  }

  // Hard restriction: RentMyCar / Rentmaikar must NEVER be routed to EastForte or SCME Cloud SQL.
  if (
    input.databaseProvider === 'cloud_sql_postgres' &&
    (RENTMAIKAR_RE.test(dbName) || RENTMAIKAR_RE.test(owner) || RENTMAIKAR_RE.test(workload))
  ) {
    violations.push(
      'RENTMAIKAR_CLOUD_SQL_PROHIBITED: RentMyCar/Rentmaikar must remain outside both SCME and Curriculum Flow Cloud SQL boundaries.'
    );
  }

  // Hard restriction: Central Curriculum Server MUST remain on Supabase PostgreSQL 17.
  if (input.deploymentCategory === 'central_curriculum_server') {
    if (input.databaseProvider === 'cloud_sql_postgres') {
      violations.push(
        'CENTRAL_CURRICULUM_SERVER_CLOUD_SQL_PROHIBITED: Central Curriculum Server remains on Supabase PostgreSQL 17 and must NEVER be provisioned on EastForte or SCME Cloud SQL.'
      );
    }
    if (env === 'production' && input.databaseProvider !== 'supabase_postgres') {
      violations.push(
        `CENTRAL_CURRICULUM_SERVER_REQUIRES_SUPABASE: Production central Curriculum Server requires 'supabase_postgres' (got '${input.databaseProvider}').`
      );
    }
  }

  // Hard restriction: Cloud SQL allocation rules for all Cloud SQL targets.
  if (input.databaseProvider === 'cloud_sql_postgres') {
    if (CANONICAL_CLOUD_SQL_CONFIG.forbiddenDatabaseNamesOnCloudSql.includes(dbName)) {
      violations.push(
        `UNSAFE_CLOUD_SQL_DATABASE_NAME: Database name '${dbName}' is forbidden on EastForte Cloud SQL (never use implicit 'curriculum_platform' or reserved external workload names).`
      );
    }
    if (!projectId || !GCP_PROJECT_RE.test(projectId)) {
      violations.push('MISSING_OR_INVALID_GCP_PROJECT: Explicit valid GCP project ID is required for Cloud SQL.');
    }
    if (!instanceName || !CLOUD_SQL_INSTANCE_RE.test(instanceName)) {
      violations.push('MISSING_OR_INVALID_CLOUD_SQL_INSTANCE: Explicit confirmed Cloud SQL instance name is required.');
    }
  }

  // Hard restriction: Dedicated SCME Cloud SQL security boundary (exclusive to secrets management)
  if (input.deploymentCategory === 'scme_secrets_management') {
    if (input.databaseProvider !== 'cloud_sql_postgres') {
      violations.push(
        'SCME_REQUIRES_DEDICATED_CLOUD_SQL: SCME requires its own dedicated Google Cloud SQL PostgreSQL 17 instance (Supabase fallback is prohibited).'
      );
    }
    if (input.databaseStrategy !== 'dedicated_scme_cloud_sql_instance') {
      violations.push(
        'SCME_STRATEGY_MISMATCH: SCME requires strategy dedicated_scme_cloud_sql_instance.'
      );
    }
    if (dbName !== CANONICAL_SCME_CLOUD_SQL_CONFIG.canonicalDatabaseName) {
      violations.push(
        `SCME_DATABASE_NAME_REQUIRED: SCME must use dedicated database '${CANONICAL_SCME_CLOUD_SQL_CONFIG.canonicalDatabaseName}' (got '${dbName}').`
      );
    }
    if (
      CANONICAL_SCME_CLOUD_SQL_CONFIG.prohibitedSharedInstanceNames.includes(instanceName) ||
      (instanceName && !SCME_INSTANCE_RE.test(instanceName))
    ) {
      violations.push(
        `SCME_SHARED_CLOUD_SQL_INSTANCE_PROHIBITED: Instance '${instanceName}' is not a dedicated SCME Cloud SQL instance. SCME must not share Curriculum Flow or central Cloud SQL instances.`
      );
    }
    if (projectId && projectId !== CANONICAL_SCME_CLOUD_SQL_CONFIG.authoritativeGcpProjectId) {
      violations.push(
        `SCME_PROJECT_MISMATCH: Dedicated SCME Cloud SQL must reside in authoritative project '${CANONICAL_SCME_CLOUD_SQL_CONFIG.authoritativeGcpProjectId}'.`
      );
    }
    if (region && region !== CANONICAL_SCME_CLOUD_SQL_CONFIG.authoritativeRegion) {
      violations.push(
        `SCME_REGION_MISMATCH: Dedicated SCME Cloud SQL must reside in authoritative region '${CANONICAL_SCME_CLOUD_SQL_CONFIG.authoritativeRegion}'.`
      );
    }
  } else if (
    input.databaseProvider === 'cloud_sql_postgres' &&
    (instanceName === CANONICAL_SCME_CLOUD_SQL_CONFIG.proposedInstanceName ||
      SCME_INSTANCE_RE.test(instanceName) ||
      dbName === CANONICAL_SCME_CLOUD_SQL_CONFIG.canonicalDatabaseName)
  ) {
    violations.push(
      `NON_SCME_WORKLOAD_ON_SCME_INSTANCE_PROHIBITED: Workload category '${input.deploymentCategory}' cannot share the dedicated SCME Cloud SQL instance ('${instanceName}') or '${CANONICAL_SCME_CLOUD_SQL_CONFIG.canonicalDatabaseName}' database.`
    );
  }

  if (input.deploymentCategory === 'curriculum_flow_standalone_school') {
    if (input.databaseStrategy === 'shared_schema_isolated') {
      violations.push(
        'STANDALONE_SCHOOL_REQUIRES_ISOLATED_DATABASE: Standalone Curriculum Flow school instances require dedicated database isolation, not shared_schema_isolated.'
      );
    }
    if (env === 'production' && input.databaseProvider === 'standard_postgres') {
      violations.push(
        'PRODUCTION_STANDALONE_SCHOOL_REQUIRES_APPROVED_PROVIDER: Production standalone schools must use approved Cloud SQL or Supabase dedicated allocation.'
      );
    }
  }

  if (input.deploymentCategory === 'customer_owned_standalone_school') {
    if (input.databaseProvider !== 'cloud_sql_postgres') {
      violations.push(
        'CUSTOMER_OWNED_SCHOOL_REQUIRES_CLOUD_SQL: Customer-owned GCP project standalone schools require cloud_sql_postgres.'
      );
    }
    if (input.databaseStrategy !== 'dedicated_customer_gcp_project') {
      violations.push(
        'CUSTOMER_OWNED_SCHOOL_STRATEGY_MISMATCH: Customer-owned standalone school requires strategy dedicated_customer_gcp_project.'
      );
    }
    if (projectId === CANONICAL_CLOUD_SQL_CONFIG.authoritativeGcpProjectId) {
      violations.push(
        'CUSTOMER_OWNED_PROJECT_CONFLICT: Customer-owned standalone school cannot target the central EastForte platform GCP project.'
      );
    }
    if (input.customerProjectApproved !== true) {
      violations.push(
        'CUSTOMER_PROJECT_APPROVAL_REQUIRED: Customer-owned GCP project deployments require explicit customer project approval.'
      );
    }
  }

  if (input.deploymentCategory === 'eastforte_organisational_project') {
    if (input.databaseProvider !== 'cloud_sql_postgres') {
      violations.push(
        'ORGANISATIONAL_PROJECT_REQUIRES_CLOUD_SQL: EastForte organisational project allocation targets corporate Cloud SQL PostgreSQL 17.'
      );
    }
    if (input.databaseStrategy !== 'organisational_dedicated_database') {
      violations.push(
        'ORGANISATIONAL_PROJECT_REQUIRES_SEPARATE_STRATEGY: EastForte organisational projects require strategy organisational_dedicated_database.'
      );
    }
  }

  return {
    allowed: violations.length === 0,
    deploymentCategory: CANONICAL_DEPLOYMENT_CATEGORIES.includes(input.deploymentCategory)
      ? input.deploymentCategory
      : null,
    effectiveProvider: violations.length === 0 ? input.databaseProvider : null,
    violations
  };
}

// ============================================================================
// DB-05: Cloud SQL Instance Reconciliation Engine
// ============================================================================

export type CloudSqlReconciliationStatus =
  | 'COMPLIANT_EXISTING_INSTANCE'
  | 'EXISTING_REQUIRES_NON_DESTRUCTIVE_RECONCILIATION'
  | 'EXISTING_REQUIRES_PRIVILEGED_MODIFICATION'
  | 'CONFLICTING_OR_UNSAFE_INSTANCE'
  | 'MISSING_INSTANCE';

export interface ObservedCloudSqlInstance {
  readonly exists: boolean;
  readonly instanceName: string;
  readonly projectId: string;
  readonly region: string;
  readonly databaseVersion: string;
  readonly availabilityType: 'REGIONAL' | 'ZONAL' | string;
  readonly backupEnabled: boolean;
  readonly retainedBackupsCount: number;
  readonly pointInTimeRecoveryEnabled: boolean;
  readonly deletionProtectionEnabled: boolean;
  readonly storageType: 'PD_SSD' | 'PD_HDD' | string;
  readonly storageSizeGb: number;
  readonly storageAutoResize: boolean;
  readonly sslMode: 'ENCRYPTED_ONLY' | 'TRUSTED_CLIENT_CERTIFICATE_REQUIRED' | 'ALLOW_UNENCRYPTED_AND_ENCRYPTED' | string;
  readonly publicIpEnabled: boolean;
  readonly privateNetworkConfigured: boolean;
  readonly maintenanceWindowConfigured: boolean;
  readonly authorizedServiceIdentities: readonly string[];
}

export interface ExpectedCloudSqlPolicy {
  readonly expectedInstanceName: string;
  readonly expectedProjectId: string;
  readonly expectedRegion: string;
  readonly requiredDatabaseVersion?: 'POSTGRES_17';
  readonly requireRegionalHa?: boolean;
  readonly minRetainedBackupsCount?: number;
  readonly minStorageSizeGb?: number;
  readonly allowPublicIpWithEncryptedProxyOnly?: boolean;
  readonly requiredServiceIdentities?: readonly string[];
}

export interface CloudSqlReconciliationFinding {
  readonly check: string;
  readonly severity: 'CONFLICTING_OR_UNSAFE' | 'PRIVILEGED_MODIFICATION' | 'NON_DESTRUCTIVE_RECONCILIATION';
  readonly message: string;
}

export interface CloudSqlReconciliationResult {
  readonly status: CloudSqlReconciliationStatus;
  readonly instanceName: string;
  readonly projectId: string;
  readonly requiresHumanAndPiamApproval: boolean;
  readonly autoRecreatePermitted: false;
  readonly autoDeletePermitted: false;
  readonly namingDiscrepancyRecorded: boolean;
  readonly findings: readonly CloudSqlReconciliationFinding[];
}

export function reconcileCloudSqlInstance(
  observed: ObservedCloudSqlInstance | null,
  policy: ExpectedCloudSqlPolicy
): CloudSqlReconciliationResult {
  const namingDiscrepancyRecorded =
    policy.expectedInstanceName === CANONICAL_CLOUD_SQL_CONFIG.recordedInstanceNameDiscrepancy.legacyDeploymentScriptName ||
    policy.expectedInstanceName === CANONICAL_CLOUD_SQL_CONFIG.recordedInstanceNameDiscrepancy.phase1ArchitectureDocName;

  if (!observed || !observed.exists) {
    return {
      status: 'MISSING_INSTANCE',
      instanceName: policy.expectedInstanceName,
      projectId: policy.expectedProjectId,
      requiresHumanAndPiamApproval: true,
      autoRecreatePermitted: false,
      autoDeletePermitted: false,
      namingDiscrepancyRecorded,
      findings: [
        {
          check: 'instance_exists',
          severity: 'PRIVILEGED_MODIFICATION',
          message: `Cloud SQL instance '${policy.expectedInstanceName}' does not exist in project '${policy.expectedProjectId}'; creation requires explicit PIAM + human approval.`
        }
      ]
    };
  }

  const findings: CloudSqlReconciliationFinding[] = [];
  const reqVersion = policy.requiredDatabaseVersion ?? 'POSTGRES_17';
  const reqHa = policy.requireRegionalHa ?? true;
  const minBackups = policy.minRetainedBackupsCount ?? CANONICAL_CLOUD_SQL_CONFIG.minRetainedBackupsCount;
  const minStorageGb = policy.minStorageSizeGb ?? 50;

  // Conflicting / unsafe checks (immutable identity, project, region, engine major version, insecure SSL)
  if (observed.instanceName !== policy.expectedInstanceName) {
    findings.push({
      check: 'instance_identity',
      severity: 'CONFLICTING_OR_UNSAFE',
      message: `Observed instance '${observed.instanceName}' does not match expected '${policy.expectedInstanceName}'.`
    });
  }
  if (observed.projectId !== policy.expectedProjectId) {
    findings.push({
      check: 'gcp_project_ownership',
      severity: 'CONFLICTING_OR_UNSAFE',
      message: `Observed project '${observed.projectId}' does not match expected '${policy.expectedProjectId}'.`
    });
  }
  if (observed.region !== policy.expectedRegion) {
    findings.push({
      check: 'region',
      severity: 'CONFLICTING_OR_UNSAFE',
      message: `Observed region '${observed.region}' does not match expected '${policy.expectedRegion}'.`
    });
  }
  if (observed.databaseVersion !== reqVersion) {
    findings.push({
      check: 'postgresql_version',
      severity: 'CONFLICTING_OR_UNSAFE',
      message: `Observed database version '${observed.databaseVersion}' does not match required '${reqVersion}'.`
    });
  }
  if (
    observed.sslMode !== 'ENCRYPTED_ONLY' &&
    observed.sslMode !== 'TRUSTED_CLIENT_CERTIFICATE_REQUIRED'
  ) {
    findings.push({
      check: 'ssl_enforcement',
      severity: 'CONFLICTING_OR_UNSAFE',
      message: `Cloud SQL SSL mode '${observed.sslMode}' permits unencrypted connections; ENCRYPTED_ONLY or TRUSTED_CLIENT_CERTIFICATE_REQUIRED is mandatory.`
    });
  }
  if (!observed.privateNetworkConfigured && observed.publicIpEnabled && !policy.allowPublicIpWithEncryptedProxyOnly) {
    findings.push({
      check: 'network_connectivity',
      severity: 'CONFLICTING_OR_UNSAFE',
      message: 'Cloud SQL instance exposes public IP without private network configuration or explicit encrypted-proxy policy.'
    });
  }

  // Privileged modification checks (HA topology, deletion protection, storage engine, IAM service identities)
  if (reqHa && observed.availabilityType !== 'REGIONAL') {
    findings.push({
      check: 'regional_high_availability',
      severity: 'PRIVILEGED_MODIFICATION',
      message: `Availability type is '${observed.availabilityType}'; REGIONAL HA is required for production.`
    });
  }
  if (!observed.deletionProtectionEnabled) {
    findings.push({
      check: 'deletion_protection',
      severity: 'PRIVILEGED_MODIFICATION',
      message: 'Deletion protection is disabled; enabling deletionProtection is mandatory.'
    });
  }
  if (observed.storageType !== 'PD_SSD') {
    findings.push({
      check: 'storage_type',
      severity: 'PRIVILEGED_MODIFICATION',
      message: `Storage type '${observed.storageType}' is not PD_SSD.`
    });
  }
  if (observed.storageSizeGb < minStorageGb) {
    findings.push({
      check: 'storage_size',
      severity: 'PRIVILEGED_MODIFICATION',
      message: `Storage size ${observed.storageSizeGb}GB is below minimum ${minStorageGb}GB.`
    });
  }
  const expectedIdentities = policy.requiredServiceIdentities ?? [];
  const observedIdentities = new Set(observed.authorizedServiceIdentities.map(s => s.toLowerCase()));
  for (const sa of expectedIdentities) {
    if (!observedIdentities.has(sa.toLowerCase())) {
      findings.push({
        check: 'authorized_service_identities',
        severity: 'PRIVILEGED_MODIFICATION',
        message: `Required least-privilege service identity '${sa}' is not authorized on instance '${observed.instanceName}'.`
      });
    }
  }

  // Non-destructive reconciliation checks (backup retention, PITR, auto-resize, maintenance window)
  if (!observed.backupEnabled || observed.retainedBackupsCount < minBackups) {
    findings.push({
      check: 'backup_configuration',
      severity: 'NON_DESTRUCTIVE_RECONCILIATION',
      message: `Automated backups must be enabled with >= ${minBackups} retained backups (observed enabled=${observed.backupEnabled}, count=${observed.retainedBackupsCount}).`
    });
  }
  if (!observed.pointInTimeRecoveryEnabled) {
    findings.push({
      check: 'point_in_time_recovery',
      severity: 'NON_DESTRUCTIVE_RECONCILIATION',
      message: 'Point-in-time recovery (PITR / WAL archiving) is disabled.'
    });
  }
  if (!observed.storageAutoResize) {
    findings.push({
      check: 'storage_auto_resize',
      severity: 'NON_DESTRUCTIVE_RECONCILIATION',
      message: 'Storage auto-increase is disabled.'
    });
  }
  if (!observed.maintenanceWindowConfigured) {
    findings.push({
      check: 'maintenance_configuration',
      severity: 'NON_DESTRUCTIVE_RECONCILIATION',
      message: 'Explicit maintenance window is not configured.'
    });
  }

  let status: CloudSqlReconciliationStatus = 'COMPLIANT_EXISTING_INSTANCE';
  if (findings.some(f => f.severity === 'CONFLICTING_OR_UNSAFE')) {
    status = 'CONFLICTING_OR_UNSAFE_INSTANCE';
  } else if (findings.some(f => f.severity === 'PRIVILEGED_MODIFICATION')) {
    status = 'EXISTING_REQUIRES_PRIVILEGED_MODIFICATION';
  } else if (findings.some(f => f.severity === 'NON_DESTRUCTIVE_RECONCILIATION')) {
    status = 'EXISTING_REQUIRES_NON_DESTRUCTIVE_RECONCILIATION';
  }

  return {
    status,
    instanceName: observed.instanceName,
    projectId: observed.projectId,
    requiresHumanAndPiamApproval:
      status === 'EXISTING_REQUIRES_PRIVILEGED_MODIFICATION' ||
      status === 'CONFLICTING_OR_UNSAFE_INSTANCE',
    autoRecreatePermitted: false,
    autoDeletePermitted: false,
    namingDiscrepancyRecorded,
    findings
  };
}
