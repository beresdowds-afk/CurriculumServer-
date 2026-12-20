/**
 * CFIPRE Real API Capability Registration & Express Route Verifier
 *
 * Replaces manifest-only `def.apiPrefixes.length > 0` checks with genuine
 * verification against:
 *  1. PRODUCTION_CAPABILITIES (server/capabilities/productionCapabilityRegistry.ts)
 *  2. Optional live Express Router / Application stack inspection
 *
 * Verifies:
 *  - Every declared F0–F15 and F15-child API prefix maps to real registered route patterns
 *  - HTTP methods are present
 *  - Authentication, RBAC / permission enforcement, and tenant scoping metadata exist
 *  - Produces a complete API Capability Coverage Report for auditing & CI
 */

import {
  CAMPUS_LOGISTICS_SUB_CAPABILITIES,
  CFIPRE_15_FEATURE_INVENTORY
} from './canonical15FeatureManifest';
import {
  PRODUCTION_CAPABILITIES,
  type CapabilityRegistration
} from '../capabilities/productionCapabilityRegistry';
import type {
  CampusLogisticsCapabilityId,
  CfipreApiCapabilityVerificationItem,
  CfipreCanonicalId
} from '../../packages/shared-types/src/cfipre';

export interface ExpressStackInspectable {
  readonly _router?: { readonly stack?: readonly unknown[] };
  readonly stack?: readonly unknown[];
}

export interface ApiCapabilityCoverageReport {
  readonly generatedAt: string;
  readonly totalRegisteredCapabilities: number;
  readonly totalDeclaredPrefixes: number;
  readonly verifiedPrefixes: number;
  readonly unverifiedPrefixes: number;
  readonly allVerified: boolean;
  readonly items: readonly CfipreApiCapabilityVerificationItem[];
}

function normalizeToV1Relative(prefix: string): string {
  const trimmed = prefix.trim();
  if (trimmed.startsWith('/api/v1/')) {
    return trimmed.slice('/api/v1'.length); // e.g. /school-admin
  }
  if (trimmed.startsWith('/api/')) {
    return trimmed.slice('/api'.length); // e.g. /ai/exam-builder
  }
  return trimmed;
}

/**
 * Matches a declared feature API prefix against registered PRODUCTION_CAPABILITIES route specs.
 * Handles both exact RegExp patterns (e.g. /^\/hr(?:\/.*)?$/) and nested route paths.
 */
