/**
 * CS-IIME Read-Only Infrastructure Discovery & Desired-vs-Observed Reconciliation Engine.
 *
 * Never infers infrastructure existence solely from application database records.
 * Persists provider-observed state into `cs_iime_resource_inventory` and classifies
 * every resource into: MISSING, COMPLIANT, NON_COMPLIANT, CONFLICTING, ORPHANED, or
 * OWNERSHIP_UNCERTAIN.
 */

import { randomUUID } from 'node:crypto';
import type {
  CsIimeDiscoveredResource,
  CsIimeProviderId,
  CsIimeReconciliationFinding,
  CsIimeReconciliationReport,
  CsIimeReconciliationStatus,
  CsIimeResourceType
} from '../../packages/shared-types/src/csiime';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import { sha256Hex, type CsIimeLedgerStore } from './ledgerRepository';
import type { CsIimeProviderAdapterRegistry } from './providerAdapters';

export interface DesiredResourceSpec {
  readonly provider: CsIimeProviderId;
  readonly resourceType: CsIimeResourceType;
  readonly resourceIdentifier: string;
  readonly projectId: string;
  readonly region: string;
  readonly tenantId: string | null;
  readonly expectedConfiguration: Record<string, unknown>;
}

export interface DiscoveryInspectionFailureRecord {
  readonly provider: CsIimeProviderId;
  readonly resourceType: CsIimeResourceType;
  readonly resourceIdentifier?: string;
  readonly projectId: string;
  readonly kind: 'INSPECTION_DENIED' | 'UNKNOWN';
  readonly message: string;
  readonly inspectedAt: string;
}

function classifyDiscoveryErrorKind(err: unknown): 'INSPECTION_DENIED' | 'UNKNOWN' {
  const msg = (err instanceof Error ? err.message : String(err ?? '')).toLowerCase();
  if (
    /\b401\b|\b403\b|permission[_\s-]?denied|unauthorized|forbidden|access[_\s-]?denied|insufficient\s+permission/.test(
      msg
    )
  ) {
    return 'INSPECTION_DENIED';
  }
  return 'UNKNOWN';
}

export class CsIimeDiscoveryService {
  private readonly lastInspectionFailures = new Map<string, DiscoveryInspectionFailureRecord>();

  constructor(
    private readonly ledger: CsIimeLedgerStore,
    private readonly adapters: CsIimeProviderAdapterRegistry
  ) {}

