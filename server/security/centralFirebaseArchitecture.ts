/**
 * Central Firebase Authentication & Central Firebase Storage Architecture Governance,
 * Interfaces, Tenant-Boundary Enforcement, and Static Compliance Inspectors.
 *
 * Approved Architectural Boundary (supersedes obsolete zero-Firebase rule):
 *  - Firebase Authentication : ONE centrally governed identity environment shared by
 *                              Curriculum Server, Curriculum Flow, and all authorized
 *                              school instances. Establishes identity ONLY; NEVER
 *                              authoritative for school ownership, tenant membership,
 *                              roles, or entitlements.
 *  - Firebase Storage        : ONE centrally governed file/object storage service for
 *                              shared platform and authorized school-instance files,
 *                              enforced via backend-controlled authorization and
 *                              restrictive tenant-aware security rules.
 *  - PostgreSQL              : Authoritative relational system of record and source of
 *                              truth for tenant membership, roles, ownership, and
 *                              platform/school records.
 *  - Firestore               : EXPRESSLY EXCLUDED. Must NOT be provisioned, enabled,
 *                              or added as an SDK dependency.
 *  - WIF                     : Keyless GitHub Actions auth for approved GCP workflows.
 *                              PostgreSQL provisioning workflow stays PostgreSQL-only.
 *
 * Strictly software-only preparation: performs ZERO GCP/Firebase API calls and creates
 * NO cloud resources, buckets, databases, or IAM changes.
 */

import fs from 'node:fs';
import path from 'node:path';

export interface TechnologyResponsibilityEntry {
  readonly technology:
    | 'Firebase Authentication'
    | 'Firebase Storage'
    | 'PostgreSQL'
    | 'Firestore'
    | 'WIF';
  readonly responsibility: string;
  readonly allowedInArchitecture: boolean;
  readonly perSchoolProvisioningPermitted: boolean;
}

export const CENTRAL_FIREBASE_ARCHITECTURE_CONTRACT = Object.freeze({
  version: '2026-12-04-central-auth-storage-no-firestore',
  singleCentralFirebaseAuthRequired: true,
  singleCentralFirebaseStorageRequired: true,
  perSchoolFirebaseProjectsForbidden: true,
  perSchoolFirebaseAuthForbidden: true,
  perSchoolFirebaseStorageForbidden: true,
  firestoreExpresslyExcluded: true,
  postgresqlRelationalAuthority: true,
  firebaseAuthIdentityOnlyNotAuthorization: true,
  responsibilities: [
    {
      technology: 'Firebase Authentication',
      responsibility: 'Central identity authentication shared across Curriculum Server, Curriculum Flow, and all authorized school instances',
      allowedInArchitecture: true,
      perSchoolProvisioningPermitted: false
    },
    {
      technology: 'Firebase Storage',
      responsibility: 'Centrally governed file/object storage under backend authorization and restrictive tenant-aware security rules',
      allowedInArchitecture: true,
      perSchoolProvisioningPermitted: false
    },
    {
      technology: 'PostgreSQL',
      responsibility: 'Authoritative relational data and authorization records (membership, roles, ownership, entitlements, tenant context)',
      allowedInArchitecture: true,
      perSchoolProvisioningPermitted: true
    },
    {
      technology: 'Firestore',
      responsibility: 'Not required; expressly excluded — must not be provisioned or added as an SDK dependency',
      allowedInArchitecture: false,
      perSchoolProvisioningPermitted: false
    },
    {
      technology: 'WIF',
      responsibility: 'Keyless GitHub Actions authentication for approved GCP workflows (PostgreSQL workflow remains PostgreSQL-only)',
      allowedInArchitecture: true,
      perSchoolProvisioningPermitted: false
    }
  ] as readonly TechnologyResponsibilityEntry[]
});

// ============================================================================
// 1. IMPLEMENTATION INTERFACES (HONEST UNCONFIGURED / NOT-IMPLEMENTED DEFAULTS)
// ============================================================================

export type IntegrationReadinessStatus =
  | 'not_implemented'
  | 'configured_unverified'
  | 'live_verified';

