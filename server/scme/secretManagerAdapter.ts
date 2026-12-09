/**
 * CS-SCME — Generalized Google Cloud Secret Manager Adapter
 *
 * Reuses and extends the existing `GoogleSecretManager`, `GoogleRuntimeTokenProvider`,
 * and `paymentProviderSecretName` from `server/paymentProviderProvisioning.ts`.
 *
 * Enforces strict naming boundaries:
 *  - Payment secrets MUST preserve tenant-scoped `curriculum-payment-<tenantId>-<provider>-<hash>` naming.
 *  - Platform / application / infrastructure / tenant CS-SCME secrets use validated
 *    `curriculum-scme-` or approved canonical `curriculum-` naming prefixes inside the
 *    authoritative GCP project only (cross-project references fail closed).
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

export interface ScmeSecretManagerClient extends SecretManager {
  readonly projectId: string;
  registerSecret(secretId: string, labels?: Record<string, string>): Promise<SecretManagerSecretMetadata>;
  addSecretVersion(secretName: string, value: string): Promise<string>;
  readSecretVersion(resourceName: string): Promise<string>;
  listSecretVersions(secretName: string): Promise<SecretManagerVersionMetadata[]>;
  getVersionState(versionName: string): Promise<SecretManagerVersionMetadata>;
  disableSecretVersion(versionName: string): Promise<SecretManagerVersionMetadata>;
  destroySecretVersion(versionName: string): Promise<SecretManagerVersionMetadata>;
  getSecretMetadata(secretName: string): Promise<SecretManagerSecretMetadata>;
  getIamPolicy(secretName: string): Promise<SecretManagerIamBinding[]>;
  verifyLeastPrivilegeIam(
    secretName: string,
    allowedMembers: readonly string[]
  ): Promise<{ compliant: boolean; unexpectedMembers: string[]; bindings: SecretManagerIamBinding[] }>;
}

const PROJECT_ID_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const SECRET_ID_RE = /^curriculum-(?:scme|payment|postgres|control-plane|ai|cmag|domain|billing)-[a-z0-9][a-z0-9-]{2,120}$/;
const PAYMENT_SECRET_NAME_RE =
  /^projects\/([a-z][a-z0-9-]{4,28}[a-z0-9])\/secrets\/curriculum-payment-(?:intake-)?[0-9a-f-]{36}-(paystack|flutterwave|opay|interswitch|bank_transfer)(?:-[0-9a-f]{12})?$/;

export function buildCanonicalScmeSecretName(projectId: string, secretId: string): string {
  if (!PROJECT_ID_RE.test(projectId)) {
    throw new ScmeError('SCME_CONFIGURATION_INVALID', 'Invalid GCP project ID for Secret Manager.', 400);
  }
  const normalized = secretId.trim().toLowerCase();
  if (!SECRET_ID_RE.test(normalized)) {
    throw new ScmeError(
      'SCME_INVALID_INPUT',
      'Secret ID must follow canonical Curriculum Server naming (curriculum-scme-*, curriculum-payment-*, etc.).',
      400
    );
  }
  return `projects/${projectId}/secrets/${normalized}`;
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
    if (!resourceName.startsWith(`projects/${this.projectId}/secrets/`)) {
      throw new ScmeError(
        'SCME_SECRET_MANAGER_ERROR',
        'Cross-project or malformed Secret Manager resource reference rejected.',
        403
      );
    }
  }

  async registerSecret(
    secretId: string,
    labels: Record<string, string> = {}
  ): Promise<SecretManagerSecretMetadata> {
    const fullName = buildCanonicalScmeSecretName(this.projectId, secretId);
    const cleanSecretId = fullName.split('/secrets/')[1];
    const response = await this.fetchImpl(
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
      throw new ScmeError('SCME_SECRET_MANAGER_ERROR', `Failed to register secret in Secret Manager (${response.status}).`, 502);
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
    return this.paymentSecretManager.readSecretVersion(resourceName);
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

    const response = await this.fetchImpl(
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
      throw new ScmeError('SCME_SECRET_MANAGER_ERROR', `Failed to create secret version (${response.status}).`, 502);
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
    const response = await this.fetchImpl(
      `https://secretmanager.googleapis.com/v1/${secretName}/versions`,
      { headers: { Authorization: `Bearer ${await this.tokens.getAccessToken()}` } }
    );
    if (!response.ok) {
      throw new ScmeError('SCME_SECRET_MANAGER_ERROR', `Failed to list secret versions (${response.status}).`, 502);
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
    const response = await this.fetchImpl(
      `https://secretmanager.googleapis.com/v1/${versionName}`,
      { headers: { Authorization: `Bearer ${await this.tokens.getAccessToken()}` } }
    );
    if (!response.ok) {
      throw new ScmeError('SCME_SECRET_MANAGER_ERROR', `Failed to inspect secret version state (${response.status}).`, 502);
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
    const response = await this.fetchImpl(
      `https://secretmanager.googleapis.com/v1/${versionName}:disable`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${await this.tokens.getAccessToken()}` }
      }
    );
    if (!response.ok) {
      throw new ScmeError('SCME_SECRET_MANAGER_ERROR', `Failed to disable secret version (${response.status}).`, 502);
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
    const response = await this.fetchImpl(
      `https://secretmanager.googleapis.com/v1/${versionName}:destroy`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${await this.tokens.getAccessToken()}` }
      }
    );
    if (!response.ok) {
      throw new ScmeError('SCME_SECRET_MANAGER_ERROR', `Failed to destroy secret version (${response.status}).`, 502);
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
    const response = await this.fetchImpl(
      `https://secretmanager.googleapis.com/v1/${secretName}`,
      { headers: { Authorization: `Bearer ${await this.tokens.getAccessToken()}` } }
    );
    if (!response.ok) {
      throw new ScmeError('SCME_SECRET_MANAGER_ERROR', `Failed to read secret metadata (${response.status}).`, 502);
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
    const response = await this.fetchImpl(
      `https://secretmanager.googleapis.com/v1/${secretName}:getIamPolicy`,
      { headers: { Authorization: `Bearer ${await this.tokens.getAccessToken()}` } }
    );
    if (!response.ok) {
      throw new ScmeError('SCME_SECRET_MANAGER_ERROR', `Failed to read secret IAM policy (${response.status}).`, 502);
    }
    const body = await response.json() as { bindings?: SecretManagerIamBinding[] };
    return body.bindings || [];
  }

  async verifyLeastPrivilegeIam(
    secretName: string,
    allowedMembers: readonly string[]
  ): Promise<{ compliant: boolean; unexpectedMembers: string[]; bindings: SecretManagerIamBinding[] }> {
    const bindings = await this.getIamPolicy(secretName);
    const allowedSet = new Set(allowedMembers);
    const unexpectedMembers: string[] = [];
    for (const binding of bindings) {
      for (const member of binding.members) {
        if (!allowedSet.has(member)) {
          unexpectedMembers.push(`${binding.role}:${member}`);
        }
      }
    }
    return {
      compliant: unexpectedMembers.length === 0,
      unexpectedMembers,
      bindings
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

  constructor(projectId: string) {
    if (!PROJECT_ID_RE.test(projectId)) {
      throw new ScmeError('SCME_CONFIGURATION_INVALID', 'Invalid Secret Manager GCP project ID.', 400);
    }
    this.projectId = projectId;
  }

  setIamPolicyForTest(secretName: string, bindings: SecretManagerIamBinding[]): void {
    this.iamPolicies.set(secretName, bindings);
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
    if (!secretName.startsWith(`projects/${this.projectId}/secrets/`)) {
      throw new ScmeError('SCME_SECRET_MANAGER_ERROR', 'Cross-project secret write rejected.', 403);
    }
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
    if (!resourceName.startsWith(`projects/${this.projectId}/secrets/`)) {
      throw new ScmeError('SCME_SECRET_MANAGER_ERROR', 'Cross-project secret read rejected.', 403);
    }
    const [secretName] = resourceName.split('/versions/');
    const list = this.versions.get(secretName);
    const found = list?.find(v => v.meta.name === resourceName);
    if (!found || found.meta.state !== 'ENABLED' || found.payload === null) {
      throw new ScmeError('SCME_SECRET_MANAGER_ERROR', 'Secret version is missing, disabled, or destroyed.', 404);
    }
    return found.payload;
  }

  async listSecretVersions(secretName: string): Promise<SecretManagerVersionMetadata[]> {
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
    return (this.iamPolicies.get(secretName) || []).map(b => ({ role: b.role, members: [...b.members] }));
  }

  async verifyLeastPrivilegeIam(
    secretName: string,
    allowedMembers: readonly string[]
  ): Promise<{ compliant: boolean; unexpectedMembers: string[]; bindings: SecretManagerIamBinding[] }> {
    const bindings = await this.getIamPolicy(secretName);
    const allowedSet = new Set(allowedMembers);
    const unexpectedMembers: string[] = [];
    for (const binding of bindings) {
      for (const member of binding.members) {
        if (!allowedSet.has(member)) {
          unexpectedMembers.push(`${binding.role}:${member}`);
        }
      }
    }
    return {
      compliant: unexpectedMembers.length === 0,
      unexpectedMembers,
      bindings
    };
  }
}
