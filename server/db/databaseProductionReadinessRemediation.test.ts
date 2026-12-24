import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import test from 'node:test';
import {
  buildStrictPostgresClientConfig,
  StrictPostgresTlsError
} from '../../scripts/db/strictPostgresTls';
import {
  loadCanonicalMigrationInventory,
  verifyCompleteMigrationEvidence
} from './canonicalMigrationVerifier';
import {
  CANONICAL_CLOUD_SQL_CONFIG,
  reconcileCloudSqlInstance,
  validateDatabaseAllocation,
  type ObservedCloudSqlInstance
} from './databaseAllocationAndCloudSqlGovernance';
import { validateAggregateDatabaseCapacity, type WorkloadPoolBudget } from './databaseCapacityGovernance';
import { evaluateDatabaseRecoveryAcceptance } from '../dr/databaseRecoveryAcceptance';
import {
  evaluateDatabaseProductionReadiness,
  type DatabaseProductionReadinessInput
} from './databaseProductionReadinessEngine';

const REPO_ROOT = process.cwd();

function generateEphemeralPki(dir: string) {
  const runOpenssl = (args: string[]) =>
    execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });

  // 1. Trusted CA
  runOpenssl(['genrsa', '-out', 'ca.key', '2048']);
  runOpenssl([
    'req', '-x509', '-new', '-nodes', '-key', 'ca.key', '-sha256', '-days', '1',
    '-subj', '/CN=CurriculumTestRootCA', '-out', 'ca.crt'
  ]);

  // 2. Valid server cert signed by Trusted CA for localhost
  fs.writeFileSync(
    path.join(dir, 'san_valid.cnf'),
    '[req]\ndistinguished_name=dn\n[dn]\n[ext]\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n'
  );
  runOpenssl(['genrsa', '-out', 'valid.key', '2048']);
  runOpenssl(['req', '-new', '-key', 'valid.key', '-subj', '/CN=localhost', '-out', 'valid.csr']);
  runOpenssl([
    'x509', '-req', '-in', 'valid.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial',
    '-out', 'valid.crt', '-days', '1', '-sha256', '-extfile', 'san_valid.cnf', '-extensions', 'ext'
  ]);

  // 3. Wrong-hostname server cert signed by Trusted CA (CN=wrong.example.test)
  fs.writeFileSync(
    path.join(dir, 'san_wrong.cnf'),
    '[req]\ndistinguished_name=dn\n[dn]\n[ext]\nsubjectAltName=DNS:wrong.example.test\n'
  );
  runOpenssl(['genrsa', '-out', 'wrong.key', '2048']);
  runOpenssl(['req', '-new', '-key', 'wrong.key', '-subj', '/CN=wrong.example.test', '-out', 'wrong.csr']);
  runOpenssl([
    'x509', '-req', '-in', 'wrong.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial',
    '-out', 'wrong.crt', '-days', '1', '-sha256', '-extfile', 'san_wrong.cnf', '-extensions', 'ext'
  ]);

  // 4. Untrusted self-signed cert for localhost
  runOpenssl(['genrsa', '-out', 'untrusted.key', '2048']);
  runOpenssl([
    'req', '-x509', '-new', '-nodes', '-key', 'untrusted.key', '-sha256', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
    '-out', 'untrusted.crt'
  ]);

  // 5. Expired server cert signed by Trusted CA (using openssl ca with past dates)
  fs.writeFileSync(path.join(dir, 'index.txt'), '');
  fs.writeFileSync(path.join(dir, 'serial'), '1000\n');
  fs.writeFileSync(
    path.join(dir, 'ca.cnf'),
    [
      '[ca]',
      'default_ca = CA_default',
      '[CA_default]',
      `dir = ${dir}`,
      'database = $dir/index.txt',
      'serial = $dir/serial',
      'new_certs_dir = $dir',
      'certificate = $dir/ca.crt',
      'private_key = $dir/ca.key',
      'default_md = sha256',
      'policy = policy_any',
      'copy_extensions = copy',
      '[policy_any]',
      'commonName = supplied'
    ].join('\n')
  );
  runOpenssl(['genrsa', '-out', 'expired.key', '2048']);
  runOpenssl([
    'req', '-new', '-key', 'expired.key', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
    '-out', 'expired.csr'
  ]);
  runOpenssl([
    'ca', '-batch', '-config', 'ca.cnf', '-in', 'expired.csr', '-out', 'expired.crt',
    '-startdate', '20200101000000Z', '-enddate', '20200102000000Z'
  ]);
}