function capabilityMatchesPrefix(
  capability: CapabilityRegistration,
  declaredPrefix: string
): { matched: boolean; methods: string[] } {
  const rel = normalizeToV1Relative(declaredPrefix);
  const relNoLead = rel.replace(/^\/+/, '');
  const methods = new Set<string>();

  for (const route of capability.routes) {
    const src = route.path.source;
    // Test canonical sample URLs under the prefix OR inspect normalized pattern literal
    const probePaths = [
      rel,
      `${rel}/`,
      `${rel}/status`,
      `${rel}/test-id`,
      `${rel}/test-id/status`,
      declaredPrefix,
      `${declaredPrefix}/status`
    ];
    const directRegexMatch = probePaths.some(p => route.path.test(p));
    const escapedRel = relNoLead.replace(/\//g, '\\/');
    const sourceContainsPrefix =
      src.includes(escapedRel) ||
      src.includes(relNoLead);

    if (directRegexMatch || sourceContainsPrefix) {
      methods.add(route.method);
    }
  }

  return { matched: methods.size > 0, methods: [...methods].sort() };
}

/**
 * Extracts mounted Express route paths/regex sources from an Express app or router if provided.
 */
function extractMountedExpressSources(appOrRouter?: ExpressStackInspectable): string[] {
  if (!appOrRouter) return [];
  const stack = appOrRouter._router?.stack ?? appOrRouter.stack;
  if (!Array.isArray(stack)) return [];

  const collected: string[] = [];
  const visit = (layers: readonly unknown[], prefix: string): void => {
    for (const raw of layers) {
      const layer = raw as {
        route?: { path?: string | string[] };
        regexp?: RegExp;
        handle?: { stack?: readonly unknown[] };
      };
      if (layer.route?.path) {
        const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
        for (const p of paths) {
          collected.push(`${prefix}${p}`);
        }
      } else if (layer.handle?.stack && Array.isArray(layer.handle.stack)) {
        const regSrc = layer.regexp?.source ?? '';
        collected.push(`${prefix}${regSrc}`);
        visit(layer.handle.stack, prefix);
      }
    }
  };
  visit(stack, '');
  return collected;
}

export function verifyDeclaredApiPrefix(input: {
  featureId: string;
  subCapabilityId?: CampusLogisticsCapabilityId;
  declaredPrefix: string;
  mountedSources?: readonly string[];
  capabilities?: readonly CapabilityRegistration[];
}): CfipreApiCapabilityVerificationItem {
  const caps = input.capabilities ?? PRODUCTION_CAPABILITIES;
  const matchedCapIds: string[] = [];
  const methods = new Set<string>();
  let authProtected = false;
  let rbacProtected = false;
  let tenantScoped = false;

  for (const cap of caps) {
    const match = capabilityMatchesPrefix(cap, input.declaredPrefix);
    if (match.matched) {
      matchedCapIds.push(cap.id);
      match.methods.forEach(m => methods.add(m));
      if (cap.authentication !== 'none') {
        authProtected = true;
      }
      if (
        (cap.authorization.permissions && cap.authorization.permissions.length > 0) ||
        Boolean(cap.authorization.rule)
      ) {
        rbacProtected = true;
      }
      if (cap.tenantContext !== 'none') {
        tenantScoped = true;
      }
    }
  }

  let mountedInRouter: boolean | null = null;
  if (input.mountedSources && input.mountedSources.length > 0) {
    const rel = normalizeToV1Relative(input.declaredPrefix);
    const segment = rel.replace(/^\/+/, '').split('/')[0] ?? '';
    mountedInRouter = input.mountedSources.some(
      src => src.includes(rel) || src.includes(input.declaredPrefix) || (segment.length > 0 && src.includes(segment))
    );
  }

  const verified = matchedCapIds.length > 0 && methods.size > 0 && (mountedInRouter !== false);
  const detail = verified
    ? `Prefix '${input.declaredPrefix}' verified against ${matchedCapIds.length} capability registration(s) [${matchedCapIds.slice(0, 3).join(', ')}] with methods [${[...methods].join(', ')}].`
    : `Prefix '${input.declaredPrefix}' has NO matching registered API capability in PRODUCTION_CAPABILITIES${mountedInRouter === false ? ' and was not found in mounted Express router' : ''}.`;

  return {
    featureId: input.featureId,
    ...(input.subCapabilityId ? { subCapabilityId: input.subCapabilityId } : {}),
    declaredPrefix: input.declaredPrefix,
    matchedCapabilityIds: matchedCapIds,
    matchedMethods: [...methods].sort(),
    authProtected,
    rbacProtected,
    tenantScoped,
    mountedInRouter,
    verified,
    detail
  };
}

export function verifyFeatureApiCapabilities(
  featureId: CfipreCanonicalId,
  options?: {
    subCapabilityIds?: readonly CampusLogisticsCapabilityId[];
    expressApp?: ExpressStackInspectable;
    capabilities?: readonly CapabilityRegistration[];
    simulatedMissingPrefixes?: readonly string[];
  }
): CfipreApiCapabilityVerificationItem[] {
  const def = CFIPRE_15_FEATURE_INVENTORY.find(f => f.featureId === featureId);
  if (!def) return [];

  const mountedSources = extractMountedExpressSources(options?.expressApp);
  const missingSet = new Set(options?.simulatedMissingPrefixes ?? []);
  const results: CfipreApiCapabilityVerificationItem[] = [];

  for (const prefix of def.apiPrefixes) {
    if (missingSet.has(prefix)) {
      results.push({
        featureId,
        declaredPrefix: prefix,
        matchedCapabilityIds: [],
        matchedMethods: [],
        authProtected: false,
        rbacProtected: false,
        tenantScoped: false,
        mountedInRouter: false,
        verified: false,
        detail: `Prefix '${prefix}' explicitly marked missing in verification probe.`
      });
      continue;
    }
    results.push(
      verifyDeclaredApiPrefix({
        featureId,
        declaredPrefix: prefix,
        mountedSources: mountedSources.length > 0 ? mountedSources : undefined,
        capabilities: options?.capabilities
      })
    );
  }

  if (featureId === 'campus_logistics' && options?.subCapabilityIds) {
    for (const capId of options.subCapabilityIds) {
      const subDef = CAMPUS_LOGISTICS_SUB_CAPABILITIES.find(s => s.capabilityId === capId);
      if (!subDef) continue;
      for (const prefix of subDef.apiPrefixes) {
        results.push(
          verifyDeclaredApiPrefix({
            featureId,
            subCapabilityId: capId,
            declaredPrefix: prefix,
            mountedSources: mountedSources.length > 0 ? mountedSources : undefined,
            capabilities: options?.capabilities
          })
        );
      }
    }
  }

  return results;
}

export function generateApiCapabilityCoverageReport(options?: {
  expressApp?: ExpressStackInspectable;
  capabilities?: readonly CapabilityRegistration[];
}): ApiCapabilityCoverageReport {
  const items: CfipreApiCapabilityVerificationItem[] = [];
  for (const feature of CFIPRE_15_FEATURE_INVENTORY) {
    items.push(
      ...verifyFeatureApiCapabilities(feature.featureId, {
        subCapabilityIds:
          feature.featureId === 'campus_logistics'
            ? CAMPUS_LOGISTICS_SUB_CAPABILITIES.map(s => s.capabilityId)
            : undefined,
        expressApp: options?.expressApp,
        capabilities: options?.capabilities
      })
    );
  }

  const verifiedPrefixes = items.filter(i => i.verified).length;
  const unverifiedPrefixes = items.length - verifiedPrefixes;

  return {
    generatedAt: new Date().toISOString(),
    totalRegisteredCapabilities: (options?.capabilities ?? PRODUCTION_CAPABILITIES).length,
    totalDeclaredPrefixes: items.length,
    verifiedPrefixes,
    unverifiedPrefixes,
    allVerified: unverifiedPrefixes === 0,
    items
  };
}
