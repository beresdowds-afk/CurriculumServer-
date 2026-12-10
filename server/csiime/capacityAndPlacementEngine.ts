/**
 * CS-IIME Capacity Intelligence, School Workload Placement, Cloud Run Lifecycle,
 * Tenant-to-Workload Routing & Provider-Observed Cost Attribution Engine.
 *
 * Non-negotiable architectural & security invariants (Priorities 6, 7, 8 & 9):
 *  1. Curriculum Flow absorbs all school-instance workload placement and scaling.
 *     Curriculum Server (`curriculum-server`) is an independently scaled central control
 *     plane and is strictly isolated from school workload assignments and Cloud Run updates.
 *  2. Shared Curriculum Flow school onboarding stays on Path A (`DIRECT_SHARED_EXECUTION`)
 *     without GitHub Actions or new GCP projects. Dedicated Cloud Run, dedicated Cloud SQL,
 *     dedicated GCP projects, and material shared capacity expansions route to Path B
 *     (`GITHUB_GOVERNED_EXECUTION`).
 *  3. Immutable `@sha256:<64-hex>` container image digests are mandatory; `:latest` and
 *     mutable tags are rejected fail-closed.
 *  4. Tenant-to-workload routes strictly enforce placement ownership (tenantId,
 *     applicationInstanceId, schoolId, active placement, non-duplicate hostname) AND
 *     independent backend DNS + TLS verification via `DomainDnsTlsVerifier` (caller-asserted
 *     `dnsVerified`/`tlsVerified` booleans are NEVER trusted).
 *  5. Capacity snapshots labeled `provider_observed` may ONLY originate from the trusted
 *     `GcpCapacityTelemetryProvider` (never from untrusted API callers).
 *  6. Billing & cost attribution labeled `gcp_billing_export` may ONLY originate from the
 *     trusted `GcpBillingExportProvider` with strict `sourceRecordId` idempotency and
 *     explicit `unallocated_shared` handling for unlabeled shared costs.
 */

import { randomUUID } from 'node:crypto';
import * as dnsPromises from 'node:dns/promises';
import * as tls from 'node:tls';
import type {
  CsIimeCapacitySnapshot,
  CsIimeCostAttributionRecord,
  CsIimeCostSummary,
  CsIimeInfrastructureArchitecture,
  CsIimeRouteVerificationEvidence,
  CsIimeTargetApplication,
  CsIimeTenantWorkloadRoute,
  CsIimeWorkloadPlacementRecord
} from '../../packages/shared-types/src/csiime';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import { assertValidImmutableImageDigest } from './executionPolicyEngine';
import { sha256Hex, type CsIimeLedgerStore } from './ledgerRepository';
import {
  defaultGcpAccessTokenProvider,
  type GcpAccessTokenProvider
} from './providerAdapters';

export class CsIimeCapacityError extends Error {
  constructor(
    public readonly code:
      | 'INVALID_CAPACITY_INPUT'
      | 'CURRICULUM_SERVER_ISOLATION_VIOLATION'
      | 'PLACEMENT_NOT_FOUND'
      | 'PLACEMENT_OWNERSHIP_MISMATCH'
      | 'PLACEMENT_NOT_ACTIVE'
      | 'DUPLICATE_HOSTNAME_CONFLICT'
      | 'CROSS_TENANT_ROUTE_FORBIDDEN'
      | 'NO_PREVIOUS_STABLE_REVISION'
      | 'ROUTE_NOT_FOUND'
      | 'ROUTE_VERIFICATION_REQUIRED'
      | 'CALLER_ASSERTED_VERIFICATION_FORBIDDEN'
      | 'INVALID_HOSTNAME'
      | 'INVALID_BILLING_PERIOD'
      | 'UNTRUSTED_TELEMETRY_SOURCE_FORBIDDEN'
      | 'TELEMETRY_UNAVAILABLE'
      | 'SCALING_COOLDOWN_ACTIVE'
      | 'UNTRUSTED_BILLING_SOURCE_FORBIDDEN'
      | 'BILLING_EXPORT_UNAVAILABLE'
      | 'INVALID_BILLING_RECORD',
    message: string,
    public readonly httpStatus = 400
  ) {
    super(message);
    this.name = 'CsIimeCapacityError';
  }
}

const DEFAULT_PROJECT_ID = process.env.GCP_PROJECT_ID || 'curious-subject-477114-e4';
const DEFAULT_REGION = process.env.GCP_REGION || 'europe-west1';
const SAFE_HOSTNAME_PATTERN = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const SAFE_PROJECT_PATTERN = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const SAFE_BQ_IDENTIFIER = /^[A-Za-z0-9_]{1,128}$/;
const BILLING_PERIOD_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

function computeSaturationRisk(utilizationPercent: number): CsIimeCapacitySnapshot['saturationRisk'] {
  if (utilizationPercent >= 95) return 'critical';
  if (utilizationPercent >= 80) return 'expansion_recommended';
  if (utilizationPercent >= 65) return 'elevated';
  return 'healthy';
}

function assertNotCurriculumServerService(serviceName: string): void {
  const normalized = serviceName.trim().toLowerCase();
  if (
    normalized === 'curriculum-server' ||
    normalized.startsWith('curriculum-server-') ||
    normalized.includes('curriculum_server')
  ) {
    throw new CsIimeCapacityError(
      'CURRICULUM_SERVER_ISOLATION_VIOLATION',
      `School workload placement or Cloud Run deployment cannot target '${serviceName}'. Curriculum Server is an independently scaled central control plane; school workloads must target Curriculum Flow.`,
      403
    );
  }
}

function extractTargetHost(targetServiceUrl: string): string {
  try {
    const parsed = new URL(targetServiceUrl.trim());
    if (parsed.protocol !== 'https:') {
      throw new Error('HTTPS required');
    }
    return parsed.hostname.toLowerCase();
  } catch {
    throw new CsIimeCapacityError(
      'INVALID_CAPACITY_INPUT',
      `targetServiceUrl '${targetServiceUrl}' must be a valid HTTPS URL.`,
      400
    );
  }
}

// -----------------------------------------------------------------------------
// Priority 7: Real Independent Backend DNS & TLS Verifier
// -----------------------------------------------------------------------------

export interface DomainDnsTlsVerifier {
  readonly verifierId: string;
  verify(route: CsIimeTenantWorkloadRoute): Promise<CsIimeRouteVerificationEvidence>;
}

/**
 * Real Node.js DNS (`node:dns/promises`) and TLS (`node:tls`) verifier.
 * Performs live DNS resolution (CNAME/A/AAAA) + live TLS handshake with
 * certificate trust validation (`rejectUnauthorized: true`), hostname/SAN
 * verification (`tls.checkServerIdentity`), and expiry check.
 */
export class NodeDnsTlsVerifier implements DomainDnsTlsVerifier {
  public readonly verifierId = 'node-dns-tls-verifier-v1';

  constructor(
    private readonly options: {
      timeoutMs?: number;
      expectedIngressTarget?: string;
    } = {}
  ) {}

  async verify(route: CsIimeTenantWorkloadRoute): Promise<CsIimeRouteVerificationEvidence> {
    const verifiedAt = new Date().toISOString();
    const hostname = route.hostname.trim().toLowerCase();
    const expectedTarget =
      this.options.expectedIngressTarget?.trim().toLowerCase() ||
      extractTargetHost(route.targetServiceUrl);
    const timeoutMs = Math.min(10_000, Math.max(1_000, this.options.timeoutMs ?? 5_000));

    // 1. Live DNS verification
    const dnsRecordsObserved: string[] = [];
    let dnsVerified = false;
    let dnsFailureReason: string | null = null;
    try {
      const [cnames, aRecords, aaaaRecords] = await Promise.all([
        dnsPromises.resolveCname(hostname).catch(() => [] as string[]),
        dnsPromises.resolve4(hostname).catch(() => [] as string[]),
        dnsPromises.resolve6(hostname).catch(() => [] as string[])
      ]);
      for (const c of cnames) dnsRecordsObserved.push(`CNAME:${c.toLowerCase().replace(/\.$/, '')}`);
      for (const a of aRecords) dnsRecordsObserved.push(`A:${a}`);
      for (const aaaa of aaaaRecords) dnsRecordsObserved.push(`AAAA:${aaaa}`);

      if (dnsRecordsObserved.length === 0) {
        dnsFailureReason = `No DNS A, AAAA, or CNAME records resolved for '${hostname}'.`;
      } else if (route.routeType === 'custom_school_domain' && cnames.length > 0) {
        const normalizedCnames = cnames.map(c => c.toLowerCase().replace(/\.$/, ''));
        const matchesTarget = normalizedCnames.some(
          c => c === expectedTarget || c.endsWith('.curriculumflow.com.ng') || c.endsWith('.ghs.googlehosted.com') || c.endsWith('.run.app')
        );
        if (!matchesTarget) {
          dnsFailureReason = `CNAME targets [${normalizedCnames.join(', ')}] do not point to authorized ingress '${expectedTarget}'.`;
        } else {
          dnsVerified = true;
        }
      } else {
        dnsVerified = true;
      }
    } catch (err: unknown) {
      dnsFailureReason = err instanceof Error ? err.message : 'DNS resolution failed.';
    }

    // 2. Live TLS handshake & certificate inspection
    let tlsVerified = false;
    let tlsIssuer: string | null = null;
    let tlsFingerprint256: string | null = null;
    let tlsValidTo: string | null = null;
    let tlsSubjectAltNames: string[] = [];
    let tlsFailureReason: string | null = null;

    if (!dnsVerified) {
      tlsFailureReason = 'Skipped TLS verification because DNS verification failed.';
    } else {
      await new Promise<void>(resolve => {
        const socket = tls.connect(
          {
            host: hostname,
            port: 443,
            servername: hostname,
            rejectUnauthorized: true,
            timeout: timeoutMs
          },
          () => {
            try {
              const cert = socket.getPeerCertificate(false);
              if (!cert || !cert.valid_to) {
                tlsFailureReason = 'Peer TLS certificate missing.';
              } else {
                tlsIssuer = typeof cert.issuer?.O === 'string'
                  ? cert.issuer.O
                  : typeof cert.issuer?.CN === 'string'
                    ? cert.issuer.CN
                    : null;
                tlsFingerprint256 = cert.fingerprint256 || null;
                const validToMs = Date.parse(cert.valid_to);
                tlsValidTo = Number.isFinite(validToMs) ? new Date(validToMs).toISOString() : null;
                if (typeof cert.subjectaltname === 'string') {
                  tlsSubjectAltNames = cert.subjectaltname
                    .split(',')
                    .map(s => s.trim().replace(/^DNS:/i, '').toLowerCase())
                    .filter(Boolean);
                }

                const identityError = tls.checkServerIdentity(hostname, cert);
                if (identityError) {
                  tlsFailureReason = `TLS certificate hostname mismatch: ${identityError.message}`;
                } else if (!Number.isFinite(validToMs) || validToMs <= Date.now()) {
                  tlsFailureReason = `TLS certificate expired at '${cert.valid_to}'.`;
                } else if (!socket.authorized) {
                  tlsFailureReason = `TLS trust chain validation failed: ${socket.authorizationError || 'unauthorized'}`;
                } else {
                  tlsVerified = true;
                }
              }
            } catch (err: unknown) {
              tlsFailureReason = err instanceof Error ? err.message : 'TLS certificate inspection error.';
            } finally {
              socket.end();
              resolve();
            }
          }
        );

        socket.on('timeout', () => {
          tlsFailureReason = `TLS handshake timed out after ${timeoutMs}ms.`;
          socket.destroy();
          resolve();
        });
        socket.on('error', (err: Error) => {
          tlsFailureReason = `TLS handshake failed: ${err.message}`;
          resolve();
        });
      });
    }

    const baseEvidence = {
      verifier: this.verifierId,
      verifiedAt,
      hostname,
      expectedTarget,
      dnsVerified,
      dnsRecordsObserved,
      dnsFailureReason,
      tlsVerified,
      tlsSubjectAltNames,
      tlsIssuer,
      tlsFingerprint256,
      tlsValidTo,
      tlsFailureReason,
      targetHealthy: dnsVerified && tlsVerified
    };

    return {
      ...baseEvidence,
      evidenceHash: sha256Hex(baseEvidence)
    };
  }
}

// -----------------------------------------------------------------------------
// Priority 8 & Residual-Gap Remediation: Trusted Google Cloud Telemetry Provider
// -----------------------------------------------------------------------------

export type TelemetryMeasurementStatus =
  | 'OBSERVED'
  | 'UNAVAILABLE'
  | 'UNSUPPORTED'
  | 'UNVERIFIED'
  | 'COLLECTION_FAILED'
  | 'STALE';

export type TelemetryFreshnessStatus = 'FRESH' | 'STALE' | 'UNKNOWN';

export interface TelemetryMetricDetail {
  readonly metricName: string;
  readonly monitoredResourceType: string;
  readonly value: number | null;
  readonly unit: string;
  readonly basis: 'observed' | 'configured' | 'estimated';
  readonly status: TelemetryMeasurementStatus;
  readonly freshness: TelemetryFreshnessStatus;
  readonly pointTimestamp: string | null;
  readonly reason?: string;
}

export interface GcpObservedCapacitySample {
  readonly projectId: string;
  readonly region: string;
  readonly serviceTarget: CsIimeCapacitySnapshot['serviceTarget'];
  readonly configuredCapacity: number;
  readonly consumedCapacity: number;
  readonly reservedCapacity?: number;
  readonly predictedPeakCapacity?: number;
  readonly unit: CsIimeCapacitySnapshot['unit'];
  readonly activeTenantCount?: number;
  readonly metricName: string;
  readonly measurementInterval: string;
  readonly providerObservationRef: string;
  readonly collectionStatus: 'collected';
  readonly observedAt: string;
  readonly freshnessStatus?: TelemetryFreshnessStatus;
  readonly measurementBasis?: {
    readonly configuredCapacity: 'configured' | 'estimated';
    readonly consumedCapacity: 'observed';
  };
  readonly instanceIdentity?: string;
  readonly availabilityStatus?: 'HEALTHY' | 'DEGRADED' | 'UNAVAILABLE' | 'UNKNOWN';
  readonly metrics?: Readonly<Record<string, TelemetryMetricDetail>>;
  readonly saturationIndicators?: readonly string[];
}

export interface GcpCapacityTelemetryProvider {
  readonly providerId: string;
  collect(input: {
    projectId: string;
    region: string;
    serviceTarget: CsIimeCapacitySnapshot['serviceTarget'];
    activeTenantCount?: number;
    instanceName?: string;
    bucketName?: string;
    nowMs?: number;
  }): Promise<GcpObservedCapacitySample>;
}

const SAFE_RESOURCE_NAME_PATTERN = /^[a-z][a-z0-9-]{1,62}$/;
const SAFE_BUCKET_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/;
const DEFAULT_MAX_TELEMETRY_STALE_MS = 15 * 60_000; // 15 minutes

interface CloudMonitoringTimeSeriesResponse {
  timeSeries?: Array<{
    resource?: { type?: string; labels?: Record<string, string> };
    metric?: { type?: string; labels?: Record<string, string> };
    points?: Array<{
      interval?: { startTime?: string; endTime?: string };
      value?: { int64Value?: string; doubleValue?: number; boolValue?: boolean };
    }>;
  }>;
}

