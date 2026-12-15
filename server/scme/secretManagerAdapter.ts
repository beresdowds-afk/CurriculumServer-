/**
 * CS-SCME — Generalized Google Cloud Secret Manager Adapter
 *
 * Composes `GoogleSecretManager` and `GoogleRuntimeTokenProvider` from
 * `server/paymentProviderProvisioning.ts` using workload identity (ADC / metadata server).
 *
 * Security Invariants:
 *  - ZERO hardcoded GCP project IDs or secret names; all project scoping is injected from config.
 *  - Supports create, retrieve, version, disable, enable, and destroy operations.
 *  - Safe, secret-free error mapping for missing (404), permission-denied (403),
 *    disabled/destroyed (400/412), and provider-unavailable (5xx / network) conditions.
 *  - Payment secrets preserve strict tenant-scoped `curriculum-payment-<tenantId>-<provider>-<hash>` naming.
 *  - Cross-project Secret Manager references fail closed.
 */

import {
  GoogleRuntimeTokenProvider,
  GoogleSecretManager,
  type RuntimeTokenProvider,
  type SecretManager
} from '../paymentProviderProvisioning';
import { ScmeError } from './scmeErrors';

export type SecretManagerVersionState = 'ENABLED' | 'DISABLED' | 'DESTROYED';

export interface SecretManagerVersionMetadata {
  name: string;
  versionNumber: number;
  state: SecretManagerVersionState;
  createTime: string;
  destroyTime?: string;
}

export interface SecretManagerSecretMetadata {
  name: string;
  secretId: string;
  labels: Record<string, string>;
  createTime: string;
}

export interface SecretManagerIamBinding {
  role: string;
  members: string[];
}

export interface SecretManagerIamVerificationReport {
  resourceName: string;
  projectId: string;
  reachable: boolean;
  iamVerified: boolean;
  compliant: boolean;
  checkedMembers: string[];
  unexpectedMembers: string[];
  prohibitedRoleBindings: string[];
  publicAccessDetected: boolean;
  bindings: SecretManagerIamBinding[];
  summary: string;
  errorCode?: string;
}

export interface SecretManagerReachabilityReport {
  reachable: boolean;
  projectId: string | null;
  statusCode?: number;
  detail: string;
}

export const PROHIBITED_RUNTIME_SECRET_ROLES: ReadonlySet<string> = new Set([
  'roles/owner',
  'roles/editor',
  'roles/secretmanager.admin',
  'roles/iam.securityAdmin',
  'roles/resourcemanager.projectIamAdmin'
]);

export const PUBLIC_IAM_PRINCIPALS: ReadonlySet<string> = new Set([
  'allUsers',
  'allAuthenticatedUsers'
]);

export function evaluateIamBindingsLeastPrivilege(
  resourceName: string,
  projectId: string,
  bindings: SecretManagerIamBinding[],
  allowedMembers: readonly string[]
): SecretManagerIamVerificationReport {
  const allowedSet = new Set(
    allowedMembers
      .map(m => m.trim())
      .filter(Boolean)
      .map(m => (m.includes(':') ? m : `serviceAccount:${m}`))
  );
  const unexpectedMembers: string[] = [];
  const prohibitedRoleBindings: string[] = [];
  let publicAccessDetected = false;

  for (const binding of bindings) {
    const isProhibitedRole = PROHIBITED_RUNTIME_SECRET_ROLES.has(binding.role);
    for (const member of binding.members) {
      if (PUBLIC_IAM_PRINCIPALS.has(member)) {
        publicAccessDetected = true;
        unexpectedMembers.push(`${binding.role}:${member}`);
        continue;
      }
      if (isProhibitedRole) {
        prohibitedRoleBindings.push(`${binding.role}:${member}`);
      }
      if (allowedSet.size > 0 && !allowedSet.has(member)) {
        unexpectedMembers.push(`${binding.role}:${member}`);
      }
    }
  }

  const compliant =
    !publicAccessDetected &&
    prohibitedRoleBindings.length === 0 &&
    unexpectedMembers.length === 0;

  const issues: string[] = [];
  if (publicAccessDetected) issues.push('public principal binding detected');
  if (prohibitedRoleBindings.length > 0) {
    issues.push(`${prohibitedRoleBindings.length} overly broad role binding(s)`);
  }
  if (unexpectedMembers.length > 0) {
    issues.push(`${unexpectedMembers.length} unexpected IAM member binding(s)`);
  }

  return {
    resourceName,
    projectId,
    reachable: true,
    iamVerified: true,
    compliant,
    checkedMembers: Array.from(allowedSet),
    unexpectedMembers,
    prohibitedRoleBindings,
    publicAccessDetected,
    bindings,
    summary: compliant
      ? `Least-privilege IAM policy verified for '${resourceName}' (${bindings.length} binding(s)).`
      : `Least-privilege IAM violation on '${resourceName}': ${issues.join('; ')}.`
  };
}

