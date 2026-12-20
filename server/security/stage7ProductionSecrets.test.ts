import assert from 'node:assert/strict';
import test from 'node:test';
import {
  auditStage7ProductionSecretsRepository,
  CANONICAL_AUDIT_SIGNING_KMS_KEY_RESOURCE,
  CANONICAL_SCME_KMS_KEY_RESOURCE,
  determineStage7ReadinessVerdict
} from './stage7ProductionSecretsAudit';
import {
  isSupabaseManagementCredential,
  readMigrationPostgresConfig
} from '../db/postgres';
import { BackupPackagingEngine, type TenantBackupPayload } from '../serverPackagingEngine';

function buildMinimalBackupPayload(): TenantBackupPayload {
  return {
    manifest: {
      formatVersion: 'v1.4.2',
      platform: 'CurriculumServer-Enterprise-DR',
      tenantId: 'tenant-stage7-test',
      tenantSchoolName: 'Stage 7 Test School',
      createdAt: '2026-12-14T00:00:00.000Z',
      databaseTablesCount: 1,
      filesCount: 0,
      databaseName: 'postgres',
      storageNamespace: 'tenants/tenant-stage7-test'
    },
    databaseRecords: {
      tenantProfile: {
        id: 'tenant-stage7-test',
        schoolName: 'Stage 7 Test School'
      } as unknown as TenantBackupPayload['databaseRecords']['tenantProfile'],
      students: [],
      lessonNotes: [],
      examinations: [],
      invoices: [],
      entitlementFeatures: {},
      auditLogs: []
    },
    storageFiles: []
  };
}

test('Stage 7 Phase 0-11: Repository secrets, Cloud Run manifests, KMS key rings, and registers pass full audit with honest verdict', () => {
  const report = auditStage7ProductionSecretsRepository(process.cwd());

  assert.equal(
    report.compliantForConfiguration,
    true,
    `Stage 7 repository audit failed:\n${report.violations.join('\n')}`
  );
  assert.equal(report.violations.length, 0);
  assert.equal(report.verdict, 'READY FOR PRODUCTION SECRETS CONFIGURATION');
  assert.equal(report.checkedManifests.length, 4);
  assert.equal(report.canonicalKmsResources.scmeMasterKey, CANONICAL_SCME_KMS_KEY_RESOURCE);
  assert.equal(report.canonicalKmsResources.auditSigningKey, CANONICAL_AUDIT_SIGNING_KMS_KEY_RESOURCE);

  // Confirm live gaps are never concealed
  assert.ok(
    report.warnings.some(w => w.includes('POSTGRES_ACCEPTANCE=1')),
    'Audit must surface outstanding live PostgreSQL/Supavisor acceptance gate'
  );

  // Verify frontend isolation
  for (const feFile of [
    'deploy/cloud-run/curriculum-server-service.yaml',
    'deploy/cloud-run/curriculum-flow-service.yaml'
  ]) {
    const fe = report.checkedManifests.find(m => m.manifestFile === feFile);
    assert.ok(fe, `Missing manifest entry for ${feFile}`);
    assert.equal(fe.mountedSecrets.length, 0, `${feFile} must mount zero secrets`);
  }

  // Verify backend & SCME secret destinations
  const backend = report.checkedManifests.find(
    m => m.manifestFile === 'deploy/cloud-run/unified-backend-service.yaml'
  );
  assert.ok(backend);
  assert.ok(backend.mountedSecrets.includes('curriculum-postgres-runtime-url'));
  assert.ok(backend.mountedSecrets.includes('curriculum-control-plane-secret'));
  assert.ok(backend.mountedSecrets.includes('curriculum-platform-admin-credentials'));
  assert.ok(backend.mountedSecrets.includes('curriculum-google-oidc-client-id'));
  assert.ok(backend.mountedSecrets.includes('curriculum-google-oidc-client-secret'));
  assert.equal(backend.mountedSecrets.includes('curriculum-postgres-migration-url'), false);
  assert.equal(backend.mountedSecrets.includes('curriculum-backup-encryption-key'), false);

  const scme = report.checkedManifests.find(
    m => m.manifestFile === 'deploy/cloud-run/curriculum-scme-service.yaml'
  );
  assert.ok(scme);
  assert.ok(scme.mountedSecrets.includes('curriculum-scme-postgres-runtime-url'));
  assert.equal(scme.mountedSecrets.includes('curriculum-postgres-runtime-url'), false);
  assert.ok(scme.mountedSecrets.includes('curriculum-control-plane-secret'));
  assert.ok(scme.mountedSecrets.includes('curriculum-scme-storage-vault-keys'));
  assert.ok(scme.mountedSecrets.includes('curriculum-scme-storage-vault-active-key-id'));
  assert.equal(scme.mountedSecrets.includes('curriculum-postgres-migration-url'), false);
  assert.equal(scme.mountedSecrets.includes('curriculum-scme-postgres-migration-url'), false);
  assert.equal(scme.mountedSecrets.includes('curriculum-google-oidc-client-secret'), false);
  assert.equal(scme.mountedSecrets.includes('curriculum-platform-admin-credentials'), false);
});