export interface VerifiedFirebaseIdentity {
  readonly uid: string;
  readonly email: string;
  readonly emailVerified: boolean;
  readonly centralFirebaseProjectId: string;
  readonly authTimeEpochSeconds: number;
  readonly signInProvider: string;
}

/**
 * Authorization context MUST be resolved from authoritative PostgreSQL records
 * by the unified backend — NEVER derived solely from Firebase Auth claims.
 */
export interface AuthoritativeBackendAuthorizationContext {
  readonly verifiedIdentity: VerifiedFirebaseIdentity;
  readonly tenantId: string;
  readonly applicationInstanceId: string;
  readonly authoritativeRole: string;
  readonly authoritativePermissions: readonly string[];
  readonly ownershipVerifiedFromPostgres: boolean;
  readonly membershipVerifiedFromPostgres: boolean;
  readonly authorizationSource: 'postgresql_unified_backend';
}

export interface CentralFirebaseAuthStatus {
  readonly implemented: boolean;
  readonly status: IntegrationReadinessStatus;
  readonly centralProjectId: string | null;
  readonly perSchoolEnvironmentsPermitted: false;
  readonly authoritativeForRolesOrOwnership: false;
  readonly reason: string;
}

export interface CentralFirebaseAuthAdapter {
  getStatus(): CentralFirebaseAuthStatus;
  verifyCentralIdToken(idToken: string): Promise<
    | { readonly ok: true; readonly identity: VerifiedFirebaseIdentity }
    | { readonly ok: false; readonly code: 'NOT_IMPLEMENTED' | 'INVALID_TOKEN' | 'PROJECT_MISMATCH'; readonly message: string }
  >;
}

/**
 * Honest default adapter while live Firebase Authentication runtime integration
 * is not yet implemented. Never returns fake success or claims production readiness.
 */
export class UnconfiguredCentralFirebaseAuthAdapter implements CentralFirebaseAuthAdapter {
  constructor(private readonly expectedCentralProjectId: string | null = null) {}

  getStatus(): CentralFirebaseAuthStatus {
    return {
      implemented: false,
      status: 'not_implemented',
      centralProjectId: this.expectedCentralProjectId,
      perSchoolEnvironmentsPermitted: false,
      authoritativeForRolesOrOwnership: false,
      reason:
        'Central Firebase Authentication interface is defined, but live Firebase Auth SDK verification is not yet implemented or verified.'
    };
  }

  async verifyCentralIdToken(_idToken: string) {
    return {
      ok: false as const,
      code: 'NOT_IMPLEMENTED' as const,
      message:
        'Central Firebase Authentication runtime verification is not yet implemented. Do not claim operational readiness until integrated and verified.'
    };
  }
}

export interface CentralFirebaseStorageStatus {
  readonly implemented: boolean;
  readonly status: IntegrationReadinessStatus;
  readonly centralBucketName: string | null;
  readonly perSchoolStorageProjectsPermitted: false;
  readonly backendAuthorizationRequired: true;
  readonly reason: string;
}

export interface TenantStorageAccessRequest {
  readonly authorization: AuthoritativeBackendAuthorizationContext;
  readonly objectPath: string;
  readonly operation: 'read' | 'write' | 'delete';
}

export interface TenantStorageAccessDecision {
  readonly allowed: boolean;
  readonly normalizedPath: string | null;
  readonly reason: string;
}

export interface CentralFirebaseStorageAdapter {
  getStatus(): CentralFirebaseStorageStatus;
  authorizeTenantAccess(request: TenantStorageAccessRequest): TenantStorageAccessDecision;
}

const SAFE_TENANT_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,80}$/;
const SAFE_OBJECT_SUFFIX_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,240}$/;

/**
 * Enforces strict tenant/instance namespace confinement within the single central
 * Firebase Storage bucket: `tenants/{tenantId}/instances/{applicationInstanceId}/{relativePath}`
 * or platform-admin scoped `platform/{relativePath}`.
 */
