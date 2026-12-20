/**
 * Explicit Production Provisioning Dry-Run Mode (Section 15)
 *
 * Exercises the complete end-to-end school provisioning lifecycle inside the
 * authoritative FeatureProvisioningOrchestrator using disposable test tenants
 * and strictly isolated simulated infrastructure/Cloud Build/email adapters.
 *
 * SAFETY INVARIANTS:
 * - Zero live production infrastructure mutations (no GCP/Cloud SQL/Cloud Run/DNS/email calls).
 * - Explicitly distinguishes SIMULATED_SUCCESS from REAL_INFRA_UNVERIFIED and PROD_DEPLOY_UNVERIFIED.
 * - Fails closed if invoked with live production mutation flags enabled.
 */

import { pathToFileURL } from 'node:url';
import type { DatabasePool } from '../db/postgres';
import { FeatureProvisioningOrchestrator } from '../features/provisioningOrchestrator';
import {
  InMemorySchoolProvisioningLifecycleStore,
  resolveDeploymentTopologyForArchitecture,
  type SchoolProvisioningExecutionAdapters,
  type SchoolProvisioningLifecycleState
} from './schoolProvisioningLifecycle';
import { resolveDatabaseProviderForArchitecture } from '../../src/data/applicationInstanceConfiguration';
import type { SchoolProvisioningRequest } from '../../packages/shared-types/src/apiContracts';

export interface DryRunScenarioSummary {
  scenarioId: string;
  title: string;
  passed: boolean;
  executionMode: 'DRY_RUN_SIMULATED';
  finalState: SchoolProvisioningLifecycleState | 'REJECTED_AS_EXPECTED';
  tenantId: string | null;
  operationId: string | null;
  transitionsObserved: number;
  checkpointsVerified: string[];
  details: string;
}

export interface SchoolProvisioningDryRunReport {
  reportVersion: 1;
  executedAt: string;
  executionMode: 'DRY_RUN_SIMULATED';
  realInfrastructureVerified: false;
  productionDeploymentVerified: false;
  liveGcpResourcesCreated: false;
  verdictLabel:
    | 'SIMULATED_LIFECYCLE_PASSED_REAL_INFRA_UNVERIFIED'
    | 'SIMULATED_LIFECYCLE_FAILED';
  allScenariosPassed: boolean;
  scenarios: DryRunScenarioSummary[];
  honestDisclosure: string;
}

const SIMULATED_IMAGE_DIGEST =
  'europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-apps/curriculum-flow@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function createDryRunNoopPool(): DatabasePool {
  const pool: DatabasePool = {
    query: async () => {
      throw new Error('DRY_RUN_SAFETY_GUARD: Direct SQL execution against live database is disabled in dry-run mode.');
    },
    connect: async () => {
      throw new Error('DRY_RUN_SAFETY_GUARD: Live database connections are disabled in dry-run mode.');
    },
    end: async () => {},
    on: () => pool
  };
  return pool;
}