export interface ScmeSecretManagerClient extends SecretManager {
  readonly projectId: string;
  registerSecret(secretId: string, labels?: Record<string, string>): Promise<SecretManagerSecretMetadata>;
  addSecretVersion(secretName: string, value: string): Promise<string>;
  readSecretVersion(resourceName: string): Promise<string>;
  listSecretVersions(secretName: string): Promise<SecretManagerVersionMetadata[]>;
  getVersionState(versionName: string): Promise<SecretManagerVersionMetadata>;
  disableSecretVersion(versionName: string): Promise<SecretManagerVersionMetadata>;
  enableSecretVersion(versionName: string): Promise<SecretManagerVersionMetadata>;
  destroySecretVersion(versionName: string): Promise<SecretManagerVersionMetadata>;
  getSecretMetadata(secretName: string): Promise<SecretManagerSecretMetadata>;
  getIamPolicy(secretName: string): Promise<SecretManagerIamBinding[]>;
  verifyLeastPrivilegeIam(
    secretName: string,
    allowedMembers: readonly string[]
  ): Promise<{ compliant: boolean; unexpectedMembers: string[]; bindings: SecretManagerIamBinding[] }>;
  verifySecretIamCompliance(
    secretName: string,
    allowedMembers: readonly string[]
  ): Promise<SecretManagerIamVerificationReport>;
  verifyServiceReachability(): Promise<SecretManagerReachabilityReport>;
}

const PROJECT_ID_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const SECRET_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{2,254}$/;
const PAYMENT_SECRET_NAME_RE =
  /^projects\/([a-z][a-z0-9-]{4,28}[a-z0-9])\/secrets\/curriculum-payment-(?:intake-)?[0-9a-f-]{36}-(paystack|flutterwave|opay|interswitch|bank_transfer)(?:-[0-9a-f]{12})?$/;

/**
 * Secrets that SCME runtime MUST NEVER read, mutate, or manage.
 * Enforces strict separation between SCME runtime, database migration credentials,
 * and central audit-signing secrets.
 */
export const PROHIBITED_SCME_SECRET_IDS: ReadonlySet<string> = new Set([
  'curriculum-postgres-migration-url',
  'curriculum-audit-chain-secret'
]);

const PROHIBITED_SCME_SECRET_PATTERNS: readonly RegExp[] = [
  /postgres-migration/i,
  /migration-database-url/i,
  /audit-signing-private/i,
  /central-audit-ledger-signer/i
];

/**
 * Explicit catalog of Secret Manager operations implemented by CS-SCME.
 * Notice: `setIamPolicy` and `deleteSecret` are intentionally absent and prohibited.
 */
export const SCME_ALLOWED_SECRET_MANAGER_OPERATIONS = [
  'registerSecret',
  'addSecretVersion',
  'readSecretVersion',
  'listSecretVersions',
  'getVersionState',
  'disableSecretVersion',
  'enableSecretVersion',
  'destroySecretVersion',
  'getSecretMetadata',
  'getIamPolicy',
  'verifyServiceReachability'
] as const;

export function extractSecretIdFromResourceName(resourceName: string): string {
  const afterSecrets = resourceName.split('/secrets/')[1] || '';
  return afterSecrets.split('/versions/')[0] || '';
}

export function assertScmeAllowedSecretResource(projectId: string, resourceName: string): void {
  if (!resourceName.startsWith(`projects/${projectId}/secrets/`)) {
    throw new ScmeError(
      'SCME_SECRET_MANAGER_ERROR',
      'Cross-project or malformed Secret Manager resource reference rejected.',
      403
    );
  }
  const secretId = extractSecretIdFromResourceName(resourceName).toLowerCase();
  if (
    !secretId ||
    PROHIBITED_SCME_SECRET_IDS.has(secretId) ||
    PROHIBITED_SCME_SECRET_PATTERNS.some(pattern => pattern.test(secretId))
  ) {
    throw new ScmeError(
      'SCME_SECRET_MANAGER_ERROR',
      `Access to restricted non-SCME secret '${secretId || 'unknown'}' is strictly prohibited for SCME runtime.`,
      403
    );
  }
}

