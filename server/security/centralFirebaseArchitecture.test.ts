import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  CENTRAL_FIREBASE_ARCHITECTURE_CONTRACT,
  UnconfiguredCentralFirebaseAuthAdapter,
  UnconfiguredCentralFirebaseStorageAdapter,
  authorizeCentralFirebaseStorageAccess,
  inspectPackageManifestDependencies,
  inspectProvisioningArtifactForFirestoreOrFirebase,
  inspectRepositoryCentralFirebaseCompliance,
  inspectSourceCodeForProhibitedFirebasePatterns,
  validateCentralFirebaseStoragePath,
  validateFirebaseStorageSecurityRules,
  type AuthoritativeBackendAuthorizationContext
} from './centralFirebaseArchitecture';
import { UnifiedConnectivityTestSuite } from '../unifiedConnectivityTests';

function makeAuthContext(
  overrides: Partial<AuthoritativeBackendAuthorizationContext> = {}
): AuthoritativeBackendAuthorizationContext {
  return {
    verifiedIdentity: {
      uid: 'fb-uid-principal-01',
      email: 'principal@apexcollege.sch.ng',
      emailVerified: true,
      centralFirebaseProjectId: 'curriculum-central-auth',
      authTimeEpochSeconds: Math.floor(Date.now() / 1000) - 60,
      signInProvider: 'password'
    },
    tenantId: 'tenant-apex-01',
    applicationInstanceId: 'inst-apex-flow-01',
    authoritativeRole: 'principal',
    authoritativePermissions: ['storage.objects.read', 'storage.objects.write'],
    ownershipVerifiedFromPostgres: true,
    membershipVerifiedFromPostgres: true,
    authorizationSource: 'postgresql_unified_backend',
    ...overrides
  };
}

test('Central Firebase architecture contract defines all 5 technologies and bans per-school Firebase & Firestore', () => {
  assert.equal(CENTRAL_FIREBASE_ARCHITECTURE_CONTRACT.singleCentralFirebaseAuthRequired, true);
  assert.equal(CENTRAL_FIREBASE_ARCHITECTURE_CONTRACT.singleCentralFirebaseStorageRequired, true);
  assert.equal(CENTRAL_FIREBASE_ARCHITECTURE_CONTRACT.perSchoolFirebaseProjectsForbidden, true);
  assert.equal(CENTRAL_FIREBASE_ARCHITECTURE_CONTRACT.perSchoolFirebaseAuthForbidden, true);
  assert.equal(CENTRAL_FIREBASE_ARCHITECTURE_CONTRACT.perSchoolFirebaseStorageForbidden, true);
  assert.equal(CENTRAL_FIREBASE_ARCHITECTURE_CONTRACT.firestoreExpresslyExcluded, true);
  assert.equal(CENTRAL_FIREBASE_ARCHITECTURE_CONTRACT.postgresqlRelationalAuthority, true);
  assert.equal(CENTRAL_FIREBASE_ARCHITECTURE_CONTRACT.firebaseAuthIdentityOnlyNotAuthorization, true);

  const byTech = new Map(
    CENTRAL_FIREBASE_ARCHITECTURE_CONTRACT.responsibilities.map(entry => [entry.technology, entry])
  );
  assert.equal(byTech.size, 5);
  assert.equal(byTech.get('Firebase Authentication')?.allowedInArchitecture, true);
  assert.equal(byTech.get('Firebase Authentication')?.perSchoolProvisioningPermitted, false);
  assert.equal(byTech.get('Firebase Storage')?.allowedInArchitecture, true);
  assert.equal(byTech.get('Firebase Storage')?.perSchoolProvisioningPermitted, false);
  assert.equal(byTech.get('PostgreSQL')?.allowedInArchitecture, true);
  assert.equal(byTech.get('Firestore')?.allowedInArchitecture, false);
  assert.equal(byTech.get('Firestore')?.perSchoolProvisioningPermitted, false);
  assert.equal(byTech.get('WIF')?.allowedInArchitecture, true);
});