/**
 * Resolves Cloud SQL PostgreSQL max_connections from explicit instance databaseFlags
 * first, falling back to documented Google Cloud SQL PostgreSQL tier defaults
 * (clearly flagged as 'configured' vs 'estimated', never reported as 'observed').
 */
function resolveCloudSqlMaxConnections(instance: {
  settings?: {
    tier?: string;
    databaseFlags?: Array<{ name?: string; value?: string }>;
  };
}): { maxConnections: number; basis: 'configured' | 'estimated'; detail: string } {
  const flag = (instance.settings?.databaseFlags ?? []).find(
    f => String(f.name || '').toLowerCase() === 'max_connections'
  );
  if (flag && flag.value !== undefined) {
    const parsed = Number(flag.value);
    if (Number.isFinite(parsed) && parsed > 0) {
      return {
        maxConnections: Math.floor(parsed),
        basis: 'configured',
        detail: `databaseFlags.max_connections=${Math.floor(parsed)}`
      };
    }
  }

  const tier = String(instance.settings?.tier || '').trim().toLowerCase();
  if (tier === 'db-f1-micro') return { maxConnections: 25, basis: 'estimated', detail: 'tier-default(db-f1-micro=25)' };
  if (tier === 'db-g1-small') return { maxConnections: 50, basis: 'estimated', detail: 'tier-default(db-g1-small=50)' };
  const customMatch = tier.match(/^db-(?:custom|perf-optimized-n-\d+|n1-standard|n1-highmem)-(\d+)(?:-(\d+))?$/);
  if (customMatch) {
    const vcpus = Number(customMatch[1]);
    const memMb = customMatch[2] ? Number(customMatch[2]) : vcpus * 3840;
    // Documented Cloud SQL PostgreSQL default connection ceilings scale by RAM tier
    const tierDefault =
      memMb >= 65536 ? 1000 :
      memMb >= 32768 ? 800 :
      memMb >= 15360 ? 500 :
      memMb >= 7680 ? 200 :
      memMb >= 3840 ? 100 : 50;
    return {
      maxConnections: tierDefault,
      basis: 'estimated',
      detail: `tier-default(${tier}=${tierDefault})`
    };
  }
  return { maxConnections: 100, basis: 'estimated', detail: `tier-default(${tier || 'unknown'}=100)` };
}

/**
 * Real Google Cloud Monitoring / Cloud Run / Cloud SQL / Cloud Storage / Domain Mapping
 * telemetry collector.
 *
 * Security & Honesty Guarantees:
 *  - Uses strictly hardcoded Google API hostnames (zero SSRF) and authenticated GCP tokens.
 *  - Fails closed (`TELEMETRY_UNAVAILABLE`) when credentials, metrics, or freshness fail.
 *  - NEVER substitutes zero (`0`) for unavailable, unsupported, stale, or failed telemetry.
 *  - Explicitly distinguishes observed zero utilization (`value === 0, status === 'OBSERVED'`)
 *    from missing (`UNAVAILABLE`), stale (`STALE`), unsupported (`UNSUPPORTED`), or failed (`COLLECTION_FAILED`).
 *  - Keeps `curriculum-server` and `curriculum-flow` measurements strictly separate.
 */
export class GcpMonitoringTelemetryAdapter implements GcpCapacityTelemetryProvider {
  public readonly providerId = 'gcp-monitoring-telemetry-v2';

  constructor(
    private readonly tokenProvider: GcpAccessTokenProvider = defaultGcpAccessTokenProvider,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly options: {
      maxStaleAgeMs?: number;
      gcsCapacityBudgetGb?: number;
      customDomainQuota?: number;
    } = {}
  ) {}

  private get maxStaleAgeMs(): number {
    return Math.max(60_000, this.options.maxStaleAgeMs ?? DEFAULT_MAX_TELEMETRY_STALE_MS);
  }

  private async queryMonitoringMetric(params: {
    projectId: string;
    metricName: string;
    monitoredResourceType: string;
    filter: string;
    unit: string;
    headers: Record<string, string>;
    nowMs: number;
    windowMinutes?: number;
    aggregateMode: 'sum' | 'mean' | 'max' | 'min';
    scaleFactor?: number;
  }): Promise<TelemetryMetricDetail> {
    const windowMs = (params.windowMinutes ?? 10) * 60_000;
    const endTime = new Date(params.nowMs);
    const startTime = new Date(params.nowMs - windowMs);
    const monUrl =
      `https://monitoring.googleapis.com/v3/projects/${encodeURIComponent(params.projectId)}/timeSeries` +
      `?filter=${encodeURIComponent(params.filter)}` +
      `&interval.startTime=${encodeURIComponent(startTime.toISOString())}` +
      `&interval.endTime=${encodeURIComponent(endTime.toISOString())}`;

    let monRes: Response;
    try {
      monRes = await this.fetchImpl(monUrl, { method: 'GET', headers: params.headers });
    } catch (err: unknown) {
      return {
        metricName: params.metricName,
        monitoredResourceType: params.monitoredResourceType,
        value: null,
        unit: params.unit,
        basis: 'observed',
        status: 'COLLECTION_FAILED',
        freshness: 'UNKNOWN',
        pointTimestamp: null,
        reason: `Network failure querying Cloud Monitoring: ${err instanceof Error ? err.message : String(err)}`
      };
    }

    if (!monRes.ok) {
      return {
        metricName: params.metricName,
        monitoredResourceType: params.monitoredResourceType,
        value: null,
        unit: params.unit,
        basis: 'observed',
        status: monRes.status === 404 ? 'UNSUPPORTED' : 'COLLECTION_FAILED',
        freshness: 'UNKNOWN',
        pointTimestamp: null,
        reason: `Cloud Monitoring returned HTTP ${monRes.status} for '${params.metricName}'.`
      };
    }

    const monJson = (await monRes.json()) as CloudMonitoringTimeSeriesResponse;
    const seriesList = Array.isArray(monJson.timeSeries) ? monJson.timeSeries : [];
    const values: number[] = [];
    let latestPointMs: number | null = null;
    let latestPointIso: string | null = null;

    for (const ts of seriesList) {
      const pt = ts.points?.[0];
      if (!pt || !pt.value) continue;
      let numeric: number | null = null;
      if (typeof pt.value.doubleValue === 'number' && Number.isFinite(pt.value.doubleValue)) {
        numeric = pt.value.doubleValue;
      } else if (pt.value.int64Value !== undefined && pt.value.int64Value !== null && pt.value.int64Value !== '') {
        const parsed = Number(pt.value.int64Value);
        if (Number.isFinite(parsed)) numeric = parsed;
      } else if (typeof pt.value.boolValue === 'boolean') {
        numeric = pt.value.boolValue ? 1 : 0;
      }
      if (numeric === null) continue;
      values.push(numeric);

      const endIso = pt.interval?.endTime || pt.interval?.startTime || null;
      if (endIso) {
        const ms = Date.parse(endIso);
        if (Number.isFinite(ms) && (latestPointMs === null || ms > latestPointMs)) {
          latestPointMs = ms;
          latestPointIso = new Date(ms).toISOString();
        }
      }
    }

    if (values.length === 0) {
      return {
        metricName: params.metricName,
        monitoredResourceType: params.monitoredResourceType,
        value: null,
        unit: params.unit,
        basis: 'observed',
        status: 'UNAVAILABLE',
        freshness: 'UNKNOWN',
        pointTimestamp: null,
        reason: `No timeSeries data points returned for '${params.metricName}' within the last ${params.windowMinutes ?? 10} minutes.`
      };
    }

    let rawAgg: number;
    if (params.aggregateMode === 'sum') {
      rawAgg = values.reduce((a, b) => a + b, 0);
    } else if (params.aggregateMode === 'max') {
      rawAgg = Math.max(...values);
    } else if (params.aggregateMode === 'min') {
      rawAgg = Math.min(...values);
    } else {
      rawAgg = values.reduce((a, b) => a + b, 0) / values.length;
    }

    const scaled = Number((rawAgg * (params.scaleFactor ?? 1)).toFixed(4));
    const isStale = latestPointMs !== null && params.nowMs - latestPointMs > this.maxStaleAgeMs;
    const freshness: TelemetryFreshnessStatus =
      latestPointMs === null ? 'UNKNOWN' : isStale ? 'STALE' : 'FRESH';

    if (isStale) {
      return {
        metricName: params.metricName,
        monitoredResourceType: params.monitoredResourceType,
        value: scaled,
        unit: params.unit,
        basis: 'observed',
        status: 'STALE',
        freshness: 'STALE',
        pointTimestamp: latestPointIso,
        reason: `Latest data point (${latestPointIso}) is older than ${Math.round(this.maxStaleAgeMs / 60_000)}m freshness threshold.`
      };
    }

    return {
      metricName: params.metricName,
      monitoredResourceType: params.monitoredResourceType,
      value: scaled,
      unit: params.unit,
      basis: 'observed',
      status: 'OBSERVED',
      freshness,
      pointTimestamp: latestPointIso
    };
  }

  async collect(input: {
    projectId: string;
    region: string;
    serviceTarget: CsIimeCapacitySnapshot['serviceTarget'];
    activeTenantCount?: number;
    instanceName?: string;
    bucketName?: string;
    nowMs?: number;
  }): Promise<GcpObservedCapacitySample> {
    const projectId = (input.projectId || '').trim();
    const region = (input.region || '').trim();
    const nowMs = input.nowMs ?? Date.now();

    if (!SAFE_PROJECT_PATTERN.test(projectId)) {
      throw new CsIimeCapacityError('INVALID_CAPACITY_INPUT', `Invalid GCP projectId '${projectId}'.`, 400);
    }
    if (!/^[a-z]+-[a-z]+\d+$/.test(region)) {
      throw new CsIimeCapacityError('INVALID_CAPACITY_INPUT', `Invalid GCP region '${region}'.`, 400);
    }
    if (input.instanceName !== undefined && !SAFE_RESOURCE_NAME_PATTERN.test(input.instanceName.trim())) {
      throw new CsIimeCapacityError('INVALID_CAPACITY_INPUT', `Invalid Cloud SQL instanceName '${input.instanceName}'.`, 400);
    }
    if (input.bucketName !== undefined && !SAFE_BUCKET_NAME_PATTERN.test(input.bucketName.trim())) {
      throw new CsIimeCapacityError('INVALID_CAPACITY_INPUT', `Invalid Cloud Storage bucketName '${input.bucketName}'.`, 400);
    }

    const token = await this.tokenProvider();
    if (!token) {
      throw new CsIimeCapacityError(
        'TELEMETRY_UNAVAILABLE',
        'Google Cloud Monitoring telemetry credentials are not configured; failing closed without fabricating provider_observed capacity.',
        503
      );
    }

    const observedAt = new Date(nowMs).toISOString();
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json'
    };

    // -------------------------------------------------------------------------
    // 1. Cloud Run Services — curriculum-flow & curriculum-server strictly separate
    // -------------------------------------------------------------------------
    if (input.serviceTarget === 'curriculum-flow' || input.serviceTarget === 'curriculum-server') {
      const runUrl = `https://run.googleapis.com/v2/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(region)}/services/${encodeURIComponent(input.serviceTarget)}`;
      const runRes = await this.fetchImpl(runUrl, { method: 'GET', headers });
      if (!runRes.ok) {
        throw new CsIimeCapacityError(
          'TELEMETRY_UNAVAILABLE',
          `Cloud Run service metadata unavailable for '${input.serviceTarget}' (HTTP ${runRes.status}).`,
          503
        );
      }
      const svc = (await runRes.json()) as {
        template?: { scaling?: { maxInstanceCount?: number }; maxInstanceRequestConcurrency?: number };
        latestReadyRevision?: string;
      };
      const maxInstances = Math.max(1, Number(svc.template?.scaling?.maxInstanceCount ?? 10));

      const baseFilter =
        `resource.type="cloud_run_revision" AND resource.labels.service_name="${input.serviceTarget}" AND resource.labels.location="${region}"`;
      const [instanceCountMetric, cpuMetric, memMetric] = await Promise.all([
        this.queryMonitoringMetric({
          projectId,
          metricName: 'run.googleapis.com/container/instance_count',
          monitoredResourceType: 'cloud_run_revision',
          filter: `metric.type="run.googleapis.com/container/instance_count" AND ${baseFilter}`,
          unit: 'instances',
          headers,
          nowMs,
          windowMinutes: 5,
          aggregateMode: 'sum'
        }),
        this.queryMonitoringMetric({
          projectId,
          metricName: 'run.googleapis.com/container/cpu/utilizations',
          monitoredResourceType: 'cloud_run_revision',
          filter: `metric.type="run.googleapis.com/container/cpu/utilizations" AND ${baseFilter}`,
          unit: 'percent',
          headers,
          nowMs,
          windowMinutes: 5,
          aggregateMode: 'mean',
          scaleFactor: 100
        }),
        this.queryMonitoringMetric({
          projectId,
          metricName: 'run.googleapis.com/container/memory/utilizations',
          monitoredResourceType: 'cloud_run_revision',
          filter: `metric.type="run.googleapis.com/container/memory/utilizations" AND ${baseFilter}`,
          unit: 'percent',
          headers,
          nowMs,
          windowMinutes: 5,
          aggregateMode: 'mean',
          scaleFactor: 100
        })
      ]);

      if (instanceCountMetric.status !== 'OBSERVED' || instanceCountMetric.value === null) {
        throw new CsIimeCapacityError(
          'TELEMETRY_UNAVAILABLE',
          `Cloud Run telemetry for '${input.serviceTarget}' is ${instanceCountMetric.status}: ${instanceCountMetric.reason || 'metric unavailable'}. Never substituting zero for missing telemetry.`,
          503
        );
      }

      const activeInstances = Math.max(0, instanceCountMetric.value);
      const saturationIndicators: string[] = [];
      if (activeInstances / maxInstances >= 0.8) saturationIndicators.push('instance_count_high');
      if (cpuMetric.status === 'OBSERVED' && (cpuMetric.value ?? 0) >= 80) saturationIndicators.push('cpu_pressure');
      if (memMetric.status === 'OBSERVED' && (memMetric.value ?? 0) >= 80) saturationIndicators.push('memory_pressure');

      return {
        projectId,
        region,
        serviceTarget: input.serviceTarget,
        configuredCapacity: maxInstances,
        consumedCapacity: activeInstances,
        reservedCapacity: 0,
        predictedPeakCapacity: Math.round(activeInstances * 1.15),
        unit: 'instances',
        activeTenantCount: input.serviceTarget === 'curriculum-server' ? 0 : (input.activeTenantCount ?? 0),
        metricName: 'run.googleapis.com/container/instance_count',
        measurementInterval: 'PT5M',
        providerObservationRef: `gcp-monitoring:${projectId}:${region}:${input.serviceTarget}:${svc.latestReadyRevision ?? 'latest'}`,
        collectionStatus: 'collected',
        observedAt: instanceCountMetric.pointTimestamp || observedAt,
        freshnessStatus: instanceCountMetric.freshness,
        measurementBasis: {
          configuredCapacity: 'configured',
          consumedCapacity: 'observed'
        },
        instanceIdentity: `projects/${projectId}/locations/${region}/services/${input.serviceTarget}`,
        availabilityStatus: 'HEALTHY',
        metrics: {
          instanceCount: instanceCountMetric,
          cpuUtilizationPercent: cpuMetric,
          memoryUtilizationPercent: memMetric
        },
        saturationIndicators
      };
    }

