/**
 * CSIBPR Production Runtime Wiring
 *
 * Connects the dedicated per-school CSIBPR service to:
 *   1. PostgreSQL Migration 118 (`PostgresCsibprRepository` — Supabase Forced RLS or Dedicated Cloud SQL)
 *   2. Existing school provisioned payment providers (`school_finance.payment_runtime_provisioning` — Migration 109)
 *   3. Google Secret Manager / SCME credential leasing (strictly tenant-scoped; zero raw secrets in config)
 *   4. Existing F20 School Finance double-entry general ledger (`PostgresF20AccountingPort`)
 */

import type { Pool } from 'pg';
import {
  CSIBPR_API_PREFIX,
  CSIBPR_SUPPORTED_PROVIDER_CODES,
  type CsibprAuthorizedProviderRecord,
  type CsibprProviderCode,
  type CsibprSchoolInstanceIdentity
} from '../../packages/shared-types/src/csibpr';
import type { DatabasePool } from '../db/postgres';
import { createVerifiedTenantPrincipal, withTenantTransaction } from '../db/tenantContext';
import { PostgresF20AccountingPort } from '../payroll/payrollProductionRuntime';
import {
  GoogleRuntimeTokenProvider,
  GoogleSecretManager,
  type SecretManager
} from '../security/googleRuntimeAuth';
import {
  CSIBPR_PROVIDER_CAPABILITIES,
  CsibprProviderAdapterRegistry
} from './csibprProviderAdapters';
import { PostgresCsibprRepository } from './csibprRepository';
import {
  CsibprService,
  SecretManagerCsibprProviderConfigPort,
  type CsibprProviderConfigPort
} from './csibprService';

export interface CsibprProviderRegistryRow {
  allowed_providers: string[];
  provider_environment: string;
  feature_installation_state: string;
  financial_approval_state_jsonb?: Record<string, unknown>;
}

/**
 * Discovers ONLY the payment providers provisioned and active for THIS school instance
 * from `school_finance.payment_runtime_provisioning` (Migration 109) and optional
 * non-secret `CSIBPR_PROVIDER_SECRET_REFS_JSON` secret-version mapping (containing ONLY
 * Secret Manager version resource paths, NEVER plaintext secrets).
 */