test('Package manifest inspector allows central Firebase Auth/Storage SDKs and rejects Firestore packages', () => {
  const approvedCheck = inspectPackageManifestDependencies({
    dependencies: {
      pg: '^8.16.3',
      firebase: '^11.0.0',
      'firebase-admin': '^13.0.0',
      '@firebase/auth': '^1.7.0',
      '@firebase/storage': '^0.13.0'
    }
  });
  assert.equal(approvedCheck.compliant, true);
  assert.equal(approvedCheck.firestoreDependencies.length, 0);
  assert.deepEqual(approvedCheck.approvedFirebaseDependencies.sort(), [
    '@firebase/auth',
    '@firebase/storage',
    'firebase',
    'firebase-admin'
  ]);
  assert.equal(approvedCheck.violations.length, 0);

  const prohibitedCheck = inspectPackageManifestDependencies({
    dependencies: {
      '@google-cloud/firestore': '^7.10.0',
      '@firebase/firestore': '^4.7.0'
    },
    devDependencies: {
      firestore: '^1.1.6'
    }
  });
  assert.equal(prohibitedCheck.compliant, false);
  assert.equal(prohibitedCheck.firestoreDependencies.length, 3);
  assert.equal(prohibitedCheck.violations.length, 3);
  assert.ok(prohibitedCheck.violations.every(v => v.ruleId === 'FIRESTORE_SDK_DEPENDENCY'));
});

test('Source code inspector allows central Firebase Auth/Storage imports and blocks Firestore, per-school Firebase, and Postgres replacement', () => {
  const validCentralUsage = `
    import { getAuth, signInWithEmailAndPassword } from 'firebase/auth';
    import { getStorage, ref } from 'firebase/storage';
    import { getAuth as getAdminAuth } from 'firebase-admin/auth';
    import { getStorage as getAdminStorage } from 'firebase-admin/storage';
    export const centralAuth = getAuth;
    export const centralStorage = getStorage;
  `;
  assert.deepEqual(
    inspectSourceCodeForProhibitedFirebasePatterns(validCentralUsage, 'server/auth/centralFirebase.ts'),
    []
  );

  const firestoreImport = `
    import { getFirestore, collection } from 'firebase/firestore';
    const db = getFirestore();
  `;
  const fsViolations = inspectSourceCodeForProhibitedFirebasePatterns(firestoreImport, 'server/bad/firestore.ts');
  assert.ok(fsViolations.some(v => v.ruleId === 'FIRESTORE_IMPORT_OR_USAGE'));

  const adminFirestore = `
    import admin from 'firebase-admin';
    const db = admin.firestore();
  `;
  assert.ok(
    inspectSourceCodeForProhibitedFirebasePatterns(adminFirestore, 'server/bad/adminFs.ts').some(
      v => v.ruleId === 'FIRESTORE_IMPORT_OR_USAGE'
    )
  );

  const perSchoolProject = `
    async function provisionSchoolFirebaseProject(schoolId: string) {
      return fetch('https://firebase.googleapis.com/v1beta1/projects/' + schoolId + ':addFirebase');
    }
  `;
  assert.ok(
    inspectSourceCodeForProhibitedFirebasePatterns(perSchoolProject, 'server/bad/schoolProj.ts').some(
      v => v.ruleId === 'PER_SCHOOL_FIREBASE_PROJECT_CREATION'
    )
  );

  const perSchoolAuth = `
    async function createSchoolFirebaseAuth(schoolId: string) {
      return auth.tenantManager().createTenant({ displayName: schoolId });
    }
  `;
  assert.ok(
    inspectSourceCodeForProhibitedFirebasePatterns(perSchoolAuth, 'server/bad/schoolAuth.ts').some(
      v => v.ruleId === 'PER_SCHOOL_FIREBASE_AUTH_CREATION'
    )
  );

  const replacePostgres = `
    export const config = { primaryRelationalStore: 'firestore', replacePostgresWithFirebase: true };
  `;
  assert.ok(
    inspectSourceCodeForProhibitedFirebasePatterns(replacePostgres, 'server/bad/replacePg.ts').some(
      v => v.ruleId === 'FIREBASE_REPLACING_POSTGRESQL'
    )
  );
});

test('Provisioning artifact inspector detects Firestore provisioning and Firebase scope creep in PostgreSQL-only workflows', () => {
  const firestoreWorkflow = `
    steps:
      - run: gcloud services enable firestore.googleapis.com
      - run: gcloud firestore databases create --region=europe-west1
  `;
  const fsViolations = inspectProvisioningArtifactForFirestoreOrFirebase(
    firestoreWorkflow,
    '.github/workflows/bad.yml'
  );
  assert.ok(fsViolations.some(v => v.ruleId === 'FIRESTORE_PROVISIONING_STEP'));

  const firebaseInPgScript = `
    #!/usr/bin/env bash
    # Comments mentioning firestore.googleapis.com should be ignored
    gcloud services enable sqladmin.googleapis.com
    gcloud services enable firebasestorage.googleapis.com
  `;
  const pgViolations = inspectProvisioningArtifactForFirestoreOrFirebase(
    firebaseInPgScript,
    'deploy/provision-postgresql-databases.sh',
    { postgresOnlyArtifact: true }
  );
  assert.ok(pgViolations.some(v => v.ruleId === 'POSTGRES_WORKFLOW_SCOPE_CREEP'));

  const cleanPgScript = `
    #!/usr/bin/env bash
    # PostgreSQL-only provisioning; Firestore is expressly excluded.
    gcloud services enable sqladmin.googleapis.com secretmanager.googleapis.com
  `;
  assert.deepEqual(
    inspectProvisioningArtifactForFirestoreOrFirebase(
      cleanPgScript,
      'deploy/provision-postgresql-databases.sh',
      { postgresOnlyArtifact: true }
    ),
    []
  );
});

