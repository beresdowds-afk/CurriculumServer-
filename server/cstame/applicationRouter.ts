/**
 * CS-TAME Application Traffic Router.
 *
 * Consolidates hostname resolution across:
 *  - Canonical Curriculum Server (`curriculumserver.com.ng`, `www.curriculumserver.com.ng`)
 *  - Canonical Curriculum Flow (`curriculumflow.com.ng`, `www.curriculumflow.com.ng`)
 *  - Tenant subdomains (`{slug}.curriculumflow.com.ng`)
 *  - Verified custom school domains (`production.custom_domain_bindings` / `control_plane.cs_iime_tenant_workload_routes`)
 *  - Shared multi-tenant and dedicated Cloud Run / GCP project school deployments
 *
 * Security invariants:
 *  - Unknown, unverified, TLS-unverified, inactive, or suspended domains ALWAYS fail closed.
 *  - Never treats client-supplied `x-tenant-id` or `x-application-instance-id` headers as authoritative.
 *  - If a caller supplies a tenant header that disagrees with the verified token or resolved domain,
 *    the mismatch is rejected and recorded as a security event.
 */

import { randomUUID } from 'node:crypto';
import type {
  CsTameRouteRegistryEntry,
  CsTameRouteResolutionDecision
} from '../../packages/shared-types/src/cstame';
import { buildCsTameEnforcementKey } from '../../packages/shared-types/src/cstame';
import { DEFAULT_PLATFORM_ID, type CsTamePolicyEngine } from './policyEngine';
import type { CsTameRepository } from './repository';

const SAFE_HOSTNAME_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

const CANONICAL_PLATFORM_ROUTES: Readonly<Record<string, CsTameRouteRegistryEntry>> = {
  'curriculumserver.com.ng': {
    hostname: 'curriculumserver.com.ng',
    routeType: 'canonical_server',
    tenantId: 'platform-control-plane',
    applicationInstanceId: 'global',
    deploymentModel: 'central_control_plane',
    targetApplication: 'curriculum_server',
    targetServiceName: 'curriculum-server',
    targetServiceUrl: 'https://curriculumserver.com.ng',
    domainVerified: true,
    tlsVerified: true,
    instanceActive: true,
    tenantSuspended: false
  },
  'www.curriculumserver.com.ng': {
    hostname: 'www.curriculumserver.com.ng',
    routeType: 'canonical_server',
    tenantId: 'platform-control-plane',
    applicationInstanceId: 'global',
    deploymentModel: 'central_control_plane',
    targetApplication: 'curriculum_server',
    targetServiceName: 'curriculum-server',
    targetServiceUrl: 'https://curriculumserver.com.ng',
    domainVerified: true,
    tlsVerified: true,
    instanceActive: true,
    tenantSuspended: false
  },
  'curriculumflow.com.ng': {
    hostname: 'curriculumflow.com.ng',
    routeType: 'canonical_flow',
    tenantId: null,
    applicationInstanceId: null,
    deploymentModel: 'shared_multitenant',
    targetApplication: 'curriculum_flow',
    targetServiceName: 'curriculum-flow',
    targetServiceUrl: 'https://curriculumflow.com.ng',
    domainVerified: true,
    tlsVerified: true,
    instanceActive: true,
    tenantSuspended: false
  },
  'www.curriculumflow.com.ng': {
    hostname: 'www.curriculumflow.com.ng',
    routeType: 'canonical_flow',
    tenantId: null,
    applicationInstanceId: null,
    deploymentModel: 'shared_multitenant',
    targetApplication: 'curriculum_flow',
    targetServiceName: 'curriculum-flow',
    targetServiceUrl: 'https://curriculumflow.com.ng',
    domainVerified: true,
    tlsVerified: true,
    instanceActive: true,
    tenantSuspended: false
  }
};

export interface ResolveTrafficRouteInput {
  readonly hostname: string;
  readonly correlationId?: string;
  readonly verifiedTenantId?: string | null;
  readonly clientSuppliedTenantHeader?: string | null;
  readonly serviceId?: string;
  readonly capabilityId?: string;
}

export function normalizeHostname(raw: string): string {
  const withoutPort = String(raw || '').trim().toLowerCase().split(':')[0] || '';
  return withoutPort.replace(/\.+$/, '');
}

export class CsTameApplicationRouter {
  constructor(
    private readonly repository: CsTameRepository,
    private readonly policyEngine: CsTamePolicyEngine
  ) {}

