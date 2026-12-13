import { createHash } from 'node:crypto';
import type {
  CorporateEntityVerificationRequest,
  CorporateEntityVerificationResult,
  ExternalVerificationProvider,
  IndividualIdentityVerificationRequest,
  IndividualIdentityVerificationResult,
  VerificationProviderHealthStatus,
  WebhookSignatureVerificationResult
} from '../../packages/shared-types/src/institutionalVerification';

export type {
  CorporateEntityVerificationRequest,
  CorporateEntityVerificationResult,
  ExternalVerificationProvider,
  IndividualIdentityVerificationRequest,
  IndividualIdentityVerificationResult,
  VerificationProviderHealthStatus,
  WebhookSignatureVerificationResult
};

/**
 * Produces a non-reversible SHA-256 digest of a normalized personal identifier (e.g., NIN or BVN)
 * for audit/deduplication correlation so raw government IDs are NEVER logged or stored in plaintext.
 */
export function hashSensitiveIdentityNumber(jurisdictionCode: string, idType: string, rawNumber: string): string {
  const normalized = rawNumber.trim().replace(/\s+/g, '');
  return createHash('sha256')
    .update(`cs-kyc-v1:${jurisdictionCode.toUpperCase()}:${idType.toLowerCase()}:${normalized}`, 'utf8')
    .digest('hex');
}

/**
 * Fail-closed fallback provider when no external verification provider is configured.
 * NEVER fabricates or mocks verification success.
 */
export class UnconfiguredVerificationProvider implements ExternalVerificationProvider {
  readonly providerName = 'unconfigured';

  async getHealthStatus(): Promise<VerificationProviderHealthStatus> {
    return {
      provider: 'prembly',
      configured: false,
      liveVerified: false,
      environment: 'development',
      baseUrl: 'https://api.prembly.com',
      credentialSource: 'unconfigured',
      webhookSecretConfigured: false,
      supportedCapabilities: [],
      detail: 'Prembly credentials are not configured in CS-SCME. Live automated verification is unavailable; controlled manual compliance review must be used until configured.'
    };
  }

  async verifyCorporateEntity(
    _request: CorporateEntityVerificationRequest
  ): Promise<CorporateEntityVerificationResult> {
    return {
      provider: 'prembly',
      method: 'prembly_cac_advance',
      outcome: 'provider_not_configured',
      verified: false,
      providerReference: null,
      matchedLegalName: null,
      matchedRegistrationNumber: null,
      registryEntityStatus: null,
      registeredAddress: null,
      nameMatched: false,
      registrationNumberMatched: false,
      mismatchReasons: ['PREMBLY_NOT_CONFIGURED'],
      providerEventTimestamp: new Date().toISOString(),
      rawStatusCode: null,
      message: 'Prembly API credentials are not configured in CS-SCME. Automated CAC verification cannot run.'
    };
  }

  async verifyIndividualIdentity(
    _request: IndividualIdentityVerificationRequest
  ): Promise<IndividualIdentityVerificationResult> {
    return {
      provider: 'prembly',
      method: 'prembly_nin',
      outcome: 'provider_not_configured',
      verified: false,
      providerReference: null,
      nameMatched: false,
      minimizedIdentityDigest: null,
      providerEventTimestamp: new Date().toISOString(),
      rawStatusCode: null,
      message: 'Prembly API credentials are not configured in CS-SCME. Automated individual KYC cannot run.'
    };
  }

  async verifyWebhookSignature(): Promise<WebhookSignatureVerificationResult> {
    return {
      valid: false,
      reason: 'PREMBLY_WEBHOOK_SECRET_NOT_CONFIGURED'
    };
  }
}
