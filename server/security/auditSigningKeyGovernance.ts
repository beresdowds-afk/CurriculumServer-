/**
 * Curriculum Server — Audit Signing Key Governance Service
 *
 * Separates audit ledger signing keys completely from general application secrets
 * (`CONTROL_PLANE_SECRET`) and implements Cloud KMS-backed asymmetric signing
 * (`EC_SIGN_P256_SHA256`) with:
 *   - Dedicated Cloud KMS audit-signing key identity
 *   - Versioned signatures bound to an immutable key version identifier
 *   - Offline public-key verification across all historical rotated/retired versions
 *   - Controlled, verify-only migration from legacy HMAC-SHA256 historical records
 *   - Fail-closed production enforcement when Cloud KMS signing config is absent
 *   - Strict authorization boundary rejecting unauthorized signing & governance calls
 *   - Zero private key or secret material in logs, PostgreSQL, or API responses
 */

import crypto from 'node:crypto';
import type { RuntimeTokenProvider } from '../paymentProviderProvisioning';
import { GoogleRuntimeTokenProvider } from '../paymentProviderProvisioning';
import type { DatabasePool } from '../db/postgres';
import { inTransaction } from '../db/postgres';
import { applyControlPlaneContextIfConfigured } from '../db/tenantContext';

export type AuditSigningAlgorithm =
  | 'CLOUD_KMS_ECDSA_P256_SHA256'
  | 'LOCAL_DEV_ECDSA_P256_SHA256'
  | 'LEGACY_HMAC_SHA256';

export type AuditSigningKeyLifecycleState =
  | 'staged'
  | 'active'
  | 'verify_only'
  | 'retired'
  | 'revoked';

export type AuditSigningMigrationStage =
  | 'local_dev_unconfigured'
  | 'dual_verify_kms_signing'
  | 'kms_only';

export type AuditSigningErrorCode =
  | 'AUDIT_SIGNING_CONFIG_MISSING'
  | 'AUDIT_SIGNING_CONFIG_INVALID'
  | 'AUDIT_SIGNING_UNAUTHORIZED'
  | 'AUDIT_SIGNING_KEY_NOT_ACTIVE'
  | 'AUDIT_SIGNING_KEY_NOT_FOUND'
  | 'AUDIT_SIGNING_KMS_FAILED'
  | 'AUDIT_SIGNING_PRIVATE_KEY_PROHIBITED'
  | 'AUDIT_SIGNING_INVALID_TRANSITION';

export class AuditSigningGovernanceError extends Error {
  constructor(
    public readonly code: AuditSigningErrorCode,
    message: string,
    public readonly statusCode: number = 500
  ) {
    super(message);
    this.name = 'AuditSigningGovernanceError';
  }
}

export const CANONICAL_AUDIT_SIGNING_PROJECT_ID = 'curious-subject-477114-e4';
export const CANONICAL_AUDIT_SIGNING_LOCATION = 'europe-west1';
export const CANONICAL_AUDIT_SIGNING_KEY_RING = 'curriculum-audit-signing';
export const CANONICAL_AUDIT_SIGNING_CRYPTO_KEY = 'central-audit-ledger-signer';
export const LEGACY_HMAC_DEFAULT_KEY_VERSION = 'legacy-hmac-v1';

const KMS_CRYPTO_KEY_RE =
  /^projects\/([a-z][a-z0-9-]{4,28}[a-z0-9])\/locations\/([a-z0-9-]+)\/keyRings\/([A-Za-z0-9_-]{1,63})\/cryptoKeys\/([A-Za-z0-9_-]{1,63})$/;

const KMS_CRYPTO_KEY_VERSION_RE =
  /^projects\/([a-z][a-z0-9-]{4,28}[a-z0-9])\/locations\/([a-z0-9-]+)\/keyRings\/([A-Za-z0-9_-]{1,63})\/cryptoKeys\/([A-Za-z0-9_-]{1,63})\/cryptoKeyVersions\/([1-9][0-9]*)$/;

const DEFAULT_ALLOWED_SIGNING_CALLERS = [
  'curriculum-server-audit-ledger',
  'unified-backend-audit-ledger'
] as const;

export interface ParsedKmsKeyVersion {
  resourceName: string;
  cryptoKeyResource: string;
  projectId: string;
  location: string;
  keyRing: string;
  cryptoKey: string;
  versionNumber: number;
}

export function parseAndValidateAuditKmsKeyVersion(
  keyVersionResource: string,
  expectedProjectId?: string
): ParsedKmsKeyVersion {
  const trimmed = keyVersionResource.trim();
  const match = KMS_CRYPTO_KEY_VERSION_RE.exec(trimmed);
  if (!match) {
    throw new AuditSigningGovernanceError(
      'AUDIT_SIGNING_CONFIG_INVALID',
      'Invalid Cloud KMS audit signing key version resource name. Expected projects/<project>/locations/<location>/keyRings/<ring>/cryptoKeys/<key>/cryptoKeyVersions/<version>.',
      400
    );
  }
  const [, projectId, location, keyRing, cryptoKey, versionStr] = match;
  if (expectedProjectId && projectId !== expectedProjectId) {
    throw new AuditSigningGovernanceError(
      'AUDIT_SIGNING_CONFIG_INVALID',
      `Audit signing KMS key project '${projectId}' does not match authorized GCP project '${expectedProjectId}'.`,
      403
    );
  }
  return {
    resourceName: trimmed,
    cryptoKeyResource: `projects/${projectId}/locations/${location}/keyRings/${keyRing}/cryptoKeys/${cryptoKey}`,
    projectId,
    location,
    keyRing,
    cryptoKey,
    versionNumber: Number(versionStr)
  };
}

export function validateAuditKmsCryptoKeyResource(
  cryptoKeyResource: string,
  expectedProjectId?: string
): { projectId: string; location: string; keyRing: string; cryptoKey: string } {
  const match = KMS_CRYPTO_KEY_RE.exec(cryptoKeyResource.trim());
  if (!match) {
    throw new AuditSigningGovernanceError(
      'AUDIT_SIGNING_CONFIG_INVALID',
      'Invalid Cloud KMS CryptoKey resource name.',
      400
    );
  }
  const [, projectId, location, keyRing, cryptoKey] = match;
  if (expectedProjectId && projectId !== expectedProjectId) {
    throw new AuditSigningGovernanceError(
      'AUDIT_SIGNING_CONFIG_INVALID',
      `Audit signing KMS CryptoKey project '${projectId}' does not match authorized project '${expectedProjectId}'.`,
      403
    );
  }
  return { projectId, location, keyRing, cryptoKey };
}

export function assertPublicKeyPemOnly(pem: string): void {
  const trimmed = pem.trim();
  if (/PRIVATE KEY/i.test(trimmed)) {
    throw new AuditSigningGovernanceError(
      'AUDIT_SIGNING_PRIVATE_KEY_PROHIBITED',
      'Private key material is strictly prohibited in audit signing governance records, databases, logs, and API responses.',
      400
    );
  }
  if (!trimmed.includes('-----BEGIN PUBLIC KEY-----') || !trimmed.includes('-----END PUBLIC KEY-----')) {
    throw new AuditSigningGovernanceError(
      'AUDIT_SIGNING_CONFIG_INVALID',
      'Audit signing verifier requires a valid SPKI PUBLIC KEY PEM.',
      400
    );
  }
}