test('Stage 7 Phase 1.5: Migration credential separation rejects missing MIGRATION_DATABASE_URL, fallback to DATABASE_URL, identical URLs, and Supavisor :6543', () => {
  const runtimeUrl =
    'postgresql://curriculum_runtime.projref:RuntimePass123!@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=verify-full';
  const migrationSessionUrl =
    'postgresql://curriculum_migrator.projref:MigratorPass456!@aws-0-eu-west-1.pooler.supabase.com:5432/postgres?sslmode=verify-full';

  // 1. Missing MIGRATION_DATABASE_URL must fail closed (never fall back to DATABASE_URL)
  assert.throws(
    () =>
      readMigrationPostgresConfig({
        NODE_ENV: 'production',
        DATABASE_PROVIDER: 'supabase_postgres',
        DATABASE_URL: runtimeUrl
      }),
    /MIGRATION_DATABASE_URL|missing|configuration/i
  );

  // 2. Identical MIGRATION_DATABASE_URL and DATABASE_URL must fail closed
  assert.throws(
    () =>
      readMigrationPostgresConfig({
        NODE_ENV: 'production',
        DATABASE_PROVIDER: 'supabase_postgres',
        DATABASE_URL: migrationSessionUrl,
        MIGRATION_DATABASE_URL: migrationSessionUrl
      }),
    /separate|distinct|match|malformed/i
  );

  // 3. Supavisor transaction pooling (:6543) must be rejected for migrations
  assert.throws(
    () =>
      readMigrationPostgresConfig({
        NODE_ENV: 'production',
        DATABASE_PROVIDER: 'supabase_postgres',
        DATABASE_URL: runtimeUrl,
        MIGRATION_DATABASE_URL:
          'postgresql://curriculum_migrator.projref:MigratorPass456!@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=verify-full'
      }),
    /6543|advisory|session|transaction/i
  );

  // 4. Separate direct/session :5432 migration URL succeeds
  const resolved = readMigrationPostgresConfig({
    NODE_ENV: 'production',
    DATABASE_PROVIDER: 'supabase_postgres',
    DATABASE_URL: runtimeUrl,
    MIGRATION_DATABASE_URL: migrationSessionUrl
  });
  assert.equal(resolved.profile.provider, 'supabase_postgres');
  assert.equal(resolved.profile.supportsAdvisoryLocks, true);
  assert.notEqual(resolved.profile.poolMode, 'supavisor_transaction');
});

test('Stage 7 Phase 1.4: Supabase management & service_role credentials are actively detected and excluded', () => {
  assert.equal(isSupabaseManagementCredential('sbp_0123456789abcdef0123456789abcdef', {}), true);
  assert.equal(isSupabaseManagementCredential('sb_secret_0123456789abcdef0123456789', {}), true);
  assert.equal(
    isSupabaseManagementCredential('custom-service-role-token', {
      SUPABASE_SERVICE_ROLE_KEY: 'custom-service-role-token'
    }),
    true
  );
  assert.equal(isSupabaseManagementCredential('normal-db-password-value', {}), false);
});

