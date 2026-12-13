import { PERMISSIONS } from '../authorization/permissions';
import type { ScmeService } from '../scme/scmeService';
import type {
  ScmeActorContext,
  ScmeEnvironment,
  ScmeOwnerClassification
} from '../scme/scmeTypes';

/**
 * CS-SCME Integration for Prembly External Verification Credentials.
 *
 * Security Rules:
 * - Reuses existing CS-SCME (server/scme/) — NEVER builds a second secrets vault.
 * - Separates credentials by environment (DEVELOPMENT / STAGING / PRODUCTION).
 * - Server-only retrieval via authorized backend workload identity ('unified-backend')
 *   using CS-SCME single-use resolveSecretValue() leases.
 * - Frontend services ('curriculum-server', 'curriculum-flow') are strictly prohibited.
 * - Never logs, prints, or returns raw API keys or webhook signing secrets.
 */

export const PREMBLY_SCME_CONSUMING_SERVICE = 'unified-backend' as const;
export const PREMBLY_SCME_DEFAULT_WORKLOAD_IDENTITY =
  'backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com';
export const PREMBLY_SCME_PURPOSE = 'prembly_institutional_verification' as const;

export interface PremblyCredentialIdentifiers {
  environment: ScmeEnvironment;
  apiKeyCredentialId: string | null;
  webhookSecretCredentialId: string | null;
}

export interface ResolvedPremblyCredentials {
  configured: boolean;
  apiKey: string | null;
  webhookSecret: string | null;
  appId: string | null;
  baseUrl: string;
  environment: ScmeEnvironment;
  credentialSource: 'scme' | 'unconfigured';
  apiKeyVersionNumber: number | null;
  webhookSecretVersionNumber: number | null;
  redactedSummary: {
    apiKeyConfigured: boolean;
    webhookSecretConfigured: boolean;
    appIdConfigured: boolean;
    environment: ScmeEnvironment;
    baseUrl: string;
  };
}

export interface PremblyScmeRegistrationInput {
  environment: ScmeEnvironment;
  apiKeyValue?: string;
  webhookSecretValue?: string;
  ownerIdentifier: string;
  ownerTeam: string;
  workloadIdentity?: string;
}

export function resolveScmeEnvironment(env: NodeJS.ProcessEnv = process.env): ScmeEnvironment {
  const raw = (env.SCME_ENVIRONMENT || env.NODE_ENV || 'DEVELOPMENT').trim().toUpperCase();
  if (raw === 'PRODUCTION' || raw === 'PROD') return 'PRODUCTION';
  if (raw === 'STAGING' || raw === 'STAGE') return 'STAGING';
  return 'DEVELOPMENT';
}

export function premblyApiKeyCredentialName(environment: ScmeEnvironment): string {
  return `prembly_api_key_${environment.toLowerCase()}`;
}

export function premblyWebhookSecretCredentialName(environment: ScmeEnvironment): string {
  return `prembly_webhook_secret_${environment.toLowerCase()}`;
}

/**
 * Redacts any accidental occurrence of Prembly API keys or secrets from strings/logs.
 */
export function redactPremblySecrets(
  input: string,
  knownSecrets: Array<string | null | undefined> = []
): string {
  let out = input
    .replace(/\b(live|test)_sk_[A-Za-z0-9_-]{8,}\b/gi, '[REDACTED_PREMBLY_API_KEY]')
    .replace(/(x-api-key|x-prembly-signature)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]');
  for (const secret of knownSecrets) {
    if (secret && secret.trim().length >= 6) {
      out = out.split(secret).join('[REDACTED_SECRET]');
    }
  }
  return out;
}

export class PremblyScmeCredentialManager {
  private readonly scme: ScmeService | null;
  private readonly environment: ScmeEnvironment;
  private readonly baseUrl: string;
  private readonly appId: string | null;
  private readonly workloadIdentity: string;
  private readonly runtimeServiceActor: ScmeActorContext;
  private apiKeyCredentialId: string | null;
  private webhookSecretCredentialId: string | null;