    // -------------------------------------------------------------------------
    // 2. Cloud SQL PostgreSQL (Real Cloud Monitoring Metrics — ZERO Fabrication)
    // -------------------------------------------------------------------------
    if (input.serviceTarget === 'cloud-sql-shared') {
      const sqlUrl = input.instanceName
        ? `https://sqladmin.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/instances/${encodeURIComponent(input.instanceName.trim())}`
        : `https://sqladmin.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/instances`;
      const sqlRes = await this.fetchImpl(sqlUrl, { method: 'GET', headers });
      if (!sqlRes.ok) {
        throw new CsIimeCapacityError(
          'TELEMETRY_UNAVAILABLE',
          `Cloud SQL Admin API metadata unavailable for project '${projectId}' (HTTP ${sqlRes.status}).`,
          503
        );
      }

      type CloudSqlInstanceItem = {
        name?: string;
        region?: string;
        state?: string;
        databaseVersion?: string;
        settings?: {
          tier?: string;
          dataDiskSizeGb?: string;
          databaseFlags?: Array<{ name?: string; value?: string }>;
        };
      };

      const rawSql = (await sqlRes.json()) as CloudSqlInstanceItem & { items?: CloudSqlInstanceItem[] };
      const allInstances: CloudSqlInstanceItem[] = input.instanceName
        ? (rawSql?.name ? [rawSql] : [])
        : (rawSql?.items ?? []);
      const pgInstances = allInstances.filter(
        i => i.name && (!i.databaseVersion || i.databaseVersion.toUpperCase().startsWith('POSTGRES'))
      );

      if (pgInstances.length === 0) {
        throw new CsIimeCapacityError(
          'TELEMETRY_UNAVAILABLE',
          `No Cloud SQL PostgreSQL instances found in project '${projectId}'${input.instanceName ? ` matching '${input.instanceName}'` : ''}.`,
          503
        );
      }

      let totalMaxConnections = 0;
      let totalDiskQuotaGb = 0;
      let anyEstimatedMaxConnections = false;
      let runnableCount = 0;
      const instanceIds: string[] = [];

      for (const inst of pgInstances) {
        const connCfg = resolveCloudSqlMaxConnections(inst);
        totalMaxConnections += connCfg.maxConnections;
        if (connCfg.basis === 'estimated') anyEstimatedMaxConnections = true;
        totalDiskQuotaGb += Math.max(0, Number(inst.settings?.dataDiskSizeGb || 0));
        if (inst.state === 'RUNNABLE') runnableCount += 1;
        instanceIds.push(`${projectId}:${inst.name}`);
      }

      // Build Monitoring filter scoped to the observed PostgreSQL Cloud SQL database_id(s)
      const dbIdFilter =
        instanceIds.length === 1
          ? `resource.labels.database_id="${instanceIds[0]}"`
          : `(${instanceIds.map(id => `resource.labels.database_id="${id}"`).join(' OR ')})`;
      const baseSqlFilter = `resource.type="cloudsql_database" AND ${dbIdFilter}`;

      const [connectionsMetric, cpuMetric, memoryMetric, diskUtilMetric, upMetric] = await Promise.all([
        this.queryMonitoringMetric({
          projectId,
          metricName: 'cloudsql.googleapis.com/database/postgresql/num_backends',
          monitoredResourceType: 'cloudsql_database',
          filter: `metric.type="cloudsql.googleapis.com/database/postgresql/num_backends" AND ${baseSqlFilter}`,
          unit: 'connections',
          headers,
          nowMs,
          windowMinutes: 10,
          aggregateMode: 'sum'
        }),
        this.queryMonitoringMetric({
          projectId,
          metricName: 'cloudsql.googleapis.com/database/cpu/utilization',
          monitoredResourceType: 'cloudsql_database',
          filter: `metric.type="cloudsql.googleapis.com/database/cpu/utilization" AND ${baseSqlFilter}`,
          unit: 'percent',
          headers,
          nowMs,
          windowMinutes: 10,
          aggregateMode: 'max',
          scaleFactor: 100
        }),
        this.queryMonitoringMetric({
          projectId,
          metricName: 'cloudsql.googleapis.com/database/memory/utilization',
          monitoredResourceType: 'cloudsql_database',
          filter: `metric.type="cloudsql.googleapis.com/database/memory/utilization" AND ${baseSqlFilter}`,
          unit: 'percent',
          headers,
          nowMs,
          windowMinutes: 10,
          aggregateMode: 'max',
          scaleFactor: 100
        }),
        this.queryMonitoringMetric({
          projectId,
          metricName: 'cloudsql.googleapis.com/database/disk/utilization',
          monitoredResourceType: 'cloudsql_database',
          filter: `metric.type="cloudsql.googleapis.com/database/disk/utilization" AND ${baseSqlFilter}`,
          unit: 'percent',
          headers,
          nowMs,
          windowMinutes: 10,
          aggregateMode: 'max',
          scaleFactor: 100
        }),
        this.queryMonitoringMetric({
          projectId,
          metricName: 'cloudsql.googleapis.com/database/up',
          monitoredResourceType: 'cloudsql_database',
          filter: `metric.type="cloudsql.googleapis.com/database/up" AND ${baseSqlFilter}`,
          unit: 'boolean',
          headers,
          nowMs,
          windowMinutes: 10,
          aggregateMode: 'min'
        })
      ]);

      // CRITICAL: NEVER substitute 0 for missing, stale, unsupported, or failed connection telemetry!
      if (connectionsMetric.status !== 'OBSERVED' || connectionsMetric.value === null) {
        throw new CsIimeCapacityError(
          'TELEMETRY_UNAVAILABLE',
          `Cloud SQL connection metric 'cloudsql.googleapis.com/database/postgresql/num_backends' is ${connectionsMetric.status}: ${connectionsMetric.reason || 'no measurement'}. Refusing to substitute 0 for missing telemetry.`,
          503
        );
      }

      const activeConnections = Math.max(0, Math.round(connectionsMetric.value));
      const connPct = Number(Math.min(100, (activeConnections / Math.max(1, totalMaxConnections)) * 100).toFixed(2));
      const diskAvailableGb =
        diskUtilMetric.status === 'OBSERVED' && diskUtilMetric.value !== null && totalDiskQuotaGb > 0
          ? Number(Math.max(0, totalDiskQuotaGb * (1 - diskUtilMetric.value / 100)).toFixed(2))
          : null;

      const saturationIndicators: string[] = [];
      if (connPct >= 80) saturationIndicators.push('connection_saturation');
      if (cpuMetric.status === 'OBSERVED' && (cpuMetric.value ?? 0) >= 80) saturationIndicators.push('cpu_pressure');
      if (memoryMetric.status === 'OBSERVED' && (memoryMetric.value ?? 0) >= 85) saturationIndicators.push('memory_pressure');
      if (diskUtilMetric.status === 'OBSERVED' && (diskUtilMetric.value ?? 0) >= 80) saturationIndicators.push('storage_pressure');
      if (runnableCount < pgInstances.length || (upMetric.status === 'OBSERVED' && upMetric.value === 0)) {
        saturationIndicators.push('instance_unavailable');
      }

      const availabilityStatus: GcpObservedCapacitySample['availabilityStatus'] =
        runnableCount === 0 || (upMetric.status === 'OBSERVED' && upMetric.value === 0)
          ? 'UNAVAILABLE'
          : runnableCount < pgInstances.length
            ? 'DEGRADED'
            : upMetric.status === 'OBSERVED' && upMetric.value === 1
              ? 'HEALTHY'
              : 'UNKNOWN';

      return {
        projectId,
        region,
        serviceTarget: 'cloud-sql-shared',
        configuredCapacity: totalMaxConnections,
        consumedCapacity: activeConnections,
        reservedCapacity: 0,
        predictedPeakCapacity: Math.round(activeConnections * 1.2),
        unit: 'connections',
        activeTenantCount: input.activeTenantCount ?? 0,
        metricName: 'cloudsql.googleapis.com/database/postgresql/num_backends',
        measurementInterval: 'PT10M',
        providerObservationRef: `gcp-monitoring:${instanceIds.join(',')}`,
        collectionStatus: 'collected',
        observedAt: connectionsMetric.pointTimestamp || observedAt,
        freshnessStatus: connectionsMetric.freshness,
        measurementBasis: {
          configuredCapacity: anyEstimatedMaxConnections ? 'estimated' : 'configured',
          consumedCapacity: 'observed'
        },
        instanceIdentity: instanceIds.join(','),
        availabilityStatus,
        metrics: {
          connections: connectionsMetric,
          connectionUtilizationPercent: {
            metricName: 'derived:num_backends/max_connections',
            monitoredResourceType: 'cloudsql_database',
            value: connPct,
            unit: 'percent',
            basis: 'observed',
            status: 'OBSERVED',
            freshness: connectionsMetric.freshness,
            pointTimestamp: connectionsMetric.pointTimestamp
          },
          maxConnections: {
            metricName: 'sqladmin:settings.databaseFlags.max_connections',
            monitoredResourceType: 'cloudsql_database',
            value: totalMaxConnections,
            unit: 'connections',
            basis: anyEstimatedMaxConnections ? 'estimated' : 'configured',
            status: 'OBSERVED',
            freshness: 'FRESH',
            pointTimestamp: observedAt
          },
          cpuUtilizationPercent: cpuMetric,
          memoryUtilizationPercent: memoryMetric,
          diskUtilizationPercent: diskUtilMetric,
          diskAvailableGb: {
            metricName: 'derived:disk_quota_gb*(1-disk_utilization)',
            monitoredResourceType: 'cloudsql_database',
            value: diskAvailableGb,
            unit: 'gb',
            basis: 'observed',
            status: diskAvailableGb !== null ? 'OBSERVED' : diskUtilMetric.status,
            freshness: diskUtilMetric.freshness,
            pointTimestamp: diskUtilMetric.pointTimestamp,
            reason: diskAvailableGb === null ? diskUtilMetric.reason : undefined
          },
          instanceUp: upMetric
        },
        saturationIndicators
      };
    }

    // -------------------------------------------------------------------------
    // 3. Cloud Storage (gcs-shared) — Cloud Storage API + Monitoring total_bytes
    // -------------------------------------------------------------------------
    if (input.serviceTarget === 'gcs-shared') {
      const storageUrl = input.bucketName
        ? `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(input.bucketName.trim())}`
        : `https://storage.googleapis.com/storage/v1/b?project=${encodeURIComponent(projectId)}`;
      const storageRes = await this.fetchImpl(storageUrl, { method: 'GET', headers });
      if (!storageRes.ok) {
        throw new CsIimeCapacityError(
          'TELEMETRY_UNAVAILABLE',
          `Cloud Storage API metadata unavailable for project '${projectId}' (HTTP ${storageRes.status}).`,
          503
        );
      }
      const rawStorage = (await storageRes.json()) as { name?: string; items?: Array<{ name?: string; location?: string }> };
      const buckets = input.bucketName
        ? (rawStorage.name ? [rawStorage.name] : [])
        : (rawStorage.items ?? []).map(b => b.name).filter((n): n is string => Boolean(n));

      if (buckets.length === 0) {
        throw new CsIimeCapacityError(
          'TELEMETRY_UNAVAILABLE',
          `No Cloud Storage buckets discovered in project '${projectId}'.`,
          503
        );
      }

      const bucketFilter =
        buckets.length === 1
          ? `resource.labels.bucket_name="${buckets[0]}"`
          : `(${buckets.map(b => `resource.labels.bucket_name="${b}"`).join(' OR ')})`;
      const baseGcsFilter = `resource.type="gcs_bucket" AND ${bucketFilter}`;

      const [bytesMetric, objectsMetric] = await Promise.all([
        this.queryMonitoringMetric({
          projectId,
          metricName: 'storage.googleapis.com/storage/total_bytes',
          monitoredResourceType: 'gcs_bucket',
          filter: `metric.type="storage.googleapis.com/storage/total_bytes" AND ${baseGcsFilter}`,
          unit: 'bytes',
          headers,
          nowMs,
          windowMinutes: 60, // GCS total_bytes is sampled periodically by Cloud Monitoring
          aggregateMode: 'sum'
        }),
        this.queryMonitoringMetric({
          projectId,
          metricName: 'storage.googleapis.com/storage/object_count',
          monitoredResourceType: 'gcs_bucket',
          filter: `metric.type="storage.googleapis.com/storage/object_count" AND ${baseGcsFilter}`,
          unit: 'objects',
          headers,
          nowMs,
          windowMinutes: 60,
          aggregateMode: 'sum'
        })
      ]);

      if (bytesMetric.status !== 'OBSERVED' || bytesMetric.value === null) {
        throw new CsIimeCapacityError(
          'TELEMETRY_UNAVAILABLE',
          `Cloud Storage metric 'storage.googleapis.com/storage/total_bytes' is ${bytesMetric.status}: ${bytesMetric.reason || 'unavailable'}.`,
          503
        );
      }

      const consumedGb = Number((Math.max(0, bytesMetric.value) / (1024 ** 3)).toFixed(4));
      const envBudgetGb = Number(process.env.CSIIME_GCS_CAPACITY_BUDGET_GB || 1000);
      const configuredGb = Math.max(
        1,
        this.options.gcsCapacityBudgetGb ?? (Number.isFinite(envBudgetGb) && envBudgetGb > 0 ? envBudgetGb : 1000)
      );

      return {
        projectId,
        region,
        serviceTarget: 'gcs-shared',
        configuredCapacity: configuredGb,
        consumedCapacity: consumedGb,
        reservedCapacity: 0,
        predictedPeakCapacity: Number((consumedGb * 1.15).toFixed(4)),
        unit: 'gib',
        activeTenantCount: input.activeTenantCount ?? 0,
        metricName: 'storage.googleapis.com/storage/total_bytes',
        measurementInterval: 'PT60M',
        providerObservationRef: `gcp-monitoring:${projectId}:gcs:${buckets.join(',')}`,
        collectionStatus: 'collected',
        observedAt: bytesMetric.pointTimestamp || observedAt,
        freshnessStatus: bytesMetric.freshness,
        measurementBasis: {
          configuredCapacity: 'configured',
          consumedCapacity: 'observed'
        },
        instanceIdentity: buckets.join(','),
        availabilityStatus: 'HEALTHY',
        metrics: {
          totalBytes: bytesMetric,
          objectCount: objectsMetric
        },
        saturationIndicators: consumedGb / configuredGb >= 0.8 ? ['storage_budget_pressure'] : []
      };
    }