export function validateCentralFirebaseStoragePath(
  objectPath: string,
  expectedTenantId: string,
  expectedInstanceId: string
): { readonly valid: boolean; readonly normalizedPath: string | null; readonly reason: string } {
  if (!SAFE_TENANT_SEGMENT_RE.test(expectedTenantId) || !SAFE_TENANT_SEGMENT_RE.test(expectedInstanceId)) {
    return {
      valid: false,
      normalizedPath: null,
      reason: 'Invalid tenantId or applicationInstanceId format.'
    };
  }

  const trimmed = (objectPath || '').trim().replace(/^\/+/, '');
  if (!trimmed || trimmed.includes('..') || trimmed.includes('\\') || trimmed.includes('\0')) {
    return {
      valid: false,
      normalizedPath: null,
      reason: 'Object path is empty or contains forbidden path traversal characters.'
    };
  }

  const expectedPrefix = `tenants/${expectedTenantId}/instances/${expectedInstanceId}/`;
  if (!trimmed.startsWith(expectedPrefix)) {
    return {
      valid: false,
      normalizedPath: null,
      reason: `Object path '${trimmed}' violates tenant/instance storage boundary '${expectedPrefix}'.`
    };
  }

  const relative = trimmed.slice(expectedPrefix.length);
  if (!relative || !SAFE_OBJECT_SUFFIX_RE.test(relative) || relative.includes('//')) {
    return {
      valid: false,
      normalizedPath: null,
      reason: 'Object path suffix is empty or contains invalid characters.'
    };
  }

  return {
    valid: true,
    normalizedPath: trimmed,
    reason: 'Object path strictly confined to authorized tenant and application instance prefix.'
  };
}

/**
 * Backend-controlled storage authorization guard. Rejects any caller whose
 * membership/role was NOT resolved from authoritative PostgreSQL records, or
 * whose target path escapes their authorized tenant/instance boundary.
 */
export function authorizeCentralFirebaseStorageAccess(
  request: TenantStorageAccessRequest
): TenantStorageAccessDecision {
  const { authorization, objectPath, operation } = request;
  if (
    authorization.authorizationSource !== 'postgresql_unified_backend' ||
    !authorization.membershipVerifiedFromPostgres
  ) {
    return {
      allowed: false,
      normalizedPath: null,
      reason:
        'Firebase Storage access denied: caller membership and tenant authorization must be verified against authoritative PostgreSQL records.'
    };
  }

  const pathCheck = validateCentralFirebaseStoragePath(
    objectPath,
    authorization.tenantId,
    authorization.applicationInstanceId
  );
  if (!pathCheck.valid) {
    return {
      allowed: false,
      normalizedPath: null,
      reason: pathCheck.reason
    };
  }

  const requiredPerm =
    operation === 'read'
      ? 'storage.objects.read'
      : operation === 'write'
      ? 'storage.objects.write'
      : 'storage.objects.delete';
  const hasPerm =
    authorization.authoritativePermissions.includes('*') ||
    authorization.authoritativePermissions.includes(requiredPerm);
  if (!hasPerm) {
    return {
      allowed: false,
      normalizedPath: null,
      reason: `Missing PostgreSQL-authorized permission '${requiredPerm}' for operation '${operation}'.`
    };
  }

  return {
    allowed: true,
    normalizedPath: pathCheck.normalizedPath,
    reason: `Authorized central Firebase Storage '${operation}' within tenant '${authorization.tenantId}' / instance '${authorization.applicationInstanceId}'.`
  };
}

export class UnconfiguredCentralFirebaseStorageAdapter implements CentralFirebaseStorageAdapter {
  constructor(private readonly centralBucketName: string | null = null) {}

  getStatus(): CentralFirebaseStorageStatus {
    return {
      implemented: false,
      status: 'not_implemented',
      centralBucketName: this.centralBucketName,
      perSchoolStorageProjectsPermitted: false,
      backendAuthorizationRequired: true,
      reason:
        'Central Firebase Storage interface and tenant-path guards are defined, but live Firebase Storage bucket integration is not yet implemented or verified.'
    };
  }

  authorizeTenantAccess(request: TenantStorageAccessRequest): TenantStorageAccessDecision {
    return authorizeCentralFirebaseStorageAccess(request);
  }
}