export function buildCanonicalScmeSecretName(projectId: string, secretId: string): string {
  if (!projectId || !PROJECT_ID_RE.test(projectId)) {
    throw new ScmeError('SCME_CONFIGURATION_INVALID', 'Invalid or unconfigured GCP project ID for Secret Manager.', 400);
  }
  const normalized = secretId.trim().toLowerCase();
  if (!SECRET_ID_RE.test(normalized) || normalized.includes('..') || normalized.includes('/')) {
    throw new ScmeError(
      'SCME_INVALID_INPUT',
      'Secret ID contains invalid characters or length; only alphanumeric, dash, and underscore characters are allowed.',
      400
    );
  }
  const fullName = `projects/${projectId}/secrets/${normalized}`;
  assertScmeAllowedSecretResource(projectId, fullName);
  return fullName;
}

function mapSecretManagerHttpError(operation: string, status: number): ScmeError {
  if (status === 404) {
    return new ScmeError(
      'SCME_SECRET_MANAGER_ERROR',
      `Secret Manager ${operation} failed: secret or version was not found (404).`,
      404
    );
  }
  if (status === 403 || status === 401) {
    return new ScmeError(
      'SCME_SECRET_MANAGER_ERROR',
      `Secret Manager ${operation} denied by provider IAM or credentials (${status}).`,
      403
    );
  }
  if (status === 400 || status === 412) {
    return new ScmeError(
      'SCME_SECRET_MANAGER_ERROR',
      `Secret Manager ${operation} rejected because target secret version is disabled, destroyed, or invalid (${status}).`,
      409
    );
  }
  if (status === 429) {
    return new ScmeError(
      'SCME_SECRET_MANAGER_ERROR',
      `Secret Manager ${operation} rate-limited by provider (429). Retry with backoff.`,
      503
    );
  }
  return new ScmeError(
    'SCME_SECRET_MANAGER_ERROR',
    `Secret Manager ${operation} failed with provider HTTP status ${status}.`,
    502
  );
}

/**
 * Production Google Cloud Secret Manager adapter composing existing `GoogleSecretManager`
 * for payment-scoped writes and extending full lifecycle operations across CS-SCME.
 */
export class GoogleScmeSecretManagerAdapter implements ScmeSecretManagerClient {
  public readonly projectId: string;
  private readonly paymentSecretManager: GoogleSecretManager;

  constructor(
    projectId: string,
    private readonly tokens: RuntimeTokenProvider = new GoogleRuntimeTokenProvider(),
    private readonly fetchImpl: typeof fetch = fetch
  ) {
    if (!PROJECT_ID_RE.test(projectId)) {
      throw new ScmeError('SCME_CONFIGURATION_INVALID', 'Invalid Secret Manager GCP project ID.', 400);
    }
    this.projectId = projectId;
    this.paymentSecretManager = new GoogleSecretManager(projectId, tokens);
  }

  private assertProjectScopedName(resourceName: string): void {
    assertScmeAllowedSecretResource(this.projectId, resourceName);
  }