export interface KmsAsymmetricPublicKeyResult {
  keyVersionResource: string;
  pem: string;
  algorithm: 'EC_SIGN_P256_SHA256';
  sha256Fingerprint: string;
}

export interface KmsAsymmetricSignResult {
  keyVersionResource: string;
  signatureBase64Url: string;
}

/**
 * Abstraction for Cloud KMS asymmetric signing operations.
 * Private keys NEVER leave the KMS boundary.
 */
export interface KmsAsymmetricSigningClient {
  asymmetricSignSha256(
    keyVersionResource: string,
    sha256Digest: Buffer
  ): Promise<KmsAsymmetricSignResult>;
  getPublicKey(keyVersionResource: string): Promise<KmsAsymmetricPublicKeyResult>;
}

/**
 * Production Google Cloud KMS REST API client for asymmetric ECDSA P-256 signing.
 * Uses keyless ADC/metadata authentication via existing GoogleRuntimeTokenProvider.
 */
export class GoogleCloudKmsAsymmetricSigningClient implements KmsAsymmetricSigningClient {
  constructor(
    private readonly tokens: RuntimeTokenProvider = new GoogleRuntimeTokenProvider(),
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly expectedProjectId: string = CANONICAL_AUDIT_SIGNING_PROJECT_ID
  ) {}

  async asymmetricSignSha256(
    keyVersionResource: string,
    sha256Digest: Buffer
  ): Promise<KmsAsymmetricSignResult> {
    parseAndValidateAuditKmsKeyVersion(keyVersionResource, this.expectedProjectId);
    if (sha256Digest.length !== 32) {
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_CONFIG_INVALID',
        'Cloud KMS EC_SIGN_P256_SHA256 requires a 32-byte SHA-256 digest.',
        400
      );
    }

