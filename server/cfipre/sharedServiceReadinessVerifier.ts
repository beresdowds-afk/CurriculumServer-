/**
 * CFIPRE 9-State Shared-Service Readiness Verifier
 *
 * Replaces coarse static boolean classification with explicit 9-state operational
 * verification across all 10 platform-owned Central Shared Services:
 *   1. not_implemented
 *   2. planned_deferred
 *   3. implemented
 *   4. internally_operational
 *   5. provider_credentials_configured
 *   6. connectivity_verified
 *   7. production_operational
 *   8. degraded
 *   9. unavailable
 *
 * Architectural & Security Guarantees:
 *  - NEVER reads, logs, or returns raw secret values — inspects only boolean presence /
 *    configuration health probes.
 *  - Static catalog declarations NEVER override a failing live/injected health or connectivity probe.
 *  - `central_vehicle_tracking` remains honestly `planned_deferred` unless real implementation +
 *    probe verification supersedes it.
 */

import {
  CANONICAL_CENTRAL_SERVICE_IDS,
  type CanonicalCentralServiceId
} from '../../packages/shared-types/src/canonicalSchoolFeatureArchitecture';
import type { CfipreSharedServiceOperationalState } from '../../packages/shared-types/src/cfipre';
import { getCanonicalCentralServiceDefinition } from '../../src/data/canonicalSchoolFeatureCatalog';

export interface SharedServiceProbeSnapshot {
  readonly implemented?: boolean;
  readonly internalHealthOk?: boolean;
  readonly providerCredentialsConfigured?: boolean;
  readonly connectivityVerified?: boolean;
  readonly productionVerified?: boolean;
  readonly degraded?: boolean;
  readonly unavailable?: boolean;
  readonly detail?: string;
}

export interface SharedServiceVerificationResult {
  readonly serviceId: CanonicalCentralServiceId;
  readonly displayName: string;
  readonly operationalState: CfipreSharedServiceOperationalState;
  /** Coarse 4-state projection kept strictly synchronized with operationalState for legacy consumers. */
  readonly legacyStatus: 'available' | 'degraded' | 'unavailable' | 'planned_deferred';
  readonly requiresExternalProvider: boolean;
  readonly internalHealthOk: boolean;
  readonly providerCredentialsConfigured: boolean;
  readonly connectivityVerified: boolean;
  readonly secretExposurePrevented: true;
  readonly requiredConfigEnvKeys: readonly string[];
  readonly configuredEnvKeyNames: readonly string[];
  readonly missingEnvKeyNames: readonly string[];
  readonly probeSummary: string;
  readonly honestLimitationNote?: string;
}

interface ServiceProbeDescriptor {
  readonly requiresExternalProvider: boolean;
  readonly envPresenceGroups: readonly (readonly string[])[];
}

/**
 * Env key presence indicators (boolean presence ONLY; values are NEVER read or echoed).
 * Each inner array represents an OR-group where at least one key satisfies that requirement.
 */
const SERVICE_ENV_DESCRIPTORS: Readonly<Record<CanonicalCentralServiceId, ServiceProbeDescriptor>> = {
  central_iam: {
    requiresExternalProvider: false,
    envPresenceGroups: [['CONTROL_PLANE_SECRET', 'JWT_SECRET']]
  },
  central_curriculum: {
    requiresExternalProvider: false,
    envPresenceGroups: []
  },
  central_textbooks: {
    requiresExternalProvider: false,
    envPresenceGroups: []
  },
  central_ai_gateway: {
    requiresExternalProvider: true,
    envPresenceGroups: [['GEMINI_API_KEY', 'VERTEX_AI_PROJECT_ID', 'GOOGLE_CLOUD_PROJECT']]
  },
  central_messaging: {
    requiresExternalProvider: true,
    envPresenceGroups: [['TERMII_API_KEY', 'SENDGRID_API_KEY', 'RESEND_API_KEY', 'SMTP_HOST', 'WHATSAPP_ACCESS_TOKEN']]
  },
  central_storage: {
    requiresExternalProvider: true,
    envPresenceGroups: [['GCS_STORAGE_BUCKET', 'GOOGLE_CLOUD_STORAGE_BUCKET', 'STORAGE_BUCKET', 'GOOGLE_CLOUD_PROJECT']]
  },
  central_payment_connectivity: {
    requiresExternalProvider: true,
    envPresenceGroups: [['PAYSTACK_SECRET_KEY', 'FLUTTERWAVE_SECRET_KEY', 'MONNIFY_API_KEY']]
  },
  central_custom_domain_whitelabel: {
    requiresExternalProvider: true,
    envPresenceGroups: [['DOMAIN_REGISTRAR_PROVIDER', 'CLOUDFLARE_API_TOKEN', 'GCP_CLOUD_DNS_PROJECT', 'GOOGLE_CLOUD_PROJECT']]
  },
  central_hybrid_edge_sync: {
    requiresExternalProvider: false,
    envPresenceGroups: []
  },
  central_vehicle_tracking: {
    requiresExternalProvider: true,
    envPresenceGroups: [['VEHICLE_TRACKING_PROVIDER_KEY', 'GPS_TELEMETRY_WEBHOOK_SECRET']]
  }
};