export function buildDisposableSchoolRequest(overrides?: {
  slug?: string;
  architecture?: 'shared_database' | 'dedicated_database' | 'dedicated_infrastructure';
  customerProjectId?: string;
  piamApprovalId?: string;
  paymentReference?: string;
  planReference?: string;
  priceReference?: string;
}): SchoolProvisioningRequest {
  const slug = overrides?.slug ?? 'dryrun-academy-disposable';
  const architecture = overrides?.architecture ?? 'shared_database';
  return {
    school: {
      name: `Disposable Dry-Run School (${slug})`,
      displayName: `Dry-Run Academy ${slug}`,
      shortName: 'DryRun',
      slug,
      schoolType: 'secondary',
      country: 'Nigeria',
      stateProvince: 'Lagos',
      city: 'Lagos',
      physicalAddress: '100 Dry-Run Verification Way, Lagos',
      officialContactEmail: `office@${slug}.dryrun.invalid`,
      telephone: '+2348000000000',
      preferredSilDisplayName: 'DryRun Intelligence'
    },
    configuration: {
      timeZone: 'Africa/Lagos',
      currency: 'NGN',
      language: 'en-NG',
      academicSession: '2026-2027',
      academicTermStructure: [
        { name: 'First Term', startMonth: 9, endMonth: 12 },
        { name: 'Second Term', startMonth: 1, endMonth: 4 },
        { name: 'Third Term', startMonth: 5, endMonth: 7 }
      ],
      educationLevels: ['Primary', 'Secondary'],
      gradingConfiguration: { maximumScore: 100 }
    },
    administrator: {
      fullName: 'Dry-Run Principal',
      email: `principal@${slug}.dryrun.invalid`
    },
    applicationId: 'app_curriculum_flow',
    architecture,
    templateId: 'school-standard',
    templateVersion: '1',
    enabledFeatures: ['feat_school_administration_identity'],
    commercial: {
      commercialModel: 'annual',
      planReference: overrides?.planReference ?? 'PLAN_SCHOOL_STANDARD',
      priceReference: overrides?.priceReference ?? 'PB-2026-Q4-PUB',
      priceBookVersionId: 'pbv_2026_q4_published',
      serviceId: 'PLAN_SCHOOL_STANDARD',
      currency: 'NGN',
      billingInterval: 'year',
      agreedAmountMinor: 120_000_00,
      paymentReference: overrides?.paymentReference
    },
    deployment: {
      requestedSubdomain: slug,
      customerProjectId: overrides?.customerProjectId,
      region: 'europe-west1',
      storageStrategy: 'platform_storage',
      piamApprovalId: overrides?.piamApprovalId
    }
  };
}