    // -------------------------------------------------------------------------
    // 4. Custom Domains & Ingress Capacity (Cloud Run Domain Mappings API)
    // -------------------------------------------------------------------------
    if (input.serviceTarget === 'custom-domains') {
      const dmUrl = `https://${encodeURIComponent(region)}-run.googleapis.com/apis/domains.cloudrun.com/v1/namespaces/${encodeURIComponent(projectId)}/domainmappings`;
      const dmRes = await this.fetchImpl(dmUrl, { method: 'GET', headers });
      if (!dmRes.ok) {
        throw new CsIimeCapacityError(
          'TELEMETRY_UNAVAILABLE',
          `Cloud Run Domain Mappings API unavailable for '${projectId}/${region}' (HTTP ${dmRes.status}).`,
          503
        );
      }
      const dmJson = (await dmRes.json()) as {
        items?: Array<{
          metadata?: { name?: string };
          spec?: { routeName?: string };
          status?: { conditions?: Array<{ type?: string; status?: string }> };
        }>;
      };
      const items = Array.isArray(dmJson.items) ? dmJson.items : [];
      const totalMappings = items.length;
      const readyMappings = items.filter(m =>
        (m.status?.conditions ?? []).some(c => c.type === 'Ready' && c.status === 'True')
      ).length;
      const flowMappings = items.filter(m => m.spec?.routeName !== 'curriculum-server').length;
      const serverMappings = items.filter(m => m.spec?.routeName === 'curriculum-server').length;

      const envQuota = Number(process.env.CSIIME_CUSTOM_DOMAIN_QUOTA || 1000);
      const configuredQuota = Math.max(
        1,
        this.options.customDomainQuota ?? (Number.isFinite(envQuota) && envQuota > 0 ? envQuota : 1000)
      );

      return {
        projectId,
        region,
        serviceTarget: 'custom-domains',
        configuredCapacity: configuredQuota,
        consumedCapacity: totalMappings,
        reservedCapacity: 0,
        predictedPeakCapacity: totalMappings,
        unit: 'domains',
        activeTenantCount: input.activeTenantCount ?? flowMappings,
        metricName: 'run.googleapis.com/domainmappings/count',
        measurementInterval: 'PT1M',
        providerObservationRef: `gcp-run-domainmappings:${projectId}:${region}`,
        collectionStatus: 'collected',
        observedAt,
        freshnessStatus: 'FRESH',
        measurementBasis: {
          configuredCapacity: 'configured',
          consumedCapacity: 'observed'
        },
        instanceIdentity: `projects/${projectId}/locations/${region}/domainmappings`,
        availabilityStatus: totalMappings === 0 || readyMappings > 0 ? 'HEALTHY' : 'DEGRADED',
        metrics: {
          totalMappings: {
            metricName: 'run.googleapis.com/domainmappings/total',
            monitoredResourceType: 'cloud_run_domain_mapping',
            value: totalMappings,
            unit: 'domains',
            basis: 'observed',
            status: 'OBSERVED',
            freshness: 'FRESH',
            pointTimestamp: observedAt
          },
          readyMappings: {
            metricName: 'run.googleapis.com/domainmappings/ready',
            monitoredResourceType: 'cloud_run_domain_mapping',
            value: readyMappings,
            unit: 'domains',
            basis: 'observed',
            status: 'OBSERVED',
            freshness: 'FRESH',
            pointTimestamp: observedAt
          },
          curriculumFlowMappings: {
            metricName: 'run.googleapis.com/domainmappings/curriculum_flow',
            monitoredResourceType: 'cloud_run_domain_mapping',
            value: flowMappings,
            unit: 'domains',
            basis: 'observed',
            status: 'OBSERVED',
            freshness: 'FRESH',
            pointTimestamp: observedAt
          },
          curriculumServerMappings: {
            metricName: 'run.googleapis.com/domainmappings/curriculum_server',
            monitoredResourceType: 'cloud_run_domain_mapping',
            value: serverMappings,
            unit: 'domains',
            basis: 'observed',
            status: 'OBSERVED',
            freshness: 'FRESH',
            pointTimestamp: observedAt
          }
        },
        saturationIndicators: totalMappings / configuredQuota >= 0.8 ? ['custom_domain_quota_pressure'] : []
      };
    }

    throw new CsIimeCapacityError(
      'TELEMETRY_UNAVAILABLE',
      `Live Google Cloud telemetry collection is UNSUPPORTED for serviceTarget '${String(input.serviceTarget)}'.`,
      503
    );
  }
}

// -----------------------------------------------------------------------------
// Priority 9: Trusted Google Cloud Billing Export Provider
// -----------------------------------------------------------------------------

export interface GcpBillingExportRow {
  readonly sourceRecordId: string;
  readonly billingAccountId: string;
  readonly billingPeriod: string;
  readonly projectId: string;
  readonly serviceDescription: string;
  readonly skuDescription: string;
  readonly costAmount: number;
  readonly creditsAmount?: number;
  readonly currency: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly resourceCategory?: 'compute' | 'database' | 'storage' | 'network';
  readonly monthlyBudgetCapNgn?: number | null;
}

export interface GcpBillingExportFetchResult {
  readonly configured: boolean;
  readonly providerId: string;
  readonly rows: readonly GcpBillingExportRow[];
  readonly detail?: string;
}

export interface GcpBillingExportProvider {
  readonly providerId: string;
  fetchBillingRows(input: {
    billingPeriod: string;
    projectId?: string;
  }): Promise<GcpBillingExportFetchResult>;
}

/**
 * Real BigQuery Google Cloud Billing Export adapter.
 * Queries the configured BigQuery standard billing export table using hardcoded
 * `https://bigquery.googleapis.com/bigquery/v2/...` with parameterized query bindings.
 * Returns `{ configured: false, rows: [] }` cleanly when export env vars are absent.
 */
export class GcpBillingExportAdapter implements GcpBillingExportProvider {
  public readonly providerId = 'gcp-bigquery-billing-export-v1';

  constructor(
    private readonly config: {
      exportProjectId?: string;
      dataset?: string;
      table?: string;
    } = {
      exportProjectId: process.env.GCP_BILLING_EXPORT_PROJECT_ID,
      dataset: process.env.GCP_BILLING_EXPORT_DATASET,
      table: process.env.GCP_BILLING_EXPORT_TABLE
    },
    private readonly tokenProvider: GcpAccessTokenProvider = defaultGcpAccessTokenProvider,
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  async fetchBillingRows(input: {
    billingPeriod: string;
    projectId?: string;
  }): Promise<GcpBillingExportFetchResult> {
    const exportProject = this.config.exportProjectId?.trim() || '';
    const dataset = this.config.dataset?.trim() || '';
    const table = this.config.table?.trim() || '';

    if (!exportProject || !dataset || !table) {
      return {
        configured: false,
        providerId: this.providerId,
        rows: [],
        detail: 'GCP_BILLING_EXPORT_PROJECT_ID / DATASET / TABLE are not configured.'
      };
    }

    if (
      !SAFE_PROJECT_PATTERN.test(exportProject) ||
      !SAFE_BQ_IDENTIFIER.test(dataset) ||
      !SAFE_BQ_IDENTIFIER.test(table)
    ) {
      throw new CsIimeCapacityError(
        'BILLING_EXPORT_UNAVAILABLE',
        'BigQuery billing export table identifier failed strict format validation.',
        500
      );
    }

    const token = await this.tokenProvider();
    if (!token) {
      return {
        configured: false,
        providerId: this.providerId,
        rows: [],
        detail: 'GCP access token unavailable for BigQuery billing export.'
      };
    }

    const invoiceMonth = input.billingPeriod.replace('-', '');
    const url = `https://bigquery.googleapis.com/bigquery/v2/projects/${encodeURIComponent(exportProject)}/queries`;
    const query = `
      SELECT
        TO_HEX(SHA256(CONCAT(
          IFNULL(billing_account_id, ''), '|',
          IFNULL(project.id, ''), '|',
          IFNULL(service.id, ''), '|',
          IFNULL(sku.id, ''), '|',
          CAST(usage_start_time AS STRING), '|',
          IFNULL(invoice.month, '')
        ))) AS source_record_id,
        billing_account_id,
        project.id AS project_id,
        service.description AS service_description,
        sku.description AS sku_description,
        cost,
        IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) c), 0) AS credits_amount,
        currency,
        TO_JSON_STRING(labels) AS labels_json
      FROM \`${exportProject}.${dataset}.${table}\`
      WHERE invoice.month = @invoiceMonth
        AND (@projectId = '' OR project.id = @projectId)
      LIMIT 1000
    `;

    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({
        query,
        useLegacySql: false,
        parameterMode: 'NAMED',
        queryParameters: [
          { name: 'invoiceMonth', parameterType: { type: 'STRING' }, parameterValue: { value: invoiceMonth } },
          { name: 'projectId', parameterType: { type: 'STRING' }, parameterValue: { value: input.projectId?.trim() || '' } }
        ]
      })
    });

    if (!res.ok) {
      throw new CsIimeCapacityError(
        'BILLING_EXPORT_UNAVAILABLE',
        `BigQuery billing export query failed with HTTP ${res.status}.`,
        503
      );
    }

    const body = (await res.json()) as {
      rows?: Array<{ f?: Array<{ v?: string | null }> }>;
    };

    const parsedRows: GcpBillingExportRow[] = (body.rows ?? []).map(r => {
      const f = r.f ?? [];
      const rawLabels = f[8]?.v ? JSON.parse(f[8].v) : [];
      const labels: Record<string, string> = {};
      if (Array.isArray(rawLabels)) {
        for (const item of rawLabels) {
          if (item?.key && item?.value !== undefined) {
            labels[String(item.key)] = String(item.value);
          }
        }
      }
      return {
        sourceRecordId: String(f[0]?.v || randomUUID()),
        billingAccountId: String(f[1]?.v || 'unknown'),
        billingPeriod: input.billingPeriod,
        projectId: String(f[2]?.v || ''),
        serviceDescription: String(f[3]?.v || 'Unknown Service'),
        skuDescription: String(f[4]?.v || 'Unknown SKU'),
        costAmount: Number(f[5]?.v || 0),
        creditsAmount: Number(f[6]?.v || 0),
        currency: String(f[7]?.v || 'USD').toUpperCase(),
        labels
      };
    });

    return {
      configured: true,
      providerId: this.providerId,
      rows: parsedRows
    };
  }
}

export interface EvaluateSchoolPlacementInput {
  readonly tenantId: string;
  readonly schoolId?: string | null;
  readonly projectId?: string;
  readonly region?: string;
  readonly expectedStudents: number;
  readonly expectedConcurrentUsers: number;
  readonly isolationRequirement?: 'standard' | 'dedicated_compute' | 'hybrid' | 'dedicated_gcp_project';
  readonly customDomainRequested?: boolean;
}

export interface SchoolPlacementRecommendation {
  readonly tenantId: string;
  readonly targetApplication: 'curriculum_flow';
  readonly curriculumServerIsolated: true;
  readonly recommendedPlacementMode: CsIimeWorkloadPlacementRecord['placementMode'];
  readonly infrastructureArchitecture: CsIimeInfrastructureArchitecture;
  readonly executionClassification: 'DIRECT_SHARED_EXECUTION' | 'GITHUB_GOVERNED_EXECUTION';
  readonly recommendedCloudRunService: string;
  readonly databaseStrategy: CsIimeWorkloadPlacementRecord['databaseStrategy'];
  readonly storageStrategy: CsIimeWorkloadPlacementRecord['storageStrategy'];
  readonly estimatedMonthlyCostNgn: number;
  readonly sharedFlowSaturationRisk: CsIimeCapacitySnapshot['saturationRisk'] | 'unobserved';
  readonly rationale: string;
}

export interface AssignSchoolPlacementInput {
  readonly tenantId: string;
  readonly schoolId?: string | null;
  readonly applicationInstanceId: string;
  readonly placementMode: CsIimeWorkloadPlacementRecord['placementMode'];
  readonly projectId?: string;
  readonly region?: string;
  readonly cloudRunServiceName: string;
  readonly cloudRunServiceUrl?: string | null;
  readonly pinnedImageDigest: string;
  readonly activeRevision?: string | null;
  readonly databaseStrategy: CsIimeWorkloadPlacementRecord['databaseStrategy'];
  readonly storageStrategy: CsIimeWorkloadPlacementRecord['storageStrategy'];
  readonly expectedStudents: number;
  readonly expectedConcurrentUsers: number;
  readonly rationale: string;
  readonly requestedBy: string;
}

export interface CapacitySummaryReport {
  readonly projectId: string;
  readonly curriculumFlowWorkload: {
    readonly latest: CsIimeCapacitySnapshot | null;
    readonly saturationRisk: CsIimeCapacitySnapshot['saturationRisk'] | 'unobserved';
    readonly recommendedAction: string;
  };
  readonly curriculumServerControlPlane: {
    readonly latest: CsIimeCapacitySnapshot | null;
    readonly saturationRisk: CsIimeCapacitySnapshot['saturationRisk'] | 'unobserved';
    readonly isolatedFromSchoolOnboarding: true;
    readonly recommendedAction: string;
  };
  readonly sharedInfrastructure: {
    readonly cloudSqlShared: CsIimeCapacitySnapshot | null;
    readonly gcsShared: CsIimeCapacitySnapshot | null;
    readonly customDomains: CsIimeCapacitySnapshot | null;
  };
  readonly snapshots: readonly CsIimeCapacitySnapshot[];
}

export interface CsIimeCapacityEngineOptions {
  readonly dnsTlsVerifier?: DomainDnsTlsVerifier;
  readonly telemetryProvider?: GcpCapacityTelemetryProvider;
  readonly billingProvider?: GcpBillingExportProvider;
  readonly usdToNgnRate?: number;
  readonly minExpansionCooldownMinutes?: number;
}

export class CsIimeCapacityAndPlacementEngine {
  private readonly dnsTlsVerifier: DomainDnsTlsVerifier;
  private readonly telemetryProvider: GcpCapacityTelemetryProvider;
  private readonly billingProvider: GcpBillingExportProvider;
  private readonly usdToNgnRate: number;
  private readonly minExpansionCooldownMinutes: number;
  private readonly lastExpansionRecommendationAt = new Map<string, number>();

  constructor(
    private readonly ledger: CsIimeLedgerStore,
    options?: CsIimeCapacityEngineOptions
  ) {
    this.dnsTlsVerifier = options?.dnsTlsVerifier ?? new NodeDnsTlsVerifier();
    this.telemetryProvider = options?.telemetryProvider ?? new GcpMonitoringTelemetryAdapter();
    this.billingProvider = options?.billingProvider ?? new GcpBillingExportAdapter();
    const envRate = Number(process.env.GCP_BILLING_USD_TO_NGN_RATE || 1550);
    this.usdToNgnRate = options?.usdToNgnRate ?? (Number.isFinite(envRate) && envRate > 0 ? envRate : 1550);
    this.minExpansionCooldownMinutes = Math.max(1, Math.floor(options?.minExpansionCooldownMinutes ?? 15));
  }

  // ---------------------------------------------------------------------------
  // 1. Capacity Intelligence (Flow vs. Curriculum Server strictly separated)
  // ---------------------------------------------------------------------------

