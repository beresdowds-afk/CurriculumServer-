import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTHORIZED_REQUESTING_SUBSYSTEMS,
  CentralInfrastructureRequirementsCoordinator,
  assertSubsystemUsesCsIimeAuthority,
  validateInfrastructureDeclaration,
  type InfrastructureRequirementsDeclaration
} from './infrastructureRequirementsContract';
import {
  IAM_GRANT_SPECIFICATIONS,
  validateIamSpecificationRegistry
} from './iamSpecificationRegistry';

function makeValidDeclaration(
  overrides: Partial<InfrastructureRequirementsDeclaration> = {}
): InfrastructureRequirementsDeclaration {
  return {
    declarationId: 'decl-db-primary',
    requestingSubsystem: 'database_management',
    target: {
      projectId: 'curious-subject-477114-e4',
      applicationId: 'app_curriculum_flow',
      tenantId: 'tenant-alpha'
    },
    requiredResource: {
      capabilityId: 'cloud_sql_provisioning',
      resourceType: 'cloud_sql_instance',
      resourceName: 'curriculum-postgres-primary'
    },
    resourceConfiguration: {
      databaseVersion: 'POSTGRES_17',
      tier: 'db-custom-2-8192',
      maxConnectionsFlag: 200
    },
    requiredRegion: 'europe-west1',
    dependencies: [],
    securityRequirements: {
      encryptionAtRestRequired: true,
      tlsInTransitRequired: true,
      publicAccessForbidden: true,
      secretReferencesOnly: true
    },
    iamRequirements: {
      runtimePrincipal: 'serviceAccount:backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
      requiredRoles: ['roles/cloudsql.client'],
      resourceScope: 'projects/curious-subject-477114-e4/instances/curriculum-postgres-primary'
    },
    dataIsolationRequirements: {
      isolationModel: 'shared_rls_tenant_instance',
      rlsEnforced: true,
      applicationInstanceScoped: true
    },
    capacityRequirements: {
      maxInstances: 10,
      maxDbConnections: 100
    },
    costParameters: {
      costCenter: 'platform-core-db',
      billingAccountRequired: true,
      estimatedMonthlyBudgetTier: 'standard',
      scaleToZeroSupported: false
    },
    verificationCriteria: ['Instance state === RUNNABLE and POSTGRES_17 confirmed via sqladmin GET'],
    lifecycleRequirements: {
      retentionPolicy: 'backup_before_delete',
      deletionRequiresExplicitPiam: true,
      driftCheckCadenceHours: 24
    },
    ...overrides
  };
}

test('WP-E Level 1: validates all 11 subsystems, all 13 contract fields, rejects raw secrets, broad IAM roles, and direct GCP bypasses', () => {
  assert.equal(AUTHORIZED_REQUESTING_SUBSYSTEMS.length, 11);

  const valid = validateInfrastructureDeclaration(makeValidDeclaration());
  assert.equal(valid.valid, true);

  // Reject raw secrets inside resourceConfiguration & broad roles/owner
  const bad = validateInfrastructureDeclaration(
    makeValidDeclaration({
      resourceConfiguration: { db_password: 'plaintext-secret-value' },
      iamRequirements: {
        runtimePrincipal: 'serviceAccount:backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
        requiredRoles: ['roles/owner'],
        resourceScope: 'projects/curious-subject-477114-e4'
      }
    })
  );
  assert.equal(bad.valid, false);
  assert.ok(bad.errors.some(e => /raw secret/i.test(e)));
  assert.ok(bad.errors.some(e => /Forbidden broad IAM role/i.test(e)));

  // Enforce CS-IIME exclusivity
  assert.doesNotThrow(() =>
    assertSubsystemUsesCsIimeAuthority({
      requestingSubsystem: 'payment_services',
      executionAuthority: 'CS-IIME'
    })
  );
  assert.throws(
    () =>
      assertSubsystemUsesCsIimeAuthority({
        requestingSubsystem: 'payment_services',
        executionAuthority: 'direct-gcp-rest-client'
      }),
    /DIRECT_GCP_PROVISIONING_FORBIDDEN/
  );
});