export function createSimulatedDryRunAdapters(options?: {
  failDeploymentOnce?: boolean;
  settledPaymentRefs?: Set<string>;
}): {
  adapters: SchoolProvisioningExecutionAdapters;
  counters: Record<string, number>;
} {
  const counters: Record<string, number> = {
    provisionDatabase: 0,
    runAndVerifyMigrations: 0,
    provisionStorage: 0,
    deployApplicationViaCloudBuild: 0,
    configureSchoolAndSil: 0,
    initializeSiratIdentity: 0,
    dispatchAdminInvitation: 0,
    verifyCommissioning: 0
  };
  let shouldFailDeploy = Boolean(options?.failDeploymentOnce);
  const settledRefs = options?.settledPaymentRefs ?? new Set(['PAY-DRYRUN-SETTLED-001', 'PAY-DRYRUN-SETTLED-002', 'PAY-DRYRUN-SETTLED-003']);

  const adapters: SchoolProvisioningExecutionAdapters = {
    commercial: {
      priceBookAuthority: {
        ensureHydrated: async () => {},
        resolveAuthoritativePublicPlanSelection: input => {
          if (input.expectedPriceBookVersionId && input.expectedPriceBookVersionId !== 'pbv_2026_q4_published') {
            throw new Error('PRICE_BOOK_VERSION_CHANGED: Published price book updated.');
          }
          if (input.clientSuppliedAmountNgn !== undefined && input.clientSuppliedAmountNgn !== 120_000) {
            throw new Error('CLIENT_PRICE_TAMPERING_DETECTED: Submitted price does not match authoritative Price Book.');
          }
          return {
            priceBookVersionId: 'pbv_2026_q4_published',
            versionCode: 'PB-2026-Q4-PUB',
            priceBookStatus: 'published',
            plan: { serviceId: 'PLAN_SCHOOL_STANDARD', planName: 'Curriculum Flow Standard' },
            authoritativeAmountNgn: 120_000
          };
        }
      },
      verifyBackendPayment: async input => {
        if (settledRefs.has(input.paymentReference)) {
          return {
            settled: true,
            provider: 'paystack_simulated',
            reference: input.paymentReference,
            settledAmountMinor: 120_000_00,
            currency: 'NGN',
            receiptNumber: `RCPT-${input.paymentReference}`
          };
        }
        return {
          settled: false,
          reference: input.paymentReference,
          reason: 'Simulated payment reference is not settled.'
        };
      },
      requirePaymentOrDeferredAuthorization: true
    },
    assessCfipre: async ({ operation }) => ({
      assessed: true,
      approved: true,
      assessmentId: `cfipre-dryrun-${operation.operationId.slice(0, 8)}`,
      eligibleFeatures: operation.request.enabledFeatures,
      templateId: operation.request.templateId,
      templateVersion: operation.request.templateVersion,
      assessedAt: new Date().toISOString()
    }),
    verifyPiam: async ({ operation, piamApprovalId }) => {
      const requiresDedicatedPiam = operation.architecture !== 'shared_database';
      if (requiresDedicatedPiam && !piamApprovalId) {
        return {
          required: true,
          approved: false,
          approvalId: null,
          approverIdentity: null,
          requesterApproverSeparated: false,
          verifiedAt: new Date().toISOString(),
          reason: 'Dedicated Cloud SQL / customer GCP provisioning requires an independent PIAM approval.'
        };
      }
      return {
        required: requiresDedicatedPiam,
        approved: true,
        approvalId: piamApprovalId ?? 'piam-policy-standard-shared',
        approverIdentity: 'piam-approver-dryrun@eastforte.invalid',
        requesterApproverSeparated: true,
        verifiedAt: new Date().toISOString()
      };
    },
    provisionDatabase: async ({ operation }) => {
      counters.provisionDatabase += 1;
      const provider = resolveDatabaseProviderForArchitecture(operation.architecture);
      return {
        architecture: operation.architecture,
        databaseProvider: provider,
        databaseName:
          operation.architecture === 'shared_database'
            ? 'postgres_shared_dryrun'
            : `cf_school_${operation.tenantId.replace(/-/g, '').slice(0, 12)}`,
        schemaName: 'production',
        host:
          provider === 'supabase_postgres'
            ? 'db.dryrun.supabase.invalid'
            : '/cloudsql/curious-subject-477114-e4:europe-west1:eastforte-schools-pg17',
        port: 5432,
        customerProjectId: operation.request.deployment?.customerProjectId ?? null,
        runtimeRoleName: `cf_runtime_${operation.tenantId.slice(0, 8)}`,
        secretManagerReference: `projects/curious-subject-477114-e4/secrets/dryrun-db-${operation.tenantId.slice(0, 8)}/versions/latest`,
        postgresqlMajorVersion: 17,
        connectionVerified: true,
        rlsForced: true,
        runtimeNonOwner: true,
        runtimeNoSuperuser: true,
        runtimeNoBypassRls: true,
        crossTenantIsolationVerified: true,
        scmeBoundaryIsolated: true,
        providerResourceId: `dryrun-db-res-${operation.tenantId.slice(0, 8)}`,
        verifiedAt: new Date().toISOString()
      };
    },
    runAndVerifyMigrations: async () => {
      counters.runAndVerifyMigrations += 1;
      return {
        appliedCount: 88,
        highestVersion: 88,
        pendingCount: 0,
        checksumVerified: true,
        schemaHash: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
        verifiedAt: new Date().toISOString()
      };
    },
    provisionStorage: async ({ operation }) => {
      counters.provisionStorage += 1;
      return {
        strategy: operation.request.deployment?.storageStrategy ?? 'platform_storage',
        bucketName: `cf-dryrun-tenant-storage-${operation.request.deployment?.region ?? 'europe-west1'}`,
        tenantPrefix: `tenants/${operation.tenantId}/`,
        region: operation.request.deployment?.region ?? 'europe-west1',
        privateAccessEnforced: true,
        uniformBucketLevelAccess: true,
        encryptionEnabled: true,
        quotaEnforced: true,
        crossTenantAccessRejected: true,
        verifiedAt: new Date().toISOString()
      };
    },
    deployApplicationViaCloudBuild: async ({ operation }) => {
      counters.deployApplicationViaCloudBuild += 1;
      if (shouldFailDeploy) {
        shouldFailDeploy = false;
        throw new Error('SIMULATED_CLOUD_BUILD_TRANSIENT_FAILURE: Artifact push timed out.');
      }
      const topology = resolveDeploymentTopologyForArchitecture(operation.architecture);
      return {
        cloudBuildId: `cb-dryrun-${operation.operationId.slice(0, 8)}`,
        templateId: operation.request.templateId,
        templateVersion: operation.request.templateVersion,
        topology,
        serviceName:
          topology === 'shared_multi_tenant'
            ? 'curriculum-flow-shared-runtime'
            : `curriculum-flow-school-${operation.request.school.slug}`,
        serviceRevision: `rev-dryrun-0001-${operation.operationId.slice(0, 6)}`,
        imageDigest: SIMULATED_IMAGE_DIGEST,
        provenanceVerified: true,
        runtimeServiceAccount: `sa-cf-${operation.tenantId.slice(0, 8)}@curious-subject-477114-e4.iam.gserviceaccount.com`,
        scmeSecretBindingsVerified: true,
        scmeDatabaseAccessBlocked: true,
        endpointUrl: `https://${operation.request.school.slug}.curriculumflow.com.ng`,
        domainStatus: 'verified',
        tlsVerified: true,
        healthCheckPassed: true,
        databaseConnectivityVerified: true,
        siratAuthReady: true,
        enabledFeaturesVerified: [...operation.request.enabledFeatures],
        deployedAt: new Date().toISOString()
      };
    },
    configureSchoolAndSil: async ({ operation }) => {
      counters.configureSchoolAndSil += 1;
      return {
        schoolProfilePersisted: true,
        silProvisioned: true,
        silDisplayName: operation.request.school.preferredSilDisplayName ?? 'School Intelligence',
        silAiGatewayBound: true,
        brandingApplied: true,
        academicCalendarConfigured: true,
        enabledFeaturesConfigured: [...operation.request.enabledFeatures],
        completedAt: new Date().toISOString()
      };
    },
    initializeSiratIdentity: async () => {
      counters.initializeSiratIdentity += 1;
      return {
        tenantIdentityBoundaryInitialized: true,
        tenantBoundRolesSeeded: ['proprietor', 'principal', 'teacher', 'student', 'parent_guardian'],
        authenticationMethodsConfigured: ['email_password', 'google_sso', 'email_otp'],
        initialAdminMembershipCreated: true,
        tenantBoundLoginVerified: true,
        verifiedAt: new Date().toISOString()
      };
    },
    dispatchAdminInvitation: async ({ invitation }) => {
      counters.dispatchAdminInvitation += 1;
      return {
        deliveryStatus: 'delivered',
        providerMessageId: `dryrun-msg-${invitation.invitationId.slice(0, 8)}`,
        detail: 'Simulated email provider confirmed delivered (NO live email sent).'
      };
    },
    verifyCommissioning: async ({ operation }) => {
      counters.verifyCommissioning += 1;
      return {
        allChecksPassed: true,
        checks: {
          databaseVerified: Boolean(operation.checkpoints.database?.connectionVerified),
          migrationsVerified: Boolean(operation.checkpoints.migrations?.checksumVerified),
          storageVerified: Boolean(operation.checkpoints.storage?.crossTenantAccessRejected),
          applicationHealthy: Boolean(operation.checkpoints.applicationDeployment?.healthCheckPassed),
          schoolConfigurationComplete: Boolean(operation.checkpoints.schoolConfiguration?.schoolProfilePersisted),
          silReady: Boolean(operation.checkpoints.schoolConfiguration?.silProvisioned),
          siratReady: Boolean(operation.checkpoints.siratIdentity?.tenantIdentityBoundaryInitialized),
          administratorActivated: operation.checkpoints.invitation?.activationStatus === 'activated',
          commercialStandingVerified: Boolean(operation.checkpoints.commercial?.authorized),
          scmeBoundaryIntact: Boolean(
            operation.checkpoints.database?.scmeBoundaryIsolated &&
            operation.checkpoints.applicationDeployment?.scmeDatabaseAccessBlocked
          )
        },
        commissionedAt: new Date().toISOString()
      };
    }
  };

  return { adapters, counters };
}