test('Stage 7 Phase 2.5: Backup encryption requires independent BACKUP_ENCRYPTION_KEY in production with zero fallback to CONTROL_PLANE_SECRET', () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevBackupKey = process.env.BACKUP_ENCRYPTION_KEY;
  const prevControlPlane = process.env.CONTROL_PLANE_SECRET;

  const payload = buildMinimalBackupPayload();
  const cpSecret = 'stage7_control_plane_secret_value_minimum_32_characters_long';
  const independentBackupKey = 'stage7_independent_backup_encryption_key_minimum_32_chars!!';

  try {
    process.env.NODE_ENV = 'production';
    process.env.CONTROL_PLANE_SECRET = cpSecret;
    delete process.env.BACKUP_ENCRYPTION_KEY;

    // Must fail closed when BACKUP_ENCRYPTION_KEY is absent even though CONTROL_PLANE_SECRET is set
    assert.throws(
      () => BackupPackagingEngine.createEncryptedArchive(payload),
      /Implicit fallback to CONTROL_PLANE_SECRET is prohibited/
    );

    // Must reject reusing CONTROL_PLANE_SECRET as BACKUP_ENCRYPTION_KEY
    process.env.BACKUP_ENCRYPTION_KEY = cpSecret;
    assert.throws(
      () => BackupPackagingEngine.createEncryptedArchive(payload),
      /must not reuse CONTROL_PLANE_SECRET/
    );

    // Must succeed cleanly with an independent >= 32-char BACKUP_ENCRYPTION_KEY
    process.env.BACKUP_ENCRYPTION_KEY = independentBackupKey;
    const encrypted = BackupPackagingEngine.createEncryptedArchive(payload);
    assert.ok(Buffer.isBuffer(encrypted) && encrypted.length > 64);

    const unpacked = BackupPackagingEngine.unpackEncryptedArchive(encrypted);
    assert.equal(unpacked.manifest.tenantId, 'tenant-stage7-test');
    assert.equal(unpacked.manifest.tenantSchoolName, 'Stage 7 Test School');
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevBackupKey === undefined) delete process.env.BACKUP_ENCRYPTION_KEY;
    else process.env.BACKUP_ENCRYPTION_KEY = prevBackupKey;
    if (prevControlPlane === undefined) delete process.env.CONTROL_PLANE_SECRET;
    else process.env.CONTROL_PLANE_SECRET = prevControlPlane;
  }
});

test('Stage 7 Section 17: Readiness verdict logic strictly honors all 5 states and never bypasses live PostgreSQL/Supavisor acceptance', () => {
  assert.equal(
    determineStage7ReadinessVerdict(false, {
      liveSecretsPopulatedAndVerified: true,
      liveKmsVerified: true,
      liveIamVerified: true,
      liveGoogleSsoVerified: true,
      livePostgresSupavisorAcceptancePassed: true,
      externalOperationalApprovalsComplete: true
    }),
    'NOT READY'
  );

  assert.equal(
    determineStage7ReadinessVerdict(true, {
      liveSecretsPopulatedAndVerified: false,
      liveKmsVerified: false,
      liveIamVerified: false,
      liveGoogleSsoVerified: false,
      livePostgresSupavisorAcceptancePassed: false,
      externalOperationalApprovalsComplete: false
    }),
    'READY FOR PRODUCTION SECRETS CONFIGURATION'
  );

  assert.equal(
    determineStage7ReadinessVerdict(true, {
      liveSecretsPopulatedAndVerified: true,
      liveKmsVerified: true,
      liveIamVerified: true,
      liveGoogleSsoVerified: true,
      livePostgresSupavisorAcceptancePassed: false,
      externalOperationalApprovalsComplete: true
    }),
    'SECRETS CONFIGURED — DATABASE ACCEPTANCE OUTSTANDING'
  );

  assert.equal(
    determineStage7ReadinessVerdict(true, {
      liveSecretsPopulatedAndVerified: true,
      liveKmsVerified: true,
      liveIamVerified: true,
      liveGoogleSsoVerified: true,
      livePostgresSupavisorAcceptancePassed: true,
      externalOperationalApprovalsComplete: false
    }),
    'CONDITIONALLY READY FOR PRODUCTION ACTIVATION'
  );

  assert.equal(
    determineStage7ReadinessVerdict(true, {
      liveSecretsPopulatedAndVerified: true,
      liveKmsVerified: true,
      liveIamVerified: true,
      liveGoogleSsoVerified: true,
      livePostgresSupavisorAcceptancePassed: true,
      externalOperationalApprovalsComplete: true
    }),
    'READY FOR PRODUCTION ACTIVATION'
  );
});