test('WP-E Level 2: resolves multi-subsystem dependency DAG, detects cycles, bridges CS-PROD-11 compatibility & PIAM approval, and tracks lifecycle', () => {
  const coordinator = new CentralInfrastructureRequirementsCoordinator();

  const dbDecl = makeValidDeclaration({
    declarationId: 'decl-sql',
    requestingSubsystem: 'database_management',
    requiredResource: {
      capabilityId: 'cloud_sql_provisioning',
      resourceType: 'cloud_sql_instance',
      resourceName: 'curriculum-postgres-primary'
    }
  });
  const storageDecl = makeValidDeclaration({
    declarationId: 'decl-storage',
    requestingSubsystem: 'storage_services',
    requiredResource: {
      capabilityId: 'storage_provisioning',
      resourceType: 'storage_bucket',
      resourceName: 'curriculum-server-assets-curious-subject-477114-e4'
    },
    dependencies: ['decl-sql']
  });
  const backendDecl = makeValidDeclaration({
    declarationId: 'decl-backend',
    requestingSubsystem: 'unified_backend',
    requiredResource: {
      capabilityId: 'cloud_run_deployment_prerequisites',
      resourceType: 'cloud_run_service',
      resourceName: 'unified-backend'
    },
    dependencies: ['decl-sql', 'decl-storage'],
    compatibilityCheck: {
      provisioningModel: 'existing_application',
      applicationId: 'app_curriculum_flow',
      selectedFeatures: ['school_administration', 'school_finance']
    }
  });

  // Intentionally pass out of dependency order; coordinator MUST sort topologically
  const plan = coordinator.compileRequirementsPlan([backendDecl, storageDecl, dbDecl]);
  assert.equal(plan.valid, true);
  assert.equal(plan.executionAuthority, 'CS-IIME');
  assert.equal(plan.gcpExecutionPerformed, false);
  assert.deepEqual(
    plan.orderedSteps.map(s => s.declarationId),
    ['decl-sql', 'decl-storage', 'decl-backend']
  );
  assert.ok(plan.requiresHumanPiamDeclarations.includes('decl-sql'));
  assert.equal(coordinator.getLifecycleState('decl-sql'), 'AWAITING_PIAM_APPROVAL');
  assert.equal(coordinator.getLifecycleState('decl-storage'), 'PLANNED_FOR_CSIIME');
  coordinator.transitionLifecycleState('decl-sql', 'BLOCKED_BY_BILLING');
  assert.equal(coordinator.getLifecycleState('decl-sql'), 'BLOCKED_BY_BILLING');

  // Circular dependency MUST fail planning
  const cyclic = coordinator.compileRequirementsPlan([
    makeValidDeclaration({ declarationId: 'a', dependencies: ['b'] }),
    makeValidDeclaration({ declarationId: 'b', dependencies: ['a'] })
  ]);
  assert.equal(cyclic.valid, false);
  assert.ok(cyclic.circularDependencies.length >= 1);
});