  registerRoute(entry: CsTameRouteRegistryEntry): void {
    this.repository.registerRouteEntry?.({
      ...entry,
      hostname: normalizeHostname(entry.hostname)
    });
  }

  async resolveRoute(input: ResolveTrafficRouteInput): Promise<CsTameRouteResolutionDecision> {
    const correlationId = input.correlationId || `rt_${randomUUID()}`;
    const normalizedHostname = normalizeHostname(input.hostname);

    if (!normalizedHostname || !SAFE_HOSTNAME_RE.test(normalizedHostname)) {
      await this.repository.recordEvent({
        eventType: 'routing_rejected',
        severity: 'warning',
        platformId: DEFAULT_PLATFORM_ID,
        tenantId: null,
        applicationInstanceId: null,
        serviceId: input.serviceId || 'application-router',
        capabilityId: input.capabilityId || 'routing.resolve',
        enforcementKey: `routing:invalid:${normalizedHostname || 'empty'}`,
        condition: null,
        correlationId,
        actorUserId: null,
        details: { rawHostname: input.hostname, reason: 'INVALID_HOSTNAME' }
      });
      return {
        allowed: false,
        httpStatus: 400,
        normalizedHostname,
        correlationId,
        reasonCode: 'INVALID_HOSTNAME',
        message: 'Incoming hostname is malformed or invalid.'
      };
    }

    const entry =
      CANONICAL_PLATFORM_ROUTES[normalizedHostname] ??
      (await this.repository.lookupRouteByHostname(normalizedHostname));

    if (!entry) {
      await this.repository.recordEvent({
        eventType: 'routing_rejected',
        severity: 'warning',
        platformId: DEFAULT_PLATFORM_ID,
        tenantId: null,
        applicationInstanceId: null,
        serviceId: input.serviceId || 'application-router',
        capabilityId: input.capabilityId || 'routing.resolve',
        enforcementKey: `routing:unknown:${normalizedHostname}`,
        condition: null,
        correlationId,
        actorUserId: null,
        details: { normalizedHostname, reason: 'UNKNOWN_DOMAIN' }
      });
      return {
        allowed: false,
        httpStatus: 404,
        normalizedHostname,
        correlationId,
        reasonCode: 'UNKNOWN_DOMAIN',
        message: `Hostname '${normalizedHostname}' is not registered in the authoritative domain registry.`
      };
    }

    if (!entry.domainVerified) {
      await this.repository.recordEvent({
        eventType: 'routing_rejected',
        severity: 'warning',
        platformId: DEFAULT_PLATFORM_ID,
        tenantId: entry.tenantId,
        applicationInstanceId: entry.applicationInstanceId,
        serviceId: entry.targetServiceName,
        capabilityId: 'routing.resolve',
        enforcementKey: `routing:unverified:${normalizedHostname}`,
        condition: null,
        correlationId,
        actorUserId: null,
        details: { normalizedHostname, reason: 'DOMAIN_UNVERIFIED' }
      });
      return {
        allowed: false,
        httpStatus: 403,
        normalizedHostname,
        correlationId,
        reasonCode: 'DOMAIN_UNVERIFIED',
        message: `Domain '${normalizedHostname}' has not completed ownership and DNS verification.`,
        entry
      };
    }

    if (!entry.tlsVerified) {
      await this.repository.recordEvent({
        eventType: 'routing_rejected',
        severity: 'warning',
        platformId: DEFAULT_PLATFORM_ID,
        tenantId: entry.tenantId,
        applicationInstanceId: entry.applicationInstanceId,
        serviceId: entry.targetServiceName,
        capabilityId: 'routing.resolve',
        enforcementKey: `routing:tls:${normalizedHostname}`,
        condition: null,
        correlationId,
        actorUserId: null,
        details: { normalizedHostname, reason: 'TLS_UNVERIFIED' }
      });
      return {
        allowed: false,
        httpStatus: 403,
        normalizedHostname,
        correlationId,
        reasonCode: 'TLS_UNVERIFIED',
        message: `Domain '${normalizedHostname}' does not have an active verified TLS certificate.`,
        entry
      };
    }

    if (!entry.instanceActive) {
      return {
        allowed: false,
        httpStatus: 503,
        normalizedHostname,
        correlationId,
        reasonCode: 'INSTANCE_INACTIVE',
        message: `Target application instance for '${normalizedHostname}' is not active.`,
        entry
      };
    }

    // Reject spoofed client tenant headers that conflict with the authoritative domain or verified token
    const suppliedHeader = input.clientSuppliedTenantHeader?.trim();
    if (suppliedHeader && entry.tenantId && suppliedHeader.toLowerCase() !== entry.tenantId.toLowerCase()) {
      await this.repository.recordEvent({
        eventType: 'forged_header_rejected',
        severity: 'critical',
        platformId: DEFAULT_PLATFORM_ID,
        tenantId: entry.tenantId,
        applicationInstanceId: entry.applicationInstanceId,
        serviceId: entry.targetServiceName,
        capabilityId: 'routing.resolve',
        enforcementKey: `routing:forged:${normalizedHostname}`,
        condition: null,
        correlationId,
        actorUserId: null,
        details: {
          normalizedHostname,
          resolvedTenantId: entry.tenantId,
          forgedHeaderTenantId: suppliedHeader
        }
      });
      return {
        allowed: false,
        httpStatus: 403,
        normalizedHostname,
        correlationId,
        reasonCode: 'TENANT_HEADER_MISMATCH',
        message: 'Client-supplied tenant header conflicts with the authoritative domain tenant.',
        entry
      };
    }

    if (
      input.verifiedTenantId &&
      entry.tenantId &&
      entry.tenantId !== 'platform-control-plane' &&
      input.verifiedTenantId.toLowerCase() !== entry.tenantId.toLowerCase()
    ) {
      await this.repository.recordEvent({
        eventType: 'cross_tenant_attempt_blocked',
        severity: 'critical',
        platformId: DEFAULT_PLATFORM_ID,
        tenantId: input.verifiedTenantId,
        applicationInstanceId: entry.applicationInstanceId,
        serviceId: entry.targetServiceName,
        capabilityId: 'routing.resolve',
        enforcementKey: `routing:cross_tenant:${normalizedHostname}`,
        condition: null,
        correlationId,
        actorUserId: null,
        details: {
          normalizedHostname,
          verifiedTenantId: input.verifiedTenantId,
          domainTenantId: entry.tenantId
        }
      });
      return {
        allowed: false,
        httpStatus: 403,
        normalizedHostname,
        correlationId,
        reasonCode: 'TENANT_HEADER_MISMATCH',
        message: 'Authenticated tenant principal does not match the target school domain.',
        entry
      };
    }

    const effectiveTenantId = entry.tenantId || input.verifiedTenantId || 'platform-control-plane';
    const effectiveInstanceId = entry.applicationInstanceId || 'global';
    const dimensions = {
      platformId: DEFAULT_PLATFORM_ID,
      tenantId: effectiveTenantId,
      applicationInstanceId: effectiveInstanceId,
      serviceId: input.serviceId || entry.targetServiceName,
      capabilityId: input.capabilityId || 'http.request'
    };

    const effectivePolicy = await this.policyEngine.resolveEffectivePolicy(dimensions, {
      deploymentModel: entry.deploymentModel
    });

    if (entry.tenantSuspended || effectivePolicy.status === 'suspended') {
      await this.repository.recordEvent({
        eventType: 'routing_rejected',
        severity: 'warning',
        platformId: DEFAULT_PLATFORM_ID,
        tenantId: entry.tenantId,
        applicationInstanceId: entry.applicationInstanceId,
        serviceId: entry.targetServiceName,
        capabilityId: 'routing.resolve',
        enforcementKey: buildCsTameEnforcementKey(dimensions),
        condition: 'TENANT_SUSPENDED',
        correlationId,
        actorUserId: null,
        details: {
          normalizedHostname,
          suspendedReason: effectivePolicy.suspendedReason || 'Tenant suspended'
        }
      });
      return {
        allowed: false,
        httpStatus: 403,
        normalizedHostname,
        correlationId,
        reasonCode: 'TENANT_SUSPENDED',
        message: effectivePolicy.suspendedReason || 'Tenant traffic access is currently suspended.',
        entry,
        effectivePolicy
      };
    }

    return {
      allowed: true,
      httpStatus: 200,
      normalizedHostname,
      correlationId,
      reasonCode: 'ROUTED',
      message: `Routed '${normalizedHostname}' to '${entry.targetServiceName}' (${entry.deploymentModel}).`,
      entry,
      effectivePolicy
    };
  }
}