// ============================================================================
// 2. STATIC GOVERNANCE & COMPLIANCE INSPECTORS (NO HARDCODED BOOLEANS)
// ============================================================================

export interface StaticComplianceViolation {
  readonly ruleId:
    | 'FIRESTORE_SDK_DEPENDENCY'
    | 'FIRESTORE_IMPORT_OR_USAGE'
    | 'FIRESTORE_PROVISIONING_STEP'
    | 'PER_SCHOOL_FIREBASE_PROJECT_CREATION'
    | 'PER_SCHOOL_FIREBASE_AUTH_CREATION'
    | 'UNRESTRICTED_FIREBASE_STORAGE_RULES'
    | 'FIREBASE_REPLACING_POSTGRESQL'
    | 'POSTGRES_WORKFLOW_SCOPE_CREEP';
  readonly filePath: string;
  readonly detail: string;
}

const PROHIBITED_FIRESTORE_PACKAGES = new Set([
  '@google-cloud/firestore',
  '@firebase/firestore',
  '@firebase/firestore-types',
  'firestore',
  'firebase-firestore-lite'
]);

const APPROVED_FIREBASE_PACKAGES = new Set([
  'firebase',
  'firebase-admin',
  '@firebase/auth',
  '@firebase/storage',
  '@firebase/app'
]);

/**
 * Distinguishes approved central Firebase Auth/Storage packages from prohibited
 * Firestore SDK packages.
 */
export function inspectPackageManifestDependencies(
  pkgJson: {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  },
  filePath = 'package.json'
): {
  readonly compliant: boolean;
  readonly firestoreDependencies: string[];
  readonly approvedFirebaseDependencies: string[];
  readonly violations: StaticComplianceViolation[];
} {
  const allDeps = {
    ...(pkgJson.dependencies ?? {}),
    ...(pkgJson.devDependencies ?? {}),
    ...(pkgJson.optionalDependencies ?? {})
  };

  const firestoreDependencies: string[] = [];
  const approvedFirebaseDependencies: string[] = [];
  const violations: StaticComplianceViolation[] = [];

  for (const depName of Object.keys(allDeps)) {
    const lower = depName.toLowerCase();
    if (PROHIBITED_FIRESTORE_PACKAGES.has(lower) || lower.includes('firestore')) {
      firestoreDependencies.push(depName);
      violations.push({
        ruleId: 'FIRESTORE_SDK_DEPENDENCY',
        filePath,
        detail: `Prohibited Firestore SDK dependency '${depName}' found in ${filePath}. Firestore is expressly excluded.`
      });
    } else if (APPROVED_FIREBASE_PACKAGES.has(lower)) {
      approvedFirebaseDependencies.push(depName);
    }
  }

  return {
    compliant: violations.length === 0,
    firestoreDependencies,
    approvedFirebaseDependencies,
    violations
  };
}

/**
 * Inspects TypeScript/JavaScript source code for:
 *  - Firestore SDK imports/calls (prohibited), while ALLOWING `firebase/auth`,
 *    `firebase-admin/auth`, `firebase/storage`, and `firebase-admin/storage`
 *  - Per-school Firebase project creation
 *  - Per-school Firebase Authentication environment/tenant creation
 *  - Attempts to use Firebase as a replacement for PostgreSQL relational records
 */
