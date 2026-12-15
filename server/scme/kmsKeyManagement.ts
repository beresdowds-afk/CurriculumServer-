/**
 * CS-SCME — Cloud KMS Key Management Module
 *
 * Manages Cloud KMS CryptoKey references, validates KMS key resource names,
 * performs envelope DEK wrapping/unwrapping via Cloud KMS REST API using the
 * existing GoogleRuntimeTokenProvider (keyless ADC/metadata server), tracks
 * key versions, and enforces key retirement policies without creating or
 * mutating live GCP KMS resources automatically.
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { RuntimeTokenProvider } from '../paymentProviderProvisioning';
import { GoogleRuntimeTokenProvider } from '../paymentProviderProvisioning';
import { ScmeError } from './scmeErrors';

const KMS_KEY_RESOURCE_PATTERN =
  /^projects\/([a-z][a-z0-9-]{4,28}[a-z0-9])\/locations\/([a-z0-9-]+)\/keyRings\/([A-Za-z0-9_-]{1,63})\/cryptoKeys\/([A-Za-z0-9_-]{1,63})$/;

const KMS_KEY_VERSION_PATTERN =
  /^projects\/([a-z][a-z0-9-]{4,28}[a-z0-9])\/locations\/([a-z0-9-]+)\/keyRings\/([A-Za-z0-9_-]{1,63})\/cryptoKeys\/([A-Za-z0-9_-]{1,63})\/cryptoKeyVersions\/([1-9][0-9]*)$/;

export interface KmsKeyMetadata {
  resourceName: string;
  projectId: string;
  location: string;
  keyRing: string;
  cryptoKey: string;
  activeKeyVersion: string | null;
  retiredKeyVersions: string[];
  state: 'configured' | 'unconfigured';
}

export interface KmsEncryptResult {
  ciphertextBase64: string;
  kmsKeyVersionName: string;
}

export interface KmsCryptoClient {
  encrypt(kmsKeyResource: string, plaintext: Buffer, aad?: Buffer): Promise<KmsEncryptResult>;
  decrypt(kmsKeyResource: string, ciphertextBase64: string, aad?: Buffer): Promise<Buffer>;
}

export interface KmsEnvelopeInspection {
  format: 'kms-v1';
  kmsKeyVersionName: string;
  aadContext: string;
}

export function validateKmsKeyResourceName(resourceName: string): {
  projectId: string;
  location: string;
  keyRing: string;
  cryptoKey: string;
} {
  const match = KMS_KEY_RESOURCE_PATTERN.exec(resourceName.trim());
  if (!match) {
    throw new ScmeError(
      'SCME_KMS_KEY_INVALID',
      'Invalid Cloud KMS CryptoKey resource name format. Expected projects/<project>/locations/<location>/keyRings/<ring>/cryptoKeys/<key>.',
      400
    );
  }
  return {
    projectId: match[1],
    location: match[2],
    keyRing: match[3],
    cryptoKey: match[4]
  };
}

export function validateKmsKeyVersionName(versionName: string): boolean {
  return KMS_KEY_VERSION_PATTERN.test(versionName.trim());
}

/**
 * Production Cloud KMS REST API client using existing GoogleRuntimeTokenProvider.
 */
