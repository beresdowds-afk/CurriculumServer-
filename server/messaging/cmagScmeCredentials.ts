/**
 * CMAG CS-SCME Credential Resolver
 *
 * Resolves WhatsApp and SMS messaging provider credentials (Meta WhatsApp Business
 * Cloud API, Sendchamp, Termii) via CS-SCME authorized internal workload leases,
 * following the exact fail-closed security boundary established by
 * `server/verification/premblyScmeCredentials.ts`.
 *
 * Never exposes provider tokens, app secrets, or webhook signing secrets to
 * client bundles, browser endpoints, or unredacted logs.
 */

import { PERMISSIONS } from '../authorization/permissions';
import { ScmeService } from '../scme/scmeService';
import type { ScmeActorContext, ScmeEnvironment } from '../scme/scmeTypes';
import type { ProviderCredentials } from './types';

export const CMAG_SCME_CONSUMING_SERVICE = 'unified-backend' as const;
export const CMAG_SCME_PURPOSE = 'cmag_messaging_provider_dispatch' as const;

export function resolveCmagScmeEnvironment(env: NodeJS.ProcessEnv = process.env): ScmeEnvironment {
  const raw = (env.SCME_ENVIRONMENT || env.NODE_ENV || 'DEVELOPMENT').trim().toUpperCase();
  if (raw === 'PRODUCTION' || raw === 'PROD') return 'PRODUCTION';
  if (raw === 'STAGING' || raw === 'STAGE') return 'STAGING';
  return 'DEVELOPMENT';
}

export const CMAG_SCME_PROVIDER_KEYS = {
  meta_whatsapp: {
    accessToken: 'cmag.meta_whatsapp.access_token',
    appSecret: 'cmag.meta_whatsapp.app_secret',
    webhookVerifyToken: 'cmag.meta_whatsapp.webhook_verify_token',
    phoneNumberId: 'cmag.meta_whatsapp.phone_number_id',
    wabaId: 'cmag.meta_whatsapp.waba_id'
  },
  sendchamp: {
    apiKey: 'cmag.sendchamp.api_key',
    webhookSecret: 'cmag.sendchamp.webhook_secret'
  },
  termii_sms: {
    apiKey: 'cmag.termii.api_key',
    webhookSecret: 'cmag.termii.webhook_secret'
  }
} as const;

export const CMAG_SCME_WORKLOAD_IDENTITY =
  process.env.SCME_RUNTIME_SERVICE_ACCOUNT ||
  'backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com';

export const CMAG_SCME_WORKLOAD_ACTOR: ScmeActorContext = {
  actorId: 'cmag-delivery-engine',
  actorRole: 'internal_service',
  principalType: 'internal_service',
  workloadIdentity: CMAG_SCME_WORKLOAD_IDENTITY,
  permissions: [PERMISSIONS.scmeCredentialsAccess]
};

export interface CmagScmeResolutionResult {
  providerId: string;
  credentials: Partial<ProviderCredentials>;
  scmeManaged: boolean;
  resolvedKeys: string[];
  missingKeys: string[];
  degradedReason?: string;
}

export interface CmagScmeCredentialResolver {
  resolveProviderCredentials(
    providerId: string,
    correlationId?: string
  ): Promise<CmagScmeResolutionResult>;
  isScmeConfigured(): boolean;
}