async function runTlsHandshake(options: {
  serverKey: string;
  serverCert: string;
  clientTls: tls.ConnectionOptions;
  servername: string;
}): Promise<void> {
  const server = tls.createServer({
    key: fs.readFileSync(options.serverKey),
    cert: fs.readFileSync(options.serverCert)
  }, (socket) => {
    socket.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  try {
    await new Promise<void>((resolve, reject) => {
      const client = tls.connect(
        {
          host: '127.0.0.1',
          port: address.port,
          servername: options.servername,
          ...options.clientTls
        },
        () => {
          if (!client.authorized) {
            const err = client.authorizationError;
            client.destroy();
            reject(new Error(`TLS unauthorized: ${String(err)}`));
            return;
          }
          client.end();
          resolve();
        }
      );
      client.on('error', (err) => {
        client.destroy();
        reject(err);
      });
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// =============================================================================
// DB-01: Strict PostgreSQL TLS Certificate Verification Tests
// =============================================================================
test('DB-01: real TLS handshake succeeds with trusted CA + valid cert and fails closed on untrusted, expired, and wrong-hostname certs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'curriculum-db01-tls-'));
  try {
    generateEphemeralPki(tmpDir);
    const caPath = path.join(tmpDir, 'ca.crt');

    const strictCfg = buildStrictPostgresClientConfig({
      connectionString: 'postgres://curriculum_runtime:test@localhost:5432/testdb?sslmode=verify-full',
      env: { NODE_ENV: 'production', PGSSLROOTCERT: caPath }
    });
    assert.ok(strictCfg.ssl && typeof strictCfg.ssl === 'object');
    assert.equal(strictCfg.ssl.rejectUnauthorized, true);

    // 1. Valid CA + valid cert + matching hostname -> SUCCEEDS
    await runTlsHandshake({
      serverKey: path.join(tmpDir, 'valid.key'),
      serverCert: path.join(tmpDir, 'valid.crt'),
      clientTls: strictCfg.ssl as tls.ConnectionOptions,
      servername: 'localhost'
    });

    // 2. Untrusted self-signed certificate -> FAILS
    await assert.rejects(
      () =>
        runTlsHandshake({
          serverKey: path.join(tmpDir, 'untrusted.key'),
          serverCert: path.join(tmpDir, 'untrusted.crt'),
          clientTls: strictCfg.ssl as tls.ConnectionOptions,
          servername: 'localhost'
        }),
      /self-signed|unable to verify|certificate/i
    );

    // 3. Expired certificate -> FAILS
    await assert.rejects(
      () =>
        runTlsHandshake({
          serverKey: path.join(tmpDir, 'expired.key'),
          serverCert: path.join(tmpDir, 'expired.crt'),
          clientTls: strictCfg.ssl as tls.ConnectionOptions,
          servername: 'localhost'
        }),
      /expired|CERT_HAS_EXPIRED/i
    );

    // 4. Hostname mismatch certificate -> FAILS
    await assert.rejects(
      () =>
        runTlsHandshake({
          serverKey: path.join(tmpDir, 'wrong.key'),
          serverCert: path.join(tmpDir, 'wrong.crt'),
          clientTls: strictCfg.ssl as tls.ConnectionOptions,
          servername: 'localhost'
        }),
      /Hostname\/IP does not match|ERR_TLS_CERT_ALTNAME_INVALID/i
    );

    // 5. Missing CA file -> fails closed
    assert.throws(
      () =>
        buildStrictPostgresClientConfig({
          connectionString: 'postgres://u:p@db.example.com:5432/prod',
          env: {
            NODE_ENV: 'production',
            PGSSLROOTCERT: path.join(tmpDir, 'nonexistent-ca.crt')
          }
        }),
      (err: unknown) => err instanceof StrictPostgresTlsError && err.code === 'MISSING_CA_CERTIFICATE'
    );

    // 6. sslmode=disable rejected in production for remote hosts
    assert.throws(
      () =>
        buildStrictPostgresClientConfig({
          connectionString: 'postgres://u:p@db.supabase.co:5432/postgres?sslmode=disable',
          env: { NODE_ENV: 'production' }
        }),
      (err: unknown) => err instanceof StrictPostgresTlsError && err.code === 'INSECURE_TLS_FORBIDDEN'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('DB-01: zero insecure rejectUnauthorized:false paths exist in shell provisioning scripts or database adapters', () => {
  for (const relPath of [
    'deploy/provision-postgresql-databases.sh',
    'deploy/deploy-central-curriculum-textbook-databases.sh',
    'server/db/adapters/supabasePostgresAdapter.ts',
    'server/db/adapters/cloudSqlPostgresAdapter.ts',
    'server/db/adapters/standardPostgresAdapter.ts'
  ]) {
    const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
    assert.doesNotMatch(
      content,
      /rejectUnauthorized\s*:\s*false/,
      `${relPath} must never disable TLS certificate verification`
    );
  }
});

// =============================================================================
// DB-02: Dynamic Complete Migration Verification Tests
// =============================================================================
test('DB-02: dynamically discovers all migrations (001-094) and rejects missing, pending, failed, partial, duplicate, checksum-mismatched, gapped, or unexpected records', async () => {
  const inventory = await loadCanonicalMigrationInventory();
  assert.ok(inventory.count >= 94, `Expected >= 94 migrations, got ${inventory.count}`);
  assert.equal(inventory.highestVersion, inventory.count);

  const validApplied = inventory.migrations.map((m) => ({
    version: m.version,
    name: m.name,
    checksum: m.checksum,
    status: 'applied' as const
  }));

  // Complete 001..N passes
  const pass = verifyCompleteMigrationEvidence({
    expectedMigrations: inventory.migrations,
    appliedMigrations: validApplied
  });
  assert.equal(pass.verified, true);
  assert.equal(pass.appliedCount, inventory.count);

  // Truncated at legacy 088 fails!
  const truncated088 = verifyCompleteMigrationEvidence({
    expectedMigrations: inventory.migrations,
    appliedMigrations: validApplied.slice(0, 88)
  });
  assert.equal(truncated088.verified, false);
  assert.equal(truncated088.checks.allExpectedApplied, false);
  assert.ok(truncated088.missingVersions.includes(94));

  // Pending migration fails
  const withPending = verifyCompleteMigrationEvidence({
    expectedMigrations: inventory.migrations,
    appliedMigrations: validApplied.slice(0, -1),
    pendingVersions: [inventory.highestVersion]
  });
  assert.equal(withPending.verified, false);
  assert.equal(withPending.checks.zeroPending, false);

  // Failed migration fails
  const withFailed = verifyCompleteMigrationEvidence({
    expectedMigrations: inventory.migrations,
    appliedMigrations: [...validApplied.slice(0, -1), { ...validApplied[validApplied.length - 1], status: 'failed' }]
  });
  assert.equal(withFailed.verified, false);
  assert.equal(withFailed.checks.zeroFailed, false);

  // Partially applied (running) migration fails
  const withRunning = verifyCompleteMigrationEvidence({
    expectedMigrations: inventory.migrations,
    appliedMigrations: [...validApplied.slice(0, -1), { ...validApplied[validApplied.length - 1], status: 'running' }]
  });
  assert.equal(withRunning.verified, false);
  assert.equal(withRunning.checks.zeroPartiallyApplied, false);

  // Duplicate entry fails
  const withDuplicate = verifyCompleteMigrationEvidence({
    expectedMigrations: inventory.migrations,
    appliedMigrations: [...validApplied, validApplied[0]]
  });
  assert.equal(withDuplicate.verified, false);
  assert.equal(withDuplicate.checks.zeroDuplicateEntries, false);
  assert.deepEqual(withDuplicate.duplicateVersions, [1]);

  // Checksum mismatch fails
  const withBadChecksum = verifyCompleteMigrationEvidence({
    expectedMigrations: inventory.migrations,
    appliedMigrations: validApplied.map((m) =>
      m.version === 53 ? { ...m, checksum: 'f'.repeat(64) } : m
    )
  });
  assert.equal(withBadChecksum.verified, false);
  assert.equal(withBadChecksum.checks.checksumsMatch, false);
  assert.equal(withBadChecksum.checksumMismatches[0]?.version, 53);

  // Sequence gap fails
  const withGap = verifyCompleteMigrationEvidence({
    expectedMigrations: inventory.migrations,
    appliedMigrations: validApplied.filter((m) => m.version !== 53)
  });
  assert.equal(withGap.verified, false);
  assert.equal(withGap.checks.orderingConsistent, false);
  assert.deepEqual(withGap.sequenceGaps, [53]);

  // Unexpected rogue migration version fails
  const withUnexpected = verifyCompleteMigrationEvidence({
    expectedMigrations: inventory.migrations,
    appliedMigrations: [
      ...validApplied,
      { version: 999, name: '999_rogue.sql', checksum: 'a'.repeat(64), status: 'applied' }
    ]
  });
  assert.equal(withUnexpected.verified, false);
  assert.equal(withUnexpected.checks.zeroUnexpectedMigrations, false);
  assert.deepEqual(withUnexpected.unexpectedVersions, [999]);
});

// =============================================================================
// DB-04 & DB-05: Cloud SQL Allocation Safety & 13-Point Instance Reconciliation
// =============================================================================
test('DB-04: allocation validator enforces all 4 deployment categories and hard-blocks Central Curriculum Server and Rentmaikar from Cloud SQL', () => {
  // 1. Valid Central on Supabase
  assert.equal(
    validateDatabaseAllocation({
      deploymentCategory: 'central_curriculum_server',
      databaseProvider: 'supabase_postgres',
      databaseStrategy: 'shared_schema_isolated',
      region: 'europe-west1',
      databaseName: 'postgres',
      tenantOrOrgOwner: 'curriculum_server_central',
      postgresqlVersion: 'PostgreSQL 17'
    }).allowed,
    true
  );

  // 2. Central Curriculum Server on Cloud SQL -> REJECTED
  const centralOnCloudSql = validateDatabaseAllocation({
    deploymentCategory: 'central_curriculum_server',
    databaseProvider: 'cloud_sql_postgres',
    databaseStrategy: 'dedicated_database',
    gcpProjectId: 'curious-subject-477114-e4',
    region: 'europe-west1',
    cloudSqlInstanceName: 'curriculum-postgres-prod',
    databaseName: 'curriculum_platform',
    tenantOrOrgOwner: 'curriculum_server_central',
    postgresqlVersion: 'PostgreSQL 17'
  });
  assert.equal(centralOnCloudSql.allowed, false);
  assert.ok(centralOnCloudSql.violations.some((v) => v.includes('CENTRAL_CURRICULUM_SERVER_CLOUD_SQL_PROHIBITED')));
  assert.ok(centralOnCloudSql.violations.some((v) => v.includes('UNSAFE_CLOUD_SQL_DATABASE_NAME')));

  // 3. Rentmaikar on EastForte Cloud SQL -> REJECTED
  const rentmaikarBlocked = validateDatabaseAllocation({
    deploymentCategory: 'eastforte_organisational_project',
    databaseProvider: 'cloud_sql_postgres',
    databaseStrategy: 'organisational_dedicated_database',
    gcpProjectId: 'curious-subject-477114-e4',
    region: 'europe-west1',
    cloudSqlInstanceName: 'eastforte-pg17',
    databaseName: 'rentmaikar_prod',
    tenantOrOrgOwner: 'rentmaikar',
    postgresqlVersion: 'PostgreSQL 17'
  });
  assert.equal(rentmaikarBlocked.allowed, false);
  assert.ok(rentmaikarBlocked.violations.some((v) => v.includes('RENTMAIKAR_CLOUD_SQL_PROHIBITED')));

  // 4. Customer-owned standalone school attempting EastForte project -> REJECTED
  const customerInEastForte = validateDatabaseAllocation({
    deploymentCategory: 'customer_owned_standalone_school',
    databaseProvider: 'cloud_sql_postgres',
    databaseStrategy: 'dedicated_customer_gcp_project',
    gcpProjectId: 'curious-subject-477114-e4',
    region: 'europe-west1',
    cloudSqlInstanceName: 'school-alpha-pg17',
    databaseName: 'school_alpha_db',
    tenantOrOrgOwner: 'school_alpha',
    postgresqlVersion: 'PostgreSQL 17',
    customerProjectApproved: true
  });
  assert.equal(customerInEastForte.allowed, false);
  assert.ok(customerInEastForte.violations.some((v) => v.includes('CUSTOMER_OWNED_PROJECT_CONFLICT')));

  // 5. Valid standalone school in customer-owned GCP project -> ALLOWED
  assert.equal(
    validateDatabaseAllocation({
      deploymentCategory: 'customer_owned_standalone_school',
      databaseProvider: 'cloud_sql_postgres',
      databaseStrategy: 'dedicated_customer_gcp_project',
      gcpProjectId: 'school-alpha-gcp-prod',
      region: 'europe-west1',
      cloudSqlInstanceName: 'school-alpha-pg17',
      databaseName: 'school_alpha_db',
      tenantOrOrgOwner: 'school_alpha',
      postgresqlVersion: 'PostgreSQL 17',
      customerProjectApproved: true
    }).allowed,
    true
  );

  // 6. CLI negative tests against deploy/provision-postgresql-databases.sh
  const scriptPath = path.join(REPO_ROOT, 'deploy/provision-postgresql-databases.sh');
  const blockedCliCases: Array<{ label: string; args: string[]; expectedError: RegExp }> = [
    {
      label: 'missing explicit Cloud SQL parameters',
      args: [scriptPath, '--mode=gcp-cloudsql', '--dry-run'],
      expectedError: /mandatory|requires explicit/i
    },
    {
      label: 'central_curriculum_server on gcp-cloudsql',
      args: [
        scriptPath, '--mode=gcp-cloudsql', '--dry-run',
        '--deployment-category=central_curriculum_server',
        '--database-strategy=dedicated_database',
        '--project-id=curious-subject-477114-e4',
        '--region=europe-west1',
        '--cloud-sql-instance=school-pg17',
        '--database-name=school_db',
        '--tenant-owner=central',
        '--pg-version=17'
      ],
      expectedError: /cannot target Google Cloud SQL|Supabase PostgreSQL 17/i
    },
    {
      label: 'curriculum_platform database on gcp-cloudsql',
      args: [
        scriptPath, '--mode=gcp-cloudsql', '--dry-run',
        '--deployment-category=eastforte_organisational_project',
        '--database-strategy=dedicated_database',
        '--project-id=curious-subject-477114-e4',
        '--region=europe-west1',
        '--cloud-sql-instance=eastforte-pg17',
        '--database-name=curriculum_platform',
        '--tenant-owner=eastforte',
        '--pg-version=17'
      ],
      expectedError: /curriculum_platform/i
    },
    {
      label: 'rentmaikar target on gcp-cloudsql',
      args: [
        scriptPath, '--mode=gcp-cloudsql', '--dry-run',
        '--deployment-category=eastforte_organisational_project',
        '--database-strategy=dedicated_database',
        '--project-id=curious-subject-477114-e4',
        '--region=europe-west1',
        '--cloud-sql-instance=eastforte-pg17',
        '--database-name=rentmaikar_prod',
        '--tenant-owner=eastforte',
        '--pg-version=17'
      ],
      expectedError: /Rentmaikar/i
    }
  ];

  for (const tc of blockedCliCases) {
    const res = spawnSync('bash', tc.args, { cwd: REPO_ROOT, encoding: 'utf8' });
    assert.notEqual(res.status, 0, `CLI case '${tc.label}' must exit non-zero`);
    assert.match(`${res.stdout}\n${res.stderr}`, tc.expectedError, `CLI case '${tc.label}' error message`);
  }
});

test('DB-05: Cloud SQL 13-point reconciliation classifies all 5 states cleanly and preserves unresolved instance naming discrepancy', () => {
  assert.equal(CANONICAL_CLOUD_SQL_CONFIG.recordedInstanceNameDiscrepancy.resolved, false);
  assert.equal(CANONICAL_CLOUD_SQL_CONFIG.recordedInstanceNameDiscrepancy.legacyDeploymentScriptName, 'curriculum-postgres-prod');
  assert.equal(CANONICAL_CLOUD_SQL_CONFIG.recordedInstanceNameDiscrepancy.phase1ArchitectureDocName, 'curriculum-postgres-primary');

  const policy = {
    expectedInstanceName: 'eastforte-school-pg17',
    expectedProjectId: 'curious-subject-477114-e4',
    expectedRegion: 'europe-west1'
  };

  const compliantInstance: ObservedCloudSqlInstance = {
    exists: true,
    projectId: 'curious-subject-477114-e4',
    region: 'europe-west1',
    instanceName: 'eastforte-school-pg17',
    databaseVersion: 'POSTGRES_17',
    availabilityType: 'REGIONAL',
    backupEnabled: true,
    retainedBackupsCount: 14,
    pointInTimeRecoveryEnabled: true,
    deletionProtectionEnabled: true,
    storageType: 'PD_SSD',
    storageSizeGb: 100,
    storageAutoResize: true,
    sslMode: 'ENCRYPTED_ONLY',
    publicIpEnabled: false,
    privateNetworkConfigured: true,
    maintenanceWindowConfigured: true,
    authorizedServiceIdentities: [...CANONICAL_CLOUD_SQL_CONFIG.authorizedServiceIdentities]
  };

  // 1. COMPLIANT_EXISTING_INSTANCE
  const s1 = reconcileCloudSqlInstance(compliantInstance, policy);
  assert.equal(s1.status, 'COMPLIANT_EXISTING_INSTANCE');
  assert.equal(s1.autoRecreatePermitted, false);
  assert.equal(s1.autoDeletePermitted, false);

  // 2. EXISTING_REQUIRES_NON_DESTRUCTIVE_RECONCILIATION
  const s2 = reconcileCloudSqlInstance(
    { ...compliantInstance, pointInTimeRecoveryEnabled: false, maintenanceWindowConfigured: false },
    policy
  );
  assert.equal(s2.status, 'EXISTING_REQUIRES_NON_DESTRUCTIVE_RECONCILIATION');

  // 3. EXISTING_REQUIRES_PRIVILEGED_MODIFICATION
  const s3 = reconcileCloudSqlInstance(
    { ...compliantInstance, availabilityType: 'ZONAL', deletionProtectionEnabled: false },
    policy
  );
  assert.equal(s3.status, 'EXISTING_REQUIRES_PRIVILEGED_MODIFICATION');

  // 4. CONFLICTING_OR_UNSAFE_INSTANCE (wrong engine version or insecure SSL)
  const s4 = reconcileCloudSqlInstance(
    { ...compliantInstance, databaseVersion: 'POSTGRES_16', sslMode: 'ALLOW_UNENCRYPTED_AND_ENCRYPTED' },
    policy
  );
  assert.equal(s4.status, 'CONFLICTING_OR_UNSAFE_INSTANCE');

  // 5. MISSING_INSTANCE
  const s5 = reconcileCloudSqlInstance(null, {
    ...policy,
    expectedInstanceName: 'curriculum-postgres-prod'
  });
  assert.equal(s5.status, 'MISSING_INSTANCE');
  assert.equal(s5.namingDiscrepancyRecorded, true);
});

// =============================================================================
// DB-07: Connection Pooling & Multi-Workload Aggregate Capacity Governance
// =============================================================================
test('DB-07: aggregate database capacity validator enforces connection ceilings, runtime/migration separation, timeouts, bounded retries, and telemetry', () => {
  const validWorkloads: WorkloadPoolBudget[] = [
    {
      workloadId: 'unified-backend',
      serviceKind: 'runtime_service',
      poolRole: 'runtime',
      instanceCount: 5,
      maxConnectionsPerInstance: 10,
      idleTimeoutMs: 30_000,
      connectionTimeoutMs: 5_000,
      statementTimeoutMs: 15_000,
      retryPolicy: { maxAttempts: 3, initialDelayMs: 250, maxDelayMs: 5_000, backoffMultiplier: 2 },
      telemetryEnabled: true,
      credentialIdentity: 'curriculum_runtime'
    },
    {
      workloadId: 'migrator',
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
  ];

  const ok = validateAggregateDatabaseCapacity({ workloads: validWorkloads });
  assert.equal(ok.compliant, true);
  assert.equal(ok.aggregateRuntimeDemand, 50);
  assert.equal(ok.aggregateMigrationDemand, 4);

  // Aggregate exceeding max_connections rejected
  const overBudget = validateAggregateDatabaseCapacity({
    policy: { databaseMaxConnections: 50 },
    workloads: validWorkloads
  });
  assert.equal(overBudget.compliant, false);
  assert.ok(overBudget.violations.some((v) => v.code === 'AGGREGATE_MAX_CONNECTIONS_EXCEEDED'));

  // Shared runtime/migration credential identity rejected
  const sharedCreds = validateAggregateDatabaseCapacity({
    workloads: [
      validWorkloads[0],
      { ...validWorkloads[1], credentialIdentity: 'curriculum_runtime' }
    ]
  });
  assert.equal(sharedCreds.compliant, false);
  assert.ok(sharedCreds.violations.some((v) => v.code === 'RUNTIME_MIGRATION_CREDENTIAL_COLLISION'));

  // Unbounded retry & disabled telemetry rejected
  const unsafeRetryAndTelemetry = validateAggregateDatabaseCapacity({
    workloads: [
      {
        ...validWorkloads[0],
        telemetryEnabled: false,
        retryPolicy: { maxAttempts: 99, initialDelayMs: 100, maxDelayMs: 60_000, backoffMultiplier: 2 }
      }
    ]
  });
  assert.equal(unsafeRetryAndTelemetry.compliant, false);
  assert.ok(unsafeRetryAndTelemetry.violations.some((v) => v.code === 'UNBOUNDED_OR_EXCESSIVE_RETRY_POLICY'));
  assert.ok(unsafeRetryAndTelemetry.violations.some((v) => v.code === 'OBSERVABILITY_DISABLED'));
});

// =============================================================================
// DB-08: 10-Point Backup & Disaster Recovery Acceptance Framework
// =============================================================================
test('DB-08: recovery acceptance framework certifies complete isolated PG17 drills, blocks production overwrite, and keeps missing drills NOT_VERIFIED', () => {
  const nowMs = Date.parse('2026-12-24T12:00:00.000Z');
  const recentBackup = '2026-12-24T06:00:00.000Z';

  // 1. Complete passing isolated drill
  const pass = evaluateDatabaseRecoveryAcceptance({
    deploymentCategory: 'central_curriculum_server',
    databaseProvider: 'supabase_postgres',
    productionIdentifier: 'supabase-central-prod',
    automatedBackupConfigured: true,
    lastBackupCompletedAt: recentBackup,
    lastBackupArtifactRef: 'supabase-snap-20261224',
    retentionDays: 30,
    pitrEnabled: true,
    pitrWindowDays: 7,
    restorationRunbookPath: 'docs/architecture/DATABASE_SECURITY_AND_RECOVERY.md',
    restorationDrill: {
      executedAt: '2026-12-24T09:00:00.000Z',
      restoreTargetEnvironment: 'isolated_recovery',
      restoreTargetIdentifier: 'supabase-dr-isolated-drill-01',
      restoredPgMajorVersion: 17,
      schemaAndMigrationIntegrityPassed: true,
      rlsAndAuthIntegrityPassed: true,
      checksumOrRowCountVerified: true,
      measuredRtoMinutes: 28,
      measuredRpoMinutes: 4,
      evidenceReference: 'dr-drill-2026-12-24-001'
    },
    nowMs
  });
  assert.equal(pass.overallStatus, 'PASS');
  assert.equal(pass.recoveryCertified, true);
  assert.equal(pass.criteria.length, 10);

  // 2. Production target overwrite attempt HARD-BLOCKED
  const prodOverwrite = evaluateDatabaseRecoveryAcceptance({
    deploymentCategory: 'central_curriculum_server',
    databaseProvider: 'supabase_postgres',
    productionIdentifier: 'supabase-central-prod',
    automatedBackupConfigured: true,
    lastBackupCompletedAt: recentBackup,
    lastBackupArtifactRef: 'supabase-snap-20261224',
    retentionDays: 30,
    pitrEnabled: true,
    pitrWindowDays: 7,
    restorationRunbookPath: 'docs/architecture/DATABASE_SECURITY_AND_RECOVERY.md',
    restorationDrill: {
      executedAt: '2026-12-24T09:00:00.000Z',
      restoreTargetEnvironment: 'production',
      restoreTargetIdentifier: 'supabase-central-prod',
      restoredPgMajorVersion: 17,
      schemaAndMigrationIntegrityPassed: true,
      rlsAndAuthIntegrityPassed: true,
      checksumOrRowCountVerified: true,
      measuredRtoMinutes: 10,
      measuredRpoMinutes: 2,
      evidenceReference: 'dr-bad-prod-target'
    },
    nowMs
  });
  assert.equal(prodOverwrite.overallStatus, 'BLOCKED');
  assert.equal(prodOverwrite.recoveryCertified, false);

  // 3. RTO/RPO breach -> FAIL
  const rtoBreach = evaluateDatabaseRecoveryAcceptance({
    deploymentCategory: 'central_curriculum_server',
    databaseProvider: 'supabase_postgres',
    productionIdentifier: 'supabase-central-prod',
    automatedBackupConfigured: true,
    lastBackupCompletedAt: recentBackup,
    lastBackupArtifactRef: 'supabase-snap-20261224',
    retentionDays: 30,
    pitrEnabled: true,
    pitrWindowDays: 7,
    restorationRunbookPath: 'docs/architecture/DATABASE_SECURITY_AND_RECOVERY.md',
    restorationDrill: {
      executedAt: '2026-12-24T09:00:00.000Z',
      restoreTargetEnvironment: 'isolated_recovery',
      restoreTargetIdentifier: 'supabase-dr-isolated-drill-02',
      restoredPgMajorVersion: 17,
      schemaAndMigrationIntegrityPassed: true,
      rlsAndAuthIntegrityPassed: true,
      checksumOrRowCountVerified: true,
      measuredRtoMinutes: 120,
      measuredRpoMinutes: 45,
      evidenceReference: 'dr-breach-02'
    },
    nowMs
  });
  assert.equal(rtoBreach.overallStatus, 'FAIL');
  assert.equal(rtoBreach.recoveryCertified, false);

  // 4. Missing live drill -> NOT_VERIFIED (never PASS!)
  const unverified = evaluateDatabaseRecoveryAcceptance({
    deploymentCategory: 'central_curriculum_server',
    databaseProvider: 'supabase_postgres',
    productionIdentifier: 'supabase-central-prod',
    automatedBackupConfigured: null,
    pitrEnabled: null,
    restorationRunbookPath: 'docs/architecture/DATABASE_SECURITY_AND_RECOVERY.md',
    restorationDrill: null,
    nowMs
  });
  assert.equal(unverified.overallStatus, 'NOT_VERIFIED');
  assert.equal(unverified.recoveryCertified, false);
});

// =============================================================================
// DB-09: Cloud Build Exclusive Provisioning Governance
// =============================================================================
test('DB-09: Cloud Build provisioning trigger enforces fail-closed UNSET Cloud SQL defaults, native human approval, main-only, zero PR access, and zero GitHub Actions workflows', () => {
  const pgCb = fs.readFileSync(
    path.join(REPO_ROOT, 'deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml'),
    'utf8'
  );
  const triggersYaml = fs.readFileSync(
    path.join(REPO_ROOT, 'deploy/cloud-build/privileged-execution-triggers.yaml'),
    'utf8'
  );

  assert.match(pgCb, /_CLOUD_SQL_INSTANCE:\s*UNSET/);
  assert.match(pgCb, /_PG_DATABASE:\s*UNSET/);
  assert.match(pgCb, /_DEPLOYMENT_CATEGORY:\s*central_curriculum_server/);
  assert.match(pgCb, /_DRY_RUN:\s*'true'/);
  assert.match(pgCb, /_CONFIRM_GCP_INFRASTRUCTURE:\s*'false'/);
  assert.match(pgCb, /_PIAM_APPROVAL_REF:\s*UNSET/);
  assert.match(triggersYaml, /name:\s*curriculum-provision-postgresql-databases/);
  assert.match(triggersYaml, /approvalRequired:\s*true/);
  assert.match(triggersYaml, /approvedBranch:\s*\^main\$/);
  assert.match(triggersYaml, /_CLOUD_SQL_INSTANCE:\s*UNSET/);
  assert.match(triggersYaml, /_PG_DATABASE:\s*UNSET/);
  assert.equal(
    fs.existsSync(path.join(REPO_ROOT, '.github/workflows/provision-postgresql-databases.yml')),
    false
  );
});

// =============================================================================
// DB-11: Standardised Unified Database Production Readiness Engine
// =============================================================================
test('DB-11: unified readiness engine covers all 4 deployment categories, never treats NOT_VERIFIED as PASS, and deeply redacts credentials', async () => {
  const inventory = await loadCanonicalMigrationInventory();
  const baseWorkloads: WorkloadPoolBudget[] = [
    {
      workloadId: 'unified-backend',
      serviceKind: 'runtime_service',
      poolRole: 'runtime',
      instanceCount: 4,
      maxConnectionsPerInstance: 10,
      idleTimeoutMs: 30_000,
      connectionTimeoutMs: 5_000,
      statementTimeoutMs: 15_000,
      retryPolicy: { maxAttempts: 3, initialDelayMs: 200, maxDelayMs: 4_000, backoffMultiplier: 2 },
      telemetryEnabled: true,
      credentialIdentity: 'curriculum_runtime'
    },
    {
      workloadId: 'migrator',
      serviceKind: 'migration_worker',
      poolRole: 'migration',
      instanceCount: 1,
      maxConnectionsPerInstance: 4,
      idleTimeoutMs: 15_000,
      connectionTimeoutMs: 10_000,
      statementTimeoutMs: 30_000,
      retryPolicy: { maxAttempts: 1, initialDelayMs: 200, maxDelayMs: 2_000, backoffMultiplier: 1 },
      telemetryEnabled: true,
      credentialIdentity: 'curriculum_migrator'
    }
  ];

  // 1. Offline evaluation with live checks NOT_VERIFIED -> BLOCKED_PENDING_EXTERNAL_CONFIGURATION (NEVER PRODUCTION_READY!)
  const offlineInput: DatabaseProductionReadinessInput = {
    deploymentCategory: 'central_curriculum_server',
    allocation: {
      deploymentCategory: 'central_curriculum_server',
      databaseProvider: 'supabase_postgres',
      databaseStrategy: 'shared_schema_isolated',
      region: 'europe-west1',
      databaseName: 'postgres',
      tenantOrOrgOwner: 'curriculum_server_central',
      postgresqlVersion: 'PostgreSQL 17'
    },
    expectedMigrations: inventory.migrations,
    liveMigrationLedger: null,
    tlsEvidence: {
      staticZeroInsecureTlsVerified: true,
      liveTlsHandshakeVerified: null,
      evidenceReference: 'postgres://leaked_user:super_secret_pw@db.supabase.co:5432/postgres Bearer eyJhbGciOiJIUzI1NiJ9.secret'
    },
    runtimeSecurityEvidence: {
      nonOwnerNoSuperuserNoBypassRlsVerified: null,
      forcedRlsAndCrossTenantVerified: null,
      scmeSecretManagementVerified: null,
      evidenceReference: 'runtime-audit'
    },
    capacityInput: { workloads: baseWorkloads, evidenceReference: 'capacity-policy' },
    recoveryInput: {
      deploymentCategory: 'central_curriculum_server',
      databaseProvider: 'supabase_postgres',
      productionIdentifier: 'supabase-central-prod',
      automatedBackupConfigured: null,
      pitrEnabled: null,
      restorationRunbookPath: 'docs/architecture/DATABASE_SECURITY_AND_RECOVERY.md',
      restorationDrill: null
    },
    governanceEvidence: {
      approvalBoundProviderEnforced: true,
      cloudBuildExclusivePlaneVerified: true,
      zeroGithubActionsWorkflowsVerified: true,
      piamAndHumanApprovalVerified: null,
      mainBranchProtectionVerified: null,
      evidenceReference: 'cloudbuild-gov'
    }
  };

  const offlineReport = evaluateDatabaseProductionReadiness(offlineInput);
  assert.equal(offlineReport.overallResult, 'BLOCKED_PENDING_EXTERNAL_CONFIGURATION');
  assert.equal(offlineReport.productionCertified, false);
  assert.ok(offlineReport.summary.notVerified > 0);
  assert.equal(offlineReport.summary.notApplicable, 1); // Cloud SQL reconciliation NOT_APPLICABLE on Central Supabase
  // Deep credential redaction verified
  const serialized = JSON.stringify(offlineReport);
  assert.doesNotMatch(serialized, /super_secret_pw/);
  assert.doesNotMatch(serialized, /eyJhbGciOiJIUzI1NiJ9/);
  assert.match(serialized, /\[REDACTED\]/);

  // 2. Complete verified live evidence -> PRODUCTION_READY
  const fullyVerifiedReport = evaluateDatabaseProductionReadiness({
    ...offlineInput,
    liveMigrationLedger: {
      appliedMigrations: inventory.migrations.map((m) => ({
        version: m.version,
        name: m.name,
        checksum: m.checksum,
        status: 'applied'
      })),
      evidenceReference: 'live-pg17-migration-ledger'
    },
    tlsEvidence: {
      staticZeroInsecureTlsVerified: true,
      liveTlsHandshakeVerified: true,
      evidenceReference: 'live-tls-probe'
    },
    runtimeSecurityEvidence: {
      nonOwnerNoSuperuserNoBypassRlsVerified: true,
      forcedRlsAndCrossTenantVerified: true,
      scmeSecretManagementVerified: true,
      evidenceReference: 'live-rls-acceptance'
    },
    recoveryInput: {
      deploymentCategory: 'central_curriculum_server',
      databaseProvider: 'supabase_postgres',
      productionIdentifier: 'supabase-central-prod',
      automatedBackupConfigured: true,
      lastBackupCompletedAt: new Date(Date.now() - 3_600_000).toISOString(),
      lastBackupArtifactRef: 'supabase-backup-verified-001',
      retentionDays: 30,
      pitrEnabled: true,
      pitrWindowDays: 7,
      restorationRunbookPath: 'docs/architecture/DATABASE_SECURITY_AND_RECOVERY.md',
      restorationDrill: {
        executedAt: new Date(Date.now() - 1_800_000).toISOString(),
        restoreTargetEnvironment: 'isolated_recovery',
        restoreTargetIdentifier: 'supabase-dr-isolated-01',
        restoredPgMajorVersion: 17,
        schemaAndMigrationIntegrityPassed: true,
        rlsAndAuthIntegrityPassed: true,
        checksumOrRowCountVerified: true,
        measuredRtoMinutes: 22,
        measuredRpoMinutes: 3,
        evidenceReference: 'dr-drill-pass-01'
      }
    },
    governanceEvidence: {
      approvalBoundProviderEnforced: true,
      cloudBuildExclusivePlaneVerified: true,
      zeroGithubActionsWorkflowsVerified: true,
      piamAndHumanApprovalVerified: true,
      mainBranchProtectionVerified: true,
      evidenceReference: 'cloudbuild-and-github-verified'
    }
  });
  assert.equal(fullyVerifiedReport.overallResult, 'PRODUCTION_READY');
  assert.equal(fullyVerifiedReport.productionCertified, true);
  assert.equal(fullyVerifiedReport.summary.failed, 0);
  assert.equal(fullyVerifiedReport.summary.notVerified, 0);
});