export class GoogleCloudKmsRestClient implements KmsCryptoClient {
  constructor(
    private readonly tokens: RuntimeTokenProvider = new GoogleRuntimeTokenProvider(),
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  async encrypt(kmsKeyResource: string, plaintext: Buffer, aad?: Buffer): Promise<KmsEncryptResult> {
    validateKmsKeyResourceName(kmsKeyResource);
    const accessToken = await this.tokens.getAccessToken();
    const response = await this.fetchImpl(
      `https://cloudkms.googleapis.com/v1/${kmsKeyResource}:encrypt`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          plaintext: plaintext.toString('base64'),
          ...(aad ? { additionalAuthenticatedData: aad.toString('base64') } : {})
        })
      }
    );
    if (!response.ok) {
      throw new ScmeError(
        'SCME_KMS_OPERATION_FAILED',
        `Cloud KMS encrypt operation failed with status ${response.status}.`,
        502
      );
    }
    const body = await response.json() as { ciphertext?: string; name?: string };
    if (!body.ciphertext || !body.name) {
      throw new ScmeError('SCME_KMS_OPERATION_FAILED', 'Cloud KMS encrypt response missing ciphertext or key version.', 502);
    }
    return {
      ciphertextBase64: body.ciphertext,
      kmsKeyVersionName: body.name
    };
  }

  async decrypt(kmsKeyResource: string, ciphertextBase64: string, aad?: Buffer): Promise<Buffer> {
    validateKmsKeyResourceName(kmsKeyResource);
    const accessToken = await this.tokens.getAccessToken();
    const response = await this.fetchImpl(
      `https://cloudkms.googleapis.com/v1/${kmsKeyResource}:decrypt`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          ciphertext: ciphertextBase64,
          ...(aad ? { additionalAuthenticatedData: aad.toString('base64') } : {})
        })
      }
    );
    if (!response.ok) {
      throw new ScmeError(
        'SCME_KMS_OPERATION_FAILED',
        `Cloud KMS decrypt operation failed with status ${response.status}.`,
        502
      );
    }
    const body = await response.json() as { plaintext?: string };
    if (!body.plaintext) {
      throw new ScmeError('SCME_KMS_OPERATION_FAILED', 'Cloud KMS decrypt response missing plaintext payload.', 502);
    }
    return Buffer.from(body.plaintext, 'base64');
  }
}

/**
 * Deterministic in-memory Cloud KMS test client using AES-256-GCM wrapping.
 * Intended strictly for automated local verification; NEVER substituted silently in production.
 */
export class InMemoryKmsCryptoClient implements KmsCryptoClient {
  private readonly keyVersions = new Map<string, Map<number, Buffer>>();
  private readonly activeVersions = new Map<string, number>();

  registerKey(kmsKeyResource: string, initialVersion = 1, keyMaterial?: Buffer): string {
    validateKmsKeyResourceName(kmsKeyResource);
    const material = keyMaterial ?? randomBytes(32);
    if (material.length !== 32) {
      throw new ScmeError('SCME_KMS_KEY_INVALID', 'KMS test key material must be 32 bytes.', 400);
    }
    let versions = this.keyVersions.get(kmsKeyResource);
    if (!versions) {
      versions = new Map<number, Buffer>();
      this.keyVersions.set(kmsKeyResource, versions);
    }
    versions.set(initialVersion, Buffer.from(material));
    this.activeVersions.set(kmsKeyResource, initialVersion);
    return `${kmsKeyResource}/cryptoKeyVersions/${initialVersion}`;
  }

  rotateKeyVersion(kmsKeyResource: string): string {
    validateKmsKeyResourceName(kmsKeyResource);
    const next = (this.activeVersions.get(kmsKeyResource) ?? 0) + 1;
    return this.registerKey(kmsKeyResource, next);
  }

  async encrypt(kmsKeyResource: string, plaintext: Buffer, aad?: Buffer): Promise<KmsEncryptResult> {
    validateKmsKeyResourceName(kmsKeyResource);
    const activeVer = this.activeVersions.get(kmsKeyResource);
    const key = activeVer ? this.keyVersions.get(kmsKeyResource)?.get(activeVer) : undefined;
    if (!activeVer || !key) {
      throw new ScmeError('SCME_KMS_KEY_INVALID', 'Cloud KMS key is not registered in KMS client.', 500);
    }
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    if (aad) cipher.setAAD(aad);
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const packed = Buffer.concat([Buffer.from([activeVer & 0xff]), iv, tag, encrypted]);
    return {
      ciphertextBase64: packed.toString('base64'),
      kmsKeyVersionName: `${kmsKeyResource}/cryptoKeyVersions/${activeVer}`
    };
  }