  constructor(options: {
    scmeService?: ScmeService | null;
    environment?: ScmeEnvironment;
    baseUrl?: string;
    appId?: string | null;
    workloadIdentity?: string;
    apiKeyCredentialId?: string | null;
    webhookSecretCredentialId?: string | null;
    env?: NodeJS.ProcessEnv;
  } = {}) {
    const env = options.env ?? process.env;
    this.scme = options.scmeService ?? null;
    this.environment = options.environment ?? resolveScmeEnvironment(env);
    this.baseUrl = (options.baseUrl ?? env.PREMBLY_API_BASE_URL ?? 'https://api.prembly.com')
      .trim()
      .replace(/\/+$/, '');
    this.appId = (options.appId ?? env.PREMBLY_APP_ID ?? '').trim() || null;
    this.workloadIdentity =
      options.workloadIdentity ||
      env.SCME_RUNTIME_SERVICE_ACCOUNT ||
      PREMBLY_SCME_DEFAULT_WORKLOAD_IDENTITY;
    this.apiKeyCredentialId =
      (options.apiKeyCredentialId ?? env.PREMBLY_SCME_API_KEY_CREDENTIAL_ID ?? '').trim() || null;
    this.webhookSecretCredentialId =
      (options.webhookSecretCredentialId ?? env.PREMBLY_SCME_WEBHOOK_SECRET_CREDENTIAL_ID ?? '').trim() ||
      null;
    // Internal service workloads may ONLY request scme.credentials.access (never human admin catalog ops).
    this.runtimeServiceActor = {
      actorId: 'institutional-verification-runtime',
      actorRole: 'internal_service',
      principalType: 'internal_service',
      workloadIdentity: this.workloadIdentity,
      permissions: [PERMISSIONS.scmeCredentialsAccess]
    };
  }

