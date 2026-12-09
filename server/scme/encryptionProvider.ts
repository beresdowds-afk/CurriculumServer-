/**
 * CS-SCME — Unified Encryption Provider
 *
 * Strictly REUSES the existing canonical static `ServerSecretVault` from
 * `server/storageAndDatabaseManager.ts` (zero duplicate AES-256-GCM implementations!)
 * and layers optional Cloud KMS envelope protection via `CloudKmsKeyManager`.
 */

import { ServerSecretVault } from '../storageAndDatabaseManager';
import { CloudKmsKeyManager } from './kmsKeyManagement';
import { ScmeError } from './scmeErrors';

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