  async decrypt(kmsKeyResource: string, ciphertextBase64: string, aad?: Buffer): Promise<Buffer> {
    validateKmsKeyResourceName(kmsKeyResource);
    const packed = Buffer.from(ciphertextBase64, 'base64');
    if (packed.length < 1 + 12 + 16) {
      throw new ScmeError('SCME_KMS_OPERATION_FAILED', 'Malformed KMS ciphertext payload.', 400);
    }
    const ver = packed[0];
    const iv = packed.subarray(1, 13);
    const tag = packed.subarray(13, 29);
    const body = packed.subarray(29);
    const key = this.keyVersions.get(kmsKeyResource)?.get(ver);
    if (!key) {
      throw new ScmeError('SCME_KMS_KEY_INVALID', `Cloud KMS key version ${ver} is unavailable.`, 500);
    }
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    if (aad) decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]);
  }
}

/**
 * Cloud KMS Envelope Key Manager.
 * Wraps per-secret 256-bit Data Encryption Keys (DEKs) with Cloud KMS and tracks
 * active/retired KMS key versions.
 */
export class CloudKmsKeyManager {
  private readonly kmsKeyResource: string | null;
  private readonly expectedProjectId: string;
  private readonly expectedLocation?: string;
  private readonly client: KmsCryptoClient;
  private activeKeyVersion: string | null = null;
  private readonly retiredKeyVersions = new Set<string>();

  constructor(options: {
    kmsKeyResource: string | null;
    expectedProjectId: string;
    expectedLocation?: string;
    client?: KmsCryptoClient;
  }) {
    this.expectedProjectId = options.expectedProjectId;
    this.expectedLocation = options.expectedLocation?.trim() || undefined;
    if (options.kmsKeyResource) {
      const parsed = validateKmsKeyResourceName(options.kmsKeyResource);
      if (parsed.projectId !== this.expectedProjectId) {
        throw new ScmeError(
          'SCME_KMS_KEY_INVALID',
          `Cloud KMS key project '${parsed.projectId}' does not match canonical project '${this.expectedProjectId}'.`,
          400
        );
      }
      if (this.expectedLocation && parsed.location !== this.expectedLocation) {
        throw new ScmeError(
          'SCME_KMS_KEY_INVALID',
          `Cloud KMS key location '${parsed.location}' does not match canonical region '${this.expectedLocation}'.`,
          400
        );
      }
      this.kmsKeyResource = options.kmsKeyResource.trim();
    } else {
      this.kmsKeyResource = null;
    }
    this.client = options.client ?? new GoogleCloudKmsRestClient();
  }

  isConfigured(): boolean {
    return this.kmsKeyResource !== null;
  }

  getKeyMetadata(): KmsKeyMetadata {
    if (!this.kmsKeyResource) {
      return {
        resourceName: '',
        projectId: this.expectedProjectId,
        location: '',
        keyRing: '',
        cryptoKey: '',
        activeKeyVersion: null,
        retiredKeyVersions: [],
        state: 'unconfigured'
      };
    }
    const parsed = validateKmsKeyResourceName(this.kmsKeyResource);
    return {
      resourceName: this.kmsKeyResource,
      projectId: parsed.projectId,
      location: parsed.location,
      keyRing: parsed.keyRing,
      cryptoKey: parsed.cryptoKey,
      activeKeyVersion: this.activeKeyVersion,
      retiredKeyVersions: Array.from(this.retiredKeyVersions),
      state: 'configured'
    };
  }

  markKeyVersionRetired(keyVersionName: string): void {
    if (!validateKmsKeyVersionName(keyVersionName)) {
      throw new ScmeError('SCME_KMS_KEY_INVALID', 'Invalid KMS CryptoKeyVersion resource name.', 400);
    }
    this.retiredKeyVersions.add(keyVersionName);
  }