test('WP-F Level 1: IAM specification registry enforces least privilege, preserves established identities, retires legacy GitHub WIF, and validates temporary removal procedures', () => {
  const audit = validateIamSpecificationRegistry(IAM_GRANT_SPECIFICATIONS);
  assert.equal(audit.valid, true);
  assert.equal(audit.wifPreserved, true);
  assert.equal(audit.establishedIdentitiesPreserved, true);
  assert.equal(audit.activeGithubActionsWifProhibited, true);
  assert.equal(audit.cloudBuildAuthoritativeIdentitiesPresent, true);
  assert.ok(audit.permanentGrants >= 8);
  assert.ok(audit.temporaryGrants >= 1);

  // Reject any active (non-retired) GitHub Actions WIF binding
  const activeLegacyWif = validateIamSpecificationRegistry([
    ...IAM_GRANT_SPECIFICATIONS,
    {
      ...IAM_GRANT_SPECIFICATIONS[0],
      grantId: 'bad-active-gh-wif',
      principal:
        'principalSet://iam.googleapis.com/projects/797788066041/locations/global/workloadIdentityPools/github-actions-pool/attribute.repository/beresdowds-afk/CurriculumServer-',
      exactPermissionsOrRole: 'roles/iam.workloadIdentityUser',
      grantType: 'permanent',
      identityStatus: 'PRESERVED_EXISTING_CANDIDATE'
    }
  ]);
  assert.equal(activeLegacyWif.valid, false);
  assert.equal(activeLegacyWif.activeGithubActionsWifProhibited, false);
  assert.ok(activeLegacyWif.violations.some(v => /github-actions-pool/i.test(v)));

  // Reject temporary grant lacking removal procedure
  const badTemp = validateIamSpecificationRegistry([
    ...IAM_GRANT_SPECIFICATIONS,
    {
      ...IAM_GRANT_SPECIFICATIONS[0],
      grantId: 'bad-temp',
      grantType: 'temporary',
      removalProcedure: 'N/A'
    }
  ]);
  assert.equal(badTemp.valid, false);
  assert.ok(badTemp.violations.some(v => /removalProcedure/i.test(v)));

  // Reject any active grant targeting legacy vertex-express
  const legacyGrant = validateIamSpecificationRegistry([
    ...IAM_GRANT_SPECIFICATIONS,
    {
      ...IAM_GRANT_SPECIFICATIONS[0],
      grantId: 'bad-legacy-vertex',
      principal: 'serviceAccount:vertex-express@curious-subject-477114-e4.iam.gserviceaccount.com',
      exactPermissionsOrRole: 'roles/logging.logWriter'
    }
  ]);
  assert.equal(legacyGrant.valid, false);
  assert.ok(legacyGrant.violations.some(v => /vertex-express/i.test(v)));

  // Reject non-telemetry role granted to cs-frontend-runtime or cf-frontend-runtime
  const overPrivilegedFrontend = validateIamSpecificationRegistry([
    ...IAM_GRANT_SPECIFICATIONS,
    {
      ...IAM_GRANT_SPECIFICATIONS[0],
      grantId: 'bad-frontend-ai',
      principal: 'serviceAccount:cs-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
      exactPermissionsOrRole: 'roles/aiplatform.user'
    }
  ]);
  assert.equal(overPrivilegedFrontend.valid, false);
  assert.ok(overPrivilegedFrontend.violations.some(v => /Frontend principal/i.test(v)));

  // Reject direct roles/aiplatform.user granted to backend-runtime (must impersonate dedicated Gemini SA)
  const directBackendAi = validateIamSpecificationRegistry([
    ...IAM_GRANT_SPECIFICATIONS,
    {
      ...IAM_GRANT_SPECIFICATIONS[0],
      grantId: 'bad-backend-direct-ai',
      principal: 'serviceAccount:backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
      exactPermissionsOrRole: 'roles/aiplatform.user'
    }
  ]);
  assert.equal(directBackendAi.valid, false);
  assert.ok(directBackendAi.violations.some(v => /service-account impersonation/i.test(v)));

  // Reject roles/aiplatform.admin anywhere in the registry
  const adminAiGrant = validateIamSpecificationRegistry([
    ...IAM_GRANT_SPECIFICATIONS,
    {
      ...IAM_GRANT_SPECIFICATIONS[0],
      grantId: 'bad-aiplatform-admin',
      principal: 'serviceAccount:ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com',
      exactPermissionsOrRole: 'roles/aiplatform.admin'
    }
  ]);
  assert.equal(adminAiGrant.valid, false);
  assert.ok(adminAiGrant.violations.some(v => /roles\/aiplatform\.admin/i.test(v)));
});