  getEnvironment(): ScmeEnvironment {
    return this.environment;
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  getAppId(): string | null {
    return this.appId;
  }

  getCredentialIds(): PremblyCredentialIdentifiers {
    return {
      environment: this.environment,
      apiKeyCredentialId: this.apiKeyCredentialId,
      webhookSecretCredentialId: this.webhookSecretCredentialId
    };
  }

  setCredentialIds(ids: {
    apiKeyCredentialId?: string | null;
    webhookSecretCredentialId?: string | null;
  }): void {
    if (ids.apiKeyCredentialId !== undefined) {
      this.apiKeyCredentialId = ids.apiKeyCredentialId?.trim() || null;
    }
    if (ids.webhookSecretCredentialId !== undefined) {
      this.webhookSecretCredentialId = ids.webhookSecretCredentialId?.trim() || null;
    }
  }

  /**
   * Optional human-admin helper to discover already-registered Prembly CS-SCME credential IDs
   * for the active environment without exposing any secret values.
   */
  syncCredentialIdsAsAdmin(adminActor: ScmeActorContext): PremblyCredentialIdentifiers {
    if (!this.scme) {
      return this.getCredentialIds();
    }
    const apiKeyName = premblyApiKeyCredentialName(this.environment);
    const webhookName = premblyWebhookSecretCredentialName(this.environment);
    const catalog = this.scme.listCredentials(adminActor, {
      environment: this.environment,
      ownerClassification: 'INTEGRATION'
    });
    const apiKeyMeta = catalog.find(
      c => c.credentialName === apiKeyName && c.environment === this.environment && c.status !== 'revoked'
    );
    const webhookMeta = catalog.find(
      c => c.credentialName === webhookName && c.environment === this.environment && c.status !== 'revoked'
    );
    if (apiKeyMeta) {
      this.apiKeyCredentialId = apiKeyMeta.id;
    }
    if (webhookMeta) {
      this.webhookSecretCredentialId = webhookMeta.id;
    }
    return this.getCredentialIds();
  }

  /**
   * Registers Prembly API key and/or webhook signing secret inside CS-SCME
   * with strict server-only workload policy ('unified-backend').
   */
  async registerPremblyCredentialsInScme(
    input: PremblyScmeRegistrationInput,
    adminActor: ScmeActorContext
  ): Promise<PremblyCredentialIdentifiers> {
    if (!this.scme) {
      throw new Error('CS-SCME service is not attached; cannot register Prembly credentials.');
    }
    const workload = input.workloadIdentity || this.workloadIdentity;

    await this.scme.registerIntegration(
      {
        serviceName: PREMBLY_SCME_CONSUMING_SERVICE,
        displayName: 'Unified Backend Institutional Verification',
        workloadIdentity: workload,
        allowedEnvironments: ['DEVELOPMENT', 'STAGING', 'PRODUCTION'],
        allowedClassifications: ['INTEGRATION', 'PLATFORM', 'APPLICATION', 'TENANT', 'INFRASTRUCTURE'],
        credentialTypes: ['api_key', 'webhook_signing_secret'],
        keylessOnly: false,
        status: 'active',
        adapterMode: 'server_only_scme_lease',
        notes: 'Prembly external institutional verification & deferred KYC integration'
      },
      adminActor
    );

    const ownerClassification: ScmeOwnerClassification = 'INTEGRATION';
    let apiKeyCredentialId: string | null = null;
    let webhookSecretCredentialId: string | null = null;

    if (input.apiKeyValue?.trim()) {
      const apiKeyName = premblyApiKeyCredentialName(input.environment);
      const registered = await this.scme.registerCredential(
        {
          credentialName: apiKeyName,
          displayName: `Prembly Verification API Key (${input.environment})`,
          credentialType: 'api_key',
          ownerClassification,
          ownerIdentifier: input.ownerIdentifier,
          ownerTeam: input.ownerTeam,
          environment: input.environment,
          consumingServices: [PREMBLY_SCME_CONSUMING_SERVICE],
          purpose: PREMBLY_SCME_PURPOSE,
          originMode: 'externally_issued',
          secretValue: input.apiKeyValue.trim(),
          autoValidateAndActivate: true
        },
        adminActor
      );
      apiKeyCredentialId = registered.credential.id;
      if (input.environment === this.environment) {
        this.apiKeyCredentialId = apiKeyCredentialId;
      }
      await this.scme.createAccessPolicy(
        {
          policyName: `prembly-api-key-policy-${input.environment.toLowerCase()}`,
          consumingService: PREMBLY_SCME_CONSUMING_SERVICE,
          workloadIdentity: workload,
          credentialId: apiKeyCredentialId,
          credentialType: 'api_key',
          ownerClassification,
          tenantId: null,
          environment: input.environment,
          allowedPurposes: [PREMBLY_SCME_PURPOSE],
          requirePiam: false,
          maxLeaseSeconds: 300,
          active: true
        },
        adminActor
      );
    }

    if (input.webhookSecretValue?.trim()) {
      const webhookName = premblyWebhookSecretCredentialName(input.environment);
      const registered = await this.scme.registerCredential(
        {
          credentialName: webhookName,
          displayName: `Prembly Webhook Signing Secret (${input.environment})`,
          credentialType: 'webhook_signing_secret',
          ownerClassification,
          ownerIdentifier: input.ownerIdentifier,
          ownerTeam: input.ownerTeam,
          environment: input.environment,
          consumingServices: [PREMBLY_SCME_CONSUMING_SERVICE],
          purpose: PREMBLY_SCME_PURPOSE,
          originMode: 'externally_issued',
          secretValue: input.webhookSecretValue.trim(),
          autoValidateAndActivate: true
        },
        adminActor
      );
      webhookSecretCredentialId = registered.credential.id;
      if (input.environment === this.environment) {
        this.webhookSecretCredentialId = webhookSecretCredentialId;
      }
      await this.scme.createAccessPolicy(
        {
          policyName: `prembly-webhook-secret-policy-${input.environment.toLowerCase()}`,
          consumingService: PREMBLY_SCME_CONSUMING_SERVICE,
          workloadIdentity: workload,
          credentialId: webhookSecretCredentialId,
          credentialType: 'webhook_signing_secret',
          ownerClassification,
          tenantId: null,
          environment: input.environment,
          allowedPurposes: [PREMBLY_SCME_PURPOSE],
          requirePiam: false,
          maxLeaseSeconds: 300,
          active: true
        },
        adminActor
      );
    }

    return {
      environment: input.environment,
      apiKeyCredentialId,
      webhookSecretCredentialId
    };
  }

  /**
   * Resolves Prembly credentials exclusively from CS-SCME via authorized internal_service workload lease.
   * Fails closed (returns configured: false, null secrets) if SCME is absent or credentials are missing.
   */
  async resolveCredentials(correlationId?: string): Promise<ResolvedPremblyCredentials> {
    if (!this.scme || (!this.apiKeyCredentialId && !this.webhookSecretCredentialId)) {
      return this.unconfiguredResult();
    }

    let apiKey: string | null = null;
    let apiKeyVersionNumber: number | null = null;
    let webhookSecret: string | null = null;
    let webhookSecretVersionNumber: number | null = null;

    const actor: ScmeActorContext = {
      ...this.runtimeServiceActor,
      correlationId
    };

    if (this.apiKeyCredentialId) {
      try {
        const auth = await this.scme.authorizeAccess(
          {
            credentialId: this.apiKeyCredentialId,
            consumingService: PREMBLY_SCME_CONSUMING_SERVICE,
            workloadIdentity: this.workloadIdentity,
            environment: this.environment,
            purpose: PREMBLY_SCME_PURPOSE,
            correlationId
          },
          actor
        );
        if (auth.authorized && auth.resolveSecretValue) {
          apiKey = await auth.resolveSecretValue();
          apiKeyVersionNumber = auth.versionNumber ?? null;
        }
      } catch {
        apiKey = null;
      }
    }

    if (this.webhookSecretCredentialId) {
      try {
        const auth = await this.scme.authorizeAccess(
          {
            credentialId: this.webhookSecretCredentialId,
            consumingService: PREMBLY_SCME_CONSUMING_SERVICE,
            workloadIdentity: this.workloadIdentity,
            environment: this.environment,
            purpose: PREMBLY_SCME_PURPOSE,
            correlationId
          },
          actor
        );
        if (auth.authorized && auth.resolveSecretValue) {
          webhookSecret = await auth.resolveSecretValue();
          webhookSecretVersionNumber = auth.versionNumber ?? null;
        }
      } catch {
        webhookSecret = null;
      }
    }

    const configured = Boolean(apiKey);
    return {
      configured,
      apiKey,
      webhookSecret,
      appId: this.appId,
      baseUrl: this.baseUrl,
      environment: this.environment,
      credentialSource: configured ? 'scme' : 'unconfigured',
      apiKeyVersionNumber,
      webhookSecretVersionNumber,
      redactedSummary: {
        apiKeyConfigured: Boolean(apiKey),
        webhookSecretConfigured: Boolean(webhookSecret),
        appIdConfigured: Boolean(this.appId),
        environment: this.environment,
        baseUrl: this.baseUrl
      }
    };
  }

  private unconfiguredResult(): ResolvedPremblyCredentials {
    return {
      configured: false,
      apiKey: null,
      webhookSecret: null,
      appId: this.appId,
      baseUrl: this.baseUrl,
      environment: this.environment,
      credentialSource: 'unconfigured',
      apiKeyVersionNumber: null,
      webhookSecretVersionNumber: null,
      redactedSummary: {
        apiKeyConfigured: false,
        webhookSecretConfigured: false,
        appIdConfigured: Boolean(this.appId),
        environment: this.environment,
        baseUrl: this.baseUrl
      }
    };
  }
}
