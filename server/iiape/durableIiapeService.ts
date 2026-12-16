import { createHash, randomUUID } from 'node:crypto';
import type { DatabasePool } from '../db/postgres';
import { applyControlPlaneContextIfConfigured } from '../db/tenantContext';
import { inTransaction } from '../db/postgres';
import type {
  DatabaseIsolationModel,
  DatabaseProviderChoice,
  DurableIiapeProfileRecord
} from '../../packages/shared-types/src/fourUnitIntegration';
import type {
  ArchitectureLifecycleState,
  DeploymentTargetOption,
  IIAPEAssessmentRequest,
  InstanceArchitectureProfile
} from '../../src/types/iiapEngine';
import { validateProjectCreationRequest } from '../../src/services/iiapEngineService';
import { composeSchoolApplicationProvisioning } from '../../src/data/provisioningCompositionEngine';
import type {
  CampusLogisticsCapabilityId,
  CanonicalFeatureOrFoundationId,
  CanonicalFeatureSuiteId,
  ProvisioningCompositionResult
} from '../../packages/shared-types/src/canonicalSchoolFeatureArchitecture';

export class IiapeServiceError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus = 400,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'IiapeServiceError';
  }
}

export interface EvaluateDurableIiapeInput extends IIAPEAssessmentRequest {
  onboardingApplicationId?: string | null;
  applicationFamily?: 'app_curriculum_flow' | 'app_curriculum_server';
  selectedSuites?: CanonicalFeatureSuiteId[];
  selectedFeatures?: CanonicalFeatureOrFoundationId[];
  selectedChildCapabilities?: CampusLogisticsCapabilityId[];
  customerOwnedDatabaseRequested?: boolean;
  actorIdentity?: string;
}

export interface DatabaseArchitecturePolicyDecision {
  databaseProvider: DatabaseProviderChoice;
  databaseIsolationModel: DatabaseIsolationModel;
  databaseStrategy: InstanceArchitectureProfile['databaseStrategy'];
  connectionBudget: number;
  backupAndRecoveryPolicy: string;
  migrationStrategy: string;
  credentialStrategy: string;
  rationale: string;
}

/**
 * Computes a deterministic SHA-256 hash over the canonical feature composition
 * so any post-approval feature or suite modification is detected fail-closed.
 */