  private async executeProviderFetch(operation: string, url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchImpl(url, init);
    } catch {
      throw new ScmeError(
        'SCME_SECRET_MANAGER_ERROR',
        `Secret Manager provider unreachable during ${operation}.`,
        503
      );
    }
  }

  async registerSecret(
    secretId: string,
    labels: Record<string, string> = {}
  ): Promise<SecretManagerSecretMetadata> {
    const fullName = buildCanonicalScmeSecretName(this.projectId, secretId);
    const cleanSecretId = fullName.split('/secrets/')[1];
    const response = await this.executeProviderFetch(
      'registerSecret',
      `https://secretmanager.googleapis.com/v1/projects/${this.projectId}/secrets?secretId=${encodeURIComponent(cleanSecretId)}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${await this.tokens.getAccessToken()}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          replication: { automatic: {} },
          labels
        })
      }
    );
    if (response.status === 409) {
      return this.getSecretMetadata(fullName);
    }
    if (!response.ok) {
      throw mapSecretManagerHttpError('registerSecret', response.status);
    }
    const body = await response.json() as { name?: string; labels?: Record<string, string>; createTime?: string };
    return {
      name: body.name || fullName,
      secretId: cleanSecretId,
      labels: body.labels || labels,
      createTime: body.createTime || new Date().toISOString()
    };
  }

  async readSecretVersion(resourceName: string): Promise<string> {
    this.assertProjectScopedName(resourceName);
    try {
      return await this.paymentSecretManager.readSecretVersion(resourceName);
    } catch (err) {
      if (err instanceof ScmeError) throw err;
      throw new ScmeError(
        'SCME_SECRET_MANAGER_ERROR',
        'Secret Manager version could not be retrieved (missing, disabled, destroyed, or inaccessible).',
        502
      );
    }
  }

  async addSecretVersion(secretName: string, value: string): Promise<string> {
    this.assertProjectScopedName(secretName);
    if (!value) {
      throw new ScmeError('SCME_INVALID_INPUT', 'Secret payload must not be empty.', 400);
    }
    // Preserve strict existing payment-secret path via GoogleSecretManager directly
    if (secretName.includes('/secrets/curriculum-payment-')) {
      if (!PAYMENT_SECRET_NAME_RE.test(secretName)) {
        throw new ScmeError(
          'SCME_INVALID_INPUT',
          'Payment secret name violates tenant-scoped curriculum-payment naming convention.',
          400
        );
      }
      return this.paymentSecretManager.addSecretVersion(secretName, value);
    }

    const secretId = secretName.split('/secrets/')[1];
    buildCanonicalScmeSecretName(this.projectId, secretId);

    const response = await this.executeProviderFetch(
      'addSecretVersion',
      `https://secretmanager.googleapis.com/v1/${secretName}:addVersion`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${await this.tokens.getAccessToken()}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          payload: { data: Buffer.from(value, 'utf8').toString('base64') }
        })
      }
    );
    if (!response.ok) {
      throw mapSecretManagerHttpError('addSecretVersion', response.status);
    }
    const result = await response.json() as { name?: string };
    const versionPrefix = `${secretName}/versions/`;
    if (!result.name?.startsWith(versionPrefix) || !/^[1-9][0-9]*$/.test(result.name.slice(versionPrefix.length))) {
      throw new ScmeError('SCME_SECRET_MANAGER_ERROR', 'Secret Manager returned invalid version reference.', 502);
    }
    return result.name;
  }

  async listSecretVersions(secretName: string): Promise<SecretManagerVersionMetadata[]> {
    this.assertProjectScopedName(secretName);
    const response = await this.executeProviderFetch(
      'listSecretVersions',
      `https://secretmanager.googleapis.com/v1/${secretName}/versions`,
      { headers: { Authorization: `Bearer ${await this.tokens.getAccessToken()}` } }
    );
    if (!response.ok) {
      throw mapSecretManagerHttpError('listSecretVersions', response.status);
    }
    const body = await response.json() as {
      versions?: Array<{ name: string; state: SecretManagerVersionState; createTime: string; destroyTime?: string }>;
    };
    return (body.versions || []).map(v => ({
      name: v.name,
      versionNumber: Number(v.name.split('/versions/')[1] || 0),
      state: v.state,
      createTime: v.createTime,
      destroyTime: v.destroyTime
    }));
  }

  async getVersionState(versionName: string): Promise<SecretManagerVersionMetadata> {
    this.assertProjectScopedName(versionName);
    const response = await this.executeProviderFetch(
      'getVersionState',
      `https://secretmanager.googleapis.com/v1/${versionName}`,
      { headers: { Authorization: `Bearer ${await this.tokens.getAccessToken()}` } }
    );
    if (!response.ok) {
      throw mapSecretManagerHttpError('getVersionState', response.status);
    }
    const body = await response.json() as {
      name: string;
      state: SecretManagerVersionState;
      createTime: string;
      destroyTime?: string;
    };
    return {
      name: body.name,
      versionNumber: Number(body.name.split('/versions/')[1] || 0),
      state: body.state,
      createTime: body.createTime,
      destroyTime: body.destroyTime
    };
  }

  async disableSecretVersion(versionName: string): Promise<SecretManagerVersionMetadata> {
    this.assertProjectScopedName(versionName);
    const response = await this.executeProviderFetch(
      'disableSecretVersion',
      `https://secretmanager.googleapis.com/v1/${versionName}:disable`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${await this.tokens.getAccessToken()}` }
      }
    );
    if (!response.ok) {
      throw mapSecretManagerHttpError('disableSecretVersion', response.status);
    }
    const body = await response.json() as { name: string; state: SecretManagerVersionState; createTime: string };
    return {
      name: body.name,
      versionNumber: Number(body.name.split('/versions/')[1] || 0),
      state: body.state,
      createTime: body.createTime
    };
  }

  async enableSecretVersion(versionName: string): Promise<SecretManagerVersionMetadata> {
    this.assertProjectScopedName(versionName);
    const response = await this.executeProviderFetch(
      'enableSecretVersion',
      `https://secretmanager.googleapis.com/v1/${versionName}:enable`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${await this.tokens.getAccessToken()}` }
      }
    );
    if (!response.ok) {
      throw mapSecretManagerHttpError('enableSecretVersion', response.status);
    }
    const body = await response.json() as { name: string; state: SecretManagerVersionState; createTime: string };
    return {
      name: body.name,
      versionNumber: Number(body.name.split('/versions/')[1] || 0),
      state: body.state,
      createTime: body.createTime
    };
  }

  async destroySecretVersion(versionName: string): Promise<SecretManagerVersionMetadata> {
    this.assertProjectScopedName(versionName);
    const response = await this.executeProviderFetch(
      'destroySecretVersion',
      `https://secretmanager.googleapis.com/v1/${versionName}:destroy`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${await this.tokens.getAccessToken()}` }
      }
    );
    if (!response.ok) {
      throw mapSecretManagerHttpError('destroySecretVersion', response.status);
    }
    const body = await response.json() as {
      name: string;
      state: SecretManagerVersionState;
      createTime: string;
      destroyTime?: string;
    };
    return {
      name: body.name,
      versionNumber: Number(body.name.split('/versions/')[1] || 0),
      state: body.state,
      createTime: body.createTime,
      destroyTime: body.destroyTime
    };
  }

  async getSecretMetadata(secretName: string): Promise<SecretManagerSecretMetadata> {
    this.assertProjectScopedName(secretName);
    const response = await this.executeProviderFetch(
      'getSecretMetadata',
      `https://secretmanager.googleapis.com/v1/${secretName}`,
      { headers: { Authorization: `Bearer ${await this.tokens.getAccessToken()}` } }
    );
    if (!response.ok) {
      throw mapSecretManagerHttpError('getSecretMetadata', response.status);
    }
    const body = await response.json() as { name: string; labels?: Record<string, string>; createTime: string };
    return {
      name: body.name,
      secretId: body.name.split('/secrets/')[1] || '',
      labels: body.labels || {},
      createTime: body.createTime
    };
  }

  async getIamPolicy(secretName: string): Promise<SecretManagerIamBinding[]> {
    this.assertProjectScopedName(secretName);
    const response = await this.executeProviderFetch(
      'getIamPolicy',
      `https://secretmanager.googleapis.com/v1/${secretName}:getIamPolicy`,
      { headers: { Authorization: `Bearer ${await this.tokens.getAccessToken()}` } }
    );
    if (!response.ok) {
      throw mapSecretManagerHttpError('getIamPolicy', response.status);
    }
    const body = await response.json() as { bindings?: SecretManagerIamBinding[] };
    return body.bindings || [];
  }

  async verifyLeastPrivilegeIam(
    secretName: string,
    allowedMembers: readonly string[]
  ): Promise<{ compliant: boolean; unexpectedMembers: string[]; bindings: SecretManagerIamBinding[] }> {
    const report = await this.verifySecretIamCompliance(secretName, allowedMembers);
    return {
      compliant: report.compliant,
      unexpectedMembers: [...report.unexpectedMembers, ...report.prohibitedRoleBindings],
      bindings: report.bindings
    };
  }

  async verifySecretIamCompliance(
    secretName: string,
    allowedMembers: readonly string[]
  ): Promise<SecretManagerIamVerificationReport> {
    try {
      this.assertProjectScopedName(secretName);
      const bindings = await this.getIamPolicy(secretName);
      return evaluateIamBindingsLeastPrivilege(secretName, this.projectId, bindings, allowedMembers);
    } catch (err) {
      const code = err instanceof ScmeError ? err.code : 'SCME_IAM_VERIFICATION_FAILED';
      const status = err instanceof ScmeError ? err.statusCode : 503;
      return {
        resourceName: secretName,
        projectId: this.projectId,
        reachable: status !== 503,
        iamVerified: false,
        compliant: false,
        checkedMembers: [...allowedMembers],
        unexpectedMembers: [],
        prohibitedRoleBindings: [],
        publicAccessDetected: false,
        bindings: [],
        summary: `Secret Manager IAM verification failed closed (${code}, HTTP ${status}).`,
        errorCode: code
      };
    }
  }

  async verifyServiceReachability(): Promise<SecretManagerReachabilityReport> {
    try {
      const token = await this.tokens.getAccessToken();
      const response = await this.executeProviderFetch(
        'verifyServiceReachability',
        `https://secretmanager.googleapis.com/v1/projects/${this.projectId}/secrets?pageSize=1`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (response.ok) {
        return {
          reachable: true,
          projectId: this.projectId,
          statusCode: response.status,
          detail: `Secret Manager API reachable for project '${this.projectId}'.`
        };
      }
      return {
        reachable: false,
        projectId: this.projectId,
        statusCode: response.status,
        detail: `Secret Manager API returned HTTP ${response.status} during reachability verification.`
      };
    } catch (err) {
      const statusCode = err instanceof ScmeError ? err.statusCode : 503;
      return {
        reachable: false,
        projectId: this.projectId,
        statusCode,
        detail: 'Secret Manager API unreachable or runtime workload identity token unavailable.'
      };
    }
  }
}

