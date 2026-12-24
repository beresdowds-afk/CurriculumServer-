#!/usr/bin/env tsx
/**
 * CLI Runner for Standardised Database Production Readiness Engine (DB-11)
 *
 * Evaluates repository-verifiable controls honestly without touching production
 * databases or live GCP/Supabase resources. Live external controls are marked
 * NOT_VERIFIED and NEVER promoted to PASS.
 */

import fs from 'node:fs';
import path from 'node:path';
import { loadCanonicalMigrationInventory } from '../../server/db/canonicalMigrationVerifier';
import {
  evaluateDatabaseProductionReadiness,
  type DatabaseProductionReadinessInput
} from '../../server/db/databaseProductionReadinessEngine';
import type { CanonicalDeploymentCategory } from '../../server/db/databaseAllocationAndCloudSqlGovernance';

async function main() {
  const categoryArg = process.argv.find((arg) => arg.startsWith('--category='));
  const category = (categoryArg
    ? categoryArg.slice('--category='.length)
    : 'central_curriculum_server') as CanonicalDeploymentCategory;

  const repoRoot = process.cwd();
  const inventory = await loadCanonicalMigrationInventory(path.join(repoRoot, 'src', 'db', 'migrations'));

  const githubWorkflowsDir = path.join(repoRoot, '.github', 'workflows');
  const zeroGithubWorkflows =
    !fs.existsSync(githubWorkflowsDir) ||
    fs.readdirSync(githubWorkflowsDir).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml')).length === 0;

  const provScript = fs.readFileSync(path.join(repoRoot, 'deploy', 'provision-postgresql-databases.sh'), 'utf8');
  const tbScript = fs.readFileSync(path.join(repoRoot, 'deploy', 'deploy-central-curriculum-textbook-databases.sh'), 'utf8');
  const staticZeroInsecureTlsVerified =
    !/rejectUnauthorized\s*:\s*false/.test(provScript) && !/rejectUnauthorized\s*:\s*false/.test(tbScript);

  const isCloudSqlCategory =
    category === 'customer_owned_standalone_school' || category === 'eastforte_organisational_project';

  const input: DatabaseProductionReadinessInput = {
    deploymentCategory: category,
    allocation: isCloudSqlCategory
      ? {
          deploymentCategory: category,
          databaseProvider: 'cloud_sql_postgres',
          databaseStrategy:
            category === 'customer_owned_standalone_school'
              ? 'dedicated_customer_gcp_project'
              : 'organisational_dedicated_database',
          gcpProjectId:
            category === 'customer_owned_standalone_school'
              ? 'customer-school-prod-01'
              : 'curious-subject-477114-e4',
          region: 'europe-west1',
          cloudSqlInstanceName:
            category === 'customer_owned_standalone_school'
              ? 'school-alpha-pg17-prod'
              : 'eastforte-project-pg17-prod',
          databaseName:
            category === 'customer_owned_standalone_school'
              ? 'school_alpha_db'
              : 'eastforte_org_db',
          tenantOrOrgOwner:
            category === 'customer_owned_standalone_school'
              ? 'school_alpha'
              : 'eastforte_internal',
          postgresqlVersion: 'PostgreSQL 17',
          customerProjectApproved: category === 'customer_owned_standalone_school'
        }
      : {
          deploymentCategory: category,
          databaseProvider: 'supabase_postgres',
          databaseStrategy:
            category === 'central_curriculum_server'
              ? 'shared_schema_isolated'
              : 'dedicated_database',
          region: 'europe-west1',
          databaseName:
            category === 'central_curriculum_server'
              ? 'postgres'
              : 'school_standalone_supabase_db',
          tenantOrOrgOwner:
            category === 'central_curriculum_server'
              ? 'curriculum_server_central'
              : 'school_standalone_01',
          postgresqlVersion: 'PostgreSQL 17'
        },
    expectedMigrations: inventory.migrations,
    liveMigrationLedger: null,
    observedCloudSqlInstance: undefined,
    tlsEvidence: {
      staticZeroInsecureTlsVerified,
      liveTlsHandshakeVerified: null,
      evidenceReference: 'scripts/db/strictPostgresTls.ts + deploy/provision-postgresql-databases.sh'
    },
    runtimeSecurityEvidence: {
      nonOwnerNoSuperuserNoBypassRlsVerified: null,
      forcedRlsAndCrossTenantVerified: null,
      scmeSecretManagementVerified: null,
      evidenceReference: 'server/tenantDatabaseProvisioner.ts + deploy/provision-postgresql-databases.sh'
    },
    capacityInput: {
      workloads: [
        {
          workloadId: 'unified-backend',
          serviceKind: 'runtime_service',
          poolRole: 'runtime',
          instanceCount: 4,
          maxConnectionsPerInstance: 10,
          idleTimeoutMs: 30_000,
          connectionTimeoutMs: 5_000,
          statementTimeoutMs: 15_000,
          retryPolicy: { maxAttempts: 3, initialDelayMs: 250, maxDelayMs: 5_000, backoffMultiplier: 2 },
          telemetryEnabled: true,
          credentialIdentity: 'curriculum_runtime'
        },
        {
          workloadId: 'curriculum-provisioning-agent',
          serviceKind: 'provisioning_worker',
          poolRole: 'runtime',
          instanceCount: 2,
          maxConnectionsPerInstance: 5,
          idleTimeoutMs: 30_000,
          connectionTimeoutMs: 5_000,
          statementTimeoutMs: 15_000,
          retryPolicy: { maxAttempts: 2, initialDelayMs: 500, maxDelayMs: 5_000, backoffMultiplier: 2 },
          telemetryEnabled: true,
          credentialIdentity: 'curriculum_runtime'
        },
        {
          workloadId: 'cloud-build-migrator',
          serviceKind: 'migration_worker',
          poolRole: 'migration',
          instanceCount: 1,
          maxConnectionsPerInstance: 4,
          idleTimeoutMs: 15_000,
          connectionTimeoutMs: 10_000,
          statementTimeoutMs: 30_000,
          retryPolicy: { maxAttempts: 1, initialDelayMs: 500, maxDelayMs: 2_000, backoffMultiplier: 1 },
          telemetryEnabled: true,
          credentialIdentity: 'curriculum_migrator'
        }
      ],
      evidenceReference: 'server/db/databaseCapacityGovernance.ts'
    },
    recoveryInput: {
      deploymentCategory: category,
      databaseProvider: isCloudSqlCategory ? 'cloud_sql_postgres' : 'supabase_postgres',
      productionIdentifier: isCloudSqlCategory ? 'cloudsql-prod-target' : 'supabase-central-prod',
      automatedBackupConfigured: null,
      lastBackupCompletedAt: null,
      retentionDays: null,
      pitrEnabled: null,
      restorationRunbookPath: 'docs/architecture/DATABASE_SECURITY_AND_RECOVERY.md',
      restorationDrill: null
    },
    governanceEvidence: {
      approvalBoundProviderEnforced: inventory.migrations.some((m) => m.version === 94),
      cloudBuildExclusivePlaneVerified: fs.existsSync(
        path.join(repoRoot, 'deploy', 'cloud-build', 'provision-postgresql-databases.cloudbuild.yaml')
      ),
      zeroGithubActionsWorkflowsVerified: zeroGithubWorkflows,
      piamAndHumanApprovalVerified: null,
      mainBranchProtectionVerified: null,
      evidenceReference: 'deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml + src/db/migrations/094_approval_bound_database_provider_hardening.sql'
    }
  };

  const report = evaluateDatabaseProductionReadiness(input);
  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