export function computeCanonicalCompositionHash(composition: {
  applicationId: string;
  selectedSuites?: readonly string[];
  resolvedCanonicalFeatures: readonly string[];
  resolvedChildCapabilities?: readonly string[];
}): string {
  const canonical = JSON.stringify({
    applicationId: composition.applicationId,
    selectedSuites: [...(composition.selectedSuites ?? [])].sort(),
    resolvedCanonicalFeatures: [...composition.resolvedCanonicalFeatures].sort(),
    resolvedChildCapabilities: [...(composition.resolvedChildCapabilities ?? [])].sort()
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Authoritative Database Architecture Selection Policy (Unit 2.5):
 *  - Shared deployments ALWAYS use Supabase PostgreSQL (`supabase_postgresql`) with RLS.
 *    Cloud SQL is NEVER provisioned for a shared deployment.
 *  - Dedicated / standalone deployments select Cloud SQL PostgreSQL (`cloud_sql_postgresql`)
 *    or approved customer-owned PostgreSQL only when explicitly required by the approved architecture.
 */
export function resolveDatabaseArchitecturePolicy(input: {
  deploymentTarget: DeploymentTargetOption;
  requiresDedicatedDatabase: boolean;
  expectedStudents: number;
  expectedConcurrentUsers: number;
  securityTier: 'standard' | 'strict' | 'sovereign';
  customerOwnedDatabaseRequested?: boolean;
}): DatabaseArchitecturePolicyDecision {
  const isSharedDeployment =
    input.deploymentTarget === 'shared_application_infrastructure' &&
    !input.requiresDedicatedDatabase &&
    input.securityTier !== 'sovereign';

  if (isSharedDeployment) {
    const connectionBudget = Math.max(10, Math.min(40, Math.ceil((input.expectedConcurrentUsers || 50) / 10) + 10));
    return {
      databaseProvider: 'supabase_postgresql',
      databaseIsolationModel: 'shared_database_rls',
      databaseStrategy: 'shared_schema_multitenant',
      connectionBudget,
      backupAndRecoveryPolicy: 'Central Supabase PostgreSQL PITR + daily encrypted snapshots governed by Disaster Recovery Engine.',
      migrationStrategy: 'Central forward-only SQL migrations executed exclusively by PostgreSQL Migration Engine (server/db/migrations.ts).',
      credentialStrategy: 'Runtime least-privilege curriculum_runtime role via CS-SCME; tenant isolation via FORCE ROW LEVEL SECURITY.',
      rationale: 'Shared school deployment assigned to Supabase PostgreSQL default central provider with tenant RLS isolation (no Cloud SQL created).'
    };
  }

  if (input.customerOwnedDatabaseRequested && input.deploymentTarget === 'dedicated_gcp_project') {
    return {
      databaseProvider: 'customer_owned_postgresql',
      databaseIsolationModel: 'customer_owned_database',
      databaseStrategy: 'dedicated_cloud_sql_instance',
      connectionBudget: Math.max(40, Math.min(200, Math.ceil((input.expectedConcurrentUsers || 200) / 5) + 25)),
      backupAndRecoveryPolicy: 'Customer-owned automated backups + Curriculum Server DR verification checks.',
      migrationStrategy: 'Controlled migration execution via PostgreSQL Migration Engine with customer-approved maintenance window.',
      credentialStrategy: 'Dedicated customer-scoped secrets managed through CS-SCME with Private Service Access.',
      rationale: 'Approved standalone customer-owned database infrastructure with dedicated credentials and governance.'
    };
  }

  const isStandaloneDedicatedInstance =
    input.deploymentTarget === 'dedicated_gcp_project' ||
    input.securityTier === 'sovereign' ||
    input.expectedStudents > 3000;

  if (isStandaloneDedicatedInstance) {
    const connectionBudget = Math.max(50, Math.min(250, Math.ceil((input.expectedConcurrentUsers || 250) / 4) + 30));
    return {
      databaseProvider: 'cloud_sql_postgresql',
      databaseIsolationModel: 'dedicated_cloud_sql_instance',
      databaseStrategy: 'dedicated_cloud_sql_instance',
      connectionBudget,
      backupAndRecoveryPolicy: 'Dedicated Cloud SQL automated PITR backups, cross-region failover readiness, and DR verification.',
      migrationStrategy: 'Dedicated instance schema migrations via PostgreSQL Migration Engine (separate from DB provisioning).',
      credentialStrategy: 'Dedicated per-instance IAM/CS-SCME credentials over curriculum-server-vpc Private Service Access.',
      rationale: 'Approved dedicated/standalone architecture assigned to dedicated Cloud SQL PostgreSQL instance (requires PIAM/CS-IIME approval).'
    };
  }

  const connectionBudget = Math.max(20, Math.min(100, Math.ceil((input.expectedConcurrentUsers || 150) / 6) + 15));
  return {
    databaseProvider: 'cloud_sql_postgresql',
    databaseIsolationModel: input.requiresDedicatedDatabase ? 'dedicated_database' : 'dedicated_schema_isolated',
    databaseStrategy: 'dedicated_postgres_schema',
    connectionBudget,
    backupAndRecoveryPolicy: 'Managed Cloud SQL PostgreSQL automated daily snapshots + PITR verification.',
    migrationStrategy: 'PostgreSQL Migration Engine forward-only migrations with per-tenant isolation verification.',
    credentialStrategy: 'CS-SCME least-privilege database role over existing curriculum-server-vpc Private Service Access.',
    rationale: 'Dedicated Cloud Run / high-concurrency workload assigned to approved Cloud SQL PostgreSQL dedicated database/schema isolation.'
  };
}

function mapProfileRow(row: Record<string, unknown>): DurableIiapeProfileRecord {
  return {
    id: String(row.id),
    onboardingApplicationId: row.onboarding_application_id ? String(row.onboarding_application_id) : null,
    customerId: String(row.customer_id),
    institutionName: String(row.institution_name),
    instanceType: row.instance_type as DurableIiapeProfileRecord['instanceType'],
    applicationFamily: String(row.application_family),
    currentVersion: Number(row.current_version || 1),
    lifecycleState: row.lifecycle_state as ArchitectureLifecycleState,
    deploymentTarget: String(row.deployment_target),
    databaseProvider: row.database_provider as DatabaseProviderChoice,
    databaseIsolationModel: row.database_isolation_model as DatabaseIsolationModel,
    connectionBudget: Number(row.connection_budget || 15),
    compositionHash: String(row.composition_hash),
    profileSnapshot: (row.profile_snapshot_json && typeof row.profile_snapshot_json === 'object'
      ? row.profile_snapshot_json
      : {}) as Record<string, unknown>,
    approvedBy: row.approved_by ? String(row.approved_by) : null,
    approvedAt: row.approved_at ? new Date(String(row.approved_at)).toISOString() : null,
    createdAt: row.created_at ? new Date(String(row.created_at)).toISOString() : new Date().toISOString(),
    updatedAt: row.updated_at ? new Date(String(row.updated_at)).toISOString() : new Date().toISOString()
  };
}

export class DurableIiapeService {
  constructor(private readonly pool: DatabasePool) {}

  /**
   * Evaluates school architecture via IIAPE + canonical 15-feature ProvisioningCompositionEngine
   * and persists a durable versioned profile (`v1`, `system_recommended`).
   */
  async evaluateAndCreateProfile(input: EvaluateDurableIiapeInput): Promise<{
    profile: DurableIiapeProfileRecord;
    composition: ProvisioningCompositionResult;
  }> {
    validateProjectCreationRequest(input);

    const applicationId = input.applicationFamily ?? 'app_curriculum_flow';
    const selectedSuites = input.selectedSuites ?? [];
    const selectedFeatures = input.selectedFeatures ?? ['school_administration', 'student_guardian_management'];
    const selectedChildCapabilities = input.selectedChildCapabilities ?? [];

    const compositionModel =
      selectedSuites.length > 0 && selectedFeatures.length > 0
        ? 'application_plus_suites_and_features'
        : selectedSuites.length > 0
          ? 'application_plus_suites'
          : selectedFeatures.length > 0
            ? 'application_plus_features'
            : 'application_only';

    const composition = composeSchoolApplicationProvisioning({
      applicationId,
      compositionModel,
      selectedSuites,
      selectedFeatures,
      campusLogisticsCapabilities: selectedChildCapabilities,
      resolveLegacyAliases: false
    });

    if (!composition.valid) {
      throw new IiapeServiceError(
        'COMPOSITION_INVALID',
        `Canonical feature composition failed: ${composition.errors.join('; ')}`,
        422,
        { errors: composition.errors, warnings: composition.migrationWarnings }
      );
    }

    let deploymentTarget: DeploymentTargetOption = 'shared_application_infrastructure';
    let cpu = '1 vCPU';
    let memory = '2 GiB';
    let minInstances = 0;
    let maxInstances = 4;

    if (input.securityTier === 'sovereign' || input.expectedStudents > 4000) {
      deploymentTarget = 'dedicated_gcp_project';
      cpu = '4 vCPU';
      memory = '8 GiB';
      minInstances = 1;
      maxInstances = 10;
    } else if (input.requiresDedicatedDatabase || input.expectedConcurrentUsers > 150) {
      deploymentTarget = 'dedicated_cloud_run_service';
      cpu = '2 vCPU';
      memory = '4 GiB';
      minInstances = 1;
      maxInstances = 8;
    }

    if (input.requestedDeploymentTarget) {
      deploymentTarget = input.requestedDeploymentTarget;
    }

    // Hard safety invariant: NEVER create a separate GCP project for a shared deployment.
    if (deploymentTarget === 'shared_application_infrastructure' && input.createProject === true) {
      throw new IiapeServiceError(
        'SHARED_DEPLOYMENT_PROJECT_FORBIDDEN',
        'A separate GCP project cannot be created for a shared school deployment.',
        400
      );
    }

    const dbPolicy = resolveDatabaseArchitecturePolicy({
      deploymentTarget,
      requiresDedicatedDatabase: input.requiresDedicatedDatabase,
      expectedStudents: input.expectedStudents,
      expectedConcurrentUsers: input.expectedConcurrentUsers,
      securityTier: input.securityTier,
      customerOwnedDatabaseRequested: input.customerOwnedDatabaseRequested
    });

    // Hard safety invariant: NEVER assign Cloud SQL to a shared Supabase deployment.
    if (
      deploymentTarget === 'shared_application_infrastructure' &&
      !input.requiresDedicatedDatabase &&
      dbPolicy.databaseProvider === 'cloud_sql_postgresql'
    ) {
      throw new IiapeServiceError(
        'SHARED_DEPLOYMENT_CLOUD_SQL_FORBIDDEN',
        'Cloud SQL must not be assigned to a shared Supabase deployment.',
        400
      );
    }

    const compositionHash = computeCanonicalCompositionHash({
      applicationId,
      selectedSuites,
      resolvedCanonicalFeatures: composition.resolvedInstallOrder,
      resolvedChildCapabilities: composition.resolvedCampusLogisticsCapabilities
    });

    const profileId = randomUUID();
    const nowIso = new Date().toISOString();
    const snapshot: Record<string, unknown> = {
      profileId,
      customerId: input.customerId,
      customerName: input.customerName,
      instanceType: input.instanceType,
      applicationFamily: applicationId,
      selectedSuites,
      selectedFeatures,
      selectedChildCapabilities,
      resolvedCanonicalFeatures: composition.resolvedInstallOrder,
      resolvedChildCapabilities: composition.resolvedCampusLogisticsCapabilities,
      legacyCapabilities: composition.builderConfiguration?.enabledCapabilities ?? [],
      compositionHash,
      deploymentTarget,
      createProject: input.createProject === true,
      projectId: input.projectId ?? null,
      parentOrganizationId: input.parentOrganizationId ?? null,
      parentFolderId: input.parentFolderId ?? null,
      databaseProvider: dbPolicy.databaseProvider,
      databaseIsolationModel: dbPolicy.databaseIsolationModel,
      databaseStrategy: dbPolicy.databaseStrategy,
      connectionBudget: dbPolicy.connectionBudget,
      backupAndRecoveryPolicy: dbPolicy.backupAndRecoveryPolicy,
      migrationStrategy: dbPolicy.migrationStrategy,
      credentialStrategy: dbPolicy.credentialStrategy,
      storageStrategy: input.dataVolumeGb > 50 ? 'dedicated_regional_bucket' : 'shared_bucket_partition',
      authModel: 'sirat_school_instance_v1',
      domainStrategy: input.requiresCustomDomain ? 'custom_sch_ng_domain' : 'subdomain_multitenant',
      resourceAllocation: { cpu, memory, minInstances, maxInstances },
      securityProfile: input.securityTier === 'strict' ? 'strict_pci_dss_iso27001' : input.securityTier === 'sovereign' ? 'sovereign_air_gapped' : 'standard_saas_tls',
      networkingRequirements: {
        vpcConnector: dbPolicy.databaseProvider !== 'supabase_postgresql' || input.securityTier !== 'standard',
        staticIp: false,
        privateServiceConnect: dbPolicy.databaseProvider !== 'supabase_postgresql'
      },
      rationale: dbPolicy.rationale,
      evaluatedAt: nowIso
    };

    const profile = await inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, input.actorIdentity || 'iiape-service');
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO production.iiape_architecture_profiles (
           id, onboarding_application_id, customer_id, institution_name, instance_type,
           application_family, current_version, lifecycle_state, deployment_target,
           database_provider, database_isolation_model, connection_budget,
           composition_hash, profile_snapshot_json
         ) VALUES ($1, $2, $3, $4, $5, $6, 1, 'system_recommended', $7, $8, $9, $10, $11, $12::jsonb)
         RETURNING *`,
        [
          profileId,
          input.onboardingApplicationId ?? null,
          input.customerId,
          input.customerName,
          input.instanceType,
          applicationId,
          deploymentTarget,
          dbPolicy.databaseProvider,
          dbPolicy.databaseIsolationModel,
          dbPolicy.connectionBudget,
          compositionHash,
          JSON.stringify(snapshot)
        ]
      );

      await client.query(
        `INSERT INTO production.iiape_profile_versions (
           profile_id, version_number, lifecycle_state, database_provider,
           database_isolation_model, composition_hash, profile_snapshot_json,
           change_reason, actor_identity
         ) VALUES ($1, 1, 'system_recommended', $2, $3, $4, $5::jsonb, $6, $7)`,
        [
          profileId,
          dbPolicy.databaseProvider,
          dbPolicy.databaseIsolationModel,
          compositionHash,
          JSON.stringify(snapshot),
          'Initial IIAPE architecture evaluation',
          input.actorIdentity || input.customerId
        ]
      );

      if (input.onboardingApplicationId) {
        await client.query(
          `UPDATE production.customer_onboarding_applications
           SET iiape_profile_id = $2,
               iiape_profile_version = 1,
               canonical_composition_json = $3::jsonb,
               composition_hash = $4,
               updated_at = now()
           WHERE id = $1`,
          [
            input.onboardingApplicationId,
            profileId,
            JSON.stringify({
              resolvedFeatureOrder: composition.resolvedInstallOrder,
              activeCampusLogisticsCapabilities: composition.resolvedCampusLogisticsCapabilities,
              legacyEnabledCapabilities: composition.builderConfiguration?.enabledCapabilities ?? []
            }),
            compositionHash
          ]
        );
      }

      return mapProfileRow(res.rows[0]);
    });

    return { profile, composition };
  }

  /**
   * Customer submits/confirms the recommended profile (`system_recommended` / `revised` -> `customer_requested`).
   */
  async markCustomerRequested(
    profileId: string,
    customerId: string
  ): Promise<DurableIiapeProfileRecord> {
    return inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, customerId);
      const found = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.iiape_architecture_profiles WHERE id = $1 FOR UPDATE`,
        [profileId]
      );
      const row = found.rows[0];
      if (!row) {
        throw new IiapeServiceError('IIAPE_PROFILE_NOT_FOUND', 'Architecture profile not found.', 404);
      }
      if (String(row.customer_id) !== customerId) {
        throw new IiapeServiceError('FORBIDDEN', 'Profile belongs to a different customer.', 403);
      }
      if (!['draft', 'system_recommended', 'revised'].includes(String(row.lifecycle_state))) {
        throw new IiapeServiceError(
          'INVALID_PROFILE_TRANSITION',
          `Cannot request approval from lifecycle state '${row.lifecycle_state}'.`,
          409
        );
      }

      const updated = await client.query<Record<string, unknown>>(
        `UPDATE production.iiape_architecture_profiles
         SET lifecycle_state = 'customer_requested', updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [profileId]
      );
      return mapProfileRow(updated.rows[0]);
    });
  }

  /**
   * Material revision creates an immutable new version (`version_number = current_version + 1`,
   * `lifecycle_state = 'revised'`) and invalidates any previously approved commercial entitlement
   * tied to the superseded version.
   */
  async reviseProfile(
    profileId: string,
    input: {
      actorIdentity: string;
      changeReason: string;
      selectedSuites?: CanonicalFeatureSuiteId[];
      selectedFeatures?: CanonicalFeatureOrFoundationId[];
      selectedChildCapabilities?: CampusLogisticsCapabilityId[];
      requestedDeploymentTarget?: DeploymentTargetOption;
      requiresDedicatedDatabase?: boolean;
      expectedStudents?: number;
      expectedConcurrentUsers?: number;
      securityTier?: 'standard' | 'strict' | 'sovereign';
    }
  ): Promise<DurableIiapeProfileRecord> {
    if (!input.changeReason?.trim()) {
      throw new IiapeServiceError('VALIDATION_FAILED', 'A revision reason is required.', 400);
    }
    return inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, input.actorIdentity);
      const found = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.iiape_architecture_profiles WHERE id = $1 FOR UPDATE`,
        [profileId]
      );
      const row = found.rows[0];
      if (!row) {
        throw new IiapeServiceError('IIAPE_PROFILE_NOT_FOUND', 'Architecture profile not found.', 404);
      }

      const prevSnap = (row.profile_snapshot_json || {}) as Record<string, unknown>;
      const applicationId = (String(row.application_family || 'app_curriculum_flow') as 'app_curriculum_flow' | 'app_curriculum_server');
      const selectedSuites = (input.selectedSuites ?? prevSnap.selectedSuites ?? []) as CanonicalFeatureSuiteId[];
      const selectedFeatures = (input.selectedFeatures ?? prevSnap.selectedFeatures ?? ['school_administration']) as CanonicalFeatureOrFoundationId[];
      const selectedChildCapabilities = (input.selectedChildCapabilities ?? prevSnap.selectedChildCapabilities ?? []) as CampusLogisticsCapabilityId[];

      const compositionModel =
        selectedSuites.length > 0 && selectedFeatures.length > 0
          ? 'application_plus_suites_and_features'
          : selectedSuites.length > 0
            ? 'application_plus_suites'
            : selectedFeatures.length > 0
              ? 'application_plus_features'
              : 'application_only';

      const composition = composeSchoolApplicationProvisioning({
        applicationId,
        compositionModel,
        selectedSuites,
        selectedFeatures,
        campusLogisticsCapabilities: selectedChildCapabilities,
        resolveLegacyAliases: false
      });
      if (!composition.valid) {
        throw new IiapeServiceError(
          'COMPOSITION_INVALID',
          `Revised feature composition failed: ${composition.errors.join('; ')}`,
          422
        );
      }

      const deploymentTarget = (input.requestedDeploymentTarget ?? row.deployment_target) as DeploymentTargetOption;
      const dbPolicy = resolveDatabaseArchitecturePolicy({
        deploymentTarget,
        requiresDedicatedDatabase: Boolean(
          input.requiresDedicatedDatabase ?? (row.database_provider !== 'supabase_postgresql')
        ),
        expectedStudents: input.expectedStudents ?? 500,
        expectedConcurrentUsers: input.expectedConcurrentUsers ?? 80,
        securityTier: input.securityTier ?? 'standard'
      });

      const nextVersion = Number(row.current_version || 1) + 1;
      const nextCompositionHash = computeCanonicalCompositionHash({
        applicationId,
        selectedSuites,
        resolvedCanonicalFeatures: composition.resolvedInstallOrder,
        resolvedChildCapabilities: composition.resolvedCampusLogisticsCapabilities
      });

      const nextSnap: Record<string, unknown> = {
        ...prevSnap,
        selectedSuites,
        selectedFeatures,
        selectedChildCapabilities,
        resolvedCanonicalFeatures: composition.resolvedInstallOrder,
        resolvedChildCapabilities: composition.resolvedCampusLogisticsCapabilities,
        legacyCapabilities: composition.builderConfiguration?.enabledCapabilities ?? [],
        compositionHash: nextCompositionHash,
        deploymentTarget,
        databaseProvider: dbPolicy.databaseProvider,
        databaseIsolationModel: dbPolicy.databaseIsolationModel,
        databaseStrategy: dbPolicy.databaseStrategy,
        connectionBudget: dbPolicy.connectionBudget,
        rationale: dbPolicy.rationale,
        revisedAt: new Date().toISOString(),
        revisionReason: input.changeReason.trim()
      };

      const updated = await client.query<Record<string, unknown>>(
        `UPDATE production.iiape_architecture_profiles
         SET current_version = $2,
             lifecycle_state = 'revised',
             deployment_target = $3,
             database_provider = $4,
             database_isolation_model = $5,
             connection_budget = $6,
             composition_hash = $7,
             profile_snapshot_json = $8::jsonb,
             approved_by = NULL,
             approved_at = NULL,
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [
          profileId,
          nextVersion,
          deploymentTarget,
          dbPolicy.databaseProvider,
          dbPolicy.databaseIsolationModel,
          dbPolicy.connectionBudget,
          nextCompositionHash,
          JSON.stringify(nextSnap)
        ]
      );

      await client.query(
        `INSERT INTO production.iiape_profile_versions (
           profile_id, version_number, lifecycle_state, database_provider,
           database_isolation_model, composition_hash, profile_snapshot_json,
           change_reason, actor_identity
         ) VALUES ($1, $2, 'revised', $3, $4, $5, $6::jsonb, $7, $8)`,
        [
          profileId,
          nextVersion,
          dbPolicy.databaseProvider,
          dbPolicy.databaseIsolationModel,
          nextCompositionHash,
          JSON.stringify(nextSnap),
          input.changeReason.trim(),
          input.actorIdentity
        ]
      );

      // Supersede any existing commercial proposals/entitlements bound to the older profile version
      await client.query(
        `UPDATE production.customer_commercial_entitlements
         SET agreement_status = 'superseded',
             entitlement_status = 'superseded',
             updated_at = now()
         WHERE iiape_profile_id = $1 AND iiape_profile_version < $2 AND entitlement_status <> 'revoked'`,
        [profileId, nextVersion]
      );

      if (row.onboarding_application_id) {
        await client.query(
          `UPDATE production.customer_onboarding_applications
           SET iiape_profile_version = $2,
               composition_hash = $3,
               canonical_composition_json = $4::jsonb,
               updated_at = now()
           WHERE id = $1`,
          [
            row.onboarding_application_id,
            nextVersion,
            nextCompositionHash,
            JSON.stringify({
              resolvedFeatureOrder: composition.resolvedInstallOrder,
              activeCampusLogisticsCapabilities: composition.resolvedCampusLogisticsCapabilities,
              legacyEnabledCapabilities: composition.builderConfiguration?.enabledCapabilities ?? []
            })
          ]
        );
      }

      return mapProfileRow(updated.rows[0]);
    });
  }

  /**
   * Approves an IIAPE architecture profile version (`customer_requested` / `system_recommended` -> `admin_approved`).
   */
  async approveProfile(
    profileId: string,
    approverIdentity: string
  ): Promise<DurableIiapeProfileRecord> {
    if (!approverIdentity?.trim()) {
      throw new IiapeServiceError('VALIDATION_FAILED', 'Approver identity is required.', 400);
    }
    return inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, approverIdentity);
      const found = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.iiape_architecture_profiles WHERE id = $1 FOR UPDATE`,
        [profileId]
      );
      const row = found.rows[0];
      if (!row) {
        throw new IiapeServiceError('IIAPE_PROFILE_NOT_FOUND', 'Architecture profile not found.', 404);
      }
      if (!['system_recommended', 'customer_requested', 'revised'].includes(String(row.lifecycle_state))) {
        throw new IiapeServiceError(
          'INVALID_PROFILE_TRANSITION',
          `Profile in state '${row.lifecycle_state}' cannot be approved.`,
          409
        );
      }

      const updated = await client.query<Record<string, unknown>>(
        `UPDATE production.iiape_architecture_profiles
         SET lifecycle_state = 'admin_approved',
             approved_by = $2,
             approved_at = now(),
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [profileId, approverIdentity.trim()]
      );

      if (row.onboarding_application_id) {
        await client.query(
          `UPDATE production.customer_onboarding_applications
           SET activation_status = CASE
                 WHEN activation_status = 'registration_received' THEN 'configuration_approved'
                 ELSE activation_status
               END,
               updated_at = now()
           WHERE id = $1`,
          [row.onboarding_application_id]
        );
      }

      return mapProfileRow(updated.rows[0]);
    });
  }

  async markProvisioned(profileId: string, expectedVersion: number): Promise<DurableIiapeProfileRecord> {
    return inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, 'feature-provisioning-orchestrator');
      const updated = await client.query<Record<string, unknown>>(
        `UPDATE production.iiape_architecture_profiles
         SET lifecycle_state = 'provisioned', updated_at = now()
         WHERE id = $1 AND current_version = $2 AND lifecycle_state = 'admin_approved'
         RETURNING *`,
        [profileId, expectedVersion]
      );
      if (!updated.rows[0]) {
        throw new IiapeServiceError(
          'IIAPE_PROFILE_VERSION_MISMATCH',
          'Cannot mark IIAPE profile provisioned: profile version mismatch or not admin_approved.',
          409
        );
      }
      return mapProfileRow(updated.rows[0]);
    });
  }

  async getProfileById(profileId: string): Promise<DurableIiapeProfileRecord | null> {
    return inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, 'iiape-read');
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.iiape_architecture_profiles WHERE id = $1`,
        [profileId]
      );
      return res.rows[0] ? mapProfileRow(res.rows[0]) : null;
    });
  }
}
