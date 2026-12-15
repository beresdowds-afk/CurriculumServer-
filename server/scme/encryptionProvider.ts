/**
 * CS-SCME — Unified Encryption Provider
 *
 * Strictly REUSES the existing canonical static `ServerSecretVault` from
 * `server/storageAndDatabaseManager.ts` (zero duplicate AES-256-GCM implementations!)
 * and layers optional Cloud KMS envelope protection via `CloudKmsKeyManager`.
 */

import { ServerSecretVault } from '../storageAndDatabaseManager';
import { GoogleRuntimeTokenProvider, type RuntimeTokenProvider } from '../paymentProviderProvisioning';
import {
  CloudKmsKeyManager,
  GoogleCloudKmsRestClient,
  InMemoryKmsCryptoClient,
  validateKmsKeyResourceName,
  type KmsCryptoClient
} from './kmsKeyManagement';
import { ScmeError } from './scmeErrors';
import type { ScmeRuntimeConfig } from './scmeConfig';

export interface VaultHealthSummary {
  configured: boolean;
  activeKeyId: string | null;
  availableKeyIds: string[];
  error?: string;
}

export class ScmeEncryptionProvider {
  constructor(private readonly kmsManager?: CloudKmsKeyManager) {}

  validateVaultConfiguration(): VaultHealthSummary {
    const check = ServerSecretVault.validateConfiguration();
    return {
      configured: check.valid,
      activeKeyId: check.activeKeyId,
      availableKeyIds: check.configuredKeyIds,
      error: check.error
    };
  }

  /**
   * Encrypts using the canonical `ServerSecretVault` (AES-256-GCM, 12B IV, 16B auth tag, AAD).
   * Preserves 100% backward compatibility with CMAG, HR, and Logistics envelopes.
   */
  encryptForVault(plaintext: string): { envelope: string; keyId: string } {
    const check = ServerSecretVault.validateConfiguration();
    if (!check.valid || !check.activeKeyId) {
      throw new ScmeError(
        'SCME_VAULT_CONFIGURATION_INVALID',
        check.error || 'STORAGE_VAULT_KEYS configuration is invalid or missing.',
        503
      );
    }
    const envelope = ServerSecretVault.encrypt(plaintext);
    const inspected = ServerSecretVault.inspectEnvelope(envelope);
    return { envelope, keyId: inspected.keyId };
  }

  decryptFromVault(envelope: string): string {
    const check = ServerSecretVault.validateConfiguration();
    if (!check.valid) {
      throw new ScmeError(
        'SCME_VAULT_CONFIGURATION_INVALID',
        check.error || 'STORAGE_VAULT_KEYS configuration is invalid or missing.',
        503
      );
    }
    return ServerSecretVault.decrypt(envelope);
  }

  inspectVaultEnvelope(envelope: string): { version: string; keyId: string; isActiveKey: boolean } {
    const inspected = ServerSecretVault.inspectEnvelope(envelope);
    const check = ServerSecretVault.validateConfiguration();
    return {
      version: inspected.version,
      keyId: inspected.keyId,
      isActiveKey: check.activeKeyId === inspected.keyId
    };
  }

  /**
   * Controlled key-version migration across STORAGE_VAULT_KEYS without data loss.
   */
  reEncryptVaultEnvelope(envelope: string): {
    envelope: string;
    previousKeyId: string;
    activeKeyId: string;
    rotated: boolean;
  } {
    const check = ServerSecretVault.validateConfiguration();
    if (!check.valid) {
      throw new ScmeError(
        'SCME_VAULT_CONFIGURATION_INVALID',
        check.error || 'STORAGE_VAULT_KEYS configuration is invalid or missing.',
        503
      );
    }
    return ServerSecretVault.reEncrypt(envelope);
  }