test('Firebase Storage security rules validator rejects unrestricted/tenant-unaware rules and accepts restrictive rules', () => {
  const openRules = `
    rules_version = '2';
    service firebase.storage {
      match /b/{bucket}/o {
        match /{allPaths=**} {
          allow read, write: if true;
        }
      }
    }
  `;
  const openResult = validateFirebaseStorageSecurityRules(openRules);
  assert.equal(openResult.valid, false);
  assert.ok(openResult.violations.some(v => v.ruleId === 'UNRESTRICTED_FIREBASE_STORAGE_RULES'));

  const broadAuthRules = `
    rules_version = '2';
    service firebase.storage {
      match /b/{bucket}/o {
        match /{allPaths=**} {
          allow read, write: if request.auth != null;
        }
      }
    }
  `;
  const broadResult = validateFirebaseStorageSecurityRules(broadAuthRules);
  assert.equal(broadResult.valid, false);
  assert.ok(broadResult.violations.some(v => v.ruleId === 'UNRESTRICTED_FIREBASE_STORAGE_RULES'));

  const tenantScopedRules = `
    rules_version = '2';
    service firebase.storage {
      match /b/{bucket}/o {
        match /tenants/{tenantId}/instances/{applicationInstanceId}/{filePath=**} {
          allow read, write: if request.auth != null
            && request.auth.token.tenantId == tenantId
            && request.auth.token.applicationInstanceId == applicationInstanceId;
        }
        match /{allPaths=**} {
          allow read, write: if false;
        }
      }
    }
  `;
  assert.equal(validateFirebaseStorageSecurityRules(tenantScopedRules).valid, true);

  const backendBrokeredDenyAllRules = `
    rules_version = '2';
    service firebase.storage {
      match /b/{bucket}/o {
        match /{allPaths=**} {
          allow read, write: if false;
        }
      }
    }
  `;
  assert.equal(validateFirebaseStorageSecurityRules(backendBrokeredDenyAllRules).valid, true);
});

test('Central Firebase Storage path and PostgreSQL-backed authorization guards enforce strict tenant boundaries', () => {
  const validPath = validateCentralFirebaseStoragePath(
    'tenants/tenant-apex-01/instances/inst-apex-flow-01/uploads/transcript-2026.pdf',
    'tenant-apex-01',
    'inst-apex-flow-01'
  );
  assert.equal(validPath.valid, true);

  const crossTenantPath = validateCentralFirebaseStoragePath(
    'tenants/tenant-greenfield-01/instances/inst-greenfield-01/uploads/secret.pdf',
    'tenant-apex-01',
    'inst-apex-flow-01'
  );
  assert.equal(crossTenantPath.valid, false);

  const traversalPath = validateCentralFirebaseStoragePath(
    'tenants/tenant-apex-01/instances/inst-apex-flow-01/../../tenant-greenfield-01/secret.pdf',
    'tenant-apex-01',
    'inst-apex-flow-01'
  );
  assert.equal(traversalPath.valid, false);

  const allowed = authorizeCentralFirebaseStorageAccess({
    authorization: makeAuthContext(),
    objectPath: 'tenants/tenant-apex-01/instances/inst-apex-flow-01/reports/term1.pdf',
    operation: 'write'
  });
  assert.equal(allowed.allowed, true);

  const unverifiedPostgres = authorizeCentralFirebaseStorageAccess({
    authorization: makeAuthContext({ membershipVerifiedFromPostgres: false }),
    objectPath: 'tenants/tenant-apex-01/instances/inst-apex-flow-01/reports/term1.pdf',
    operation: 'read'
  });
  assert.equal(unverifiedPostgres.allowed, false);

  const missingDeletePerm = authorizeCentralFirebaseStorageAccess({
    authorization: makeAuthContext({ authoritativePermissions: ['storage.objects.read'] }),
    objectPath: 'tenants/tenant-apex-01/instances/inst-apex-flow-01/reports/term1.pdf',
    operation: 'delete'
  });
  assert.equal(missingDeletePerm.allowed, false);
});