export function createPostgresSchoolProviderConfigPort(options: {
  getPool: () => DatabasePool | null;
  projectId: string;
  secretManager?: SecretManager;
  env?: NodeJS.ProcessEnv;
}): CsibprProviderConfigPort {
  const env = options.env ?? process.env;
  const secretManager =
    options.secretManager ?? new GoogleSecretManager(options.projectId, new GoogleRuntimeTokenProvider());

  const parseSecretVersionMap = (): Partial<Record<CsibprProviderCode, { secretVersionRef: string; isPrimary?: boolean; fallbackPriority?: number }>> => {
    const raw = env.CSIBPR_PROVIDER_SECRET_REFS_JSON?.trim();
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw) as Record<string, { secretVersionRef?: string; isPrimary?: boolean; fallbackPriority?: number }>;
      const result: Partial<Record<CsibprProviderCode, { secretVersionRef: string; isPrimary?: boolean; fallbackPriority?: number }>> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if ((CSIBPR_SUPPORTED_PROVIDER_CODES as readonly string[]).includes(k) && typeof v?.secretVersionRef === 'string') {
          result[k as CsibprProviderCode] = {
            secretVersionRef: v.secretVersionRef,
            isPrimary: Boolean(v.isPrimary),
            fallbackPriority: typeof v.fallbackPriority === 'number' ? v.fallbackPriority : 10
          };
        }
      }
      return result;
    } catch {
      return {};
    }
  };

  const listProvisioned = async (
    identity: CsibprSchoolInstanceIdentity
  ): Promise<readonly CsibprAuthorizedProviderRecord[]> => {
    const pool = options.getPool();
    const secretRefs = parseSecretVersionMap();
    const discovered: CsibprAuthorizedProviderRecord[] = [];

    if (pool) {
      const now = Math.floor(Date.now() / 1000);
      const principal = createVerifiedTenantPrincipal({
        valid: true,
        context: {
          tenantId: identity.tenantId,
          appId: 'app_curriculum_flow',
          schoolName: identity.schoolSlug,
          subscriptionTier: 'standard',
          status: 'ACTIVE',
          databaseName: identity.databaseArchitecture,
          storageNamespace: `tenants/${identity.tenantId}`,
          issuer: 'csibpr-provider-discovery',
          audience: 'school_finance',
          role: 'school_bursar',
          issuedAt: now,
          expiresAt: now + 60,
          tokenSignature: 'csibpr-internal-discovery',
          permissions: ['payroll.view'],
          userId: identity.runtimeServiceAccountEmail,
          applicationInstanceId: identity.schoolInstanceId
        }
      });

      const rows = await withTenantTransaction(pool, principal, async client => {
        const res = await client.query<CsibprProviderRegistryRow>(
          `SELECT allowed_providers, provider_environment, feature_installation_state, financial_approval_state_jsonb
           FROM school_finance.payment_runtime_provisioning
           WHERE tenant_id = $1 AND school_id = $2 AND school_instance_id = $3
             AND feature_installation_state = 'active'
           ORDER BY updated_at DESC LIMIT 1`,
          [identity.tenantId, identity.schoolId, identity.schoolInstanceId]
        );
        return res.rows;
      });

      const activeRow = rows[0];
      if (activeRow) {
        const primaryCode = String(
          (activeRow.financial_approval_state_jsonb?.primaryProvider as string) ||
            env.CSIBPR_PRIMARY_PROVIDER ||
            activeRow.allowed_providers[0] ||
            ''
        ).toLowerCase();

        activeRow.allowed_providers.forEach((rawCode, idx) => {
          const code = rawCode.trim().toLowerCase();
          if (!(CSIBPR_SUPPORTED_PROVIDER_CODES as readonly string[]).includes(code)) return;
          const providerCode = code as CsibprProviderCode;
          const refCfg = secretRefs[providerCode];
          discovered.push({
            providerCode,
            displayName: CSIBPR_PROVIDER_CAPABILITIES[providerCode].displayName,
            enabled: true,
            isPrimary: refCfg?.isPrimary ?? providerCode === primaryCode,
            fallbackPriority: refCfg?.fallbackPriority ?? idx + 1,
            credentialStatus: refCfg?.secretVersionRef ? 'active' : 'unverified',
            secretVersionRef: refCfg?.secretVersionRef ?? null,
            webhookEndpointPath: `${CSIBPR_API_PREFIX}/webhooks/${providerCode}`,
            capabilities: CSIBPR_PROVIDER_CAPABILITIES[providerCode]
          });
        });
      }
    }

    return discovered;
  };

  return new SecretManagerCsibprProviderConfigPort(secretManager, listProvisioned);
}

export function createProductionCsibprService(options: {
  identity: CsibprSchoolInstanceIdentity;
  pool: DatabasePool;
  secretManager?: SecretManager;
  adapterRegistry?: CsibprProviderAdapterRegistry;
  env?: NodeJS.ProcessEnv;
}): CsibprService {
  const repository = new PostgresCsibprRepository(options.pool);
  const f20AccountingPort = new PostgresF20AccountingPort(
    () => options.pool as unknown as Pool
  );
  const providerConfigPort = createPostgresSchoolProviderConfigPort({
    getPool: () => options.pool,
    projectId: options.identity.projectId,
    secretManager: options.secretManager,
    env: options.env
  });

  return new CsibprService({
    identity: options.identity,
    repository,
    providerConfigPort,
    adapterRegistry: options.adapterRegistry,
    f20AccountingPort,
    env: options.env
  });
}