/**
 * Fail-closed adapter used when SCME_GCP_PROJECT_ID / GCP_PROJECT_ID is not configured.
 * Allows local metadata/vault operation without hardcoding a cloud project ID while
 * rejecting any live Google Secret Manager call clearly.
 */
export class UnconfiguredScmeSecretManagerAdapter implements ScmeSecretManagerClient {
  public readonly projectId = '';

  private failClosed(operation: string): never {
    throw new ScmeError(
      'SCME_CONFIGURATION_INVALID',
      `Google Secret Manager is not configured (set SCME_GCP_PROJECT_ID and SCME_SECRET_MANAGER_ENABLED=true) for '${operation}'.`,
      503
    );
  }

  async registerSecret(): Promise<SecretManagerSecretMetadata> {
    return this.failClosed('registerSecret');
  }
  async addSecretVersion(): Promise<string> {
    return this.failClosed('addSecretVersion');
  }
  async readSecretVersion(): Promise<string> {
    return this.failClosed('readSecretVersion');
  }
  async listSecretVersions(): Promise<SecretManagerVersionMetadata[]> {
    return this.failClosed('listSecretVersions');
  }
  async getVersionState(): Promise<SecretManagerVersionMetadata> {
    return this.failClosed('getVersionState');
  }
  async disableSecretVersion(): Promise<SecretManagerVersionMetadata> {
    return this.failClosed('disableSecretVersion');
  }
  async enableSecretVersion(): Promise<SecretManagerVersionMetadata> {
    return this.failClosed('enableSecretVersion');
  }
  async destroySecretVersion(): Promise<SecretManagerVersionMetadata> {
    return this.failClosed('destroySecretVersion');
  }
  async getSecretMetadata(): Promise<SecretManagerSecretMetadata> {
    return this.failClosed('getSecretMetadata');
  }
  async getIamPolicy(): Promise<SecretManagerIamBinding[]> {
    return this.failClosed('getIamPolicy');
  }
  async verifyLeastPrivilegeIam(): Promise<{
    compliant: boolean;
    unexpectedMembers: string[];
    bindings: SecretManagerIamBinding[];
  }> {
    return this.failClosed('verifyLeastPrivilegeIam');
  }
  async verifySecretIamCompliance(
    secretName: string,
    allowedMembers: readonly string[]
  ): Promise<SecretManagerIamVerificationReport> {
    return {
      resourceName: secretName,
      projectId: '',
      reachable: false,
      iamVerified: false,
      compliant: false,
      checkedMembers: [...allowedMembers],
      unexpectedMembers: [],
      prohibitedRoleBindings: [],
      publicAccessDetected: false,
      bindings: [],
      summary: 'Google Secret Manager is not configured (set SCME_GCP_PROJECT_ID and SCME_SECRET_MANAGER_ENABLED=true).',
      errorCode: 'SCME_CONFIGURATION_INVALID'
    };
  }
  async verifyServiceReachability(): Promise<SecretManagerReachabilityReport> {
    return {
      reachable: false,
      projectId: null,
      statusCode: 503,
      detail: 'Google Secret Manager adapter is not configured in this runtime.'
    };
  }
}

