import path from 'node:path';
import type { Request } from 'express';
import {
  REUSABLE_FEATURE_IDS,
  type FeatureExternalDependencyStatus,
  type FeatureLifecycleState,
  type FeatureReadinessReport,
  type InstanceFeatureRecord,
  type InstanceFeatureTransitionEvent,
  type ReusableFeatureId,
  isReusableFeatureId
} from '../../packages/shared-types/src/reusableFeatures';
import { REUSABLE_FEATURE_CATALOG } from '../../src/data/reusableFeatureCatalog';
import { INITIAL_REGISTERED_FEATURES, deriveFeatureReadiness } from '../../src/data/applicationRegistryData';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { withTenantTransaction, withControlPlaneTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import { resolveGeminiAuthMode } from '../ai/modelConfig';
import { discoverMigrations } from '../db/migrations';
import {
  F0SecurityBoundaryError,
  type F0ScmeSecurityBoundaryManager
} from '../authorization/f0ScmeSecurityBoundary';

export class FeatureLifecycleError extends Error {
  constructor(
    public readonly code:
      | 'UNKNOWN_FEATURE'
      | 'VALIDATION_ERROR'
      | 'INVALID_TRANSITION'
      | 'DEPENDENCY_ERROR'
      | 'FEATURE_NOT_ENABLED'
      | 'NOT_FOUND'
      | 'FORBIDDEN',
    message: string,
    public readonly httpStatus = 400,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'FeatureLifecycleError';
  }
}

export type FeatureLifecycleAction =
  | 'install'
  | 'configure'
  | 'entitle'
  | 'enable'
  | 'mark_operational'
  | 'mark_degraded'
  | 'suspend'
  | 'disable'
  | 'upgrade'
  | 'deprovision';

const ALLOWED_TRANSITIONS: Record<FeatureLifecycleAction, { from: Set<FeatureLifecycleState | 'none'>; to: FeatureLifecycleState }> = {
  install: { from: new Set(['none', 'available', 'disabled']), to: 'installed' },
  configure: { from: new Set(['installed', 'configured', 'entitled', 'enabled', 'operational', 'degraded', 'disabled']), to: 'configured' },
  entitle: { from: new Set(['installed', 'configured', 'disabled']), to: 'entitled' },
  enable: { from: new Set(['configured', 'entitled', 'suspended', 'disabled']), to: 'enabled' },
  mark_operational: { from: new Set(['enabled', 'degraded', 'operational']), to: 'operational' },
  mark_degraded: { from: new Set(['enabled', 'operational', 'degraded']), to: 'degraded' },
  suspend: { from: new Set(['entitled', 'enabled', 'operational', 'degraded']), to: 'suspended' },
  disable: { from: new Set(['installed', 'configured', 'entitled', 'enabled', 'operational', 'degraded', 'suspended']), to: 'disabled' },
  upgrade: { from: new Set(['installed', 'configured', 'entitled', 'enabled', 'operational', 'degraded', 'suspended', 'disabled']), to: 'configured' },
  deprovision: { from: new Set(['installed', 'configured', 'entitled', 'enabled', 'operational', 'degraded', 'suspended', 'disabled']), to: 'available' }
};

export function evaluateFeatureExternalDependencies(
  featureId: ReusableFeatureId,
  env: NodeJS.ProcessEnv = process.env
): {
  externalDependencies: FeatureExternalDependencyStatus[];
  degradedReason: string | null;
} {
  const deps: FeatureExternalDependencyStatus[] = [];

  if (featureId === 'ai_curriculum_advisor' || featureId === 'adaptive_remedial_engine') {
    const authMode = resolveGeminiAuthMode(env);
    const configured = authMode !== 'unconfigured';
    deps.push({
      dependencyKey: 'google_gemini_gateway',
      label: 'Google Gemini / Vertex AI Gateway',
      requiredForLiveTraffic: featureId === 'ai_curriculum_advisor',
      configured,
      status: configured ? 'ready' : 'unconfigured',
      detail: configured
        ? `Authenticated via ${authMode}`
        : 'Vertex AI service-account impersonation (AI_IMPERSONATED_SERVICE_ACCOUNT) and local Gemini credentials are not configured; AI generation routes fail closed cleanly.'
    });
  }

  if (featureId === 'bursary_psp_multi_split') {
    const paystackReady = Boolean((env.PAYSTACK_SECRET_KEY || '').trim());
    const flutterwaveReady = Boolean((env.FLUTTERWAVE_SECRET_KEY || '').trim());
    const opayReady = Boolean((env.OPAY_SECRET_KEY || env.OPAY_MERCHANT_ID || '').trim());
    deps.push(
      {
        dependencyKey: 'psp_paystack',
        label: 'Paystack Subaccount Split API',
        requiredForLiveTraffic: false,
        configured: paystackReady,
        status: paystackReady ? 'ready' : 'unconfigured',
        detail: paystackReady ? 'PAYSTACK_SECRET_KEY configured.' : 'PAYSTACK_SECRET_KEY missing; live Paystack checkout/webhooks fail closed.'
      },
      {
        dependencyKey: 'psp_flutterwave',
        label: 'Flutterwave Multi-Split API',
        requiredForLiveTraffic: false,
        configured: flutterwaveReady,
        status: flutterwaveReady ? 'ready' : 'unconfigured',
        detail: flutterwaveReady ? 'FLUTTERWAVE_SECRET_KEY configured.' : 'FLUTTERWAVE_SECRET_KEY missing; live Flutterwave checkout/webhooks fail closed.'
      },
      {
        dependencyKey: 'psp_opay',
        label: 'OPay Merchant Checkout (Single-Settlement + Post-Transfer Split)',
        requiredForLiveTraffic: false,
        configured: opayReady,
        status: opayReady ? 'ready' : 'unconfigured',
        detail: opayReady
          ? 'OPay credentials configured (gateway split requires downstream recipient transfer).'
          : 'OPAY_SECRET_KEY missing; OPay gateway calls fail closed.'
      }
    );
  }

  if (featureId === 'secure_cbt_lockdown') {
    const signingReady = Boolean((env.CONTROL_PLANE_SECRET || '').trim().length >= 32);
    deps.push(
      {
        dependencyKey: 'cbt_session_signing',
        label: 'HMAC Candidate Session Signing Secret',
        requiredForLiveTraffic: true,
        configured: signingReady,
        status: signingReady ? 'ready' : 'unconfigured',
        detail: signingReady ? 'CONTROL_PLANE_SECRET configured for signed CBT sessions.' : 'CONTROL_PLANE_SECRET missing or < 32 chars.'
      },
      {
        dependencyKey: 'managed_os_kiosk',
        label: 'Managed Kiosk Profile (Safe Exam Browser / ChromeOS Kiosk / MDM)',
        requiredForLiveTraffic: false,
        configured: false,
        status: 'advisory',
        detail: 'Browser telemetry enforces focus/fullscreen/clipboard events; OS-level process blocking requires a managed kiosk profile.'
      }
    );
  }

  if (featureId === 'parent_ward_security_hub') {
    const cmagSms = Boolean((env.CMAG_SMS_API_KEY || env.TERMII_API_KEY || '').trim());
    deps.push({
      dependencyKey: 'cmag_security_notifications',
      label: 'CMAG Parent Security Alert Delivery',
      requiredForLiveTraffic: false,
      configured: cmagSms,
      status: cmagSms ? 'ready' : 'unconfigured',
      detail: cmagSms
        ? 'External messaging provider configured.'
        : 'External SMS/WhatsApp provider credentials absent; pass issuance and gate verification remain fully operational while external SMS/WhatsApp dispatch records queued/unavailable.'
    });
  }

  const missingRequired = deps.filter(d => d.requiredForLiveTraffic && !d.configured);
  const anyUnconfigured = deps.filter(d => d.status === 'unconfigured');
  const degradedReason =
    missingRequired.length > 0
      ? missingRequired.map(d => d.label).join('; ') + ' not configured'
      : anyUnconfigured.length > 0 && featureId === 'bursary_psp_multi_split'
      ? 'No live PSP provider credentials configured (Paystack/Flutterwave/OPay)'
      : null;

  return { externalDependencies: deps, degradedReason };
}

export async function evaluateFeatureReadinessReport(
  featureId: ReusableFeatureId,
  options?: { pool?: DatabasePool; env?: NodeJS.ProcessEnv }
): Promise<FeatureReadinessReport> {
  const entry = REUSABLE_FEATURE_CATALOG[featureId];
  const reg = INITIAL_REGISTERED_FEATURES.find(f => f.featureId === featureId);
  const registryReady = Boolean(reg && deriveFeatureReadiness(reg).productionReady);

  const discovered = await discoverMigrations(path.resolve(process.cwd(), 'src/db/migrations')).catch(() => []);
  const discoveredNumbers = new Set(discovered.map(m => m.version));
  let migrationsVerified = entry.requiredMigrations.every(v => discoveredNumbers.has(v));

  if (options?.pool && reg) {
    try {
      const check = await options.pool.query<{ regclass: string | null }>(
        `SELECT to_regclass(tbl)::text AS regclass FROM unnest($1::text[]) AS tbl`,
        [reg.databaseRequirements]
      );
      migrationsVerified = migrationsVerified && check.rows.every(r => Boolean(r.regclass));
    } catch {
      migrationsVerified = false;
    }
  }

  const { externalDependencies, degradedReason } = evaluateFeatureExternalDependencies(featureId, options?.env);

  let operationalState: FeatureReadinessReport['operationalState'] = 'operational';
  if (!registryReady || !migrationsVerified) {
    operationalState = 'unavailable';
  } else if (degradedReason) {
    operationalState = 'degraded';
  }

  return {
    featureId,
    templateId: entry.templateId,
    templateVersion: entry.templateVersion,
    registryReady,
    migrationsVerified,
    routesVerified: Boolean(reg && reg.apiDependencies.length > 0),
    authorizationVerified: Boolean(reg && reg.requiredPermissions.length > 0),
    operationalState,
    externalDependencies,
    honestLimitations: entry.honestLimitations,
    checkedAt: new Date().toISOString()
  };
}

export function resolveApplicationInstanceIdFromRequest(req: Request): string {
  const headerVal = typeof req.headers['x-application-instance-id'] === 'string'
    ? req.headers['x-application-instance-id'].trim()
    : '';
  const queryVal = typeof req.query.applicationInstanceId === 'string'
    ? req.query.applicationInstanceId.trim()
    : '';
  const rawBody = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : null;
  const bodyVal = rawBody && typeof rawBody.applicationInstanceId === 'string'
    ? rawBody.applicationInstanceId.trim()
    : '';
  return headerVal || queryVal || bodyVal || '';
}

function mapStateRow(row: Record<string, unknown>): InstanceFeatureRecord {
  return {
    tenantId: String(row.tenant_id),
    applicationInstanceId: String(row.application_instance_id),
    schoolId: row.school_id ? String(row.school_id) : null,
    featureId: row.feature_id as ReusableFeatureId,
    templateId: String(row.template_id),
    templateVersion: String(row.template_version),
    lifecycleState: row.lifecycle_state as FeatureLifecycleState,
    entitled: Boolean(row.entitled),
    enabled: Boolean(row.enabled),
    config: (row.config_json && typeof row.config_json === 'object' ? row.config_json : {}) as Record<string, unknown>,
    configVersion: Number(row.config_version || 1),
    dependencySnapshot: Array.isArray(row.dependency_snapshot) ? row.dependency_snapshot.map(String) : [],
    readinessEvidence: Array.isArray(row.readiness_evidence) ? row.readiness_evidence.map(String) : [],
    degradedReason: row.degraded_reason ? String(row.degraded_reason) : null,
    suspendedReason: row.suspended_reason ? String(row.suspended_reason) : null,
    retentionPolicyOnDisable: (row.retention_policy_on_disable || 'preserve_tenant_data_read_locked') as InstanceFeatureRecord['retentionPolicyOnDisable'],
    installedAt: row.installed_at ? new Date(String(row.installed_at)).toISOString() : null,
    configuredAt: row.configured_at ? new Date(String(row.configured_at)).toISOString() : null,
    activatedAt: row.activated_at ? new Date(String(row.activated_at)).toISOString() : null,
    updatedAt: new Date(row.updated_at ? String(row.updated_at) : Date.now()).toISOString()
  };
}

export class FeatureLifecycleService {
  constructor(
    private readonly pool: DatabasePool,
    private readonly f0ScmeBoundary?: F0ScmeSecurityBoundaryManager
  ) {}

  private assertF0SecurityDependencySatisfied(
    tenantId: string,
    applicationInstanceId: string,
    featureId: ReusableFeatureId
  ): void {
    if (!this.f0ScmeBoundary) return;
    try {
      this.f0ScmeBoundary.assertSchoolF0Commissioned(tenantId, applicationInstanceId);
    } catch (err) {
      const code = err instanceof F0SecurityBoundaryError ? err.code : 'F0_SCME_NOT_COMMISSIONED';
      const detail = err instanceof Error ? err.message : 'F0/SIRAT security commissioning is incomplete.';
      throw new FeatureLifecycleError(
        'DEPENDENCY_ERROR',
        `Cannot activate or operate downstream feature '${featureId}' until F0/SIRAT and SCME security commissioning is active: ${detail}`,
        422,
        { featureId, applicationInstanceId, f0SecurityErrorCode: code }
      );
    }
  }

  async assertInstanceFeatureActive(
    client: DatabaseClient,
    tenantId: string,
    applicationInstanceId: string,
    featureId: ReusableFeatureId
  ): Promise<InstanceFeatureRecord> {
    if (!applicationInstanceId) {
      throw new FeatureLifecycleError(
        'VALIDATION_ERROR',
        `Application instance ID is required to access feature '${featureId}'.`,
        400
      );
    }
    this.assertF0SecurityDependencySatisfied(tenantId, applicationInstanceId, featureId);
    const res = await client.query<Record<string, unknown>>(
      `SELECT * FROM production.instance_feature_states
       WHERE tenant_id = $1 AND application_instance_id = $2 AND feature_id = $3`,
      [tenantId, applicationInstanceId, featureId]
    );
    if (res.rows.length === 0) {
      throw new FeatureLifecycleError(
        'FEATURE_NOT_ENABLED',
        `Feature '${featureId}' is not provisioned or entitled for this school instance.`,
        403,
        { featureId, applicationInstanceId }
      );
    }
    const record = mapStateRow(res.rows[0]);
    if (!record.entitled || !record.enabled ||
        !['enabled', 'operational', 'degraded'].includes(record.lifecycleState)) {
      throw new FeatureLifecycleError(
        'FEATURE_NOT_ENABLED',
        `Feature '${featureId}' is currently '${record.lifecycleState}' and cannot process runtime operations.`,
        403,
        { featureId, lifecycleState: record.lifecycleState, entitled: record.entitled, enabled: record.enabled }
      );
    }
    return record;
  }

  async listInstanceFeatures(
    principal: VerifiedTenantPrincipal,
    applicationInstanceId: string
  ): Promise<InstanceFeatureRecord[]> {
    const run = async (client: DatabaseClient) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.instance_feature_states
         WHERE tenant_id = $1 AND application_instance_id = $2
         ORDER BY feature_id ASC`,
        [principal.tenantId, applicationInstanceId]
      );
      return res.rows.map(mapStateRow);
    };
    return principal.role === 'super_admin'
      ? withControlPlaneTransaction(this.pool, principal, run)
      : withTenantTransaction(this.pool, principal, run);
  }

  async listFeatureEvents(
    principal: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    featureId?: ReusableFeatureId
  ): Promise<InstanceFeatureTransitionEvent[]> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.instance_feature_events
         WHERE tenant_id = $1 AND application_instance_id = $2
           AND ($3::text IS NULL OR feature_id = $3)
         ORDER BY created_at DESC LIMIT 100`,
        [principal.tenantId, applicationInstanceId, featureId ?? null]
      );
      return res.rows.map(row => ({
        id: String(row.id),
        tenantId: String(row.tenant_id),
        applicationInstanceId: String(row.application_instance_id),
        featureId: row.feature_id as ReusableFeatureId,
        fromState: row.from_state ? (row.from_state as FeatureLifecycleState) : null,
        toState: row.to_state as FeatureLifecycleState,
        action: row.action as FeatureLifecycleAction,
        actorUserId: row.actor_user_id ? String(row.actor_user_id) : null,
        reason: row.reason ? String(row.reason) : null,
        metadata: (row.metadata && typeof row.metadata === 'object' ? row.metadata : {}) as Record<string, unknown>,
        createdAt: new Date(String(row.created_at)).toISOString()
      }));
    });
  }

  async transitionFeature(
    principal: VerifiedTenantPrincipal,
    input: {
      tenantId?: string;
      applicationInstanceId: string;
      schoolId?: string | null;
      featureId: string;
      action: FeatureLifecycleAction;
      settings?: unknown;
      templateVersion?: string;
      reason?: string;
      entitled?: boolean;
    }
  ): Promise<InstanceFeatureRecord> {
    if (!isReusableFeatureId(input.featureId)) {
      throw new FeatureLifecycleError('UNKNOWN_FEATURE', `Unknown reusable feature '${input.featureId}'.`, 400);
    }
    const featureId = input.featureId;
    const catalog = REUSABLE_FEATURE_CATALOG[featureId];
    const transitionRule = ALLOWED_TRANSITIONS[input.action];
    if (!transitionRule) {
      throw new FeatureLifecycleError('VALIDATION_ERROR', `Unsupported lifecycle action '${input.action}'.`, 400);
    }

    const effectiveTenantId = principal.role === 'super_admin' && input.tenantId
      ? input.tenantId
      : principal.tenantId;

    const runTx = async (client: DatabaseClient): Promise<InstanceFeatureRecord> => {
      const existingRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.instance_feature_states
         WHERE tenant_id = $1 AND application_instance_id = $2 AND feature_id = $3
         FOR UPDATE`,
        [effectiveTenantId, input.applicationInstanceId, featureId]
      );
      const existing = existingRes.rows[0] ? mapStateRow(existingRes.rows[0]) : null;
      const fromState: FeatureLifecycleState | 'none' = existing?.lifecycleState ?? 'none';

      if (!transitionRule.from.has(fromState)) {
        throw new FeatureLifecycleError(
          'INVALID_TRANSITION',
          `Cannot execute '${input.action}' when feature '${featureId}' is in state '${fromState}'.`,
          409,
          { featureId, fromState, action: input.action }
        );
      }

      let nextConfig = existing?.config ?? { ...catalog.defaultSettings };
      let nextConfigVersion = existing?.configVersion ?? 1;

      if (input.settings !== undefined) {
        const validation = catalog.validateSettings(input.settings);
        if (!validation.valid) {
          throw new FeatureLifecycleError(
            'VALIDATION_ERROR',
            `Invalid configuration for '${featureId}': ${validation.errors.join(' ')}`,
            400,
            { errors: validation.errors }
          );
        }
        nextConfig = validation.settings as Record<string, unknown>;
        if (existing) nextConfigVersion += 1;
      } else if (input.action === 'configure' && !existing) {
        nextConfig = { ...catalog.defaultSettings };
      }

      const readiness = await evaluateFeatureReadinessReport(featureId, { pool: this.pool });
      if (input.action === 'enable' || input.action === 'mark_operational') {
        if (!readiness.registryReady) {
          throw new FeatureLifecycleError(
            'DEPENDENCY_ERROR',
            `Feature '${featureId}' is not production-approved in the registry.`,
            422
          );
        }
        this.assertF0SecurityDependencySatisfied(effectiveTenantId, input.applicationInstanceId, featureId);
      }

      let nextState: FeatureLifecycleState = transitionRule.to;
      let entitled = existing?.entitled ?? false;
      let enabled = existing?.enabled ?? false;
      let degradedReason = existing?.degradedReason ?? null;
      let suspendedReason = existing?.suspendedReason ?? null;

      if (input.action === 'install') {
        entitled = Boolean(input.entitled);
        enabled = false;
      } else if (input.action === 'configure' || input.action === 'upgrade') {
        if (input.action === 'upgrade') nextConfigVersion += 1;
        if (existing?.enabled && existing.entitled) {
          nextState = readiness.operationalState === 'degraded' ? 'degraded' : 'operational';
        }
      } else if (input.action === 'entitle') {
        entitled = input.entitled !== false;
      } else if (input.action === 'enable') {
        if (!entitled && input.entitled !== true) {
          throw new FeatureLifecycleError(
            'INVALID_TRANSITION',
            `Feature '${featureId}' must be entitled before it can be enabled.`,
            409
          );
        }
        entitled = true;
        enabled = true;
        suspendedReason = null;
        if (readiness.operationalState === 'degraded') {
          nextState = 'degraded';
          degradedReason = readiness.externalDependencies
            .filter(d => d.status === 'unconfigured')
            .map(d => d.label)
            .join('; ');
        } else if (readiness.operationalState === 'operational') {
          nextState = 'operational';
          degradedReason = null;
        }
      } else if (input.action === 'mark_operational') {
        if (readiness.operationalState === 'degraded') {
          nextState = 'degraded';
          degradedReason = 'External dependency configuration is incomplete.';
        } else {
          nextState = 'operational';
          degradedReason = null;
        }
        entitled = true;
        enabled = true;
      } else if (input.action === 'mark_degraded') {
        enabled = existing?.enabled ?? true;
        degradedReason = input.reason || 'External provider degraded';
      } else if (input.action === 'suspend') {
        enabled = false;
        suspendedReason = input.reason || 'Suspended by administrator';
      } else if (input.action === 'disable') {
        enabled = false;
        suspendedReason = input.reason || null;
      } else if (input.action === 'deprovision') {
        entitled = false;
        enabled = false;
        suspendedReason = input.reason || 'Deprovisioned; historical tenant records preserved read-locked.';
      }

      const evidence = [
        `registry:${readiness.registryReady}`,
        `migrations:${readiness.migrationsVerified}`,
        `routes:${readiness.routesVerified}`,
        `auth:${readiness.authorizationVerified}`,
        ...(this.f0ScmeBoundary ? ['f0_scme_boundary:verified'] : [])
      ];

      const upsertRes = await client.query<Record<string, unknown>>(
        `INSERT INTO production.instance_feature_states (
           tenant_id, application_instance_id, feature_id, school_id,
           template_id, template_version, lifecycle_state, entitled, enabled,
           config_json, config_version, dependency_snapshot, readiness_evidence,
           degraded_reason, suspended_reason,
           installed_at, configured_at, activated_at, updated_at
         ) VALUES (
           $1, $2, $3, $4,
           $5, $6, $7, $8, $9,
           $10::jsonb, $11, $12::text[], $13::text[],
           $14, $15,
           CASE WHEN $7 IN ('installed','configured','entitled','enabled','operational','degraded') THEN COALESCE($16::timestamptz, now()) ELSE $16::timestamptz END,
           CASE WHEN $7 IN ('configured','entitled','enabled','operational','degraded') THEN COALESCE($17::timestamptz, now()) ELSE $17::timestamptz END,
           CASE WHEN $7 IN ('enabled','operational') THEN COALESCE($18::timestamptz, now()) ELSE $18::timestamptz END,
           now()
         )
         ON CONFLICT (tenant_id, application_instance_id, feature_id) DO UPDATE SET
           template_version = EXCLUDED.template_version,
           lifecycle_state = EXCLUDED.lifecycle_state,
           entitled = EXCLUDED.entitled,
           enabled = EXCLUDED.enabled,
           config_json = EXCLUDED.config_json,
           config_version = EXCLUDED.config_version,
           dependency_snapshot = EXCLUDED.dependency_snapshot,
           readiness_evidence = EXCLUDED.readiness_evidence,
           degraded_reason = EXCLUDED.degraded_reason,
           suspended_reason = EXCLUDED.suspended_reason,
           installed_at = COALESCE(production.instance_feature_states.installed_at, EXCLUDED.installed_at),
           configured_at = CASE WHEN EXCLUDED.lifecycle_state IN ('configured','enabled','operational') THEN now() ELSE production.instance_feature_states.configured_at END,
           activated_at = CASE WHEN EXCLUDED.lifecycle_state IN ('enabled','operational') THEN now() ELSE production.instance_feature_states.activated_at END,
           updated_at = now()
         RETURNING *`,
        [
          effectiveTenantId,
          input.applicationInstanceId,
          featureId,
          input.schoolId ?? existing?.schoolId ?? null,
          catalog.templateId,
          input.templateVersion || existing?.templateVersion || catalog.templateVersion,
          nextState,
          entitled,
          enabled,
          JSON.stringify(nextConfig),
          nextConfigVersion,
          ['feat_school_administration_identity'],
          evidence,
          degradedReason,
          suspendedReason,
          existing?.installedAt ?? null,
          existing?.configuredAt ?? null,
          existing?.activatedAt ?? null
        ]
      );

      await client.query(
        `INSERT INTO production.instance_feature_events (
           tenant_id, application_instance_id, feature_id,
           from_state, to_state, action, actor_user_id, reason, metadata
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
        [
          effectiveTenantId,
          input.applicationInstanceId,
          featureId,
          existing?.lifecycleState ?? null,
          nextState,
          input.action,
          principal.userId ?? null,
          input.reason ?? null,
          JSON.stringify({ configVersion: nextConfigVersion, operationalState: readiness.operationalState })
        ]
      );

      return mapStateRow(upsertRes.rows[0]);
    };

    return principal.role === 'super_admin'
      ? withControlPlaneTransaction(this.pool, principal, runTx)
      : withTenantTransaction(this.pool, principal, runTx);
  }

  /**
   * Provisions an independent subset of the 5 reusable features for a school instance
   * (e.g. School A = Remedial only, School B = CBT only, School C = AI + Bursary + Parent Hub).
   */
  async provisionFeatureBundleForInstance(
    principal: VerifiedTenantPrincipal,
    input: {
      tenantId: string;
      applicationInstanceId: string;
      schoolId?: string | null;
      selectedFeatures: ReusableFeatureId[];
      featureSettings?: Partial<Record<ReusableFeatureId, unknown>>;
    }
  ): Promise<InstanceFeatureRecord[]> {
    const unique = [...new Set(input.selectedFeatures)];
    if (unique.length === 0) {
      throw new FeatureLifecycleError('VALIDATION_ERROR', 'Select at least one reusable feature or identity core.', 400);
    }
    const provisioned: InstanceFeatureRecord[] = [];
    for (const featureId of unique) {
      if (!REUSABLE_FEATURE_IDS.includes(featureId)) {
        throw new FeatureLifecycleError('UNKNOWN_FEATURE', `Unsupported feature '${featureId}'.`, 400);
      }
      await this.transitionFeature(principal, {
        tenantId: input.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        schoolId: input.schoolId,
        featureId,
        action: 'install',
        entitled: true
      });
      await this.transitionFeature(principal, {
        tenantId: input.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        schoolId: input.schoolId,
        featureId,
        action: 'configure',
        settings: input.featureSettings?.[featureId] ?? REUSABLE_FEATURE_CATALOG[featureId].defaultSettings
      });
      const active = await this.transitionFeature(principal, {
        tenantId: input.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        schoolId: input.schoolId,
        featureId,
        action: 'enable',
        entitled: true
      });
      provisioned.push(active);
    }
    return provisioned;
  }
}