async function fetchScmeSecretValue(
  scmeService: ScmeService,
  key: string,
  correlationId: string
): Promise<string | null> {
  try {
    const actor: ScmeActorContext = {
      ...CMAG_SCME_WORKLOAD_ACTOR,
      correlationId
    };
    const auth = await scmeService.authorizeAccess(
      {
        credentialId: key,
        consumingService: CMAG_SCME_CONSUMING_SERVICE,
        workloadIdentity: CMAG_SCME_WORKLOAD_IDENTITY,
        environment: resolveCmagScmeEnvironment(),
        purpose: CMAG_SCME_PURPOSE,
        correlationId
      },
      actor
    );
    if (!auth.authorized || !auth.resolveSecretValue) {
      return null;
    }
    const val = await auth.resolveSecretValue();
    return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Creates a fail-closed CS-SCME credential resolver for CMAG providers.
 * If CS-SCME is unavailable or a credential is not yet registered in SCME,
 * returns empty credentials with `scmeManaged: false` rather than fabricating tokens.
 */
export function createCmagScmeCredentialResolver(
  scmeService: ScmeService | null | undefined
): CmagScmeCredentialResolver {
  return {
    isScmeConfigured(): boolean {
      return Boolean(scmeService);
    },

    async resolveProviderCredentials(
      providerId: string,
      correlationId = `cmag-scme-${Date.now()}`
    ): Promise<CmagScmeResolutionResult> {
      if (!scmeService) {
        return {
          providerId,
          credentials: {},
          scmeManaged: false,
          resolvedKeys: [],
          missingKeys: [],
          degradedReason: 'CS-SCME service is not mounted in this runtime.'
        };
      }

      const resolvedKeys: string[] = [];
      const missingKeys: string[] = [];
      const credentials: Partial<ProviderCredentials> = {};

      if (providerId === 'meta_whatsapp') {
        const keys = CMAG_SCME_PROVIDER_KEYS.meta_whatsapp;
        const [accessToken, appSecret, verifyToken, phoneNumberId, wabaId] = await Promise.all([
          fetchScmeSecretValue(scmeService, keys.accessToken, correlationId),
          fetchScmeSecretValue(scmeService, keys.appSecret, correlationId),
          fetchScmeSecretValue(scmeService, keys.webhookVerifyToken, correlationId),
          fetchScmeSecretValue(scmeService, keys.phoneNumberId, correlationId),
          fetchScmeSecretValue(scmeService, keys.wabaId, correlationId)
        ]);

        if (accessToken) {
          credentials.apiKey = accessToken;
          resolvedKeys.push(keys.accessToken);
        } else {
          missingKeys.push(keys.accessToken);
        }
        if (appSecret) {
          credentials.webhookSecret = appSecret;
          resolvedKeys.push(keys.appSecret);
        } else {
          missingKeys.push(keys.appSecret);
        }
        if (verifyToken) {
          credentials.webhookVerifyToken = verifyToken;
          resolvedKeys.push(keys.webhookVerifyToken);
        }
        if (phoneNumberId) {
          credentials.phoneNumberId = phoneNumberId;
          credentials.whatsappSender = phoneNumberId;
          resolvedKeys.push(keys.phoneNumberId);
        }
        if (wabaId) {
          credentials.wabaId = wabaId;
          resolvedKeys.push(keys.wabaId);
        }
      } else if (providerId === 'sendchamp') {
        const keys = CMAG_SCME_PROVIDER_KEYS.sendchamp;
        const [apiKey, webhookSecret] = await Promise.all([
          fetchScmeSecretValue(scmeService, keys.apiKey, correlationId),
          fetchScmeSecretValue(scmeService, keys.webhookSecret, correlationId)
        ]);
        if (apiKey) {
          credentials.apiKey = apiKey;
          resolvedKeys.push(keys.apiKey);
        } else {
          missingKeys.push(keys.apiKey);
        }
        if (webhookSecret) {
          credentials.webhookSecret = webhookSecret;
          resolvedKeys.push(keys.webhookSecret);
        }
      } else if (providerId === 'termii_sms') {
        const keys = CMAG_SCME_PROVIDER_KEYS.termii_sms;
        const [apiKey, webhookSecret] = await Promise.all([
          fetchScmeSecretValue(scmeService, keys.apiKey, correlationId),
          fetchScmeSecretValue(scmeService, keys.webhookSecret, correlationId)
        ]);
        if (apiKey) {
          credentials.apiKey = apiKey;
          resolvedKeys.push(keys.apiKey);
        } else {
          missingKeys.push(keys.apiKey);
        }
        if (webhookSecret) {
          credentials.webhookSecret = webhookSecret;
          resolvedKeys.push(keys.webhookSecret);
        }
      }

      return {
        providerId,
        credentials,
        scmeManaged: resolvedKeys.length > 0,
        resolvedKeys,
        missingKeys
      };
    }
  };
}