  /**
   * Envelope-encrypts via Cloud KMS when configured; fails closed if KMS is unavailable.
   */
  async encryptWithKmsEnvelope(plaintext: string, aadContext: string): Promise<{
    envelope: string;
    kmsKeyVersionName: string;
  }> {
    if (!this.kmsManager || !this.kmsManager.isConfigured()) {
      throw new ScmeError(
        'SCME_KMS_KEY_INVALID',
        'Cloud KMS envelope encryption requested but SCME_KMS_KEY_RESOURCE is not configured.',
        503
      );
    }
    return this.kmsManager.envelopeEncrypt(plaintext, aadContext);
  }

  async decryptWithKmsEnvelope(envelope: string, aadContext: string): Promise<{
    plaintext: string;
    kmsKeyVersionName: string;
    needsRewrap: boolean;
  }> {
    if (!this.kmsManager || !this.kmsManager.isConfigured()) {
      throw new ScmeError(
        'SCME_KMS_KEY_INVALID',
        'Cloud KMS envelope decryption requested but SCME_KMS_KEY_RESOURCE is not configured.',
        503
      );
    }
    return this.kmsManager.envelopeDecrypt(envelope, aadContext);
  }

  getKmsManager(): CloudKmsKeyManager | undefined {
    return this.kmsManager;
  }
}

export interface CreateProductionKmsProviderOptions {
  config: Pick<ScmeRuntimeConfig, 'kmsKeyResource' | 'gcpProjectId' | 'gcpRegion' | 'environment'>;
  requireKms?: boolean;
  tokens?: RuntimeTokenProvider;
  fetchImpl?: typeof fetch;
  /** Strictly for automated tests; rejected whenever NODE_ENV === 'production'. */
  kmsClient?: KmsCryptoClient;
}

/**
 * Constructs and validates the production Cloud KMS envelope encryption provider for SCME.
 *
 * Security Invariants:
 *  - Validates `SCME_KMS_KEY_RESOURCE` format, canonical GCP project ID, and canonical region.
 *  - Uses `GoogleCloudKmsRestClient` backed by ADC/workload identity (`GoogleRuntimeTokenProvider`).
 *  - Refuses in-memory KMS substitution whenever `NODE_ENV === 'production'`.
 *  - Fails closed when KMS is required (production) and missing/misconfigured.
 */
export function createProductionKmsEncryptionProvider(
  options: CreateProductionKmsProviderOptions
): {
  kmsManager: CloudKmsKeyManager | undefined;
  encryptionProvider: ScmeEncryptionProvider;
} {
  const { config } = options;
  const requireKms = options.requireKms ?? (config.environment === 'PRODUCTION' || process.env.NODE_ENV === 'production');

  if (!config.kmsKeyResource) {
    if (requireKms) {
      throw new ScmeError(
        'SCME_KMS_KEY_INVALID',
        'SCME_KMS_KEY_RESOURCE is required for standalone SCME production operation and cannot be omitted.',
        503
      );
    }
    return {
      kmsManager: undefined,
      encryptionProvider: new ScmeEncryptionProvider()
    };
  }

  if (!config.gcpProjectId) {
    throw new ScmeError(
      'SCME_CONFIGURATION_INVALID',
      'SCME_GCP_PROJECT_ID (or GCP_PROJECT_ID) is required when SCME_KMS_KEY_RESOURCE is configured.',
      503
    );
  }

  if (process.env.NODE_ENV === 'production' && options.kmsClient instanceof InMemoryKmsCryptoClient) {
    throw new ScmeError(
      'SCME_KMS_KEY_INVALID',
      'In-memory KMS test client is strictly prohibited in production.',
      503
    );
  }

  validateKmsKeyResourceName(config.kmsKeyResource);

  const client =
    options.kmsClient ??
    new GoogleCloudKmsRestClient(options.tokens ?? new GoogleRuntimeTokenProvider(), options.fetchImpl ?? fetch);

  const kmsManager = new CloudKmsKeyManager({
    kmsKeyResource: config.kmsKeyResource,
    expectedProjectId: config.gcpProjectId,
    expectedLocation: config.gcpRegion ?? undefined,
    client
  });

  return {
    kmsManager,
    encryptionProvider: new ScmeEncryptionProvider(kmsManager)
  };
}