  /**
   * Read-only discovery across one or more target provider resources.
   * Updates `cs_iime_resource_inventory` with `provider_observed` evidence.
   * Records permission-denied or failed inspections separately so reconciliation
   * NEVER misclassifies an uninspectable resource as `MISSING`.
   */
  async discoverResources(
    input: {
      projectId: string;
      region: string;
      tenantId?: string | null;
      targets: readonly {
        provider: CsIimeProviderId;
        resourceType: CsIimeResourceType;
        resourceIdentifier?: string;
      }[];
      requestedBy: string;
    },
    principal?: VerifiedTenantPrincipal
  ): Promise<{
    discovered: CsIimeDiscoveredResource[];
    errors: {
      provider: CsIimeProviderId;
      resourceType: CsIimeResourceType;
      resourceIdentifier?: string;
      kind: 'INSPECTION_DENIED' | 'UNKNOWN';
      message: string;
    }[];
  }> {
    const discovered: CsIimeDiscoveredResource[] = [];
    const errors: {
      provider: CsIimeProviderId;
      resourceType: CsIimeResourceType;
      resourceIdentifier?: string;
      kind: 'INSPECTION_DENIED' | 'UNKNOWN';
      message: string;
    }[] = [];
    const inspectedAt = new Date().toISOString();

    for (const target of input.targets) {
      const targetKey = `${input.projectId}:${target.provider}:${target.resourceType}:${target.resourceIdentifier ?? '*'}`;
      const adapter = this.adapters.get(target.provider);
      if (!adapter) {
        const message = `No provider adapter registered for '${target.provider}'.`;
        this.lastInspectionFailures.set(targetKey, {
          provider: target.provider,
          resourceType: target.resourceType,
          resourceIdentifier: target.resourceIdentifier,
          projectId: input.projectId,
          kind: 'UNKNOWN',
          message,
          inspectedAt
        });
        errors.push({
          provider: target.provider,
          resourceType: target.resourceType,
          resourceIdentifier: target.resourceIdentifier,
          kind: 'UNKNOWN',
          message
        });
        continue;
      }
      try {
        const found = await adapter.discover({
          projectId: input.projectId,
          region: input.region,
          resourceType: target.resourceType,
          resourceIdentifier: target.resourceIdentifier,
          tenantId: input.tenantId ?? null
        });
        this.lastInspectionFailures.delete(targetKey);
        for (const res of found) {
          const saved = await this.ledger.upsertDiscoveredResource(res, null, principal);
          discovered.push(saved);
        }
      } catch (err: unknown) {
        const kind = classifyDiscoveryErrorKind(err);
        const message = err instanceof Error ? err.message : 'Discovery failed.';
        this.lastInspectionFailures.set(targetKey, {
          provider: target.provider,
          resourceType: target.resourceType,
          resourceIdentifier: target.resourceIdentifier,
          projectId: input.projectId,
          kind,
          message,
          inspectedAt
        });
        errors.push({
          provider: target.provider,
          resourceType: target.resourceType,
          resourceIdentifier: target.resourceIdentifier,
          kind,
          message
        });
      }
    }

    await this.ledger.appendAuditEvent({
      tenantId: input.tenantId ?? null,
      targetProjectId: input.projectId,
      requestedBy: input.requestedBy,
      executionIdentity: 'platform-admin-operator',
      action: 'infrastructure.discovery',
      verificationOutcome: errors.length === 0 ? 'passed' : 'failed',
      outcome: errors.length === 0 ? 'succeeded' : 'failed',
      details: {
        discoveredCount: discovered.length,
        errorCount: errors.length,
        permissionDeniedCount: errors.filter(e => e.kind === 'INSPECTION_DENIED').length
      }
    }, principal);

    return { discovered, errors };
  }