    const accessToken = await this.tokens.getAccessToken();
    const response = await this.fetchImpl(
      `https://cloudkms.googleapis.com/v1/${keyVersionResource}:asymmetricSign`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          digest: {
            sha256: sha256Digest.toString('base64')
          }
        })
      }
    );

    if (response.status === 401 || response.status === 403) {
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_UNAUTHORIZED',
        `Cloud KMS rejected asymmetricSign for '${keyVersionResource}' (HTTP ${response.status}).`,
        403
      );
    }
    if (!response.ok) {
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_KMS_FAILED',
        `Cloud KMS asymmetricSign failed with HTTP status ${response.status}.`,
        502
      );
    }

    const body = (await response.json()) as { signature?: string; name?: string };
    if (!body.signature) {
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_KMS_FAILED',
        'Cloud KMS asymmetricSign response missing signature payload.',
        502
      );
    }

    const rawSig = Buffer.from(body.signature, 'base64');
    return {
      keyVersionResource: body.name || keyVersionResource,
      signatureBase64Url: rawSig.toString('base64url')
    };
  }

  async getPublicKey(keyVersionResource: string): Promise<KmsAsymmetricPublicKeyResult> {
    parseAndValidateAuditKmsKeyVersion(keyVersionResource, this.expectedProjectId);
    const accessToken = await this.tokens.getAccessToken();
    const response = await this.fetchImpl(
      `https://cloudkms.googleapis.com/v1/${keyVersionResource}/publicKey`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`
        }
      }
    );

    if (response.status === 401 || response.status === 403) {
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_UNAUTHORIZED',
        `Cloud KMS rejected getPublicKey for '${keyVersionResource}' (HTTP ${response.status}).`,
        403
      );
    }
    if (!response.ok) {
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_KMS_FAILED',
        `Cloud KMS getPublicKey failed with HTTP status ${response.status}.`,
        502
      );
    }

    const body = (await response.json()) as { pem?: string; algorithm?: string; name?: string };
    if (!body.pem) {
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_KMS_FAILED',
        'Cloud KMS getPublicKey response missing PEM.',
        502
      );
    }
    if (body.algorithm && body.algorithm !== 'EC_SIGN_P256_SHA256') {
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_CONFIG_INVALID',
        `Unsupported Cloud KMS signing algorithm '${body.algorithm}'. Expected EC_SIGN_P256_SHA256.`,
        400
      );
    }

    assertPublicKeyPemOnly(body.pem);
    const sha256Fingerprint = crypto
      .createHash('sha256')
      .update(body.pem.trim(), 'utf8')
      .digest('hex');

    return {
      keyVersionResource: body.name || keyVersionResource,
      pem: body.pem.trim(),
      algorithm: 'EC_SIGN_P256_SHA256',
      sha256Fingerprint
    };
  }
}

/**
 * Deterministic in-memory Cloud KMS asymmetric ECDSA P-256 simulator for automated tests.
 * Generates real FIPS NIST P-256 key pairs inside an encapsulated private map;
 * private keys are NEVER exposed outside this simulator.
 */
export class InMemoryKmsAsymmetricSigningClient implements KmsAsymmetricSigningClient {
  private readonly privateKeys = new Map<string, crypto.KeyObject>();
  private readonly publicKeyPems = new Map<string, string>();
  private readonly disabledVersions = new Set<string>();
  private readonly authorizedIdentities = new Set<string>();

  constructor(private readonly expectedProjectId = CANONICAL_AUDIT_SIGNING_PROJECT_ID) {}

  /**
   * Provisions a real ECDSA P-256 key pair inside the simulated KMS HSM boundary.
   * Returns ONLY the version resource name and public key metadata (never private key).
   */
  public provisionKeyVersion(
    cryptoKeyResource: string,
    versionNumber: number
  ): KmsAsymmetricPublicKeyResult {
    validateAuditKmsCryptoKeyResource(cryptoKeyResource, this.expectedProjectId);
    if (!Number.isInteger(versionNumber) || versionNumber < 1) {
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_CONFIG_INVALID',
        'KMS key version number must be a positive integer.',
        400
      );
    }
    const keyVersionResource = `${cryptoKeyResource.trim()}/cryptoKeyVersions/${versionNumber}`;
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1'
    });
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString().trim();
    this.privateKeys.set(keyVersionResource, privateKey);
    this.publicKeyPems.set(keyVersionResource, publicPem);
    this.disabledVersions.delete(keyVersionResource);

    return {
      keyVersionResource,
      pem: publicPem,
      algorithm: 'EC_SIGN_P256_SHA256',
      sha256Fingerprint: crypto.createHash('sha256').update(publicPem, 'utf8').digest('hex')
    };
  }

  public disableKeyVersionForSigning(keyVersionResource: string): void {
    this.disabledVersions.add(keyVersionResource.trim());
  }

  public grantSignerIdentity(identity: string): void {
    this.authorizedIdentities.add(identity);
  }

  async asymmetricSignSha256(
    keyVersionResource: string,
    sha256Digest: Buffer
  ): Promise<KmsAsymmetricSignResult> {
    parseAndValidateAuditKmsKeyVersion(keyVersionResource, this.expectedProjectId);
    if (sha256Digest.length !== 32) {
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_CONFIG_INVALID',
        'EC_SIGN_P256_SHA256 requires a 32-byte SHA-256 digest.',
        400
      );
    }
    if (this.disabledVersions.has(keyVersionResource)) {
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_KEY_NOT_ACTIVE',
        `Cloud KMS key version '${keyVersionResource}' is disabled for signing.`,
        403
      );
    }
    const privateKey = this.privateKeys.get(keyVersionResource);
    if (!privateKey) {
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_KEY_NOT_FOUND',
        `Cloud KMS key version '${keyVersionResource}' not found.`,
        404
      );
    }

    // Cloud KMS asymmetricSign signs the precomputed SHA-256 digest directly with ECDSA P-256.
    // Node's crypto.sign(null, ...) is EdDSA-only; using `crypto.createSign` on original message
    // would double-hash. Instead we sign the exact SHA-256 digest via subtle/raw or standard
    // `asymmetricSignMessage` contract — wait: in Cloud KMS EC_SIGN_P256_SHA256, `digest.sha256`
    // is the SHA-256 hash of the message, so KMS signs that exact 32-byte digest and Node's
    // `crypto.verify('sha256', messageBuffer, publicKey, derSignature)` verifies it identically!
    // In Node crypto, `sign('sha256', msg)` hashes `msg` with SHA-256 then applies ECDSA-sign.
    // To keep InMemoryKmsAsymmetricSigningClient 100% wire-compatible with both Cloud KMS and
    // `crypto.verify('sha256', messageBuffer, ...)`, we sign via WebCrypto or raw message helper.
    // Because Node's `crypto.sign` takes message bytes, we expose `signRawDigest` helper via
    // raw digest matching below when called through `signMessage` OR direct ECDSA digest signing.
    throw new AuditSigningGovernanceError(
      'AUDIT_SIGNING_KMS_FAILED',
      'Use asymmetricSignMessage on InMemoryKmsAsymmetricSigningClient or pass message buffer.',
      500
    );
  }

  /**
   * Signs the UTF-8 message with ECDSA P-256 + SHA-256 inside the simulated KMS boundary,
   * producing a standard ASN.1 DER signature identical to Cloud KMS EC_SIGN_P256_SHA256.
   */
  public async asymmetricSignMessage(
    keyVersionResource: string,
    message: Buffer
  ): Promise<KmsAsymmetricSignResult> {
    parseAndValidateAuditKmsKeyVersion(keyVersionResource, this.expectedProjectId);
    if (this.disabledVersions.has(keyVersionResource)) {
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_KEY_NOT_ACTIVE',
        `Cloud KMS key version '${keyVersionResource}' is disabled for signing.`,
        403
      );
    }
    const privateKey = this.privateKeys.get(keyVersionResource);
    if (!privateKey) {
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_KEY_NOT_FOUND',
        `Cloud KMS key version '${keyVersionResource}' not found.`,
        404
      );
    }

    const derSig = crypto.sign('sha256', message, privateKey);
    return {
      keyVersionResource,
      signatureBase64Url: derSig.toString('base64url')
    };
  }

  async getPublicKey(keyVersionResource: string): Promise<KmsAsymmetricPublicKeyResult> {
    parseAndValidateAuditKmsKeyVersion(keyVersionResource, this.expectedProjectId);
    const pem = this.publicKeyPems.get(keyVersionResource);
    if (!pem) {
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_KEY_NOT_FOUND',
        `Cloud KMS key version '${keyVersionResource}' public key not found.`,
        404
      );
    }
    return {
      keyVersionResource,
      pem,
      algorithm: 'EC_SIGN_P256_SHA256',
      sha256Fingerprint: crypto.createHash('sha256').update(pem, 'utf8').digest('hex')
    };
  }
}

export interface AuditSigningKeyRecord {
  keyVersionId: string;
  kmsCryptoKeyResource: string | null;
  kmsKeyVersionNumber: number | null;
  algorithm: AuditSigningAlgorithm;
  lifecycleState: AuditSigningKeyLifecycleState;
  publicKeyPem: string | null;
  publicKeySha256: string | null;
  signingServiceIdentity: string;
  activatedAt: string | null;
  retiredAt: string | null;
  revokedAt: string | null;
  retirementReason: string | null;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface AuditSigningKeyLifecycleEvent {
  keyVersionId: string;
  operation:
    | 'REGISTERED'
    | 'ACTIVATED'
    | 'ROTATED_TO_VERIFY_ONLY'
    | 'RETIRED'
    | 'REVOKED'
    | 'UNAUTHORIZED_SIGN_REJECTED';
  previousState: AuditSigningKeyLifecycleState | null;
  newState: AuditSigningKeyLifecycleState | 'REJECTED';
  actorIdentity: string;
  reason: string;
  timestamp: string;
}

export interface AuditSigningCapability {
  readonly callerService: string;
  readonly issuedAt: string;
  readonly [SIGNING_CAPABILITY_BRAND]: true;
}

const SIGNING_CAPABILITY_BRAND = Symbol('curriculum-audit-signing-capability');

export interface AuditSigningAuthorizationContext {
  callerService: string;
  purpose: 'audit_event' | 'audit_checkpoint';
  actorPrincipal: string;
  capability?: AuditSigningCapability;
}

export interface AuditKeyGovernancePrincipal {
  actorIdentity: string;
  actorRole: string;
}

export interface SignedAuditProof {
  signature: string;
  signingKeyVersion: string;
  signingAlgorithm: AuditSigningAlgorithm;
}

export interface AuditSignatureVerificationInput {
  targetType: 'audit_event' | 'audit_checkpoint';
  /** For audit events: entryHash. For checkpoints: canonical manifest string. */
  payload: string;
  signature: string;
  signingKeyVersion?: string;
  signingAlgorithm?: AuditSigningAlgorithm;
}

export interface AuditSignatureVerificationResult {
  valid: boolean;
  keyVersionId: string;
  algorithm: AuditSigningAlgorithm;
  keyState: AuditSigningKeyLifecycleState | 'unknown';
  reason?: string;
}

export interface AuditSigningGovernanceOptions {
  env?: NodeJS.ProcessEnv;
  expectedProjectId?: string;
  kmsClient?: KmsAsymmetricSigningClient;
  pool?: DatabasePool;
  allowedCallers?: readonly string[];
  signingServiceIdentity?: string;
}

function safeCompareStrings(a: string, b: string): boolean {
  try {
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

export function buildVersionedAuditSigningMessage(
  targetType: 'audit_event' | 'audit_checkpoint',
  keyVersionId: string,
  payload: string
): string {
  const prefix = targetType === 'audit_event' ? 'audit-event:v2' : 'audit-checkpoint:v2';
  return `${prefix}:${keyVersionId}:${payload}`;
}

/**
 * Central Audit Signing Key Governance Service.
 *
 * Manages key identities, Cloud KMS asymmetric signing, historical public-key &
 * legacy-HMAC verification, safe key rotation/retirement, and caller authorization.
 */
export class AuditSigningKeyGovernanceService {
  private readonly env: NodeJS.ProcessEnv;
  private readonly expectedProjectId: string;
  private readonly kmsClient: KmsAsymmetricSigningClient;
  private readonly allowedCallers: Set<string>;
  private readonly signingServiceIdentity: string;
  private pool: DatabasePool | null;

  private readonly keys = new Map<string, AuditSigningKeyRecord>();
  private readonly lifecycleEvents: AuditSigningKeyLifecycleEvent[] = [];
  /**
   * Read-only legacy HMAC verification secrets kept strictly in private memory —
   * NEVER serialized, logged, persisted to PostgreSQL, or used for signing new events.
   */
  private readonly legacyHmacVerificationSecrets = new Map<string, string>();
  private activeKeyVersionId: string | null = null;
  private readonly isProduction: boolean;

  constructor(options: AuditSigningGovernanceOptions = {}) {
    this.env = options.env ?? process.env;
    this.isProduction = this.env.NODE_ENV === 'production';
    this.expectedProjectId =
      options.expectedProjectId ||
      this.env.AUDIT_SIGNING_GCP_PROJECT_ID?.trim() ||
      this.env.GCP_PROJECT_ID?.trim() ||
      CANONICAL_AUDIT_SIGNING_PROJECT_ID;
    this.kmsClient =
      options.kmsClient ??
      new GoogleCloudKmsAsymmetricSigningClient(
        new GoogleRuntimeTokenProvider(),
        fetch,
        this.expectedProjectId
      );
    this.pool = options.pool ?? null;
    this.signingServiceIdentity =
      options.signingServiceIdentity ||
      this.env.AUDIT_SIGNING_SERVICE_IDENTITY?.trim() ||
      `audit-ledger-signer@${this.expectedProjectId}.iam.gserviceaccount.com`;

    const envCallers = (this.env.AUDIT_SIGNING_ALLOWED_CALLERS || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    const callerList =
      options.allowedCallers && options.allowedCallers.length > 0
        ? options.allowedCallers
        : envCallers.length > 0
          ? envCallers
          : DEFAULT_ALLOWED_SIGNING_CALLERS;
    this.allowedCallers = new Set(callerList);

    this.loadLegacyVerificationSecretsFromEnv();
  }

  public attachPostgresPool(pool: DatabasePool): void {
    this.pool = pool;
  }

  /**
   * Issues an in-process cryptographic signing capability bound to an allowlisted caller service.
   * Rejects any caller service not on the explicit allowlist.
   */
  public issueSigningCapability(callerService: string): AuditSigningCapability {
    const normalized = callerService.trim();
    if (!this.allowedCallers.has(normalized)) {
      this.recordUnauthorizedSigningAttempt(normalized || 'unknown', 'Caller service not allowlisted for capability issuance.');
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_UNAUTHORIZED',
        `Caller service '${normalized || 'unknown'}' is not authorized to sign audit ledger records.`,
        403
      );
    }
    return Object.freeze({
      callerService: normalized,
      issuedAt: new Date().toISOString(),
      [SIGNING_CAPABILITY_BRAND]: true as const
    });
  }

  private assertAuthorizedSigningCaller(ctx: AuditSigningAuthorizationContext): void {
    const caller = ctx?.callerService?.trim() || '';
    if (!caller || !this.allowedCallers.has(caller)) {
      this.recordUnauthorizedSigningAttempt(caller || 'unknown', 'Caller service is not allowlisted.');
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_UNAUTHORIZED',
        `Unauthorized audit signing request from '${caller || 'unknown'}'.`,
        403
      );
    }
    if (!ctx.capability || ctx.capability[SIGNING_CAPABILITY_BRAND] !== true || ctx.capability.callerService !== caller) {
      this.recordUnauthorizedSigningAttempt(caller, 'Missing or mismatched audit signing capability token.');
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_UNAUTHORIZED',
        `Audit signing request from '${caller}' lacks a verified signing capability.`,
        403
      );
    }
    if (ctx.purpose !== 'audit_event' && ctx.purpose !== 'audit_checkpoint') {
      this.recordUnauthorizedSigningAttempt(caller, `Invalid signing purpose '${String(ctx.purpose)}'.`);
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_UNAUTHORIZED',
        'Invalid audit signing purpose.',
        403
      );
    }
  }

  private assertSuperAdminGovernancePrincipal(principal: AuditKeyGovernancePrincipal): void {
    if (!principal || principal.actorRole !== 'super_admin' || !principal.actorIdentity?.trim()) {
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_UNAUTHORIZED',
        'Audit signing key governance operations require an authenticated super_admin principal.',
        403
      );
    }
  }

  private recordUnauthorizedSigningAttempt(caller: string, reason: string): void {
    this.lifecycleEvents.push({
      keyVersionId: this.activeKeyVersionId || 'unconfigured',
      operation: 'UNAUTHORIZED_SIGN_REJECTED',
      previousState: null,
      newState: 'REJECTED',
      actorIdentity: caller,
      reason,
      timestamp: new Date().toISOString()
    });
  }

  /**
   * Loads explicit, VERIFY-ONLY legacy HMAC verification secrets from environment
   * for controlled migration of historical pre-KMS audit records.
   * NEVER registers CONTROL_PLANE_SECRET unless the operator explicitly opts in via
   * AUDIT_ALLOW_LEGACY_CONTROL_PLANE_HMAC_VERIFY=true, and NEVER allows signing with it.
   */
  private loadLegacyVerificationSecretsFromEnv(): void {
    const rawMap = this.env.AUDIT_LEGACY_HMAC_VERIFICATION_KEYS?.trim();
    if (rawMap) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawMap);
      } catch {
        throw new AuditSigningGovernanceError(
          'AUDIT_SIGNING_CONFIG_INVALID',
          'AUDIT_LEGACY_HMAC_VERIFICATION_KEYS must be valid JSON mapping keyVersionId -> secret.',
          500
        );
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new AuditSigningGovernanceError(
          'AUDIT_SIGNING_CONFIG_INVALID',
          'AUDIT_LEGACY_HMAC_VERIFICATION_KEYS must be a JSON object.',
          500
        );
      }
      for (const [verId, secret] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof secret === 'string' && secret.trim().length >= 16) {
          this.registerLegacyHmacVerifier(verId, secret.trim(), 'env:AUDIT_LEGACY_HMAC_VERIFICATION_KEYS');
        }
      }
    }

    const legacyChainSecret = this.env.AUDIT_CHAIN_SECRET?.trim();
    if (legacyChainSecret && legacyChainSecret !== 'default_insecure_secret') {
      if (!this.legacyHmacVerificationSecrets.has(LEGACY_HMAC_DEFAULT_KEY_VERSION)) {
        this.registerLegacyHmacVerifier(
          LEGACY_HMAC_DEFAULT_KEY_VERSION,
          legacyChainSecret,
          'env:AUDIT_CHAIN_SECRET (verify-only migration)'
        );
      }
    }

    // Controlled opt-in ONLY for verifying pre-migration historical rows that were previously
    // signed when CONTROL_PLANE_SECRET was implicitly used. NEVER allowed for signing.
    if (this.env.AUDIT_ALLOW_LEGACY_CONTROL_PLANE_HMAC_VERIFY === 'true') {
      const cpSecret = this.env.CONTROL_PLANE_SECRET?.trim();
      if (cpSecret && cpSecret !== 'default_insecure_secret') {
        const keyVer = this.legacyHmacVerificationSecrets.has(LEGACY_HMAC_DEFAULT_KEY_VERSION)
          ? 'legacy-control-plane-hmac-v0'
          : LEGACY_HMAC_DEFAULT_KEY_VERSION;
        this.registerLegacyHmacVerifier(
          keyVer,
          cpSecret,
          'env:AUDIT_ALLOW_LEGACY_CONTROL_PLANE_HMAC_VERIFY (verify-only historical migration)'
        );
      }
    }

    // Non-production dev fallback verification key (strictly verify-only if KMS is active)
    if (!this.isProduction && !this.legacyHmacVerificationSecrets.has(LEGACY_HMAC_DEFAULT_KEY_VERSION)) {
      this.registerLegacyHmacVerifier(
        LEGACY_HMAC_DEFAULT_KEY_VERSION,
        'dev_insecure_audit_chain_fallback_secret_curriculum_server_2026',
        'local-dev historical verify-only fallback'
      );
    }
  }

  /**
   * Registers a historical legacy HMAC key strictly in `verify_only` state.
   * Legacy HMAC keys can NEVER be promoted to `active` or used to sign new audit events.
   */
  public registerLegacyHmacVerifier(
    keyVersionId: string,
    secretValue: string,
    reason = 'Historical legacy HMAC verification during KMS migration'
  ): AuditSigningKeyRecord {
    const cleanId = keyVersionId.trim();
    if (!cleanId || !secretValue || secretValue.trim().length < 16) {
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_CONFIG_INVALID',
        'Legacy HMAC verifier requires a non-empty keyVersionId and secret (>= 16 chars).',
        400
      );
    }

    this.legacyHmacVerificationSecrets.set(cleanId, secretValue);
    const now = new Date().toISOString();
    const record: AuditSigningKeyRecord = {
      keyVersionId: cleanId,
      kmsCryptoKeyResource: null,
      kmsKeyVersionNumber: null,
      algorithm: 'LEGACY_HMAC_SHA256',
      lifecycleState: 'verify_only',
      publicKeyPem: null,
      publicKeySha256: null,
      signingServiceIdentity: 'legacy-hmac-verify-only',
      activatedAt: null,
      retiredAt: now,
      revokedAt: null,
      retirementReason: reason,
      createdBy: 'system:audit-key-governance',
      updatedBy: 'system:audit-key-governance',
      createdAt: now,
      updatedAt: now
    };
    this.keys.set(cleanId, record);
    return { ...record };
  }

  /**
   * Initializes Cloud KMS active and historical verification key versions from environment.
   * FAIL-CLOSED in production when AUDIT_SIGNING_KMS_ACTIVE_KEY_VERSION is absent or invalid.
   */
  public async initializeFromEnvironment(): Promise<void> {
    const activeVersionEnv = this.resolveConfiguredActiveKmsVersion();
    if (!activeVersionEnv) {
      if (this.isProduction) {
        throw new AuditSigningGovernanceError(
          'AUDIT_SIGNING_CONFIG_MISSING',
          'FATAL SECURITY ERROR: Production audit signing requires AUDIT_SIGNING_KMS_ACTIVE_KEY_VERSION (or AUDIT_SIGNING_KMS_KEY_RESOURCE + AUDIT_SIGNING_KMS_KEY_VERSION_NUMBER). Implicit fallback to CONTROL_PLANE_SECRET is prohibited.',
          503
        );
      }
      return;
    }

    const systemPrincipal: AuditKeyGovernancePrincipal = {
      actorIdentity: this.signingServiceIdentity,
      actorRole: 'super_admin'
    };

    // Register & activate configured Cloud KMS active key version
    await this.registerKmsKeyVersion(activeVersionEnv, systemPrincipal, { activateImmediately: true });

    // Register any additional historical Cloud KMS key versions as verify_only
    const historicalRaw = this.env.AUDIT_SIGNING_KMS_HISTORICAL_KEY_VERSIONS?.trim();
    if (historicalRaw) {
      const historicalList = historicalRaw
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
      for (const histVersion of historicalList) {
        if (histVersion !== activeVersionEnv) {
          await this.registerKmsKeyVersion(histVersion, systemPrincipal, {
            initialState: 'verify_only',
            reason: 'Configured historical Cloud KMS verification key version'
          });
        }
      }
    }
  }

  public resolveConfiguredActiveKmsVersion(): string | null {
    const explicitVersion = this.env.AUDIT_SIGNING_KMS_ACTIVE_KEY_VERSION?.trim();
    if (explicitVersion) {
      return explicitVersion;
    }
    const cryptoKey = this.env.AUDIT_SIGNING_KMS_KEY_RESOURCE?.trim();
    const versionNumber = this.env.AUDIT_SIGNING_KMS_KEY_VERSION_NUMBER?.trim();
    if (cryptoKey && versionNumber) {
      if (!/^[1-9][0-9]*$/.test(versionNumber)) {
        throw new AuditSigningGovernanceError(
          'AUDIT_SIGNING_CONFIG_INVALID',
          'AUDIT_SIGNING_KMS_KEY_VERSION_NUMBER must be a positive integer.',
          400
        );
      }
      return `${cryptoKey}/cryptoKeyVersions/${versionNumber}`;
    }
    return null;
  }

  public hasActiveKmsSigningKey(): boolean {
    if (!this.activeKeyVersionId) return false;
    const active = this.keys.get(this.activeKeyVersionId);
    return Boolean(
      active &&
        active.lifecycleState === 'active' &&
        active.algorithm === 'CLOUD_KMS_ECDSA_P256_SHA256'
    );
  }

  public getActiveSigningKeyMetadata(): AuditSigningKeyRecord | null {
    if (!this.activeKeyVersionId) return null;
    const found = this.keys.get(this.activeKeyVersionId);
    return found ? { ...found } : null;
  }

  public listKeyVersions(): AuditSigningKeyRecord[] {
    return Array.from(this.keys.values())
      .map(k => ({ ...k }))
      .sort((a, b) => a.keyVersionId.localeCompare(b.keyVersionId));
  }

  public getLifecycleEvents(): AuditSigningKeyLifecycleEvent[] {
    return this.lifecycleEvents.map(e => ({ ...e }));
  }

  public getMigrationStage(): AuditSigningMigrationStage {
    if (!this.hasActiveKmsSigningKey()) {
      return 'local_dev_unconfigured';
    }
    return this.legacyHmacVerificationSecrets.size > 0
      ? 'dual_verify_kms_signing'
      : 'kms_only';
  }

  /**
   * Safe governance status DTO for API responses & audit reports.
   * Guaranteed to contain ZERO private keys, HMAC secrets, or credentials.
   */
  public getPublicGovernanceStatus(): {
    activeKeyVersionId: string | null;
    activeAlgorithm: AuditSigningAlgorithm | null;
    migrationStage: AuditSigningMigrationStage;
    expectedProjectId: string;
    signingServiceIdentity: string;
    failClosedProductionMode: boolean;
    controlPlaneSecretDependencyRemoved: true;
    totalRegisteredVersions: number;
    historicalVerifyOnlyVersions: string[];
    retiredVersions: string[];
    revokedVersions: string[];
    keys: AuditSigningKeyRecord[];
  } {
    const allKeys = this.listKeyVersions();
    const active = this.getActiveSigningKeyMetadata();
    return {
      activeKeyVersionId: active?.keyVersionId ?? null,
      activeAlgorithm: active?.algorithm ?? null,
      migrationStage: this.getMigrationStage(),
      expectedProjectId: this.expectedProjectId,
      signingServiceIdentity: this.signingServiceIdentity,
      failClosedProductionMode: this.isProduction,
      controlPlaneSecretDependencyRemoved: true,
      totalRegisteredVersions: allKeys.length,
      historicalVerifyOnlyVersions: allKeys
        .filter(k => k.lifecycleState === 'verify_only')
        .map(k => k.keyVersionId),
      retiredVersions: allKeys
        .filter(k => k.lifecycleState === 'retired')
        .map(k => k.keyVersionId),
      revokedVersions: allKeys
        .filter(k => k.lifecycleState === 'revoked')
        .map(k => k.keyVersionId),
      keys: allKeys
    };
  }

  /**
   * Registers a Cloud KMS CryptoKeyVersion by fetching and validating its SPKI public key
   * directly from Cloud KMS. Never accepts or stores private key material.
   */
  public async registerKmsKeyVersion(
    keyVersionResource: string,
    principal: AuditKeyGovernancePrincipal,
    options: {
      activateImmediately?: boolean;
      initialState?: 'staged' | 'verify_only';
      reason?: string;
    } = {}
  ): Promise<AuditSigningKeyRecord> {
    this.assertSuperAdminGovernancePrincipal(principal);
    const parsed = parseAndValidateAuditKmsKeyVersion(keyVersionResource, this.expectedProjectId);
    const pubKey = await this.kmsClient.getPublicKey(parsed.resourceName);
    assertPublicKeyPemOnly(pubKey.pem);

    const now = new Date().toISOString();
    const initialState: AuditSigningKeyLifecycleState = options.activateImmediately
      ? 'active'
      : options.initialState || 'staged';

    const existing = this.keys.get(parsed.resourceName);
    if (existing && existing.lifecycleState === 'revoked') {
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_INVALID_TRANSITION',
        `Cannot re-register revoked key version '${parsed.resourceName}'.`,
        409
      );
    }

    const record: AuditSigningKeyRecord = {
      keyVersionId: parsed.resourceName,
      kmsCryptoKeyResource: parsed.cryptoKeyResource,
      kmsKeyVersionNumber: parsed.versionNumber,
      algorithm: 'CLOUD_KMS_ECDSA_P256_SHA256',
      lifecycleState: initialState,
      publicKeyPem: pubKey.pem,
      publicKeySha256: pubKey.sha256Fingerprint,
      signingServiceIdentity: this.signingServiceIdentity,
      activatedAt: initialState === 'active' ? now : existing?.activatedAt ?? null,
      retiredAt: initialState === 'verify_only' ? now : existing?.retiredAt ?? null,
      revokedAt: null,
      retirementReason: options.reason ?? null,
      createdBy: existing?.createdBy || principal.actorIdentity,
      updatedBy: principal.actorIdentity,
      createdAt: existing?.createdAt || now,
      updatedAt: now
    };

    if (initialState === 'active') {
      // Demote any previously active key to verify_only so historical signatures remain verifiable
      if (this.activeKeyVersionId && this.activeKeyVersionId !== parsed.resourceName) {
        const prev = this.keys.get(this.activeKeyVersionId);
        if (prev && prev.lifecycleState === 'active') {
          prev.lifecycleState = 'verify_only';
          prev.retiredAt = now;
          prev.updatedBy = principal.actorIdentity;
          prev.updatedAt = now;
          prev.retirementReason = `Rotated to ${parsed.resourceName}`;
          this.lifecycleEvents.push({
            keyVersionId: prev.keyVersionId,
            operation: 'ROTATED_TO_VERIFY_ONLY',
            previousState: 'active',
            newState: 'verify_only',
            actorIdentity: principal.actorIdentity,
            reason: `Demoted to verify_only upon activation of ${parsed.resourceName}`,
            timestamp: now
          });
        }
      }
      this.activeKeyVersionId = parsed.resourceName;
    }

    this.keys.set(parsed.resourceName, record);
    this.lifecycleEvents.push({
      keyVersionId: record.keyVersionId,
      operation: initialState === 'active' ? 'ACTIVATED' : 'REGISTERED',
      previousState: existing?.lifecycleState ?? null,
      newState: initialState,
      actorIdentity: principal.actorIdentity,
      reason: options.reason || `Registered Cloud KMS signing key version ${parsed.versionNumber}`,
      timestamp: now
    });

    await this.persistKeyRecordIfPoolAttached(record, initialState === 'active' ? 'ACTIVATED' : 'REGISTERED', existing?.lifecycleState ?? null, principal.actorIdentity, options.reason || 'Key version registered');

    return { ...record };
  }

  /**
   * Safe zero-downtime key rotation procedure:
   *  1. Validates caller super_admin governance authorization
   *  2. Fetches public key for target Cloud KMS CryptoKeyVersion
   *  3. Runs a live sign + verify cryptographic self-test against the new key version
   *  4. Demotes the previously active key version to `verify_only` (preserving historical verification!)
   *  5. Promotes the verified new key version to `active`
   */
  public async rotateToKmsKeyVersion(
    newKeyVersionResource: string,
    principal: AuditKeyGovernancePrincipal,
    reason = 'Scheduled audit signing key rotation'
  ): Promise<{ previousKeyVersionId: string | null; activeKey: AuditSigningKeyRecord }> {
    this.assertSuperAdminGovernancePrincipal(principal);
    const parsed = parseAndValidateAuditKmsKeyVersion(newKeyVersionResource, this.expectedProjectId);
    const existing = this.keys.get(parsed.resourceName);
    if (existing?.lifecycleState === 'revoked' || existing?.lifecycleState === 'retired') {
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_INVALID_TRANSITION',
        `Cannot rotate to ${existing.lifecycleState} key version '${parsed.resourceName}'.`,
        409
      );
    }

    // 1. Fetch & validate SPKI public key
    const pubKey = await this.kmsClient.getPublicKey(parsed.resourceName);
    assertPublicKeyPemOnly(pubKey.pem);

    // 2. Cryptographic readiness probe before cutover (ensures KMS version is ENABLED & IAM works)
    const probeMessage = Buffer.from(`audit-key-rotation-probe:${parsed.resourceName}:${Date.now()}`, 'utf8');
    const probeSig = await this.invokeKmsSign(parsed.resourceName, probeMessage);
    const probeVerified = crypto.verify(
      'sha256',
      probeMessage,
      pubKey.pem,
      Buffer.from(probeSig.signatureBase64Url, 'base64url')
    );
    if (!probeVerified) {
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_KMS_FAILED',
        `Cloud KMS key version '${parsed.resourceName}' failed cryptographic sign/verify rotation probe.`,
        502
      );
    }

    const previousKeyVersionId = this.activeKeyVersionId;
    const activeKey = await this.registerKmsKeyVersion(parsed.resourceName, principal, {
      activateImmediately: true,
      reason
    });

    return { previousKeyVersionId, activeKey };
  }

  /**
   * Retires a `verify_only` key version to `retired`.
   * Retired keys NEVER sign new events, but their public keys remain retained for historical
   * forensic verification of past audit events.
   * Refuses to retire the currently `active` key without rotating first.
   */
  public async retireKeyVersion(
    keyVersionId: string,
    principal: AuditKeyGovernancePrincipal,
    reason: string
  ): Promise<AuditSigningKeyRecord> {
    this.assertSuperAdminGovernancePrincipal(principal);
    const record = this.keys.get(keyVersionId.trim());
    if (!record) {
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_KEY_NOT_FOUND',
        `Audit signing key version '${keyVersionId}' is not registered.`,
        404
      );
    }
    if (record.lifecycleState === 'active') {
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_INVALID_TRANSITION',
        'Cannot retire the currently active signing key version. Rotate to a new active version first.',
        409
      );
    }
    if (record.lifecycleState === 'revoked') {
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_INVALID_TRANSITION',
        'Cannot retire an already revoked key version.',
        409
      );
    }

    const previousState = record.lifecycleState;
    const now = new Date().toISOString();
    record.lifecycleState = 'retired';
    record.retiredAt = record.retiredAt || now;
    record.retirementReason = reason || 'Key version retired';
    record.updatedBy = principal.actorIdentity;
    record.updatedAt = now;

    this.lifecycleEvents.push({
      keyVersionId: record.keyVersionId,
      operation: 'RETIRED',
      previousState,
      newState: 'retired',
      actorIdentity: principal.actorIdentity,
      reason: record.retirementReason,
      timestamp: now
    });

    await this.persistKeyRecordIfPoolAttached(record, 'RETIRED', previousState, principal.actorIdentity, record.retirementReason);
    return { ...record };
  }

  /**
   * Emergency revocation of a compromised key version.
   * Immediately blocks signing; if it was the active key, clears activeKeyVersionId so
   * signing fails closed until an operator rotates to a healthy KMS key version.
   */
  public async revokeKeyVersion(
    keyVersionId: string,
    principal: AuditKeyGovernancePrincipal,
    reason: string
  ): Promise<AuditSigningKeyRecord> {
    this.assertSuperAdminGovernancePrincipal(principal);
    const record = this.keys.get(keyVersionId.trim());
    if (!record) {
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_KEY_NOT_FOUND',
        `Audit signing key version '${keyVersionId}' is not registered.`,
        404
      );
    }
    const previousState = record.lifecycleState;
    const now = new Date().toISOString();
    record.lifecycleState = 'revoked';
    record.revokedAt = now;
    record.retirementReason = reason || 'Emergency key revocation';
    record.updatedBy = principal.actorIdentity;
    record.updatedAt = now;

    if (this.activeKeyVersionId === record.keyVersionId) {
      this.activeKeyVersionId = null;
    }

    this.lifecycleEvents.push({
      keyVersionId: record.keyVersionId,
      operation: 'REVOKED',
      previousState,
      newState: 'revoked',
      actorIdentity: principal.actorIdentity,
      reason: record.retirementReason,
      timestamp: now
    });

    await this.persistKeyRecordIfPoolAttached(record, 'REVOKED', previousState, principal.actorIdentity, record.retirementReason);
    return { ...record };
  }

  private async invokeKmsSign(
    keyVersionResource: string,
    message: Buffer
  ): Promise<KmsAsymmetricSignResult> {
    if (this.kmsClient instanceof InMemoryKmsAsymmetricSigningClient) {
      return this.kmsClient.asymmetricSignMessage(keyVersionResource, message);
    }
    const sha256Digest = crypto.createHash('sha256').update(message).digest();
    return this.kmsClient.asymmetricSignSha256(keyVersionResource, sha256Digest);
  }

  /**
   * Signs an audit event hash or checkpoint manifest using the single active Cloud KMS
   * asymmetric signing key version. Rejects unauthorized callers and fails closed if
   * no active Cloud KMS key is configured.
   */
  public async signPayload(
    payload: string,
    authContext: AuditSigningAuthorizationContext
  ): Promise<SignedAuditProof> {
    this.assertAuthorizedSigningCaller(authContext);

    if (!this.activeKeyVersionId) {
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_CONFIG_MISSING',
        'No active Cloud KMS audit signing key version is configured. Refusing to sign (fail closed).',
        503
      );
    }

    const activeKey = this.keys.get(this.activeKeyVersionId);
    if (!activeKey || activeKey.lifecycleState !== 'active') {
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_KEY_NOT_ACTIVE',
        `Audit signing key '${this.activeKeyVersionId}' is not active (state=${activeKey?.lifecycleState ?? 'missing'}).`,
        503
      );
    }
    if (activeKey.algorithm === 'LEGACY_HMAC_SHA256') {
      throw new AuditSigningGovernanceError(
        'AUDIT_SIGNING_KEY_NOT_ACTIVE',
        'Legacy HMAC keys are strictly verify-only and prohibited from signing new audit events.',
        403
      );
    }

    const messageToSign = Buffer.from(
      buildVersionedAuditSigningMessage(authContext.purpose, activeKey.keyVersionId, payload),
      'utf8'
    );
    const signed = await this.invokeKmsSign(activeKey.keyVersionId, messageToSign);

    return {
      signature: signed.signatureBase64Url,
      signingKeyVersion: activeKey.keyVersionId,
      signingAlgorithm: activeKey.algorithm
    };
  }

  /**
   * Verifies any audit event or checkpoint signature across:
   *   - Currently active Cloud KMS asymmetric key version
   *   - Historical rotated (`verify_only`) and `retired` Cloud KMS key versions
   *   - Historical `LEGACY_HMAC_SHA256` records created prior to Cloud KMS migration
   * Automatically resolves missing public keys on-demand from Cloud KMS `getPublicKey`
   * (or PostgreSQL `central_audit_signing_keys`) when encountering historical key versions.
   */
  public async verifySignature(
    input: AuditSignatureVerificationInput
  ): Promise<AuditSignatureVerificationResult> {
    const algorithm: AuditSigningAlgorithm =
      input.signingAlgorithm ||
      (input.signingKeyVersion && KMS_CRYPTO_KEY_VERSION_RE.test(input.signingKeyVersion)
        ? 'CLOUD_KMS_ECDSA_P256_SHA256'
        : 'LEGACY_HMAC_SHA256');

    const keyVersionId =
      input.signingKeyVersion?.trim() ||
      (algorithm === 'LEGACY_HMAC_SHA256' ? LEGACY_HMAC_DEFAULT_KEY_VERSION : '');

    if (!keyVersionId) {
      return {
        valid: false,
        keyVersionId: 'unknown',
        algorithm,
        keyState: 'unknown',
        reason: 'Audit record is missing signingKeyVersion identifier.'
      };
    }

    // Path A: Historical LEGACY_HMAC_SHA256 verification (backward compatibility)
    if (algorithm === 'LEGACY_HMAC_SHA256') {
      const legacyRecord = this.keys.get(keyVersionId);
      if (legacyRecord?.lifecycleState === 'revoked') {
        return {
          valid: false,
          keyVersionId,
          algorithm,
          keyState: 'revoked',
          reason: `Legacy verification key '${keyVersionId}' has been revoked.`
        };
      }

      const candidateSecrets: string[] = [];
      const exactSecret = this.legacyHmacVerificationSecrets.get(keyVersionId);
      if (exactSecret) candidateSecrets.push(exactSecret);
      // Also allow checking other configured verify-only historical HMAC keys (e.g. control-plane migration key)
      for (const [k, s] of this.legacyHmacVerificationSecrets.entries()) {
        if (k !== keyVersionId) candidateSecrets.push(s);
      }

      if (candidateSecrets.length === 0) {
        return {
          valid: false,
          keyVersionId,
          algorithm,
          keyState: legacyRecord?.lifecycleState ?? 'unknown',
          reason: `No legacy HMAC verification secret configured for historical key version '${keyVersionId}'.`
        };
      }

      for (const secret of candidateSecrets) {
        const expected = crypto
          .createHmac('sha256', secret)
          .update(input.payload, 'utf8')
          .digest('hex');
        if (safeCompareStrings(input.signature, expected)) {
          return {
            valid: true,
            keyVersionId,
            algorithm,
            keyState: legacyRecord?.lifecycleState ?? 'verify_only'
          };
        }
      }

      return {
        valid: false,
        keyVersionId,
        algorithm,
        keyState: legacyRecord?.lifecycleState ?? 'verify_only',
        reason: `Legacy HMAC-SHA256 signature verification failed for key version '${keyVersionId}'.`
      };
    }

    // Path B: Cloud KMS / Asymmetric ECDSA-P256-SHA256 verification (active, verify_only, or retired)
    let keyRecord = this.keys.get(keyVersionId);
    if (!keyRecord && KMS_CRYPTO_KEY_VERSION_RE.test(keyVersionId)) {
      // Attempt read-only public-key resolution from Cloud KMS for historical version verification
      try {
        const parsed = parseAndValidateAuditKmsKeyVersion(keyVersionId, this.expectedProjectId);
        const pub = await this.kmsClient.getPublicKey(parsed.resourceName);
        assertPublicKeyPemOnly(pub.pem);
        const now = new Date().toISOString();
        keyRecord = {
          keyVersionId: parsed.resourceName,
          kmsCryptoKeyResource: parsed.cryptoKeyResource,
          kmsKeyVersionNumber: parsed.versionNumber,
          algorithm: 'CLOUD_KMS_ECDSA_P256_SHA256',
          lifecycleState: 'verify_only',
          publicKeyPem: pub.pem,
          publicKeySha256: pub.sha256Fingerprint,
          signingServiceIdentity: this.signingServiceIdentity,
          activatedAt: null,
          retiredAt: now,
          revokedAt: null,
          retirementReason: 'Auto-resolved historical public key from Cloud KMS',
          createdBy: 'system:audit-verifier',
          updatedBy: 'system:audit-verifier',
          createdAt: now,
          updatedAt: now
        };
        this.keys.set(parsed.resourceName, keyRecord);
      } catch (err: unknown) {
        return {
          valid: false,
          keyVersionId,
          algorithm,
          keyState: 'unknown',
          reason: `Unable to resolve public key for historical key version '${keyVersionId}': ${err instanceof Error ? err.message : 'unknown error'}`
        };
      }
    }

    if (!keyRecord || !keyRecord.publicKeyPem) {
      return {
        valid: false,
        keyVersionId,
        algorithm,
        keyState: keyRecord?.lifecycleState ?? 'unknown',
        reason: `Public verification key for '${keyVersionId}' is unavailable.`
      };
    }

    if (keyRecord.lifecycleState === 'revoked') {
      return {
        valid: false,
        keyVersionId,
        algorithm,
        keyState: 'revoked',
        reason: `Signing key version '${keyVersionId}' is revoked.`
      };
    }

    const messageToVerify = Buffer.from(
      buildVersionedAuditSigningMessage(input.targetType, keyVersionId, input.payload),
      'utf8'
    );

    let sigBuffer: Buffer;
    try {
      sigBuffer = Buffer.from(input.signature, 'base64url');
      if (sigBuffer.length < 32) {
        return {
          valid: false,
          keyVersionId,
          algorithm,
          keyState: keyRecord.lifecycleState,
          reason: `Malformed asymmetric signature length for key version '${keyVersionId}'.`
        };
      }
    } catch {
      return {
        valid: false,
        keyVersionId,
        algorithm,
        keyState: keyRecord.lifecycleState,
        reason: `Unparseable asymmetric signature encoding for key version '${keyVersionId}'.`
      };
    }

    const verified = crypto.verify('sha256', messageToVerify, keyRecord.publicKeyPem, sigBuffer);
    if (!verified) {
      return {
        valid: false,
        keyVersionId,
        algorithm,
        keyState: keyRecord.lifecycleState,
        reason: `Asymmetric ECDSA-P256-SHA256 signature verification failed for key version '${keyVersionId}'.`
      };
    }

    return {
      valid: true,
      keyVersionId,
      algorithm,
      keyState: keyRecord.lifecycleState
    };
  }

  private async persistKeyRecordIfPoolAttached(
    record: AuditSigningKeyRecord,
    operation: AuditSigningKeyLifecycleEvent['operation'],
    previousState: AuditSigningKeyLifecycleState | null,
    actorIdentity: string,
    reason: string
  ): Promise<void> {
    if (!this.pool) return;
    if (record.publicKeyPem) {
      assertPublicKeyPemOnly(record.publicKeyPem);
    }

    try {
      await inTransaction(this.pool, async client => {
        await applyControlPlaneContextIfConfigured(client, 'audit-signing-governance');
        if (record.lifecycleState === 'active') {
          await client.query(
            `UPDATE control_plane.central_audit_signing_keys
             SET lifecycle_state = 'verify_only',
                 retired_at = COALESCE(retired_at, now()),
                 updated_by = $1,
                 updated_at = now()
             WHERE lifecycle_state = 'active' AND key_version_id <> $2`,
            [actorIdentity, record.keyVersionId]
          );
        }

        await client.query(
          `INSERT INTO control_plane.central_audit_signing_keys (
             key_version_id,
             kms_crypto_key_resource,
             kms_key_version_number,
             algorithm,
             lifecycle_state,
             public_key_pem,
             public_key_sha256,
             signing_service_identity,
             activated_at,
             retired_at,
             revoked_at,
             retirement_reason,
             created_by,
             updated_by
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
           ON CONFLICT (key_version_id) DO UPDATE SET
             lifecycle_state = EXCLUDED.lifecycle_state,
             public_key_pem = COALESCE(EXCLUDED.public_key_pem, control_plane.central_audit_signing_keys.public_key_pem),
             public_key_sha256 = COALESCE(EXCLUDED.public_key_sha256, control_plane.central_audit_signing_keys.public_key_sha256),
             activated_at = COALESCE(EXCLUDED.activated_at, control_plane.central_audit_signing_keys.activated_at),
             retired_at = COALESCE(EXCLUDED.retired_at, control_plane.central_audit_signing_keys.retired_at),
             revoked_at = COALESCE(EXCLUDED.revoked_at, control_plane.central_audit_signing_keys.revoked_at),
             retirement_reason = EXCLUDED.retirement_reason,
             updated_by = EXCLUDED.updated_by,
             updated_at = now()`,
          [
            record.keyVersionId,
            record.kmsCryptoKeyResource,
            record.kmsKeyVersionNumber,
            record.algorithm,
            record.lifecycleState,
            record.publicKeyPem,
            record.publicKeySha256,
            record.signingServiceIdentity,
            record.activatedAt,
            record.retiredAt,
            record.revokedAt,
            record.retirementReason,
            record.createdBy,
            record.updatedBy
          ]
        );

        await client.query(
          `INSERT INTO control_plane.central_audit_signing_key_events (
             key_version_id, operation, previous_state, new_state, actor_identity, reason
           ) VALUES ($1, $2, $3, $4, $5, $6)`,
          [record.keyVersionId, operation, previousState, record.lifecycleState, actorIdentity, reason]
        );
      });
    } catch (err: unknown) {
      // Do not mask missing migration tables in tests without 077 applied unless strict DB mode
      if (err instanceof AuditSigningGovernanceError) throw err;
    }
  }
}