function hasNonEmptyEnvKey(env: NodeJS.ProcessEnv, key: string): boolean {
  const val = env[key];
  return typeof val === 'string' && val.trim().length > 0;
}

export function mapOperationalStateToLegacyStatus(
  state: CfipreSharedServiceOperationalState
): 'available' | 'degraded' | 'unavailable' | 'planned_deferred' {
  switch (state) {
    case 'production_operational':
    case 'connectivity_verified':
    case 'provider_credentials_configured':
    case 'internally_operational':
      return 'available';
    case 'degraded':
    case 'implemented':
      return 'degraded';
    case 'planned_deferred':
      return 'planned_deferred';
    case 'not_implemented':
    case 'unavailable':
    default:
      return 'unavailable';
  }
}

export function verifySharedServiceReadiness(
  serviceId: CanonicalCentralServiceId,
  options?: {
    env?: NodeJS.ProcessEnv;
    probe?: SharedServiceProbeSnapshot;
    forcedUnavailable?: boolean;
    forcedDegraded?: boolean;
  }
): SharedServiceVerificationResult {
  const env = options?.env ?? process.env;
  const def = getCanonicalCentralServiceDefinition(serviceId);
  const descriptor = SERVICE_ENV_DESCRIPTORS[serviceId];
  const probe = options?.probe;

  const configuredEnvKeyNames: string[] = [];
  const missingEnvKeyNames: string[] = [];

  for (const group of descriptor.envPresenceGroups) {
    const presentInGroup = group.filter(key => hasNonEmptyEnvKey(env, key));
    if (presentInGroup.length > 0) {
      configuredEnvKeyNames.push(...presentInGroup);
    } else {
      missingEnvKeyNames.push(group.join(' | '));
    }
  }

  const envCredentialsPresent =
    descriptor.envPresenceGroups.length === 0 || missingEnvKeyNames.length === 0;
  const providerCredentialsConfigured =
    probe?.providerCredentialsConfigured !== undefined
      ? probe.providerCredentialsConfigured
      : descriptor.requiresExternalProvider
        ? envCredentialsPresent
        : true;

  const requiredConfigEnvKeys = descriptor.envPresenceGroups.flat();

  // 1. Explicit planned_deferred service (e.g. central_vehicle_tracking)
  if (!def) {
    return {
      serviceId,
      displayName: serviceId,
      operationalState: 'not_implemented',
      legacyStatus: 'unavailable',
      requiresExternalProvider: descriptor.requiresExternalProvider,
      internalHealthOk: false,
      providerCredentialsConfigured: false,
      connectivityVerified: false,
      secretExposurePrevented: true,
      requiredConfigEnvKeys,
      configuredEnvKeyNames,
      missingEnvKeyNames,
      probeSummary: `Service '${serviceId}' is not registered in the canonical catalog.`
    };
  }

  if (def.operationalStatus === 'planned_deferred' && probe?.implemented !== true) {
    return {
      serviceId,
      displayName: def.name,
      operationalState: 'planned_deferred',
      legacyStatus: 'planned_deferred',
      requiresExternalProvider: descriptor.requiresExternalProvider,
      internalHealthOk: false,
      providerCredentialsConfigured,
      connectivityVerified: false,
      secretExposurePrevented: true,
      requiredConfigEnvKeys,
      configuredEnvKeyNames,
      missingEnvKeyNames,
      probeSummary:
        probe?.detail ??
        `Service '${serviceId}' is explicitly planned_deferred (live provider integration not yet commissioned).`,
      honestLimitationNote: def.honestLimitationNote
    };
  }

  // 2. Explicit failure / unavailable probe overrides static catalog flags
  if (options?.forcedUnavailable || probe?.unavailable === true || probe?.internalHealthOk === false) {
    return {
      serviceId,
      displayName: def.name,
      operationalState: 'unavailable',
      legacyStatus: 'unavailable',
      requiresExternalProvider: descriptor.requiresExternalProvider,
      internalHealthOk: false,
      providerCredentialsConfigured,
      connectivityVerified: false,
      secretExposurePrevented: true,
      requiredConfigEnvKeys,
      configuredEnvKeyNames,
      missingEnvKeyNames,
      probeSummary:
        probe?.detail ??
        `Live/injected health probe reported '${serviceId}' unavailable (static declaration overridden).`,
      honestLimitationNote: def.honestLimitationNote
    };
  }

  // 3. Explicit degraded probe overrides static catalog flags
  if (options?.forcedDegraded || probe?.degraded === true) {
    return {
      serviceId,
      displayName: def.name,
      operationalState: 'degraded',
      legacyStatus: 'degraded',
      requiresExternalProvider: descriptor.requiresExternalProvider,
      internalHealthOk: true,
      providerCredentialsConfigured,
      connectivityVerified: Boolean(probe?.connectivityVerified),
      secretExposurePrevented: true,
      requiredConfigEnvKeys,
      configuredEnvKeyNames,
      missingEnvKeyNames,
      probeSummary:
        probe?.detail ??
        `Health probe reported '${serviceId}' operating in degraded mode.`,
      honestLimitationNote: def.honestLimitationNote
    };
  }

  // 4. Not implemented check
  if (probe?.implemented === false) {
    return {
      serviceId,
      displayName: def.name,
      operationalState: 'not_implemented',
      legacyStatus: 'unavailable',
      requiresExternalProvider: descriptor.requiresExternalProvider,
      internalHealthOk: false,
      providerCredentialsConfigured: false,
      connectivityVerified: false,
      secretExposurePrevented: true,
      requiredConfigEnvKeys,
      configuredEnvKeyNames,
      missingEnvKeyNames,
      probeSummary: probe.detail ?? `Service '${serviceId}' implementation probe failed.`,
      honestLimitationNote: def.honestLimitationNote
    };
  }

  const connectivityVerified = Boolean(probe?.connectivityVerified);
  const productionVerified = Boolean(probe?.productionVerified);

  // 5. Derive honest 9-state operational classification
  let operationalState: CfipreSharedServiceOperationalState;
  let probeSummary: string;

  if (!descriptor.requiresExternalProvider) {
    if (productionVerified && connectivityVerified) {
      operationalState = 'production_operational';
      probeSummary = `Internal service '${serviceId}' passed production operational & connectivity verification.`;
    } else if (connectivityVerified) {
      operationalState = 'connectivity_verified';
      probeSummary = `Internal service '${serviceId}' connectivity verified.`;
    } else {
      operationalState = 'internally_operational';
      probeSummary = `Internal service '${serviceId}' is implemented and internally operational (no external provider dependency).`;
    }
  } else {
    // External-provider-backed service: distinguish internal operational vs configured vs live verified!
    if (productionVerified && connectivityVerified && providerCredentialsConfigured) {
      operationalState = 'production_operational';
      probeSummary = `External-provider service '${serviceId}' has credentials configured and passed live production connectivity verification.`;
    } else if (connectivityVerified && providerCredentialsConfigured) {
      operationalState = 'connectivity_verified';
      probeSummary = `External-provider service '${serviceId}' credentials configured and external connectivity verified.`;
    } else if (providerCredentialsConfigured) {
      operationalState = 'provider_credentials_configured';
      probeSummary = `External-provider service '${serviceId}' has provider credentials present (live external connectivity probe not yet executed).`;
    } else {
      operationalState = 'internally_operational';
      probeSummary = `External-provider service '${serviceId}' is internally operational; external provider credentials [${missingEnvKeyNames.join(', ')}] are not configured in this environment.`;
    }
  }

  return {
    serviceId,
    displayName: def.name,
    operationalState,
    legacyStatus: mapOperationalStateToLegacyStatus(operationalState),
    requiresExternalProvider: descriptor.requiresExternalProvider,
    internalHealthOk: true,
    providerCredentialsConfigured,
    connectivityVerified,
    secretExposurePrevented: true,
    requiredConfigEnvKeys,
    configuredEnvKeyNames,
    missingEnvKeyNames,
    probeSummary: probe?.detail ?? probeSummary,
    honestLimitationNote: def.honestLimitationNote
  };
}

export function verifyAllSharedServicesReadiness(options?: {
  env?: NodeJS.ProcessEnv;
  probes?: Partial<Record<CanonicalCentralServiceId, SharedServiceProbeSnapshot>>;
  unavailableSharedServices?: readonly CanonicalCentralServiceId[];
  degradedSharedServices?: readonly CanonicalCentralServiceId[];
}): SharedServiceVerificationResult[] {
  const unavailableSet = new Set(options?.unavailableSharedServices ?? []);
  const degradedSet = new Set(options?.degradedSharedServices ?? []);

  return CANONICAL_CENTRAL_SERVICE_IDS.map(serviceId =>
    verifySharedServiceReadiness(serviceId, {
      env: options?.env,
      probe: options?.probes?.[serviceId],
      forcedUnavailable: unavailableSet.has(serviceId),
      forcedDegraded: degradedSet.has(serviceId)
    })
  );
}