/**
 * Deterministic in-memory Secret Manager adapter for local/unit testing.
 * Enforces identical naming, project scoping, version state transitions, and IAM checks.
 */
export class InMemoryScmeSecretManagerAdapter implements ScmeSecretManagerClient {
  public readonly projectId: string;
  private readonly secrets = new Map<string, SecretManagerSecretMetadata>();
  private readonly versions = new Map<string, Array<{ meta: SecretManagerVersionMetadata; payload: string | null }>>();
  private readonly iamPolicies = new Map<string, SecretManagerIamBinding[]>();
  private reachabilityFailure: SecretManagerReachabilityReport | null = null;
  private iamPolicyError: ScmeError | null = null;

  constructor(projectId: string) {
    if (!PROJECT_ID_RE.test(projectId)) {
      throw new ScmeError('SCME_CONFIGURATION_INVALID', 'Invalid Secret Manager GCP project ID.', 400);
    }
    this.projectId = projectId;
  }

  setIamPolicyForTest(secretName: string, bindings: SecretManagerIamBinding[]): void {
    this.iamPolicies.set(secretName, bindings);
  }

  setReachabilityFailureForTest(failure: SecretManagerReachabilityReport | null): void {
    this.reachabilityFailure = failure;
  }

  setIamPolicyErrorForTest(err: ScmeError | null): void {
    this.iamPolicyError = err;
  }