  /**
   * Envelope-encrypts a secret payload using a fresh 256-bit CSPRNG DEK wrapped by Cloud KMS.
   * Format: kms-v1.<base64url(kmsKeyVersionName)>.<base64url(wrappedDek)>.<iv>.<tag>.<ciphertext>
   */
  async envelopeEncrypt(plaintext: string, aadContext: string): Promise<{
    envelope: string;
    kmsKeyVersionName: string;
  }> {
    if (!this.kmsKeyResource) {
      throw new ScmeError('SCME_KMS_KEY_INVALID', 'Cloud KMS key resource is not configured (SCME_KMS_KEY_RESOURCE).', 503);
    }
    if (!aadContext.trim()) {
      throw new ScmeError('SCME_INVALID_INPUT', 'KMS envelope encryption requires a non-empty AAD context.', 400);
    }
    const dek = randomBytes(32);
    const aadBuffer = Buffer.from(`kms-v1:${aadContext}`, 'utf8');
    try {
      const wrapped = await this.client.encrypt(this.kmsKeyResource, dek, aadBuffer);
      this.activeKeyVersion = wrapped.kmsKeyVersionName;

      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', dek, iv);
      cipher.setAAD(aadBuffer);
      const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();

      const keyVersionB64 = Buffer.from(wrapped.kmsKeyVersionName, 'utf8').toString('base64url');
      const wrappedDekB64 = Buffer.from(wrapped.ciphertextBase64, 'base64').toString('base64url');
      const envelope = [
        'kms-v1',
        keyVersionB64,
        wrappedDekB64,
        iv.toString('base64url'),
        tag.toString('base64url'),
        encrypted.toString('base64url')
      ].join('.');

      return { envelope, kmsKeyVersionName: wrapped.kmsKeyVersionName };
    } finally {
      dek.fill(0);
    }
  }

  async envelopeDecrypt(envelope: string, aadContext: string): Promise<{
    plaintext: string;
    kmsKeyVersionName: string;
    needsRewrap: boolean;
  }> {
    if (!this.kmsKeyResource) {
      throw new ScmeError('SCME_KMS_KEY_INVALID', 'Cloud KMS key resource is not configured (SCME_KMS_KEY_RESOURCE).', 503);
    }
    const parts = envelope.split('.');
    if (parts.length !== 6 || parts[0] !== 'kms-v1') {
      throw new ScmeError('SCME_KMS_OPERATION_FAILED', 'Malformed KMS envelope payload.', 400);
    }
    const [, keyVersionB64, wrappedDekB64, ivB64, tagB64, ciphertextB64] = parts;
    const kmsKeyVersionName = Buffer.from(keyVersionB64, 'base64url').toString('utf8');
    const wrappedDekBase64 = Buffer.from(wrappedDekB64, 'base64url').toString('base64');
    const aadBuffer = Buffer.from(`kms-v1:${aadContext}`, 'utf8');

    const dek = await this.client.decrypt(this.kmsKeyResource, wrappedDekBase64, aadBuffer);
    try {
      const iv = Buffer.from(ivB64, 'base64url');
      const tag = Buffer.from(tagB64, 'base64url');
      const ciphertext = Buffer.from(ciphertextB64, 'base64url');
      const decipher = createDecipheriv('aes-256-gcm', dek, iv);
      decipher.setAAD(aadBuffer);
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      const needsRewrap =
        this.retiredKeyVersions.has(kmsKeyVersionName) ||
        (this.activeKeyVersion !== null && kmsKeyVersionName !== this.activeKeyVersion);
      return { plaintext, kmsKeyVersionName, needsRewrap };
    } finally {
      dek.fill(0);
    }
  }

  inspectEnvelope(envelope: string, aadContext: string): KmsEnvelopeInspection {
    const parts = envelope.split('.');
    if (parts.length !== 6 || parts[0] !== 'kms-v1') {
      throw new ScmeError('SCME_KMS_OPERATION_FAILED', 'Invalid KMS envelope structure.', 400);
    }
    return {
      format: 'kms-v1',
      kmsKeyVersionName: Buffer.from(parts[1], 'base64url').toString('utf8'),
      aadContext
    };
  }
}