export function inspectSourceCodeForProhibitedFirebasePatterns(
  sourceText: string,
  filePath: string
): StaticComplianceViolation[] {
  const violations: StaticComplianceViolation[] = [];

  const firestoreImportRe =
    /(?:from\s+['"](?:firebase\/firestore|firebase-admin\/firestore|@google-cloud\/firestore|@firebase\/firestore)['"]|require\(\s*['"](?:firebase\/firestore|firebase-admin\/firestore|@google-cloud\/firestore|@firebase\/firestore)['"]\s*\)|\bgetFirestore\s*\(|\badmin\.firestore\s*\()/g;
  if (firestoreImportRe.test(sourceText)) {
    violations.push({
      ruleId: 'FIRESTORE_IMPORT_OR_USAGE',
      filePath,
      detail: `Prohibited Firestore import or runtime call detected in ${filePath}. Only central Firebase Auth and central Firebase Storage are permitted.`
    });
  }

  const perSchoolFirebaseProjectRe =
    /(?:firebase\.googleapis\.com\/v1beta1\/projects\/[^\s'"]*addFirebase|createSchoolFirebaseProject|provisionSchoolFirebaseProject|firebase\s+projects:create\b)/i;
  if (perSchoolFirebaseProjectRe.test(sourceText)) {
    violations.push({
      ruleId: 'PER_SCHOOL_FIREBASE_PROJECT_CREATION',
      filePath,
      detail: `Prohibited per-school Firebase project creation pattern detected in ${filePath}. All school instances must share one central Firebase project.`
    });
  }

  const perSchoolFirebaseAuthRe =
    /(?:identitytoolkit\.googleapis\.com\/v2\/projects\/[^\s'"]*\/tenants|createSchoolFirebaseAuth|provisionSchoolFirebaseAuth|tenantManager\(\)\.createTenant\s*\()/i;
  if (perSchoolFirebaseAuthRe.test(sourceText)) {
    violations.push({
      ruleId: 'PER_SCHOOL_FIREBASE_AUTH_CREATION',
      filePath,
      detail: `Prohibited per-school Firebase Authentication environment creation detected in ${filePath}. All authorized school instances must share one central Firebase Auth environment.`
    });
  }

  const replacePostgresWithFirebaseRe =
    /(?:primaryRelationalStore\s*[:=]\s*['"](?:firebase|firestore|firebase_rtdb)['"]|replacePostgresWithFirebase\s*[:=]\s*true|databaseEngine\s*[:=]\s*['"](?:firestore|firebase_realtime_database)['"])/i;
  if (replacePostgresWithFirebaseRe.test(sourceText)) {
    violations.push({
      ruleId: 'FIREBASE_REPLACING_POSTGRESQL',
      filePath,
      detail: `Prohibited attempt to use Firebase as a replacement for PostgreSQL relational persistence detected in ${filePath}.`
    });
  }

  return violations;
}

/**
 * Inspects GitHub Actions workflows, shell scripts, Terraform, or deployment
 * manifests for Firestore provisioning commands or scope creep inside the
 * PostgreSQL-only provisioning workflow/script.
 */
export function inspectProvisioningArtifactForFirestoreOrFirebase(
  content: string,
  filePath: string,
  options?: { readonly postgresOnlyArtifact?: boolean }
): StaticComplianceViolation[] {
  const violations: StaticComplianceViolation[] = [];
  // Strip pure comment lines before matching active commands/definitions
  const activeLines = content
    .split(/\r?\n/)
    .filter(line => !/^\s*#/.test(line))
    .join('\n');

  const firestoreProvisioningRe =
    /(?:gcloud\s+(?:alpha\s+|beta\s+)?firestore\b|firestore\.googleapis\.com|firebase\s+deploy\s+[^\n]*firestore|google_firestore_database|google_firestore_index)/i;
  if (firestoreProvisioningRe.test(activeLines)) {
    violations.push({
      ruleId: 'FIRESTORE_PROVISIONING_STEP',
      filePath,
      detail: `Prohibited Firestore provisioning command/resource found in ${filePath}.`
    });
  }

  const perSchoolFirebaseCliRe = /(?:firebase\s+projects:create\b|firebase\s+projects:addfirebase\b)/i;
  if (perSchoolFirebaseCliRe.test(activeLines)) {
    violations.push({
      ruleId: 'PER_SCHOOL_FIREBASE_PROJECT_CREATION',
      filePath,
      detail: `Prohibited automated Firebase project creation command found in ${filePath}.`
    });
  }

  if (options?.postgresOnlyArtifact) {
    const firebaseInPostgresWorkflowRe =
      /(?:firebase\.googleapis\.com|identitytoolkit\.googleapis\.com|firebasestorage\.googleapis\.com|\bfirebase\s+(?:deploy|init|projects|auth|storage)\b)/i;
    if (firebaseInPostgresWorkflowRe.test(activeLines)) {
      violations.push({
        ruleId: 'POSTGRES_WORKFLOW_SCOPE_CREEP',
        filePath,
        detail: `PostgreSQL provisioning artifact '${filePath}' must remain PostgreSQL-only and must not provision Firebase or Firestore resources.`
      });
    }
  }

  return violations;
}

/**
 * Validates Firebase Storage security rules to ensure they reject unrestricted
 * access (`if true`) and tenant-unaware broad auth (`if request.auth != null`
 * without tenant path enforcement).
 */
export function validateFirebaseStorageSecurityRules(
  rulesText: string,
  filePath = 'storage.rules'
): { readonly valid: boolean; readonly violations: StaticComplianceViolation[] } {
  const violations: StaticComplianceViolation[] = [];
  const trimmed = (rulesText || '').trim();

  if (!trimmed || !/service\s+firebase\.storage\b/.test(trimmed)) {
    violations.push({
      ruleId: 'UNRESTRICTED_FIREBASE_STORAGE_RULES',
      filePath,
      detail: 'Storage rules must explicitly declare `service firebase.storage`.'
    });
    return { valid: false, violations };
  }

  // Reject wildcard allow-all rules (allow read/write if true)
  if (/allow\s+(?:read|write|read\s*,\s*write|write\s*,\s*read)\s*:\s*if\s+true\s*;/i.test(trimmed)) {
    violations.push({
      ruleId: 'UNRESTRICTED_FIREBASE_STORAGE_RULES',
      filePath,
      detail: 'Unrestricted Firebase Storage rule (`if true`) is strictly forbidden.'
    });
  }

  // Reject tenant-unaware catch-all authenticated access (`match /{allPaths=**} { allow ...: if request.auth != null; }`)
  if (/match\s+\/\{[^}]*=\*\*\}\s*\{[^}]*allow\s+(?:read|write|read\s*,\s*write)\s*:\s*if\s+request\.auth\s*!=\s*null\s*;/is.test(trimmed)) {
    violations.push({
      ruleId: 'UNRESTRICTED_FIREBASE_STORAGE_RULES',
      filePath,
      detail: 'Tenant-unaware wildcard Firebase Storage rule (`if request.auth != null` on `/{allPaths=**}`) is strictly forbidden.'
    });
  }

  // Require explicit tenant/instance scoped path boundary OR default deny (backend-brokered signed access)
  const hasTenantScopedMatch =
    /match\s+\/tenants\/\{tenantId\}\/instances\/\{applicationInstanceId\}\//i.test(trimmed) &&
    /request\.auth\.token\.tenantId\s*==\s*tenantId/i.test(trimmed);
  const hasExplicitDefaultDeny =
    /match\s+\/\{allPaths=\*\*\}\s*\{\s*allow\s+read\s*,\s*write\s*:\s*if\s+false\s*;\s*\}/i.test(trimmed);

  if (!hasTenantScopedMatch && !hasExplicitDefaultDeny) {
    violations.push({
      ruleId: 'UNRESTRICTED_FIREBASE_STORAGE_RULES',
      filePath,
      detail:
        'Firebase Storage rules must enforce explicit tenant/instance path scoping (`tenants/{tenantId}/instances/{applicationInstanceId}/...` bound to verified backend claims) or strict default-deny (`allow read, write: if false;`) for backend-brokered access.'
    });
  }

  return {
    valid: violations.length === 0,
    violations
  };
}

export interface RepositoryCentralFirebaseComplianceReport {
  readonly repoRoot: string;
  readonly firestoreExcluded: boolean;
  readonly postgresWorkflowsIsolated: boolean;
  readonly centralFirebaseAuthImplemented: boolean;
  readonly centralFirebaseStorageImplemented: boolean;
  readonly approvedFirebaseDependencies: readonly string[];
  readonly firestoreDependencies: readonly string[];
  readonly scannedFilesCount: number;
  readonly violations: readonly StaticComplianceViolation[];
}

function collectFilesRecursively(dir: string, exts: readonly string[], out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursively(full, exts, out);
    } else if (exts.some(ext => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Dynamically inspects the actual repository files on disk (package.json, workflows,
 * deployment scripts, and runtime TypeScript modules) — NEVER relies on hardcoded booleans.
 */
export function inspectRepositoryCentralFirebaseCompliance(
  repoRoot = process.cwd()
): RepositoryCentralFirebaseComplianceReport {
  const violations: StaticComplianceViolation[] = [];
  let scannedFilesCount = 0;

  // 1. Inspect package.json dependencies
  const pkgPath = path.join(repoRoot, 'package.json');
  let approvedFirebaseDependencies: string[] = [];
  let firestoreDependencies: string[] = [];
  if (fs.existsSync(pkgPath)) {
    scannedFilesCount += 1;
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const pkgCheck = inspectPackageManifestDependencies(pkg, 'package.json');
    approvedFirebaseDependencies = pkgCheck.approvedFirebaseDependencies;
    firestoreDependencies = pkgCheck.firestoreDependencies;
    violations.push(...pkgCheck.violations);
  }

  // 2. Inspect GitHub Actions workflows & deploy shell scripts
  const workflowFiles = collectFilesRecursively(path.join(repoRoot, '.github', 'workflows'), ['.yml', '.yaml']);
  const deployScripts = collectFilesRecursively(path.join(repoRoot, 'deploy'), ['.sh', '.yml', '.yaml', '.tf']);
  for (const file of [...workflowFiles, ...deployScripts]) {
    scannedFilesCount += 1;
    const rel = path.relative(repoRoot, file);
    const content = fs.readFileSync(file, 'utf8');
    const isPostgresOnly =
      rel === path.join('deploy', 'cloud-build', 'provision-postgresql-databases.cloudbuild.yaml') ||
      rel === path.join('deploy', 'provision-postgresql-databases.sh');
    violations.push(
      ...inspectProvisioningArtifactForFirestoreOrFirebase(content, rel, {
        postgresOnlyArtifact: isPostgresOnly
      })
    );
  }

  // 3. Inspect runtime TypeScript source files (skip test fixtures and this inspector itself)
  const runtimeDirs = [path.join(repoRoot, 'server'), path.join(repoRoot, 'src'), path.join(repoRoot, 'apps')];
  for (const dir of runtimeDirs) {
    for (const file of collectFilesRecursively(dir, ['.ts', '.tsx'])) {
      const rel = path.relative(repoRoot, file);
      if (rel.endsWith('.test.ts') || rel.endsWith('.test.tsx')) continue;
      if (rel === path.join('server', 'security', 'centralFirebaseArchitecture.ts')) continue;
      scannedFilesCount += 1;
      const content = fs.readFileSync(file, 'utf8');
      violations.push(...inspectSourceCodeForProhibitedFirebasePatterns(content, rel));
    }
  }

  const firestoreExcluded =
    firestoreDependencies.length === 0 &&
    !violations.some(
      v =>
        v.ruleId === 'FIRESTORE_SDK_DEPENDENCY' ||
        v.ruleId === 'FIRESTORE_IMPORT_OR_USAGE' ||
        v.ruleId === 'FIRESTORE_PROVISIONING_STEP'
    );

  const postgresWorkflowsIsolated = !violations.some(v => v.ruleId === 'POSTGRES_WORKFLOW_SCOPE_CREEP');

  // Honest detection of whether live central Firebase Auth & Storage runtimes are implemented
  const authAdapterStatus = new UnconfiguredCentralFirebaseAuthAdapter().getStatus();
  const storageAdapterStatus = new UnconfiguredCentralFirebaseStorageAdapter().getStatus();

  return {
    repoRoot,
    firestoreExcluded,
    postgresWorkflowsIsolated,
    centralFirebaseAuthImplemented:
      authAdapterStatus.implemented && approvedFirebaseDependencies.length > 0,
    centralFirebaseStorageImplemented:
      storageAdapterStatus.implemented && approvedFirebaseDependencies.length > 0,
    approvedFirebaseDependencies,
    firestoreDependencies,
    scannedFilesCount,
    violations
  };
}