  async registerSecret(
    secretId: string,
    labels: Record<string, string> = {}
  ): Promise<SecretManagerSecretMetadata> {
    const name = buildCanonicalScmeSecretName(this.projectId, secretId);
    const existing = this.secrets.get(name);
    if (existing) return existing;
    const meta: SecretManagerSecretMetadata = {
      name,
      secretId: name.split('/secrets/')[1],
      labels: { ...labels },
      createTime: new Date().toISOString()
    };
    this.secrets.set(name, meta);
    this.versions.set(name, []);
    return meta;
  }

  async addSecretVersion(secretName: string, value: string): Promise<string> {
    assertScmeAllowedSecretResource(this.projectId, secretName);
    if (secretName.includes('/secrets/curriculum-payment-') && !PAYMENT_SECRET_NAME_RE.test(secretName)) {
      throw new ScmeError('SCME_INVALID_INPUT', 'Payment secret name violates tenant-scoped naming rule.', 400);
    }
    if (!value) {
      throw new ScmeError('SCME_INVALID_INPUT', 'Secret value cannot be empty.', 400);
    }
    if (!this.secrets.has(secretName)) {
      const secretId = secretName.split('/secrets/')[1];
      await this.registerSecret(secretId);
    }
    const list = this.versions.get(secretName)!;
    const nextNumber = list.length + 1;
    const versionName = `${secretName}/versions/${nextNumber}`;
    list.push({
      meta: {
        name: versionName,
        versionNumber: nextNumber,
        state: 'ENABLED',
        createTime: new Date().toISOString()
      },
      payload: value
    });
    return versionName;
  }

  async readSecretVersion(resourceName: string): Promise<string> {
    assertScmeAllowedSecretResource(this.projectId, resourceName);
    const [secretName] = resourceName.split('/versions/');
    const list = this.versions.get(secretName);
    const found = list?.find(v => v.meta.name === resourceName);
    if (!found || found.meta.state !== 'ENABLED' || found.payload === null) {
      throw new ScmeError('SCME_SECRET_MANAGER_ERROR', 'Secret version is missing, disabled, or destroyed.', 404);
    }
    return found.payload;
  }

  async listSecretVersions(secretName: string): Promise<SecretManagerVersionMetadata[]> {
    assertScmeAllowedSecretResource(this.projectId, secretName);
    const list = this.versions.get(secretName);
    if (!list) {
      throw new ScmeError('SCME_SECRET_MANAGER_ERROR', 'Secret not found in Secret Manager.', 404);
    }
    return list.map(v => ({ ...v.meta }));
  }

  async getVersionState(versionName: string): Promise<SecretManagerVersionMetadata> {
    const [secretName] = versionName.split('/versions/');
    const found = this.versions.get(secretName)?.find(v => v.meta.name === versionName);
    if (!found) {
      throw new ScmeError('SCME_SECRET_MANAGER_ERROR', 'Secret version not found.', 404);
    }
    return { ...found.meta };
  }

  async disableSecretVersion(versionName: string): Promise<SecretManagerVersionMetadata> {
    const [secretName] = versionName.split('/versions/');
    const found = this.versions.get(secretName)?.find(v => v.meta.name === versionName);
    if (!found) {
      throw new ScmeError('SCME_SECRET_MANAGER_ERROR', 'Secret version not found.', 404);
    }
    if (found.meta.state === 'DESTROYED') {
      throw new ScmeError('SCME_SECRET_MANAGER_ERROR', 'Cannot disable a destroyed secret version.', 400);
    }
    found.meta.state = 'DISABLED';
    return { ...found.meta };
  }