test('Unconfigured central Firebase Auth & Storage adapters honestly report not_implemented without faking readiness', async () => {
  const authAdapter = new UnconfiguredCentralFirebaseAuthAdapter();
  const authStatus = authAdapter.getStatus();
  assert.equal(authStatus.implemented, false);
  assert.equal(authStatus.status, 'not_implemented');
  assert.equal(authStatus.perSchoolEnvironmentsPermitted, false);
  assert.equal(authStatus.authoritativeForRolesOrOwnership, false);

  const tokenResult = await authAdapter.verifyCentralIdToken('mock-firebase-id-token');
  assert.equal(tokenResult.ok, false);
  if (!tokenResult.ok) {
    assert.equal(tokenResult.code, 'NOT_IMPLEMENTED');
  }

  const storageAdapter = new UnconfiguredCentralFirebaseStorageAdapter();
  const storageStatus = storageAdapter.getStatus();
  assert.equal(storageStatus.implemented, false);
  assert.equal(storageStatus.status, 'not_implemented');
  assert.equal(storageStatus.perSchoolStorageProjectsPermitted, false);
  assert.equal(storageStatus.backendAuthorizationRequired, true);
});

test('Real repository compliance scan confirms Firestore exclusion, PostgreSQL workflow isolation, and honest runtime status', () => {
  const report = inspectRepositoryCentralFirebaseCompliance(process.cwd());
  assert.ok(report.scannedFilesCount > 10, 'Compliance scan must inspect actual repository files on disk');
  assert.equal(report.firestoreExcluded, true);
  assert.equal(report.postgresWorkflowsIsolated, true);
  assert.deepEqual(report.firestoreDependencies, []);
  assert.deepEqual(report.violations, []);
  assert.equal(report.centralFirebaseAuthImplemented, false);
  assert.equal(report.centralFirebaseStorageImplemented, false);

  // Explicitly verify authoritative Cloud Build PostgreSQL pipeline and script remain PostgreSQL-only,
  // and retired GitHub Actions PostgreSQL workflow has been removed.
  const retiredWorkflowPath = path.join(process.cwd(), '.github', 'workflows', 'provision-postgresql-databases.yml');
  assert.equal(fs.existsSync(retiredWorkflowPath), false, 'Retired GitHub Actions PostgreSQL workflow must be deleted');
  const pipelinePath = path.join(process.cwd(), 'deploy', 'cloud-build', 'provision-postgresql-databases.cloudbuild.yaml');
  const scriptPath = path.join(process.cwd(), 'deploy', 'provision-postgresql-databases.sh');
  const wfViolations = inspectProvisioningArtifactForFirestoreOrFirebase(
    fs.readFileSync(pipelinePath, 'utf8'),
    'deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml',
    { postgresOnlyArtifact: true }
  );
  const shViolations = inspectProvisioningArtifactForFirestoreOrFirebase(
    fs.readFileSync(scriptPath, 'utf8'),
    'deploy/provision-postgresql-databases.sh',
    { postgresOnlyArtifact: true }
  );
  assert.deepEqual(wfViolations, []);
  assert.deepEqual(shViolations, []);
});

test('UnifiedConnectivityTestSuite removes hardcoded zeroFirebase=true and reports separate truthful DB/Auth/Storage/Firestore checks', () => {
  const connectivityFile = fs.readFileSync(
    path.join(process.cwd(), 'server', 'unifiedConnectivityTests.ts'),
    'utf8'
  );
  assert.equal(connectivityFile.includes('const zeroFirebase = true'), false);

  const report = UnifiedConnectivityTestSuite.runAllTests();
  const byId = new Map(report.results.map(r => [r.id, r]));

  const db01 = byId.get('DB-01');
  const fbAuth01 = byId.get('FB-AUTH-01');
  const fbStor01 = byId.get('FB-STOR-01');
  const fsExcl01 = byId.get('FS-EXCL-01');

  assert.ok(db01, 'DB-01 must exist');
  assert.ok(fbAuth01, 'FB-AUTH-01 must exist');
  assert.ok(fbStor01, 'FB-STOR-01 must exist');
  assert.ok(fsExcl01, 'FS-EXCL-01 must exist');

  assert.equal(fbAuth01.passed, false, 'FB-AUTH-01 must not claim passed while live Firebase Auth is unimplemented');
  assert.match(fbAuth01.message, /NOT IMPLEMENTED/i);

  assert.equal(fbStor01.passed, false, 'FB-STOR-01 must not claim passed while live Firebase Storage is unimplemented');
  assert.match(fbStor01.message, /NOT IMPLEMENTED/i);

  assert.equal(fsExcl01.passed, true, 'FS-EXCL-01 must pass based on real repository static scan');
  assert.match(fsExcl01.message, /zero Firestore SDK dependencies/i);
});