  /**
   * Reconciles desired resource specifications against provider-observed inventory.
   * Guarantees that resources whose discovery failed or was permission-denied are
   * classified as `INSPECTION_DENIED` or `UNKNOWN` — NEVER as `MISSING`.
   */
  async reconcile(
    input: {
      projectId: string;
      tenantId: string | null;
      desiredResources: readonly DesiredResourceSpec[];
      requestedBy: string;
      inspectionFailures?: readonly DiscoveryInspectionFailureRecord[];
    },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeReconciliationReport> {
    const observedAll = await this.ledger.listDiscoveredResources({ projectId: input.projectId }, principal);
    const observedByKey = new Map<string, CsIimeDiscoveredResource>();
    for (const obs of observedAll) {
      observedByKey.set(`${obs.provider}:${obs.resourceType}:${obs.resourceIdentifier}`, obs);
    }

    const failureLookup = new Map<string, DiscoveryInspectionFailureRecord>(this.lastInspectionFailures);
    for (const failure of input.inspectionFailures ?? []) {
      const fKey = `${failure.projectId}:${failure.provider}:${failure.resourceType}:${failure.resourceIdentifier ?? '*'}`;
      failureLookup.set(fKey, failure);
    }

    const findings: CsIimeReconciliationFinding[] = [];
    const seenDesiredKeys = new Set<string>();
    const reconciledAt = new Date().toISOString();

    for (const desired of input.desiredResources) {
      const key = `${desired.provider}:${desired.resourceType}:${desired.resourceIdentifier}`;
      seenDesiredKeys.add(key);
      const desiredHash = sha256Hex(desired.expectedConfiguration);
      const observed = observedByKey.get(key);

      if (!observed) {
        const specificFailure =
          failureLookup.get(`${desired.projectId}:${desired.provider}:${desired.resourceType}:${desired.resourceIdentifier}`) ??
          failureLookup.get(`${desired.projectId}:${desired.provider}:${desired.resourceType}:*`);

        if (specificFailure) {
          findings.push({
            resourceIdentifier: desired.resourceIdentifier,
            resourceType: desired.resourceType,
            provider: desired.provider,
            status: specificFailure.kind,
            detail:
              specificFailure.kind === 'INSPECTION_DENIED'
                ? `Inspection of ${desired.resourceType} '${desired.resourceIdentifier}' in project '${desired.projectId}' was denied (${specificFailure.message}). Resource MUST NOT be treated as MISSING.`
                : `State of ${desired.resourceType} '${desired.resourceIdentifier}' in project '${desired.projectId}' is UNKNOWN due to inspection failure (${specificFailure.message}). Resource MUST NOT be treated as MISSING.`,
            desiredConfigHash: desiredHash,
            observedConfigHash: null,
            ownershipVerified: false,
            recommendedAction:
              specificFailure.kind === 'INSPECTION_DENIED'
                ? 'Block provisioning; restore read-only inspection permissions and re-run discovery before planning.'
                : 'Block provisioning; resolve provider inspection availability and re-run discovery before planning.',
            provenance: {
              source: 'discovery_inspection_failure',
              inspectedAt: specificFailure.inspectedAt,
              confidence: 'UNVERIFIED',
              errorCode: specificFailure.kind
            }
          });
          continue;
        }

        findings.push({
          resourceIdentifier: desired.resourceIdentifier,
          resourceType: desired.resourceType,
          provider: desired.provider,
          status: 'MISSING',
          detail: `Desired ${desired.resourceType} '${desired.resourceIdentifier}' was not observed in project '${desired.projectId}'.`,
          desiredConfigHash: desiredHash,
          observedConfigHash: null,
          ownershipVerified: false,
          recommendedAction: 'Create resource via an authorized CS-IIME execution plan.',
          provenance: {
            source: 'provider_discovery_verified_absent',
            inspectedAt: reconciledAt,
            confidence: 'HIGH'
          }
        });
        continue;
      }

      if (desired.tenantId && observed.tenantId && observed.tenantId !== desired.tenantId) {
        findings.push({
          resourceIdentifier: desired.resourceIdentifier,
          resourceType: desired.resourceType,
          provider: desired.provider,
          status: 'CONFLICTING',
          detail: `Resource '${desired.resourceIdentifier}' belongs to tenant '${observed.tenantId}', conflicting with requested tenant '${desired.tenantId}'.`,
          desiredConfigHash: desiredHash,
          observedConfigHash: observed.observedConfigHash,
          ownershipVerified: false,
          recommendedAction: 'Halt provisioning immediately; resolve cross-tenant resource collision.',
          provenance: {
            source: observed.evidenceSource,
            inspectedAt: observed.lastVerifiedAt ?? observed.discoveredAt,
            confidence: 'HIGH'
          }
        });
        continue;
      }

      if (!observed.ownershipVerified) {
        findings.push({
          resourceIdentifier: desired.resourceIdentifier,
          resourceType: desired.resourceType,
          provider: desired.provider,
          status: 'OWNERSHIP_UNCERTAIN',
          detail: `Resource '${desired.resourceIdentifier}' exists in provider but lacks verified CS-IIME/tenant ownership metadata.`,
          desiredConfigHash: desiredHash,
          observedConfigHash: observed.observedConfigHash,
          ownershipVerified: false,
          recommendedAction: 'Verify ownership manually before modifying or adopting resource.',
          provenance: {
            source: observed.evidenceSource,
            inspectedAt: observed.lastVerifiedAt ?? observed.discoveredAt,
            confidence: 'MEDIUM'
          }
        });
        continue;
      }

      const configMatches = observed.observedConfigHash === desiredHash ||
        this.isSubsetConfigMatch(desired.expectedConfiguration, observed.currentConfiguration);

      const status: CsIimeReconciliationStatus = configMatches ? 'COMPLIANT' : 'NON_COMPLIANT';
      findings.push({
        resourceIdentifier: desired.resourceIdentifier,
        resourceType: desired.resourceType,
        provider: desired.provider,
        status,
        detail: configMatches
          ? `Resource '${desired.resourceIdentifier}' matches desired configuration.`
          : `Configuration drift detected on '${desired.resourceIdentifier}'.`,
        desiredConfigHash: desiredHash,
        observedConfigHash: observed.observedConfigHash,
        ownershipVerified: true,
        recommendedAction: configMatches
          ? 'No action required.'
          : 'Generate a reviewed update plan to converge observed configuration.',
        provenance: {
          source: observed.evidenceSource,
          inspectedAt: observed.lastVerifiedAt ?? observed.discoveredAt,
          confidence: 'HIGH'
        }
      });
    }

    // Identify orphaned provider resources belonging to this tenant/project not in desired set
    for (const [key, obs] of observedByKey.entries()) {
      if (seenDesiredKeys.has(key)) continue;
      if (input.tenantId && obs.tenantId && obs.tenantId !== input.tenantId) continue;
      findings.push({
        resourceIdentifier: obs.resourceIdentifier,
        resourceType: obs.resourceType,
        provider: obs.provider,
        status: 'ORPHANED',
        detail: `Observed ${obs.resourceType} '${obs.resourceIdentifier}' is not declared in desired resource state.`,
        desiredConfigHash: null,
        observedConfigHash: obs.observedConfigHash,
        ownershipVerified: obs.ownershipVerified,
        recommendedAction: 'Inspect whether resource should be adopted into inventory or scheduled for PIAM-approved decommissioning.',
        provenance: {
          source: obs.evidenceSource,
          inspectedAt: obs.lastVerifiedAt ?? obs.discoveredAt,
          confidence: 'HIGH'
        }
      });
    }

    const summary = {
      missing: findings.filter(f => f.status === 'MISSING').length,
      compliant: findings.filter(f => f.status === 'COMPLIANT').length,
      nonCompliant: findings.filter(f => f.status === 'NON_COMPLIANT').length,
      conflicting: findings.filter(f => f.status === 'CONFLICTING').length,
      orphaned: findings.filter(f => f.status === 'ORPHANED').length,
      ownershipUncertain: findings.filter(f => f.status === 'OWNERSHIP_UNCERTAIN').length,
      inspectionDenied: findings.filter(f => f.status === 'INSPECTION_DENIED').length,
      unknown: findings.filter(f => f.status === 'UNKNOWN').length
    };

    const report: CsIimeReconciliationReport = {
      reportId: randomUUID(),
      projectId: input.projectId,
      tenantId: input.tenantId,
      reconciledAt,
      findings,
      summary
    };

    const hasBlockingFindings =
      summary.conflicting > 0 ||
      summary.ownershipUncertain > 0 ||
      summary.inspectionDenied > 0 ||
      summary.unknown > 0;

    await this.ledger.appendAuditEvent({
      tenantId: input.tenantId,
      targetProjectId: input.projectId,
      requestedBy: input.requestedBy,
      executionIdentity: 'platform-admin-operator',
      action: 'infrastructure.reconcile',
      verificationOutcome: !hasBlockingFindings ? 'passed' : 'failed',
      outcome: hasBlockingFindings ? 'blocked' : 'succeeded',
      details: { reportId: report.reportId, summary }
    }, principal);

    return report;
  }

  private isSubsetConfigMatch(
    desired: Record<string, unknown>,
    observed: Record<string, unknown>
  ): boolean {
    for (const [k, v] of Object.entries(desired)) {
      if (JSON.stringify(observed[k]) !== JSON.stringify(v)) {
        return false;
      }
    }
    return true;
  }
}
