/**
 * Shared Google Cloud Runtime Identity & Secret Manager Primitives
 *
 * Extracted during Phase 4 retirement of `server/paymentProviderProvisioning.ts`
 * so SCME, Cloud KMS audit signing, School Payment Runtime Jobs, and
 * `school-instance-payment-provisioning` depend on a neutral security module
 * rather than legacy Phase 4 provisioning code.
 *
 * Security Invariants:
 *  - Keyless Workload Identity / GCE metadata server access and OIDC identity tokens only.
 *  - Cross-project Secret Manager access fails closed.
 *  - Tenant payment secret names remain strictly bound to `<tenantId>-<provider>-<hash>`.
 */

import { createHash } from 'node:crypto';
import type { SchoolPaymentProvider } from '../../packages/shared-types/src/apiContracts';

export type PaymentProviderCredentialBundle = Record<string, string>;

export interface RuntimeTokenProvider {
  getAccessToken(): Promise<string>;
  getIdentityToken(audience: string): Promise<string>;
}

export interface SecretManager {
  readSecretVersion(resourceName: string): Promise<string>;
  addSecretVersion(secretName: string, value: string): Promise<string>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROJECT_ID_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const SUPPORTED_PAYMENT_PROVIDERS: readonly SchoolPaymentProvider[] = [
  'paystack',
  'flutterwave',
  'opay',
  'interswitch',
  'bank_transfer'
];

export class GoogleRuntimeTokenProvider implements RuntimeTokenProvider {
  async getAccessToken(): Promise<string> {
    const response = await fetch(
      'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
      { headers: { 'Metadata-Flavor': 'Google' } }
    );
    if (!response.ok) throw new Error('GOOGLE_RUNTIME_ACCESS_TOKEN_UNAVAILABLE');
    const result = (await response.json()) as { access_token?: string };
    if (!result.access_token) throw new Error('GOOGLE_RUNTIME_ACCESS_TOKEN_INVALID');
    return result.access_token;
  }

  async getIdentityToken(audience: string): Promise<string> {
    const url = new URL(
      'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity'
    );
    url.searchParams.set('audience', audience);
    url.searchParams.set('format', 'full');
    const response = await fetch(url, { headers: { 'Metadata-Flavor': 'Google' } });
    if (!response.ok) throw new Error('GOOGLE_RUNTIME_IDENTITY_TOKEN_UNAVAILABLE');
    const token = (await response.text()).trim();
    if (!token) throw new Error('GOOGLE_RUNTIME_IDENTITY_TOKEN_INVALID');
    return token;
  }
}

export class GoogleSecretManager implements SecretManager {
  constructor(
    private readonly projectId: string,
    private readonly tokens: RuntimeTokenProvider
  ) {
    if (!PROJECT_ID_RE.test(projectId)) {
      throw new Error('SECRET_MANAGER_PROJECT_ID_INVALID');
    }
  }

  async readSecretVersion(resourceName: string): Promise<string> {
    if (!resourceName.startsWith(`projects/${this.projectId}/`)) {
      throw new Error('CROSS_PROJECT_SECRET_REFERENCE');
    }
    const response = await fetch(
      `https://secretmanager.googleapis.com/v1/${resourceName}:access`,
      { headers: { Authorization: `Bearer ${await this.tokens.getAccessToken()}` } }
    );
    if (!response.ok) throw new Error('SECRET_MANAGER_ACCESS_FAILED');
    const result = (await response.json()) as { payload?: { data?: string } };
    if (!result.payload?.data) throw new Error('SECRET_MANAGER_PAYLOAD_MISSING');
    return Buffer.from(result.payload.data, 'base64').toString('utf8');
  }

  async addSecretVersion(secretName: string, value: string): Promise<string> {
    if (!secretName.startsWith(`projects/${this.projectId}/secrets/curriculum-payment-`)) {
      throw new Error('INVALID_TENANT_SECRET_NAME');
    }
    const response = await fetch(
      `https://secretmanager.googleapis.com/v1/${secretName}:addVersion`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${await this.tokens.getAccessToken()}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ payload: { data: Buffer.from(value, 'utf8').toString('base64') } })
      }
    );
    if (!response.ok) throw new Error('SECRET_MANAGER_VERSION_WRITE_FAILED');
    const result = (await response.json()) as { name?: string };
    const versionPrefix = `${secretName}/versions/`;
    if (
      !result.name?.startsWith(versionPrefix) ||
      !/^[1-9][0-9]*$/.test(result.name.slice(versionPrefix.length))
    ) {
      throw new Error('SECRET_MANAGER_VERSION_REFERENCE_INVALID');
    }
    return result.name;
  }
}

export function paymentProviderSecretName(
  projectId: string,
  tenantId: string,
  provider: SchoolPaymentProvider
): string {
  if (!UUID_RE.test(tenantId) || !SUPPORTED_PAYMENT_PROVIDERS.includes(provider)) {
    throw new Error('INVALID_TENANT_PROVIDER_SECRET_SCOPE');
  }
  const digest = createHash('sha256').update(`${tenantId}:${provider}`).digest('hex').slice(0, 12);
  return `projects/${projectId}/secrets/curriculum-payment-${tenantId.toLowerCase()}-${provider}-${digest}`;
}