export async function runSchoolProvisioningDryRun(
  env: NodeJS.ProcessEnv = process.env
): Promise<SchoolProvisioningDryRunReport> {
  if (env.PRODUCTION_LIVE_MUTATIONS === 'true' || env.DRY_RUN_ALLOW_PRODUCTION_TARGET === 'true') {
    throw new Error(
      'DRY_RUN_SAFETY_GUARD: Refusing to execute dry-run while live production mutation flags are enabled.'
    );
  }

  const orchestrator = new FeatureProvisioningOrchestrator(createDryRunNoopPool(), env, {
    lifecycleStore: new InMemorySchoolProvisioningLifecycleStore()
  });

  const scenarios: DryRunScenarioSummary[] = [];

  // Scenario 1: Shared DB Happy Path -> Operational
  {
    const { adapters } = createSimulatedDryRunAdapters();
    const req = buildDisposableSchoolRequest({
      slug: 'dryrun-shared-alpha',
      architecture: 'shared_database',
      paymentReference: 'PAY-DRYRUN-SETTLED-001'
    });
    const init = await orchestrator.initiateSchoolProvisioningLifecycle({
      rawPayload: req,
      idempotencyKey: 'dryrun-shared-alpha-001',
      initiatedBy: 'dryrun-operator@curriculumserver.invalid',
      executionStrategy: 'sync',
      executionMode: 'dry_run_simulated',
      adapters
    });
    const commissioned = await orchestrator.completeAdministratorActivationAndCommission(
      init.operation.operationId,
      { rawToken: init.rawInvitationToken! },
      adapters
    );
    scenarios.push({
      scenarioId: 'DRY_RUN_SHARED_E2E',
      title: 'Shared Database (Supabase PG17) End-to-End Lifecycle to Operational',
      passed: commissioned.currentState === 'operational' && commissioned.databaseProvider === 'supabase_postgres',
      executionMode: 'DRY_RUN_SIMULATED',
      finalState: commissioned.currentState,
      tenantId: commissioned.tenantId,
      operationId: commissioned.operationId,
      transitionsObserved: commissioned.transitions.length,
      checkpointsVerified: Object.keys(commissioned.checkpoints),
      details: 'Completed full simulated lifecycle with published Price Book, settled payment, CFIPRE, PIAM, DB, migrations, storage, Cloud Build, SIL, SIRAT, activation, and commissioning.'
    });
  }

  // Scenario 2: Dedicated Cloud SQL PG17 + Mandatory Independent PIAM Approval
  {
    const { adapters } = createSimulatedDryRunAdapters();
    const req = buildDisposableSchoolRequest({
      slug: 'dryrun-dedicated-beta',
      architecture: 'dedicated_database',
      piamApprovalId: 'piam-approved-dryrun-991',
      paymentReference: 'PAY-DRYRUN-SETTLED-002'
    });
    const init = await orchestrator.initiateSchoolProvisioningLifecycle({
      rawPayload: req,
      idempotencyKey: 'dryrun-dedicated-beta-002',
      initiatedBy: 'dryrun-operator@curriculumserver.invalid',
      executionStrategy: 'sync',
      executionMode: 'dry_run_simulated',
      adapters
    });
    const commissioned = await orchestrator.completeAdministratorActivationAndCommission(
      init.operation.operationId,
      { rawToken: init.rawInvitationToken! },
      adapters
    );
    scenarios.push({
      scenarioId: 'DRY_RUN_DEDICATED_CLOUDSQL_E2E',
      title: 'Dedicated Cloud SQL PG17 Standalone Topology with Independent PIAM Approval',
      passed:
        commissioned.currentState === 'operational' &&
        commissioned.databaseProvider === 'cloud_sql_postgres' &&
        commissioned.topology === 'isolated_standalone',
      executionMode: 'DRY_RUN_SIMULATED',
      finalState: commissioned.currentState,
      tenantId: commissioned.tenantId,
      operationId: commissioned.operationId,
      transitionsObserved: commissioned.transitions.length,
      checkpointsVerified: Object.keys(commissioned.checkpoints),
      details: 'Verified dedicated_database -> cloud_sql_postgres + isolated_standalone runtime + SCME isolation without fallback to shared DB.'
    });
  }

  // Scenario 3: Injected Deployment Failure -> Checkpoint-Preserving Recovery -> Operational
  {
    const { adapters, counters } = createSimulatedDryRunAdapters({ failDeploymentOnce: true });
    const req = buildDisposableSchoolRequest({
      slug: 'dryrun-recovery-gamma',
      architecture: 'shared_database',
      paymentReference: 'PAY-DRYRUN-SETTLED-003'
    });
    const firstAttempt = await orchestrator.initiateSchoolProvisioningLifecycle({
      rawPayload: req,
      idempotencyKey: 'dryrun-recovery-gamma-003',
      initiatedBy: 'dryrun-operator@curriculumserver.invalid',
      executionStrategy: 'sync',
      executionMode: 'dry_run_simulated',
      adapters
    });
    const failedCleanly =
      firstAttempt.operation.currentState === 'failed' &&
      firstAttempt.operation.lastVerifiedCheckpoint === 'storage_provisioned';

    const recovered = await orchestrator.retrySchoolProvisioningOperation(
      firstAttempt.operation.operationId,
      adapters
    );
    const commissioned = await orchestrator.completeAdministratorActivationAndCommission(
      recovered.operation.operationId,
      { rawToken: recovered.rawInvitationToken! },
      adapters
    );
    const checkpointsPreserved =
      counters.provisionDatabase === 1 &&
      counters.runAndVerifyMigrations === 1 &&
      counters.provisionStorage === 1 &&
      counters.deployApplicationViaCloudBuild === 2 &&
      commissioned.tenantId === firstAttempt.operation.tenantId;

    scenarios.push({
      scenarioId: 'DRY_RUN_FAILURE_AND_CHECKPOINT_RECOVERY',
      title: 'Cloud Build Deployment Failure & Checkpoint-Preserving Recovery',
      passed: failedCleanly && checkpointsPreserved && commissioned.currentState === 'operational',
      executionMode: 'DRY_RUN_SIMULATED',
      finalState: commissioned.currentState,
      tenantId: commissioned.tenantId,
      operationId: commissioned.operationId,
      transitionsObserved: commissioned.transitions.length,
      checkpointsVerified: Object.keys(commissioned.checkpoints),
      details: `Preserved immutable tenantId and verified DB/migrations/storage checkpoints (each executed once) while retrying failed deployment cleanly.`
    });
  }

  // Scenario 4: Commercial Guard & Untrusted Payment Flag Rejection
  {
    const { adapters } = createSimulatedDryRunAdapters();
    const unpaidReq = buildDisposableSchoolRequest({
      slug: 'dryrun-unpaid-delta',
      architecture: 'shared_database'
    });
    const pendingRes = await orchestrator.initiateSchoolProvisioningLifecycle({
      rawPayload: unpaidReq,
      idempotencyKey: 'dryrun-unpaid-delta-004',
      initiatedBy: 'dryrun-operator@curriculumserver.invalid',
      executionStrategy: 'sync',
      executionMode: 'dry_run_simulated',
      adapters
    });
    scenarios.push({
      scenarioId: 'DRY_RUN_COMMERCIAL_PENDING_GUARD',
      title: 'Unpaid Registration Halts at commercial_authorization_pending',
      passed: pendingRes.operation.currentState === 'commercial_authorization_pending',
      executionMode: 'DRY_RUN_SIMULATED',
      finalState: pendingRes.operation.currentState,
      tenantId: pendingRes.operation.tenantId,
      operationId: pendingRes.operation.operationId,
      transitionsObserved: pendingRes.operation.transitions.length,
      checkpointsVerified: Object.keys(pendingRes.operation.checkpoints),
      details: 'Verified that missing backend payment confirmation halts cleanly in commercial_authorization_pending without provisioning resources.'
    });
  }

  const allScenariosPassed = scenarios.every(s => s.passed);
  return {
    reportVersion: 1,
    executedAt: new Date().toISOString(),
    executionMode: 'DRY_RUN_SIMULATED',
    realInfrastructureVerified: false,
    productionDeploymentVerified: false,
    liveGcpResourcesCreated: false,
    verdictLabel: allScenariosPassed
      ? 'SIMULATED_LIFECYCLE_PASSED_REAL_INFRA_UNVERIFIED'
      : 'SIMULATED_LIFECYCLE_FAILED',
    allScenariosPassed,
    scenarios,
    honestDisclosure:
      'All scenarios executed in DRY_RUN_SIMULATED mode using disposable test tenants and simulated adapters. Zero live GCP, Cloud SQL, Cloud Run, Supabase, DNS, or email resources were created or modified. Real infrastructure and production deployment remain UNVERIFIED until operator-executed Cloud Build commissioning in GCP.'
  };
}

// CLI entry point: `npm run dry-run:school-provisioning`
const isDirectCli =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectCli) {
  runSchoolProvisioningDryRun()
    .then(report => {
      console.log(JSON.stringify(report, null, 2));
      if (!report.allScenariosPassed) {
        process.exitCode = 1;
      }
    })
    .catch(err => {
      console.error('DRY_RUN_FAILED:', err instanceof Error ? err.message : err);
      process.exitCode = 1;
    });
}