  async enableSecretVersion(versionName: string): Promise<SecretManagerVersionMetadata> {
    const [secretName] = versionName.split('/versions/');
    const found = this.versions.get(secretName)?.find(v => v.meta.name === versionName);
    if (!found) {
      throw new ScmeError('SCME_SECRET_MANAGER_ERROR', 'Secret version not found.', 404);
    }
    if (found.meta.state === 'DESTROYED') {
      throw new ScmeError('SCME_SECRET_MANAGER_ERROR', 'Cannot enable a destroyed secret version.', 400);
    }
    found.meta.state = 'ENABLED';
    return { ...found.meta };
  }

  async destroySecretVersion(versionName: string): Promise<SecretManagerVersionMetadata> {
    const [secretName] = versionName.split('/versions/');
    const found = this.versions.get(secretName)?.find(v => v.meta.name === versionName);
    if (!found) {
      throw new ScmeError('SCME_SECRET_MANAGER_ERROR', 'Secret version not found.', 404);
    }
    found.meta.state = 'DESTROYED';
    found.meta.destroyTime = new Date().toISOString();
    found.payload = null;
    return { ...found.meta };
  }

  async getSecretMetadata(secretName: string): Promise<SecretManagerSecretMetadata> {
    const meta = this.secrets.get(secretName);
    if (!meta) {
      throw new ScmeError('SCME_SECRET_MANAGER_ERROR', 'Secret metadata not found.', 404);
    }
    return { ...meta, labels: { ...meta.labels } };
  }

  async getIamPolicy(secretName: string): Promise<SecretManagerIamBinding[]> {
    assertScmeAllowedSecretResource(this.projectId, secretName);
    if (this.iamPolicyError) {
      throw this.iamPolicyError;
    }
    return (this.iamPolicies.get(secretName) || []).map(b => ({ role: b.role, members: [...b.members] }));
  }

  async verifyLeastPrivilegeIam(
    secretName: string,
    allowedMembers: readonly string[]
  ): Promise<{ compliant: boolean; unexpectedMembers: string[]; bindings: SecretManagerIamBinding[] }> {
    const report = await this.verifySecretIamCompliance(secretName, allowedMembers);
    return {
      compliant: report.compliant,
      unexpectedMembers: [...report.unexpectedMembers, ...report.prohibitedRoleBindings],
      bindings: report.bindings
    };
  }

  async verifySecretIamCompliance(
    secretName: string,
    allowedMembers: readonly string[]
  ): Promise<SecretManagerIamVerificationReport> {
    if (this.reachabilityFailure && !this.reachabilityFailure.reachable) {
      return {
        resourceName: secretName,
        projectId: this.projectId,
        reachable: false,
        iamVerified: false,
        compliant: false,
        checkedMembers: [...allowedMembers],
        unexpectedMembers: [],
        prohibitedRoleBindings: [],
        publicAccessDetected: false,
        bindings: [],
        summary: this.reachabilityFailure.detail,
        errorCode: 'SCME_SECRET_MANAGER_ERROR'
      };
    }
    try {
      const bindings = await this.getIamPolicy(secretName);
      return evaluateIamBindingsLeastPrivilege(secretName, this.projectId, bindings, allowedMembers);
    } catch (err) {
      const code = err instanceof ScmeError ? err.code : 'SCME_IAM_VERIFICATION_FAILED';
      const status = err instanceof ScmeError ? err.statusCode : 503;
      return {
        resourceName: secretName,
        projectId: this.projectId,
        reachable: status !== 503,
        iamVerified: false,
        compliant: false,
        checkedMembers: [...allowedMembers],
        unexpectedMembers: [],
        prohibitedRoleBindings: [],
        publicAccessDetected: false,
        bindings: [],
        summary: `Secret Manager IAM verification failed closed (${code}, HTTP ${status}).`,
        errorCode: code
      };
    }
  }

  async verifyServiceReachability(): Promise<SecretManagerReachabilityReport> {
    if (this.reachabilityFailure) {
      return { ...this.reachabilityFailure };
    }
    return {
      reachable: true,
      projectId: this.projectId,
      statusCode: 200,
      detail: `In-memory Secret Manager adapter reachable for project '${this.projectId}'.`
    };
  }
}