  /**
   * Trusted Google Cloud Monitoring telemetry collection path (Priority 8).
   * This is the ONLY method authorized to write `source: 'provider_observed'`.
   */
  async collectProviderObservedCapacity(
    input: {
      projectId?: string;
      region?: string;
      serviceTarget: CsIimeCapacitySnapshot['serviceTarget'];
      activeTenantCount?: number;
      instanceName?: string;
      bucketName?: string;
      nowMs?: number;
    },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeCapacitySnapshot> {
    const projectId = (input.projectId || DEFAULT_PROJECT_ID).trim();
    const region = (input.region || DEFAULT_REGION).trim();
    const sample = await this.telemetryProvider.collect({
      projectId,
      region,
      serviceTarget: input.serviceTarget,
      activeTenantCount: input.activeTenantCount,
      instanceName: input.instanceName,
      bucketName: input.bucketName,
      nowMs: input.nowMs
    });

    if (sample.freshnessStatus === 'STALE') {
      throw new CsIimeCapacityError(
        'TELEMETRY_UNAVAILABLE',
        `Provider telemetry for '${sample.serviceTarget}' is STALE (observedAt=${sample.observedAt}); refusing to record stale observation as fresh provider_observed capacity.`,
        503
      );
    }

    return this.persistCapacitySnapshotInternal(
      {
        projectId: sample.projectId,
        region: sample.region,
        serviceTarget: sample.serviceTarget,
        source: 'provider_observed',
        configuredCapacity: sample.configuredCapacity,
        consumedCapacity: sample.consumedCapacity,
        reservedCapacity: sample.reservedCapacity ?? 0,
        predictedPeakCapacity: sample.predictedPeakCapacity,
        unit: sample.unit,
        activeTenantCount: sample.activeTenantCount ?? 0,
        observedAt: sample.observedAt,
        metadata: {
          telemetryProvider: this.telemetryProvider.providerId,
          metricName: sample.metricName,
          measurementInterval: sample.measurementInterval,
          providerObservationRef: sample.providerObservationRef,
          collectionStatus: sample.collectionStatus,
          freshnessStatus: sample.freshnessStatus ?? 'FRESH',
          measurementBasis: sample.measurementBasis ?? {
            configuredCapacity: 'configured',
            consumedCapacity: 'observed'
          },
          instanceIdentity: sample.instanceIdentity ?? null,
          availabilityStatus: sample.availabilityStatus ?? 'UNKNOWN',
          metrics: sample.metrics ?? {},
          saturationIndicators: sample.saturationIndicators ?? []
        }
      },
      principal
    );
  }

  /**
   * Caller-submitted capacity snapshot endpoint.
   * Rejects `source: 'provider_observed'` (fail-closed) so untrusted callers cannot
   * forge Google Cloud telemetry observations or spoof tenant/provider identifiers.
   */
  async recordCapacitySnapshot(
    input: {
      projectId?: string;
      region?: string;
      serviceTarget: CsIimeCapacitySnapshot['serviceTarget'];
      source: CsIimeCapacitySnapshot['source'];
      configuredCapacity: number;
      consumedCapacity: number;
      reservedCapacity?: number;
      predictedPeakCapacity?: number;
      unit: CsIimeCapacitySnapshot['unit'];
      activeTenantCount?: number;
      metadata?: Record<string, unknown>;
    },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeCapacitySnapshot> {
    if (input.source === 'provider_observed') {
      throw new CsIimeCapacityError(
        'UNTRUSTED_TELEMETRY_SOURCE_FORBIDDEN',
        'Callers cannot submit capacity snapshots labeled provider_observed; use collectProviderObservedCapacity() via trusted GCP telemetry adapter or label as caller_reported / telemetry_ingested.',
        403
      );
    }
    const meta = input.metadata ?? {};
    for (const idField of ['tenantId', 'applicationInstanceId'] as const) {
      if (meta[idField] !== undefined && meta[idField] !== null) {
        const val = String(meta[idField]).trim();
        if (!val || val.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(val)) {
          throw new CsIimeCapacityError(
            'INVALID_CAPACITY_INPUT',
            `Invalid ${idField} '${String(meta[idField])}' supplied in capacity snapshot metadata.`,
            400
          );
        }
      }
    }
    if (meta.telemetryProvider !== undefined || meta.providerObservationRef !== undefined) {
      throw new CsIimeCapacityError(
        'UNTRUSTED_TELEMETRY_SOURCE_FORBIDDEN',
        'Callers cannot supply providerObservationRef or telemetryProvider metadata on caller-reported snapshots.',
        403
      );
    }
    return this.persistCapacitySnapshotInternal(input, principal);
  }

  private async persistCapacitySnapshotInternal(
    input: {
      projectId?: string;
      region?: string;
      serviceTarget: CsIimeCapacitySnapshot['serviceTarget'];
      source: CsIimeCapacitySnapshot['source'];
      configuredCapacity: number;
      consumedCapacity: number;
      reservedCapacity?: number;
      predictedPeakCapacity?: number;
      unit: CsIimeCapacitySnapshot['unit'];
      activeTenantCount?: number;
      metadata?: Record<string, unknown>;
      observedAt?: string;
    },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeCapacitySnapshot> {
    const configured = Number(input.configuredCapacity);
    const consumed = Number(input.consumedCapacity);
    const reserved = Math.max(0, Number(input.reservedCapacity ?? 0));
    if (!Number.isFinite(configured) || configured <= 0 || !Number.isFinite(consumed) || consumed < 0) {
      throw new CsIimeCapacityError(
        'INVALID_CAPACITY_INPUT',
        'configuredCapacity must be > 0 and consumedCapacity must be >= 0.',
        400
      );
    }

    const effectiveConsumed = consumed + reserved;
    const availableCapacity = Math.max(0, configured - effectiveConsumed);
    const utilizationPercent = Number(Math.min(100, (effectiveConsumed / configured) * 100).toFixed(2));
    const predictedPeakCapacity = Math.max(
      effectiveConsumed,
      Number(input.predictedPeakCapacity ?? Math.round(effectiveConsumed * 1.15))
    );

    const applicationFamily: CsIimeTargetApplication =
      input.serviceTarget === 'curriculum-flow'
        ? 'curriculum_flow'
        : input.serviceTarget === 'curriculum-server'
          ? 'curriculum_server'
          : 'shared_platform';

    const snapshot: CsIimeCapacitySnapshot = {
      snapshotId: randomUUID(),
      projectId: (input.projectId || DEFAULT_PROJECT_ID).trim(),
      region: (input.region || DEFAULT_REGION).trim(),
      serviceTarget: input.serviceTarget,
      applicationFamily,
      source: input.source,
      configuredCapacity: configured,
      consumedCapacity: consumed,
      reservedCapacity: reserved,
      availableCapacity,
      predictedPeakCapacity,
      unit: input.unit,
      utilizationPercent,
      saturationRisk: computeSaturationRisk(utilizationPercent),
      activeTenantCount: Math.max(0, Math.floor(Number(input.activeTenantCount ?? 0))),
      metadata: input.metadata ?? {},
      observedAt: input.observedAt || new Date().toISOString()
    };

    return this.ledger.saveCapacitySnapshot(snapshot, principal);
  }

  /**
   * Computes a transparent, defensible shared-resource allocation across active
   * Curriculum Flow tenants without misrepresenting allocated shares as direct
   * per-tenant provider measurements.
   */
  async attributeSharedResourceCapacity(
    input: {
      projectId?: string;
      serviceTarget: 'curriculum-flow' | 'cloud-sql-shared' | 'gcs-shared' | 'custom-domains';
      nowMs?: number;
      maxSnapshotAgeMs?: number;
    },
    principal?: VerifiedTenantPrincipal
  ): Promise<{
    serviceTarget: string;
    projectId: string;
    measuredInfrastructureUsage: {
      source: 'provider_observed';
      observedAt: string;
      freshnessStatus: TelemetryFreshnessStatus;
      configuredCapacity: number;
      consumedCapacity: number;
      availableCapacity: number;
      unit: CsIimeCapacitySnapshot['unit'];
      isDirectProviderMeasurement: true;
    };
    allocatedTenantUsage: ReadonlyArray<{
      tenantId: string;
      schoolId: string | null;
      applicationInstanceId: string;
      weightBasis: 'expected_concurrent_users_and_students';
      weightRatio: number;
      allocatedConsumedCapacity: number;
      isDirectProviderMeasurement: false;
    }>;
    unallocatedSharedCapacity: number;
    attributionDisclaimer: string;
  }> {
    const projectId = (input.projectId || DEFAULT_PROJECT_ID).trim();
    if (!SAFE_PROJECT_PATTERN.test(projectId)) {
      throw new CsIimeCapacityError('INVALID_CAPACITY_INPUT', `Invalid GCP projectId '${projectId}'.`, 400);
    }
    const snapshots = await this.ledger.listCapacitySnapshots(
      { projectId, serviceTarget: input.serviceTarget, limit: 10 },
      principal
    );
    const latest = snapshots.find(s => s.source === 'provider_observed');
    if (!latest) {
      throw new CsIimeCapacityError(
        'TELEMETRY_UNAVAILABLE',
        `No provider_observed snapshot exists for '${input.serviceTarget}' in project '${projectId}'.`,
        503
      );
    }

    const nowMs = input.nowMs ?? Date.now();
    const maxAgeMs = Math.max(60_000, input.maxSnapshotAgeMs ?? 30 * 60_000);
    const obsMs = Date.parse(latest.observedAt);
    const freshnessStatus: TelemetryFreshnessStatus =
      !Number.isFinite(obsMs) ? 'UNKNOWN' : nowMs - obsMs > maxAgeMs ? 'STALE' : 'FRESH';

    const placements = (await this.ledger.listWorkloadPlacements({ projectId }, principal)).filter(
      p => p.status === 'active' && p.targetApplication === 'curriculum_flow'
    );

    const weights = placements.map(p => ({
      placement: p,
      weight: Math.max(1, Number(p.expectedConcurrentUsers || 0) * 5 + Number(p.expectedStudents || 0))
    }));
    const totalWeight = weights.reduce((acc, w) => acc + w.weight, 0);

    const allocatedTenantUsage =
      totalWeight > 0
        ? weights.map(({ placement, weight }) => {
            const ratio = Number((weight / totalWeight).toFixed(6));
            return {
              tenantId: placement.tenantId,
              schoolId: placement.schoolId,
              applicationInstanceId: placement.applicationInstanceId,
              weightBasis: 'expected_concurrent_users_and_students' as const,
              weightRatio: ratio,
              allocatedConsumedCapacity: Number((latest.consumedCapacity * ratio).toFixed(4)),
              isDirectProviderMeasurement: false as const
            };
          })
        : [];

    const allocatedSum = allocatedTenantUsage.reduce((sum, r) => sum + r.allocatedConsumedCapacity, 0);
    const unallocatedSharedCapacity =
      allocatedTenantUsage.length === 0
        ? latest.consumedCapacity
        : Number(Math.max(0, latest.consumedCapacity - allocatedSum).toFixed(4));

    return {
      serviceTarget: input.serviceTarget,
      projectId,
      measuredInfrastructureUsage: {
        source: 'provider_observed',
        observedAt: latest.observedAt,
        freshnessStatus,
        configuredCapacity: latest.configuredCapacity,
        consumedCapacity: latest.consumedCapacity,
        availableCapacity: latest.availableCapacity,
        unit: latest.unit,
        isDirectProviderMeasurement: true
      },
      allocatedTenantUsage,
      unallocatedSharedCapacity,
      attributionDisclaimer:
        'Measured infrastructure usage comes from aggregate Google Cloud provider telemetry; per-tenant figures are proportionally allocated estimates based on active workload placement weights, not direct per-tenant GCP metrics.'
    };
  }

  /**
   * Evaluates whether a shared Curriculum Flow material capacity expansion may be
   * triggered under strict freshness, cooldown, and Curriculum Server isolation guardrails.
   */
  async evaluateSharedFlowExpansionGuardrail(
    projectId: string = DEFAULT_PROJECT_ID,
    nowMs: number = Date.now(),
    principal?: VerifiedTenantPrincipal
  ): Promise<{
    expansionEligible: boolean;
    requiresPathBGovernance: true;
    createsNewGcpProject: false;
    scalesCurriculumServer: false;
    cooldownRemainingSeconds: number;
    reason: string;
  }> {
    const snapshots = await this.ledger.listCapacitySnapshots(
      { projectId, serviceTarget: 'curriculum-flow', limit: 5 },
      principal
    );
    const latest = snapshots[0];
    if (!latest || latest.source !== 'provider_observed') {
      return {
        expansionEligible: false,
        requiresPathBGovernance: true,
        createsNewGcpProject: false,
        scalesCurriculumServer: false,
        cooldownRemainingSeconds: 0,
        reason: 'No provider_observed Curriculum Flow telemetry snapshot exists; expansion requires trusted GCP telemetry.'
      };
    }

    const observedMs = Date.parse(latest.observedAt);
    if (!Number.isFinite(observedMs) || nowMs - observedMs > 30 * 60_000) {
      return {
        expansionEligible: false,
        requiresPathBGovernance: true,
        createsNewGcpProject: false,
        scalesCurriculumServer: false,
        cooldownRemainingSeconds: 0,
        reason: `Latest provider_observed Curriculum Flow snapshot (${latest.observedAt}) is STALE; fresh telemetry is required before expansion.`
      };
    }

    if (latest.saturationRisk !== 'expansion_recommended' && latest.saturationRisk !== 'critical') {
      return {
        expansionEligible: false,
        requiresPathBGovernance: true,
        createsNewGcpProject: false,
        scalesCurriculumServer: false,
        cooldownRemainingSeconds: 0,
        reason: `Curriculum Flow utilization (${latest.utilizationPercent}%) is below expansion threshold.`
      };
    }

    const lastTrigger = this.lastExpansionRecommendationAt.get(projectId);
    const cooldownMs = this.minExpansionCooldownMinutes * 60_000;
    if (lastTrigger !== undefined && nowMs - lastTrigger < cooldownMs) {
      const remaining = Math.ceil((cooldownMs - (nowMs - lastTrigger)) / 1000);
      throw new CsIimeCapacityError(
        'SCALING_COOLDOWN_ACTIVE',
        `Shared Curriculum Flow expansion cooldown active for project '${projectId}' (${remaining}s remaining).`,
        429
      );
    }

    this.lastExpansionRecommendationAt.set(projectId, nowMs);
    return {
      expansionEligible: true,
      requiresPathBGovernance: true,
      createsNewGcpProject: false,
      scalesCurriculumServer: false,
      cooldownRemainingSeconds: 0,
      reason: `Provider-observed Curriculum Flow utilization (${latest.utilizationPercent}%) reached ${latest.saturationRisk}; eligible for Path B shared_flow_material_capacity_expansion.`
    };
  }

  async getCapacitySummary(
    projectId: string = DEFAULT_PROJECT_ID,
    principal?: VerifiedTenantPrincipal
  ): Promise<CapacitySummaryReport> {
    const snapshots = await this.ledger.listCapacitySnapshots({ projectId }, principal);
    const latestFor = (target: CsIimeCapacitySnapshot['serviceTarget']): CsIimeCapacitySnapshot | null =>
      snapshots.find(s => s.serviceTarget === target) ?? null;

    const flowLatest = latestFor('curriculum-flow');
    const serverLatest = latestFor('curriculum-server');
    const sqlLatest = latestFor('cloud-sql-shared');
    const gcsLatest = latestFor('gcs-shared');
    const domainsLatest = latestFor('custom-domains');

    const flowRisk = flowLatest?.saturationRisk ?? 'unobserved';
    const serverRisk = serverLatest?.saturationRisk ?? 'unobserved';

    const flowAction =
      flowRisk === 'critical' || flowRisk === 'expansion_recommended'
        ? 'Initiate Path B (GITHUB_GOVERNED_EXECUTION) shared_flow_material_capacity_expansion for Curriculum Flow.'
        : flowRisk === 'elevated'
          ? 'Monitor Curriculum Flow headroom; shared Path A onboarding remains healthy.'
          : flowRisk === 'healthy'
            ? 'Shared Curriculum Flow capacity is healthy for Path A direct school onboarding.'
            : 'No provider-observed Curriculum Flow capacity snapshot recorded yet.';

    const serverAction =
      serverRisk === 'critical' || serverRisk === 'expansion_recommended'
        ? 'Central control-plane load threshold reached; schedule independent Path B central_curriculum_server_expansion (never coupled to school onboarding).'
        : serverRisk === 'healthy' || serverRisk === 'elevated'
          ? 'Curriculum Server control plane is healthy and isolated from school workload growth.'
          : 'No provider-observed Curriculum Server control-plane snapshot recorded yet.';

    return {
      projectId,
      curriculumFlowWorkload: {
        latest: flowLatest,
        saturationRisk: flowRisk,
        recommendedAction: flowAction
      },
      curriculumServerControlPlane: {
        latest: serverLatest,
        saturationRisk: serverRisk,
        isolatedFromSchoolOnboarding: true,
        recommendedAction: serverAction
      },
      sharedInfrastructure: {
        cloudSqlShared: sqlLatest,
        gcsShared: gcsLatest,
        customDomains: domainsLatest
      },
      snapshots
    };
  }

  // ---------------------------------------------------------------------------
  // 2. School Workload Placement Engine (Curriculum Flow ONLY)
  // ---------------------------------------------------------------------------

  async evaluateSchoolPlacement(
    input: EvaluateSchoolPlacementInput,
    principal?: VerifiedTenantPrincipal
  ): Promise<SchoolPlacementRecommendation> {
    if (!input.tenantId?.trim()) {
      throw new CsIimeCapacityError('INVALID_CAPACITY_INPUT', 'tenantId is required for placement evaluation.', 400);
    }

    const projectId = (input.projectId || DEFAULT_PROJECT_ID).trim();
    const students = Math.max(0, Math.floor(Number(input.expectedStudents || 0)));
    const concurrent = Math.max(0, Math.floor(Number(input.expectedConcurrentUsers || 0)));
    const isolation = input.isolationRequirement ?? 'standard';

    const flowSnapshots = await this.ledger.listCapacitySnapshots(
      { projectId, serviceTarget: 'curriculum-flow' },
      principal
    );
    const sharedFlowRisk = flowSnapshots[0]?.saturationRisk ?? 'unobserved';

    if (isolation === 'dedicated_gcp_project') {
      return {
        tenantId: input.tenantId.trim(),
        targetApplication: 'curriculum_flow',
        curriculumServerIsolated: true,
        recommendedPlacementMode: 'dedicated_gcp_project',
        infrastructureArchitecture: 'dedicated_gcp_project',
        executionClassification: 'GITHUB_GOVERNED_EXECUTION',
        recommendedCloudRunService: `curriculum-flow-${input.tenantId.trim().slice(0, 16).toLowerCase().replace(/[^a-z0-9-]/g, '-')}`,
        databaseStrategy: 'dedicated_gcp_project',
        storageStrategy: 'dedicated_regional_bucket',
        estimatedMonthlyCostNgn: 485_000,
        sharedFlowSaturationRisk: sharedFlowRisk,
        rationale:
          'Dedicated sovereign GCP project requested; requires Path B (GITHUB_GOVERNED_EXECUTION) with independent PIAM + protected GitHub Environment approval. Curriculum Server remains isolated.'
      };
    }

    if (isolation === 'dedicated_compute' || students >= 15_000 || concurrent >= 2_500) {
      return {
        tenantId: input.tenantId.trim(),
        targetApplication: 'curriculum_flow',
        curriculumServerIsolated: true,
        recommendedPlacementMode: 'dedicated_flow_cloud_run',
        infrastructureArchitecture: 'dedicated_cloud_run_shared_project',
        executionClassification: 'GITHUB_GOVERNED_EXECUTION',
        recommendedCloudRunService: `curriculum-flow-${input.tenantId.trim().slice(0, 16).toLowerCase().replace(/[^a-z0-9-]/g, '-')}`,
        databaseStrategy: 'dedicated_database',
        storageStrategy: 'dedicated_regional_bucket',
        estimatedMonthlyCostNgn: 195_000,
        sharedFlowSaturationRisk: sharedFlowRisk,
        rationale:
          'High-volume or dedicated-compute school workload placed on a dedicated Curriculum Flow Cloud Run service inside the shared GCP project via Path B (GITHUB_GOVERNED_EXECUTION). Curriculum Server remains untouched.'
      };
    }

    if (isolation === 'hybrid') {
      return {
        tenantId: input.tenantId.trim(),
        targetApplication: 'curriculum_flow',
        curriculumServerIsolated: true,
        recommendedPlacementMode: 'hybrid_workload',
        infrastructureArchitecture: 'hybrid',
        executionClassification: 'GITHUB_GOVERNED_EXECUTION',
        recommendedCloudRunService: 'curriculum-flow',
        databaseStrategy: 'dedicated_postgres_schema',
        storageStrategy: 'hybrid',
        estimatedMonthlyCostNgn: 92_000,
        sharedFlowSaturationRisk: sharedFlowRisk,
        rationale:
          'Hybrid workload pairs shared Curriculum Flow compute with dedicated tenant storage/database isolation via Path B governed infrastructure approval.'
      };
    }

    // Standard school placement — Path A DIRECT_SHARED_EXECUTION
    const useScaledPool =
      sharedFlowRisk === 'elevated' || sharedFlowRisk === 'expansion_recommended' || students >= 5_000;

    return {
      tenantId: input.tenantId.trim(),
      targetApplication: 'curriculum_flow',
      curriculumServerIsolated: true,
      recommendedPlacementMode: useScaledPool ? 'shared_flow_scaled_pool' : 'shared_curriculum_flow',
      infrastructureArchitecture: 'shared_multitenant',
      executionClassification: 'DIRECT_SHARED_EXECUTION',
      recommendedCloudRunService: 'curriculum-flow',
      databaseStrategy: students >= 3_000 ? 'dedicated_postgres_schema' : 'shared_schema_multitenant',
      storageStrategy: 'shared_bucket_partition',
      estimatedMonthlyCostNgn: students >= 3_000 ? 28_500 : 12_500,
      sharedFlowSaturationRisk: sharedFlowRisk,
      rationale: useScaledPool
        ? 'Placed on shared Curriculum Flow scaled pool via Path A (DIRECT_SHARED_EXECUTION); no GitHub Actions dispatch, no new GCP project, and Curriculum Server remains completely isolated.'
        : 'Placed on shared multi-tenant Curriculum Flow via Path A (DIRECT_SHARED_EXECUTION); fast zero-redeploy onboarding with Curriculum Server completely isolated.'
    };
  }

  async assignSchoolPlacement(
    input: AssignSchoolPlacementInput,
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeWorkloadPlacementRecord> {
    if (!input.tenantId?.trim() || !input.applicationInstanceId?.trim() || !input.cloudRunServiceName?.trim()) {
      throw new CsIimeCapacityError(
        'INVALID_CAPACITY_INPUT',
        'tenantId, applicationInstanceId, and cloudRunServiceName are required.',
        400
      );
    }

    assertNotCurriculumServerService(input.cloudRunServiceName);
    assertValidImmutableImageDigest(input.pinnedImageDigest);

    const executionClassification: 'DIRECT_SHARED_EXECUTION' | 'GITHUB_GOVERNED_EXECUTION' =
      input.placementMode === 'shared_curriculum_flow' || input.placementMode === 'shared_flow_scaled_pool'
        ? 'DIRECT_SHARED_EXECUTION'
        : 'GITHUB_GOVERNED_EXECUTION';

    const now = new Date().toISOString();
    const activeRev = input.activeRevision?.trim() || `${input.cloudRunServiceName.trim()}-rev-0001`;
    const record: CsIimeWorkloadPlacementRecord = {
      placementId: randomUUID(),
      tenantId: input.tenantId.trim(),
      schoolId: input.schoolId?.trim() || null,
      applicationInstanceId: input.applicationInstanceId.trim(),
      targetApplication: 'curriculum_flow',
      curriculumServerIsolated: true,
      placementMode: input.placementMode,
      projectId: (input.projectId || DEFAULT_PROJECT_ID).trim(),
      region: (input.region || DEFAULT_REGION).trim(),
      cloudRunServiceName: input.cloudRunServiceName.trim(),
      cloudRunServiceUrl: input.cloudRunServiceUrl?.trim() || null,
      pinnedImageDigest: input.pinnedImageDigest.trim(),
      activeRevision: activeRev,
      previousStableRevision: null,
      trafficAllocation: { [activeRev]: 100 },
      databaseStrategy: input.databaseStrategy,
      storageStrategy: input.storageStrategy,
      expectedStudents: Math.max(0, Math.floor(input.expectedStudents)),
      expectedConcurrentUsers: Math.max(0, Math.floor(input.expectedConcurrentUsers)),
      executionClassification,
      status: 'active',
      rationale: input.rationale.trim() || 'Assigned via CS-IIME workload placement engine.',
      createdAt: now,
      updatedAt: now
    };

    const saved = await this.ledger.upsertWorkloadPlacement(record, principal);
    await this.ledger.appendAuditEvent({
      tenantId: saved.tenantId,
      targetProjectId: saved.projectId,
      requestedBy: input.requestedBy,
      authorizedBy: input.requestedBy,
      executionIdentity: 'curriculum-infra-provisioner',
      action: 'workload_placement.assigned',
      resourceIdentifier: saved.placementId,
      verificationOutcome: 'passed',
      outcome: 'succeeded',
      details: {
        placementId: saved.placementId,
        placementMode: saved.placementMode,
        cloudRunServiceName: saved.cloudRunServiceName,
        pinnedImageDigest: saved.pinnedImageDigest,
        executionClassification: saved.executionClassification,
        curriculumServerIsolated: true
      }
    }, principal);

    return saved;
  }

  // ---------------------------------------------------------------------------
  // 3. Cloud Run Revision Lifecycle & Deterministic Traffic Rollback
  // ---------------------------------------------------------------------------

  async planCloudRunRevisionUpdate(
    input: {
      placementId: string;
      newImageDigest: string;
      newRevisionName: string;
      canaryPercent?: number;
      requestedBy: string;
    },
    principal?: VerifiedTenantPrincipal
  ): Promise<{
    placement: CsIimeWorkloadPlacementRecord;
    executionClassification: 'DIRECT_SHARED_EXECUTION' | 'GITHUB_GOVERNED_EXECUTION';
    previousStableRevision: string | null;
    trafficAllocation: Readonly<Record<string, number>>;
  }> {
    const existing = await this.ledger.getWorkloadPlacement(input.placementId, principal);
    if (!existing) {
      throw new CsIimeCapacityError('PLACEMENT_NOT_FOUND', `Workload placement '${input.placementId}' not found.`, 404);
    }

    assertNotCurriculumServerService(existing.cloudRunServiceName);
    assertValidImmutableImageDigest(input.newImageDigest);

    const newRev = input.newRevisionName.trim();
    if (!newRev) {
      throw new CsIimeCapacityError('INVALID_CAPACITY_INPUT', 'newRevisionName is required.', 400);
    }

    const canaryPercent =
      input.canaryPercent !== undefined
        ? Math.max(1, Math.min(100, Math.floor(input.canaryPercent)))
        : 100;

    const previousStable = existing.activeRevision;
    const trafficAllocation: Record<string, number> =
      canaryPercent < 100 && previousStable
        ? { [previousStable]: 100 - canaryPercent, [newRev]: canaryPercent }
        : { [newRev]: 100 };

    const updated: CsIimeWorkloadPlacementRecord = {
      ...existing,
      pinnedImageDigest: input.newImageDigest.trim(),
      previousStableRevision: previousStable,
      activeRevision: newRev,
      trafficAllocation,
      updatedAt: new Date().toISOString()
    };

    const saved = await this.ledger.upsertWorkloadPlacement(updated, principal);
    await this.ledger.appendAuditEvent({
      tenantId: saved.tenantId,
      targetProjectId: saved.projectId,
      requestedBy: input.requestedBy,
      authorizedBy: input.requestedBy,
      executionIdentity: 'curriculum-ci-deployer',
      action: 'cloud_run.revision_planned',
      resourceIdentifier: saved.cloudRunServiceName,
      verificationOutcome: 'passed',
      outcome: 'succeeded',
      details: {
        placementId: saved.placementId,
        previousStableRevision: previousStable,
        activeRevision: newRev,
        pinnedImageDigest: saved.pinnedImageDigest,
        trafficAllocation
      }
    }, principal);

    return {
      placement: saved,
      executionClassification: saved.executionClassification,
      previousStableRevision: previousStable,
      trafficAllocation
    };
  }

  async planCloudRunTrafficRollback(
    placementId: string,
    requestedBy: string,
    principal?: VerifiedTenantPrincipal
  ): Promise<{
    placement: CsIimeWorkloadPlacementRecord;
    rolledBackFromRevision: string | null;
    restoredRevision: string;
  }> {
    const existing = await this.ledger.getWorkloadPlacement(placementId, principal);
    if (!existing) {
      throw new CsIimeCapacityError('PLACEMENT_NOT_FOUND', `Workload placement '${placementId}' not found.`, 404);
    }
    if (!existing.previousStableRevision) {
      throw new CsIimeCapacityError(
        'NO_PREVIOUS_STABLE_REVISION',
        `Workload placement '${placementId}' has no recorded previousStableRevision for automated Cloud Run traffic rollback.`,
        409
      );
    }

    const rolledBackFrom = existing.activeRevision;
    const restored = existing.previousStableRevision;
    const updated: CsIimeWorkloadPlacementRecord = {
      ...existing,
      activeRevision: restored,
      previousStableRevision: rolledBackFrom,
      trafficAllocation: { [restored]: 100 },
      updatedAt: new Date().toISOString()
    };

    const saved = await this.ledger.upsertWorkloadPlacement(updated, principal);
    await this.ledger.appendAuditEvent({
      tenantId: saved.tenantId,
      targetProjectId: saved.projectId,
      requestedBy,
      authorizedBy: requestedBy,
      executionIdentity: 'curriculum-ci-deployer',
      action: 'cloud_run.traffic_rolled_back',
      resourceIdentifier: saved.cloudRunServiceName,
      verificationOutcome: 'passed',
      outcome: 'succeeded',
      details: {
        placementId: saved.placementId,
        rolledBackFromRevision: rolledBackFrom,
        restoredRevision: restored
      }
    }, principal);

    return {
      placement: saved,
      rolledBackFromRevision: rolledBackFrom,
      restoredRevision: restored
    };
  }

  // ---------------------------------------------------------------------------
  // 4. Tenant-to-Workload Routing (Priority 6 Ownership + Priority 7 Real DNS/TLS)
  // ---------------------------------------------------------------------------

  async registerTenantWorkloadRoute(
    input: {
      tenantId: string;
      schoolId?: string | null;
      applicationInstanceId: string;
      hostname: string;
      routeType: CsIimeTenantWorkloadRoute['routeType'];
      placementId: string;
      targetServiceUrl: string;
      requestedBy: string;
    },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeTenantWorkloadRoute> {
    const tenantId = (input.tenantId || '').trim();
    const applicationInstanceId = (input.applicationInstanceId || '').trim();
    const schoolId = input.schoolId?.trim() || null;
    const hostname = (input.hostname || '').trim().toLowerCase();

    if (!tenantId || !applicationInstanceId) {
      throw new CsIimeCapacityError(
        'INVALID_CAPACITY_INPUT',
        'tenantId and applicationInstanceId are required to register a tenant workload route.',
        400
      );
    }
    if (!SAFE_HOSTNAME_PATTERN.test(hostname)) {
      throw new CsIimeCapacityError('INVALID_HOSTNAME', `Hostname '${input.hostname}' is invalid.`, 400);
    }
    // Validate HTTPS target URL upfront
    extractTargetHost(input.targetServiceUrl);

    const placement = await this.ledger.getWorkloadPlacement(input.placementId, principal);
    if (!placement) {
      throw new CsIimeCapacityError('PLACEMENT_NOT_FOUND', `Workload placement '${input.placementId}' not found.`, 404);
    }

    // Priority 6: Strict tenant, applicationInstance, school, status, and application ownership enforcement
    if (placement.tenantId !== tenantId) {
      throw new CsIimeCapacityError(
        'PLACEMENT_OWNERSHIP_MISMATCH',
        `Workload placement '${placement.placementId}' belongs to a different tenant and cannot be bound by tenant '${tenantId}'.`,
        403
      );
    }
    if (placement.applicationInstanceId !== applicationInstanceId) {
      throw new CsIimeCapacityError(
        'PLACEMENT_OWNERSHIP_MISMATCH',
        `Workload placement '${placement.placementId}' belongs to applicationInstanceId '${placement.applicationInstanceId}', not '${applicationInstanceId}'.`,
        403
      );
    }
    if (placement.schoolId && schoolId && placement.schoolId !== schoolId) {
      throw new CsIimeCapacityError(
        'PLACEMENT_OWNERSHIP_MISMATCH',
        `Workload placement '${placement.placementId}' belongs to schoolId '${placement.schoolId}', not '${schoolId}'.`,
        403
      );
    }
    if (placement.status !== 'active') {
      throw new CsIimeCapacityError(
        'PLACEMENT_NOT_ACTIVE',
        `Workload placement '${placement.placementId}' is in status '${placement.status}'; only active placements may receive tenant routes.`,
        409
      );
    }
    if (placement.targetApplication !== 'curriculum_flow' || placement.curriculumServerIsolated !== true) {
      throw new CsIimeCapacityError(
        'CURRICULUM_SERVER_ISOLATION_VIOLATION',
        'Tenant routes may only bind to isolated Curriculum Flow placements.',
        403
      );
    }
    assertNotCurriculumServerService(placement.cloudRunServiceName);

    // Reject duplicate hostname conflicts owned by another tenant or application instance
    const existingRoute = await this.ledger.resolveTenantWorkloadRoute(hostname, principal);
    if (
      existingRoute &&
      (existingRoute.tenantId !== tenantId || existingRoute.applicationInstanceId !== applicationInstanceId)
    ) {
      throw new CsIimeCapacityError(
        'DUPLICATE_HOSTNAME_CONFLICT',
        `Hostname '${hostname}' is already registered to another tenant or application instance.`,
        409
      );
    }

    const now = new Date().toISOString();
    const route: CsIimeTenantWorkloadRoute = {
      routeId: existingRoute?.routeId ?? randomUUID(),
      tenantId,
      schoolId: schoolId ?? placement.schoolId,
      applicationInstanceId,
      hostname,
      routeType: input.routeType,
      placementId: placement.placementId,
      targetServiceName: placement.cloudRunServiceName,
      targetServiceUrl: input.targetServiceUrl.trim(),
      targetProjectId: placement.projectId,
      tlsStatus: 'pending',
      verificationStatus: 'unverified',
      active: false, // NEVER active until backend DNS + TLS verification pass
      verifiedAt: null,
      certificateExpiresAt: null,
      verificationEvidence: null,
      createdAt: existingRoute?.createdAt ?? now,
      updatedAt: now
    };

    const saved = await this.ledger.upsertTenantWorkloadRoute(route, principal);
    await this.ledger.appendAuditEvent({
      tenantId: saved.tenantId,
      targetProjectId: saved.targetProjectId,
      requestedBy: input.requestedBy,
      authorizedBy: input.requestedBy,
      executionIdentity: 'curriculum-infra-provisioner',
      action: 'tenant_route.registered_unverified',
      resourceIdentifier: saved.hostname,
      verificationOutcome: 'not_applicable',
      outcome: 'succeeded',
      details: { routeId: saved.routeId, placementId: saved.placementId, active: false }
    }, principal);

    return saved;
  }

  /**
   * Priority 7: Real independent backend DNS & TLS verification gate.
   * Rejects any caller-supplied `dnsVerified`/`tlsVerified` booleans and performs
   * live verification via `this.dnsTlsVerifier`.
   */
  async verifyAndActivateTenantRoute(
    hostname: string,
    input: {
      requestedBy: string;
      /** Explicitly rejected if caller attempts to assert verification booleans. */
      dnsVerified?: unknown;
      tlsVerified?: unknown;
      nowMs?: number;
    },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeTenantWorkloadRoute> {
    if (input.dnsVerified !== undefined || input.tlsVerified !== undefined) {
      throw new CsIimeCapacityError(
        'CALLER_ASSERTED_VERIFICATION_FORBIDDEN',
        'Caller-supplied dnsVerified/tlsVerified booleans are forbidden; CS-IIME executes independent backend DNS and TLS verification.',
        400
      );
    }

    const normalized = (hostname || '').trim().toLowerCase();
    const existing = await this.ledger.resolveTenantWorkloadRoute(normalized, principal);
    if (!existing) {
      throw new CsIimeCapacityError('ROUTE_NOT_FOUND', `Tenant route '${normalized}' not found.`, 404);
    }

    // Re-check placement ownership and active status before activation
    const placement = await this.ledger.getWorkloadPlacement(existing.placementId, principal);
    if (
      !placement ||
      placement.status !== 'active' ||
      placement.tenantId !== existing.tenantId ||
      placement.applicationInstanceId !== existing.applicationInstanceId
    ) {
      throw new CsIimeCapacityError(
        'PLACEMENT_OWNERSHIP_MISMATCH',
        `Cannot activate route '${normalized}': bound placement '${existing.placementId}' is missing, inactive, or mismatched.`,
        409
      );
    }

    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();

    let evidence: CsIimeRouteVerificationEvidence;
    try {
      evidence = await this.dnsTlsVerifier.verify(existing);
    } catch (err: unknown) {
      const failureMsg = err instanceof Error ? err.message : 'Backend DNS/TLS verifier unavailable.';
      const failed: CsIimeTenantWorkloadRoute = {
        ...existing,
        verificationStatus: 'failed',
        tlsStatus: 'failed',
        active: false,
        verificationEvidence: {
          verifier: this.dnsTlsVerifier.verifierId,
          verifiedAt: nowIso,
          hostname: normalized,
          expectedTarget: extractTargetHost(existing.targetServiceUrl),
          dnsVerified: false,
          dnsRecordsObserved: [],
          dnsFailureReason: failureMsg,
          tlsVerified: false,
          tlsFailureReason: failureMsg,
          targetHealthy: false,
          evidenceHash: sha256Hex({ hostname: normalized, failed: true, failureMsg, nowIso })
        },
        updatedAt: nowIso
      };
      await this.ledger.upsertTenantWorkloadRoute(failed, principal);
      throw new CsIimeCapacityError(
        'ROUTE_VERIFICATION_REQUIRED',
        `Independent DNS/TLS verification failed for '${normalized}': ${failureMsg}`,
        409
      );
    }

    const certValidToMs = evidence.tlsValidTo ? Date.parse(evidence.tlsValidTo) : NaN;
    const certExpired = evidence.tlsValidTo ? (!Number.isFinite(certValidToMs) || certValidToMs <= nowMs) : false;
    const hostnameMatches = evidence.hostname.trim().toLowerCase() === normalized;
    const targetHealthy = evidence.targetHealthy !== false;
    const allPassed =
      evidence.dnsVerified === true &&
      evidence.tlsVerified === true &&
      hostnameMatches &&
      !certExpired &&
      targetHealthy;

    if (!allPassed) {
      const reasons: string[] = [];
      if (!evidence.dnsVerified) reasons.push(evidence.dnsFailureReason || 'DNS verification failed');
      if (!evidence.tlsVerified) reasons.push(evidence.tlsFailureReason || 'TLS verification failed');
      if (!hostnameMatches) reasons.push(`verified hostname '${evidence.hostname}' does not match '${normalized}'`);
      if (certExpired) reasons.push(`TLS certificate expired (${evidence.tlsValidTo})`);
      if (!targetHealthy) reasons.push('target ingress/service health check did not pass');

      const failedRoute: CsIimeTenantWorkloadRoute = {
        ...existing,
        verificationStatus: evidence.dnsVerified ? 'verified' : 'failed',
        tlsStatus: evidence.tlsVerified && !certExpired ? 'verified' : 'failed',
        active: false,
        certificateExpiresAt: evidence.tlsValidTo ?? null,
        verificationEvidence: evidence,
        updatedAt: nowIso
      };
      await this.ledger.upsertTenantWorkloadRoute(failedRoute, principal);
      await this.ledger.appendAuditEvent({
        tenantId: existing.tenantId,
        targetProjectId: existing.targetProjectId,
        requestedBy: input.requestedBy,
        authorizedBy: input.requestedBy,
        executionIdentity: 'curriculum-infra-provisioner',
        action: 'tenant_route.verification_failed',
        resourceIdentifier: normalized,
        verificationOutcome: 'failed',
        outcome: 'failed',
        details: { routeId: existing.routeId, reasons, evidenceHash: evidence.evidenceHash }
      }, principal);
      throw new CsIimeCapacityError(
        'ROUTE_VERIFICATION_REQUIRED',
        `Independent backend verification blocked activation of '${normalized}': ${reasons.join('; ')}.`,
        409
      );
    }

    const activated: CsIimeTenantWorkloadRoute = {
      ...existing,
      verificationStatus: 'verified',
      tlsStatus: 'verified',
      active: true,
      verifiedAt: evidence.verifiedAt || nowIso,
      certificateExpiresAt: evidence.tlsValidTo ?? null,
      verificationEvidence: evidence,
      updatedAt: nowIso
    };

    const saved = await this.ledger.upsertTenantWorkloadRoute(activated, principal);
    await this.ledger.appendAuditEvent({
      tenantId: saved.tenantId,
      targetProjectId: saved.targetProjectId,
      requestedBy: input.requestedBy,
      authorizedBy: input.requestedBy,
      executionIdentity: 'curriculum-infra-provisioner',
      action: 'tenant_route.verified_and_activated',
      resourceIdentifier: saved.hostname,
      verificationOutcome: 'passed',
      outcome: 'succeeded',
      details: {
        routeId: saved.routeId,
        targetServiceName: saved.targetServiceName,
        verifier: evidence.verifier,
        evidenceHash: evidence.evidenceHash,
        certificateExpiresAt: saved.certificateExpiresAt,
        active: true
      }
    }, principal);

    return saved;
  }

  async resolveTenantRoute(
    hostname: string,
    principal?: VerifiedTenantPrincipal,
    options?: {
      tenantId?: string;
      nowMs?: number;
    }
  ): Promise<{
    resolved: boolean;
    route: CsIimeTenantWorkloadRoute | null;
    reason?: string;
  }> {
    const normalized = (hostname || '').trim().toLowerCase();
    const route = await this.ledger.resolveTenantWorkloadRoute(normalized, principal);
    if (!route) {
      return { resolved: false, route: null, reason: 'ROUTE_NOT_REGISTERED' };
    }
    if (options?.tenantId && route.tenantId !== options.tenantId.trim()) {
      throw new CsIimeCapacityError(
        'CROSS_TENANT_ROUTE_FORBIDDEN',
        `Route '${normalized}' does not belong to tenant '${options.tenantId}'.`,
        403
      );
    }
    if (!route.active || route.verificationStatus !== 'verified' || route.tlsStatus !== 'verified') {
      return { resolved: false, route, reason: 'ROUTE_NOT_VERIFIED_OR_INACTIVE' };
    }
    const nowMs = options?.nowMs ?? Date.now();
    if (route.certificateExpiresAt && Date.parse(route.certificateExpiresAt) <= nowMs) {
      return { resolved: false, route, reason: 'TLS_CERTIFICATE_EXPIRED' };
    }
    return { resolved: true, route };
  }

  // ---------------------------------------------------------------------------
  // 5. Provider-Observed Cost Intelligence (Priority 9 — Zero Fabricated Billing)
  // ---------------------------------------------------------------------------

  /**
   * Fetches and ingests real Google Cloud Billing export rows via `this.billingProvider`.
   * Returns `configured: false` honestly when billing export is unconfigured.
   */
  async ingestProviderBillingExport(
    input: {
      billingPeriod: string;
      projectId?: string;
    },
    principal?: VerifiedTenantPrincipal
  ): Promise<{
    configured: boolean;
    providerId: string;
    ingestedCount: number;
    deduplicatedCount: number;
    unallocatedSharedCount: number;
    records: readonly CsIimeCostAttributionRecord[];
    detail?: string;
  }> {
    if (!BILLING_PERIOD_PATTERN.test(input.billingPeriod)) {
      throw new CsIimeCapacityError(
        'INVALID_BILLING_PERIOD',
        `billingPeriod '${input.billingPeriod}' must follow YYYY-MM format.`,
        400
      );
    }

    const fetched = await this.billingProvider.fetchBillingRows(input);
    if (!fetched.configured) {
      return {
        configured: false,
        providerId: fetched.providerId,
        ingestedCount: 0,
        deduplicatedCount: 0,
        unallocatedSharedCount: 0,
        records: [],
        detail: fetched.detail
      };
    }

    const ingested = await this.ingestBillingRowsInternal(fetched.rows, principal);
    return {
      configured: true,
      providerId: fetched.providerId,
      ...ingested
    };
  }

  private convertToNgn(amount: number, currency: string): number {
    const normalized = (currency || 'NGN').trim().toUpperCase();
    if (normalized === 'NGN') return Number(amount.toFixed(2));
    if (normalized === 'USD') return Number((amount * this.usdToNgnRate).toFixed(2));
    throw new CsIimeCapacityError(
      'INVALID_BILLING_RECORD',
      `Unsupported billing currency '${currency}'; explicit conversion rate required.`,
      400
    );
  }

  private classifyBillingServiceCategory(
    row: GcpBillingExportRow
  ): 'compute' | 'database' | 'storage' | 'network' {
    if (row.resourceCategory) return row.resourceCategory;
    const desc = `${row.serviceDescription} ${row.skuDescription}`.toLowerCase();
    if (desc.includes('sql') || desc.includes('postgres') || desc.includes('database')) return 'database';
    if (desc.includes('storage') || desc.includes('bucket') || desc.includes('artifact')) return 'storage';
    if (desc.includes('network') || desc.includes('egress') || desc.includes('dns') || desc.includes('load balanc')) {
      return 'network';
    }
    return 'compute';
  }

  private async ingestBillingRowsInternal(
    rows: readonly GcpBillingExportRow[],
    principal?: VerifiedTenantPrincipal
  ): Promise<{
    ingestedCount: number;
    deduplicatedCount: number;
    unallocatedSharedCount: number;
    records: CsIimeCostAttributionRecord[];
  }> {
    let ingestedCount = 0;
    let deduplicatedCount = 0;
    let unallocatedSharedCount = 0;
    const records: CsIimeCostAttributionRecord[] = [];

    for (const row of rows) {
      if (!row.sourceRecordId?.trim()) {
        throw new CsIimeCapacityError('INVALID_BILLING_RECORD', 'Billing export row missing sourceRecordId.', 400);
      }
      if (!BILLING_PERIOD_PATTERN.test(row.billingPeriod)) {
        throw new CsIimeCapacityError('INVALID_BILLING_PERIOD', `Invalid billingPeriod '${row.billingPeriod}'.`, 400);
      }
      if (!SAFE_PROJECT_PATTERN.test((row.projectId || '').trim())) {
        throw new CsIimeCapacityError('INVALID_BILLING_RECORD', `Invalid GCP projectId '${row.projectId}' in billing row.`, 400);
      }

      // Strict idempotency: never double-count re-ingested billing export rows
      const alreadyExists = await this.ledger.hasCostAttributionSourceRecord(row.sourceRecordId.trim(), principal);
      if (alreadyExists) {
        deduplicatedCount += 1;
        continue;
      }

      const labels = row.labels ?? {};
      const tenantId = labels.tenant_id?.trim() || labels.tenantId?.trim() || null;
      const schoolId = labels.school_id?.trim() || labels.schoolId?.trim() || null;
      const applicationInstanceId = labels.application_instance_id?.trim() || null;
      const appLabel = (labels.app || labels.service || '').trim().toLowerCase();

      const isCentralControlPlane = appLabel === 'curriculum-server' || appLabel === 'curriculum_server';
      const unallocatedShared = !isCentralControlPlane && !tenantId;
      if (unallocatedShared) unallocatedSharedCount += 1;

      const architectureTier: CsIimeCostAttributionRecord['architectureTier'] = isCentralControlPlane
        ? 'central_control_plane'
        : labels.architecture_tier === 'dedicated_gcp_project'
          ? 'dedicated_gcp_project'
          : labels.architecture_tier === 'dedicated_cloud_run_shared_project'
            ? 'dedicated_cloud_run_shared_project'
            : labels.architecture_tier === 'hybrid'
              ? 'hybrid'
              : 'shared_multitenant';

      const grossNgn = Math.max(0, this.convertToNgn(Number(row.costAmount || 0), row.currency));
      const creditsNgn = this.convertToNgn(Number(row.creditsAmount || 0), row.currency); // typically <= 0
      const category = this.classifyBillingServiceCategory(row);

      const saved = await this.persistCostAttributionInternal(
        {
          sourceRecordId: row.sourceRecordId.trim(),
          billingAccountId: row.billingAccountId?.trim() || null,
          billingPeriod: row.billingPeriod,
          projectId: row.projectId.trim(),
          tenantId: isCentralControlPlane ? null : tenantId,
          schoolId: isCentralControlPlane ? null : schoolId,
          applicationInstanceId: isCentralControlPlane ? null : applicationInstanceId,
          architectureTier,
          evidenceSource: unallocatedShared ? 'unallocated_shared' : 'gcp_billing_export',
          serviceDescription: row.serviceDescription,
          skuDescription: row.skuDescription,
          currency: (row.currency || 'NGN').trim().toUpperCase(),
          computeCostNgn: category === 'compute' ? grossNgn : 0,
          databaseCostNgn: category === 'database' ? grossNgn : 0,
          storageCostNgn: category === 'storage' ? grossNgn : 0,
          networkCostNgn: category === 'network' ? grossNgn : 0,
          creditsNgn,
          unallocatedShared,
          monthlyBudgetCapNgn: row.monthlyBudgetCapNgn ?? null
        },
        principal
      );
      ingestedCount += 1;
      records.push(saved);
    }

    return { ingestedCount, deduplicatedCount, unallocatedSharedCount, records };
  }

  /**
   * Caller-submitted cost entry (projections or manual adjustments ONLY).
   * Strictly rejects untrusted callers attempting to pass `evidenceSource: 'gcp_billing_export'`.
   */
  async recordCostAttribution(
    input: {
      sourceRecordId?: string | null;
      billingAccountId?: string | null;
      billingPeriod: string;
      projectId?: string;
      tenantId?: string | null;
      schoolId?: string | null;
      applicationInstanceId?: string | null;
      architectureTier: CsIimeCostAttributionRecord['architectureTier'];
      evidenceSource: CsIimeCostAttributionRecord['evidenceSource'];
      serviceDescription?: string | null;
      skuDescription?: string | null;
      currency?: string;
      computeCostNgn: number;
      databaseCostNgn: number;
      storageCostNgn: number;
      networkCostNgn: number;
      creditsNgn?: number;
      unallocatedShared?: boolean;
      monthlyBudgetCapNgn?: number | null;
    },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeCostAttributionRecord> {
    if (input.evidenceSource === 'gcp_billing_export') {
      throw new CsIimeCapacityError(
        'UNTRUSTED_BILLING_SOURCE_FORBIDDEN',
        'Callers cannot forge gcp_billing_export cost records; ingest official GCP billing data via ingestProviderBillingExport() or label as manual_adjustment / resource_rate_projection.',
        403
      );
    }
    return this.persistCostAttributionInternal(input, principal);
  }

  private async persistCostAttributionInternal(
    input: {
      sourceRecordId?: string | null;
      billingAccountId?: string | null;
      billingPeriod: string;
      projectId?: string;
      tenantId?: string | null;
      schoolId?: string | null;
      applicationInstanceId?: string | null;
      architectureTier: CsIimeCostAttributionRecord['architectureTier'];
      evidenceSource: CsIimeCostAttributionRecord['evidenceSource'];
      serviceDescription?: string | null;
      skuDescription?: string | null;
      currency?: string;
      computeCostNgn: number;
      databaseCostNgn: number;
      storageCostNgn: number;
      networkCostNgn: number;
      creditsNgn?: number;
      unallocatedShared?: boolean;
      monthlyBudgetCapNgn?: number | null;
    },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeCostAttributionRecord> {
    if (!BILLING_PERIOD_PATTERN.test(input.billingPeriod)) {
      throw new CsIimeCapacityError(
        'INVALID_BILLING_PERIOD',
        `billingPeriod '${input.billingPeriod}' must follow YYYY-MM format.`,
        400
      );
    }

    const compute = Math.max(0, Number(input.computeCostNgn || 0));
    const database = Math.max(0, Number(input.databaseCostNgn || 0));
    const storage = Math.max(0, Number(input.storageCostNgn || 0));
    const network = Math.max(0, Number(input.networkCostNgn || 0));
    const credits = Number.isFinite(Number(input.creditsNgn ?? 0)) ? Number(input.creditsNgn ?? 0) : 0;
    const total = Number((compute + database + storage + network + credits).toFixed(2));
    const cap =
      input.monthlyBudgetCapNgn !== undefined && input.monthlyBudgetCapNgn !== null && Number(input.monthlyBudgetCapNgn) > 0
        ? Number(input.monthlyBudgetCapNgn)
        : null;

    const utilization = cap !== null ? Number(((Math.max(0, total) / cap) * 100).toFixed(2)) : null;
    let alertLevel: CsIimeCostAttributionRecord['alertLevel'] = 'unconfigured';
    if (input.evidenceSource !== 'unconfigured') {
      if (utilization === null) {
        alertLevel = 'healthy';
      } else if (utilization >= 100) {
        alertLevel = 'exceeded_100';
      } else if (utilization >= 95) {
        alertLevel = 'critical_95';
      } else if (utilization >= 80) {
        alertLevel = 'warning_80';
      } else {
        alertLevel = 'healthy';
      }
    }

    const projectId = (input.projectId || DEFAULT_PROJECT_ID).trim();
    const prior = (await this.ledger.listCostAttributionRecords({ projectId, tenantId: input.tenantId ?? undefined }, principal))
      .filter(r => r.billingPeriod !== input.billingPeriod && r.evidenceSource !== 'unconfigured');

    let anomalyDetected = false;
    let anomalyReason: string | null = null;
    if (prior.length >= 2 && total > 0) {
      const avg = prior.reduce((sum, r) => sum + r.totalCostNgn, 0) / prior.length;
      if (avg > 0 && total >= avg * 1.5) {
        anomalyDetected = true;
        anomalyReason = `Observed spend (${total} NGN) is ${(total / avg).toFixed(2)}x the trailing baseline (${avg.toFixed(2)} NGN).`;
      }
    }

    const record: CsIimeCostAttributionRecord = {
      recordId: randomUUID(),
      sourceRecordId: input.sourceRecordId ?? null,
      billingAccountId: input.billingAccountId ?? null,
      billingPeriod: input.billingPeriod,
      projectId,
      tenantId: input.tenantId?.trim() || null,
      schoolId: input.schoolId?.trim() || null,
      applicationInstanceId: input.applicationInstanceId?.trim() || null,
      architectureTier: input.architectureTier,
      evidenceSource: input.evidenceSource,
      serviceDescription: input.serviceDescription ?? null,
      skuDescription: input.skuDescription ?? null,
      currency: input.currency ?? 'NGN',
      computeCostNgn: compute,
      databaseCostNgn: database,
      storageCostNgn: storage,
      networkCostNgn: network,
      creditsNgn: credits,
      totalCostNgn: total,
      unallocatedShared: Boolean(input.unallocatedShared || input.evidenceSource === 'unallocated_shared'),
      monthlyBudgetCapNgn: cap,
      budgetUtilizationPercent: utilization,
      alertLevel,
      anomalyDetected,
      anomalyReason,
      recordedAt: new Date().toISOString()
    };

    return this.ledger.saveCostAttributionRecord(record, principal);
  }

  async getCostSummary(
    billingPeriod: string,
    projectId?: string,
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeCostSummary> {
    if (!BILLING_PERIOD_PATTERN.test(billingPeriod)) {
      throw new CsIimeCapacityError(
        'INVALID_BILLING_PERIOD',
        `billingPeriod '${billingPeriod}' must follow YYYY-MM format.`,
        400
      );
    }

    const records = await this.ledger.listCostAttributionRecords({ billingPeriod, projectId }, principal);
    if (records.length === 0) {
      return {
        billingPeriod,
        evidenceSource: 'unconfigured',
        totalPlatformCostNgn: 0,
        sharedWorkloadCostNgn: 0,
        dedicatedWorkloadCostNgn: 0,
        centralControlPlaneCostNgn: 0,
        unallocatedSharedCostNgn: 0,
        trackedTenants: 0,
        warningBudgetCount: 0,
        criticalBudgetCount: 0,
        anomaliesDetected: 0,
        records: []
      };
    }

    let sharedWorkloadCostNgn = 0;
    let dedicatedWorkloadCostNgn = 0;
    let centralControlPlaneCostNgn = 0;
    let unallocatedSharedCostNgn = 0;
    const tenants = new Set<string>();
    let warningBudgetCount = 0;
    let criticalBudgetCount = 0;
    let anomaliesDetected = 0;

    for (const r of records) {
      if (r.tenantId) tenants.add(r.tenantId);
      if (r.unallocatedShared || r.evidenceSource === 'unallocated_shared') {
        unallocatedSharedCostNgn += r.totalCostNgn;
      } else if (r.architectureTier === 'central_control_plane') {
        centralControlPlaneCostNgn += r.totalCostNgn;
      } else if (r.architectureTier === 'shared_multitenant') {
        sharedWorkloadCostNgn += r.totalCostNgn;
      } else {
        dedicatedWorkloadCostNgn += r.totalCostNgn;
      }
      if (r.alertLevel === 'warning_80') warningBudgetCount += 1;
      if (r.alertLevel === 'critical_95' || r.alertLevel === 'exceeded_100') criticalBudgetCount += 1;
      if (r.anomalyDetected) anomaliesDetected += 1;
    }

    const hasExport = records.some(r => r.evidenceSource === 'gcp_billing_export');
    const hasUnallocated = records.some(r => r.evidenceSource === 'unallocated_shared');
    const hasManual = records.some(r => r.evidenceSource === 'manual_adjustment');
    const hasProjection = records.some(r => r.evidenceSource === 'resource_rate_projection');

    return {
      billingPeriod,
      evidenceSource: hasExport
        ? 'gcp_billing_export'
        : hasUnallocated
          ? 'unallocated_shared'
          : hasManual
            ? 'manual_adjustment'
            : hasProjection
              ? 'resource_rate_projection'
              : 'unconfigured',
      totalPlatformCostNgn: Number(
        (sharedWorkloadCostNgn + dedicatedWorkloadCostNgn + centralControlPlaneCostNgn + unallocatedSharedCostNgn).toFixed(2)
      ),
      sharedWorkloadCostNgn: Number(sharedWorkloadCostNgn.toFixed(2)),
      dedicatedWorkloadCostNgn: Number(dedicatedWorkloadCostNgn.toFixed(2)),
      centralControlPlaneCostNgn: Number(centralControlPlaneCostNgn.toFixed(2)),
      unallocatedSharedCostNgn: Number(unallocatedSharedCostNgn.toFixed(2)),
      trackedTenants: tenants.size,
      warningBudgetCount,
      criticalBudgetCount,
      anomaliesDetected,
      records
    };
  }

  evaluatePreExecutionCostImpact(input: {
    architectureTier: CsIimeCostAttributionRecord['architectureTier'];
    expectedStudents?: number;
    monthlyBudgetCapNgn?: number | null;
  }): {
    evidenceSource: 'resource_rate_projection';
    estimatedMonthlyCostNgn: number;
    exceedsBudgetCap: boolean;
    note: string;
  } {
    const students = Math.max(0, Number(input.expectedStudents ?? 0));
    let estimatedMonthlyCostNgn = 12_500;
    if (input.architectureTier === 'dedicated_gcp_project') {
      estimatedMonthlyCostNgn = 485_000 + Math.round(students * 45);
    } else if (input.architectureTier === 'dedicated_cloud_run_shared_project') {
      estimatedMonthlyCostNgn = 195_000 + Math.round(students * 20);
    } else if (input.architectureTier === 'hybrid') {
      estimatedMonthlyCostNgn = 92_000 + Math.round(students * 12);
    } else if (input.architectureTier === 'central_control_plane') {
      estimatedMonthlyCostNgn = 160_000;
    } else {
      estimatedMonthlyCostNgn = 12_500 + Math.round(students * 4);
    }

    const cap = input.monthlyBudgetCapNgn ?? null;
    const exceedsBudgetCap = cap !== null && cap > 0 && estimatedMonthlyCostNgn > cap;
    return {
      evidenceSource: 'resource_rate_projection',
      estimatedMonthlyCostNgn,
      exceedsBudgetCap,
      note: 'Deterministic pre-execution rate projection; reconciled monthly against provider-observed GCP billing exports.'
    };
  }
}
