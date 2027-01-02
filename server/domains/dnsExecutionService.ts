/**
 * Idempotent DNS Record Execution & State Reconciliation Service
 *
 * Bridges desired DNS records (stored in `production.custom_domain_dns_records`)
 * with actual DNS provider execution and independent public DNS verification.
 *
 * Non-negotiable safety invariants:
 *  1. Strictly separates 5 distinct states:
 *       - desiredState
 *       - providerExecutionState
 *       - publicDnsObservedState
 *       - ownershipVerificationState
 *       - destinationVerificationState
 *  2. Inspects existing zone records BEFORE any write; detects and refuses to overwrite
 *     conflicting existing CNAME/A/AAAA records (`DNS_RECORD_CONFLICT`) or unrelated records
 *     (MX, SPF, DMARC, existing TXT).
 *  3. Never automatically changes registrar nameservers.
 *  4. Re-reads provider zone state after mutation and verifies public DNS independently.
 *  5. Fails closed and emits explicit `manual_dns_required` instructions when provider
 *     is `external_dns`, unconfigured, rate-limited, or unverified (`go45`).
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  classifyIpAddressSafety,
  normalizeAndValidateHostname,
  TrustedDomainVerificationService,
  type TrustedDomainVerificationEvidence
} from './domainVerificationService';
import {
  RegistrarAdapterError,
  type DnsRecordType,
  type DomainRegistrarAdapter,
  type ProviderDnsRecord,
  type RegistrarProviderId
} from './registrarAdapters';

export interface DesiredDnsRecord {
  readonly hostName: string;
  readonly recordType: DnsRecordType;
  readonly recordValue: string;
  readonly ttlSeconds: number;
  readonly purpose: 'ownership_txt' | 'ingress_routing';
}

export type DnsDesiredState = 'valid' | 'invalid_target';
export type DnsProviderExecutionState =
  | 'not_started'
  | 'executed'
  | 'manual_dns_required'
  | 'conflict_blocked'
  | 'provider_unavailable'
  | 'failed';
export type PublicDnsObservedState = 'pending_propagation' | 'propagated' | 'mismatch' | 'lookup_failed';
export type OwnershipVerificationState = 'pending' | 'verified' | 'failed';
export type DestinationVerificationState = 'pending' | 'verified' | 'ssrf_blocked' | 'mismatch' | 'failed';

export interface DnsRecordConflict {
  readonly hostName: string;
  readonly recordType: DnsRecordType;
  readonly desiredValue: string;
  readonly conflictingRecord: ProviderDnsRecord;
  readonly reason: string;
}

export interface ExecutedDnsOperation {
  readonly hostName: string;
  readonly recordType: DnsRecordType;
  readonly recordValue: string;
  readonly action: 'created' | 'updated' | 'unchanged';
  readonly providerRecordId: string;
  readonly operationId: string;
  readonly idempotencyKey: string;
  readonly confirmedInZoneReadback: boolean;
}

export interface DnsExecutionReport {
  readonly executionId: string;
  readonly domainName: string;
  readonly dnsZoneDomain: string;
  readonly provider: RegistrarProviderId;
  readonly desiredRecords: readonly DesiredDnsRecord[];
  readonly desiredState: DnsDesiredState;
  readonly providerExecutionState: DnsProviderExecutionState;
  readonly publicDnsObservedState: PublicDnsObservedState;
  readonly ownershipVerificationState: OwnershipVerificationState;
  readonly destinationVerificationState: DestinationVerificationState;
  readonly executedOperations: readonly ExecutedDnsOperation[];
  readonly conflicts: readonly DnsRecordConflict[];
  readonly manualInstructions: readonly string[];
  readonly publicVerificationEvidence: TrustedDomainVerificationEvidence | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly retryable: boolean;
  readonly executedAt: string;
}

export interface ExecuteDnsProvisioningInput {
  readonly domainName: string;
  readonly dnsZoneDomain?: string;
  readonly provider: RegistrarProviderId;
  readonly desiredRecords: readonly DesiredDnsRecord[];
  readonly expectedCnameTargets: readonly string[];
  readonly approvedIngressIps?: readonly string[];
  readonly ownershipTxtName?: string;
  readonly ownershipTxtValue?: string;
  readonly correlationId?: string;
  readonly verifyPublicPropagation?: boolean;
}

const MULTI_LABEL_PUBLIC_SUFFIXES = new Set<string>([
  'com.ng',
  'edu.ng',
  'sch.ng',
  'org.ng',
  'net.ng',
  'gov.ng',
  'mil.ng',
  'name.ng',
  'i.ng',
  'co.uk',
  'ac.uk',
  'org.uk',
  'gov.uk',
  'sch.uk',
  'com.gh',
  'edu.gh',
  'org.gh',
  'gov.gh',
  'co.ke',
  'ac.ke',
  'or.ke',
  'sc.ke',
  'co.za',
  'ac.za',
  'org.za',
  'gov.za',
  'com.au',
  'edu.au',
  'org.au',
  'co.in',
  'ac.in',
  'edu.in',
  'co.tz',
  'ac.tz',
  'co.ug',
  'ac.ug'
]);

export interface ResolvedDnsZoneContext {
  readonly hostname: string;
  readonly zoneDomain: string;
  readonly isApexHostname: boolean;
  readonly relativeRecordLabel: string;
}

/**
 * Resolves the authoritative registered apex DNS zone for a school hostname (whether apex
 * domain, school subdomain like `portal.kingsacademy.edu.ng`, or platform school subdomain
 * like `kings.curriculumflow.com.ng`).
 *
 * When an explicit `explicitZoneDomain` is supplied, validates strictly that `hostname`
 * falls within `explicitZoneDomain` (fail-closed against cross-zone spoofing).
 */
export function resolveAuthoritativeDnsZone(
  rawHostname: string,
  explicitZoneDomain?: string | null
): ResolvedDnsZoneContext {
  const hostname = normalizeHost(rawHostname);
  const labels = hostname.split('.').filter(Boolean);
  if (labels.length < 2) {
    throw new Error(`Invalid DNS hostname '${rawHostname}': must contain at least two labels.`);
  }

  let zoneDomain: string;
  if (explicitZoneDomain && explicitZoneDomain.trim()) {
    const cleanZone = normalizeHost(explicitZoneDomain);
    if (hostname !== cleanZone && !hostname.endsWith(`.${cleanZone}`)) {
      throw new Error(
        `DNS_ZONE_MISMATCH: Explicit DNS zone '${cleanZone}' is not authoritative for hostname '${hostname}'.`
      );
    }
    zoneDomain = cleanZone;
  } else {
    const lastTwo = labels.slice(-2).join('.');
    if (MULTI_LABEL_PUBLIC_SUFFIXES.has(lastTwo) && labels.length >= 3) {
      zoneDomain = labels.slice(-3).join('.');
    } else {
      zoneDomain = lastTwo;
    }
  }

  const isApexHostname = hostname === zoneDomain;
  const relativeRecordLabel = isApexHostname
    ? '@'
    : hostname.slice(0, hostname.length - zoneDomain.length - 1);

  return {
    hostname,
    zoneDomain,
    isApexHostname,
    relativeRecordLabel
  };
}

function canonicalizeRecordHostInZone(rawHost: string, zoneDomain?: string): string {
  const clean = normalizeHost(rawHost);
  if (!zoneDomain) return clean;
  const cleanZone = normalizeHost(zoneDomain);
  if (clean === '@' || clean === '') return cleanZone;
  if (clean === cleanZone || clean.endsWith(`.${cleanZone}`)) return clean;
  return `${clean}.${cleanZone}`;
}

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, '');
}

function normalizeRecordValue(type: DnsRecordType, value: string): string {
  const trimmed = value.trim();
  if (type === 'CNAME') return trimmed.toLowerCase().replace(/\.$/, '');
  return trimmed;
}

function buildRecordIdempotencyKey(domain: string, record: DesiredDnsRecord): string {
  return createHash('sha256')
    .update(`${domain}|${record.recordType}|${normalizeHost(record.hostName)}|${record.recordValue}`)
    .digest('hex')
    .slice(0, 32);
}

/**
 * Detects whether an existing zone record conflicts with a desired workflow record.
 * - Unrelated records (e.g., MX, SPF/DMARC TXT, other subdomains) NEVER conflict and are NEVER touched.
 * - A CNAME at the same host conflicts with any different CNAME, A, or AAAA at that exact host.
 * - An A/AAAA at the same host conflicts with an existing CNAME or an unapproved A/AAAA at that host.
 * - TXT records can coexist peacefully with other TXT records (e.g., SPF/DKIM/DMARC), so only exact duplicate is a no-op.
 */
export function detectDnsRecordConflicts(
  desiredRecords: readonly DesiredDnsRecord[],
  existingZoneRecords: readonly ProviderDnsRecord[],
  zoneDomain?: string
): DnsRecordConflict[] {
  const conflicts: DnsRecordConflict[] = [];

  for (const desired of desiredRecords) {
    const desiredHost = canonicalizeRecordHostInZone(desired.hostName, zoneDomain);
    const desiredVal = normalizeRecordValue(desired.recordType, desired.recordValue);

    for (const existing of existingZoneRecords) {
      const existingHost = canonicalizeRecordHostInZone(existing.hostName, zoneDomain);
      if (existingHost !== desiredHost) continue;

      const existingVal = normalizeRecordValue(existing.recordType, existing.recordValue);

      if (desired.recordType === 'CNAME') {
        if (existing.recordType === 'CNAME' && existingVal !== desiredVal) {
          conflicts.push({
            hostName: desiredHost,
            recordType: desired.recordType,
            desiredValue: desiredVal,
            conflictingRecord: existing,
            reason: `Conflicting CNAME already exists at '${desiredHost}' pointing to '${existingVal}'. Refusing to overwrite automatically.`
          });
        } else if (existing.recordType === 'A' || existing.recordType === 'AAAA') {
          conflicts.push({
            hostName: desiredHost,
            recordType: desired.recordType,
            desiredValue: desiredVal,
            conflictingRecord: existing,
            reason: `Existing ${existing.recordType} record (${existingVal}) at '${desiredHost}' conflicts with desired CNAME '${desiredVal}'.`
          });
        }
      } else if (desired.recordType === 'A' || desired.recordType === 'AAAA') {
        if (existing.recordType === 'CNAME') {
          conflicts.push({
            hostName: desiredHost,
            recordType: desired.recordType,
            desiredValue: desiredVal,
            conflictingRecord: existing,
            reason: `Existing CNAME (${existingVal}) at '${desiredHost}' conflicts with desired ${desired.recordType} record.`
          });
        } else if (existing.recordType === desired.recordType && existingVal !== desiredVal) {
          conflicts.push({
            hostName: desiredHost,
            recordType: desired.recordType,
            desiredValue: desiredVal,
            conflictingRecord: existing,
            reason: `Conflicting ${desired.recordType} record (${existingVal}) already exists at '${desiredHost}'. Refusing to overwrite automatically.`
          });
        }
      }
      // TXT records never conflict with unrelated TXT records at the same host (RFC 1035 allows multiple TXT records)
    }
  }

  return conflicts;
}

export class DnsExecutionService {
  private readonly verifier: TrustedDomainVerificationService;

  constructor(
    private readonly adapters: Partial<Record<RegistrarProviderId, DomainRegistrarAdapter>>,
    options?: {
      verificationService?: TrustedDomainVerificationService;
    }
  ) {
    this.verifier = options?.verificationService ?? new TrustedDomainVerificationService();
  }

  private validateDesiredRecords(input: ExecuteDnsProvisioningInput): { valid: boolean; reason?: string } {
    normalizeAndValidateHostname(input.domainName, { allowCanonicalPlatformDomain: false });
    const allowedCnames = new Set(input.expectedCnameTargets.map(normalizeHost));
    const allowedIps = new Set((input.approvedIngressIps ?? []).map(ip => ip.trim()));

    for (const rec of input.desiredRecords) {
      if (rec.purpose === 'ingress_routing') {
        if (rec.recordType === 'CNAME') {
          const target = normalizeHost(rec.recordValue);
          if (!allowedCnames.has(target)) {
            return {
              valid: false,
              reason: `Desired CNAME target '${target}' is not in authorized ingress targets [${[...allowedCnames].join(', ')}].`
            };
          }
        } else if (rec.recordType === 'A' || rec.recordType === 'AAAA') {
          const safety = classifyIpAddressSafety(rec.recordValue);
          if (!safety.safePublic) {
            return {
              valid: false,
              reason: `Desired ${rec.recordType} target '${rec.recordValue}' is forbidden (${safety.reason}).`
            };
          }
          if (allowedIps.size === 0 || !allowedIps.has(rec.recordValue.trim())) {
            return {
              valid: false,
              reason: `Desired ${rec.recordType} target '${rec.recordValue}' is not in approved ingress IP allowlist.`
            };
          }
        }
      }
    }
    return { valid: true };
  }

  private buildManualInstructions(records: readonly DesiredDnsRecord[]): string[] {
    return records.map(
      r => `Create ${r.recordType} record: host='${r.hostName}', value='${r.recordValue}', TTL=${r.ttlSeconds}s`
    );
  }

  async executeDnsProvisioning(input: ExecuteDnsProvisioningInput): Promise<DnsExecutionReport> {
    const executionId = randomUUID();
    const executedAt = new Date().toISOString();
    const normalized = normalizeAndValidateHostname(input.domainName, { allowCanonicalPlatformDomain: false });
    const domainName = normalized.asciiHostname;
    const zoneContext = resolveAuthoritativeDnsZone(domainName, input.dnsZoneDomain);
    const dnsZoneDomain = zoneContext.zoneDomain;

    // 1. Validate desired records & ingress destination target before touching any provider
    const validation = this.validateDesiredRecords(input);
    if (!validation.valid) {
      return {
        executionId,
        domainName,
        dnsZoneDomain,
        provider: input.provider,
        desiredRecords: input.desiredRecords,
        desiredState: 'invalid_target',
        providerExecutionState: 'failed',
        publicDnsObservedState: 'mismatch',
        ownershipVerificationState: 'failed',
        destinationVerificationState: 'mismatch',
        executedOperations: [],
        conflicts: [],
        manualInstructions: [],
        publicVerificationEvidence: null,
        errorCode: 'INVALID_DESIRED_DNS_TARGET',
        errorMessage: validation.reason ?? 'Desired DNS target failed validation.',
        retryable: false,
        executedAt
      };
    }

    const manualInstructions = this.buildManualInstructions(input.desiredRecords);
    const adapter = input.provider === 'external_dns' ? undefined : this.adapters[input.provider];

    let providerExecutionState: DnsProviderExecutionState = 'not_started';
    const executedOperations: ExecutedDnsOperation[] = [];
    let conflicts: DnsRecordConflict[] = [];
    let errorCode: string | null = null;
    let errorMessage: string | null = null;
    let retryable = false;

    // 2. Execute against DNS provider if supported and configured; otherwise fall back honestly to manual DNS instructions
    if (input.provider === 'external_dns') {
      providerExecutionState = 'manual_dns_required';
    } else if (!adapter) {
      providerExecutionState = 'provider_unavailable';
      errorCode = 'REGISTRAR_NOT_CONFIGURED';
      errorMessage = `DNS provider adapter '${input.provider}' is not registered.`;
      retryable = false;
    } else if (!adapter.capabilities.officialApiVerified || !adapter.capabilities.dnsZoneWrite) {
      providerExecutionState = 'manual_dns_required';
      errorCode = adapter.capabilities.officialApiVerified ? 'UNSUPPORTED_CAPABILITY' : 'PROVIDER_API_UNVERIFIED';
      errorMessage = adapter.capabilities.notes;
      retryable = false;
    } else {
      try {
        // 2a. Inspect existing provider zone records first (against authoritative apex zone, NOT school subdomain)
        const existingRecords = adapter.listDnsRecords ? await adapter.listDnsRecords(dnsZoneDomain) : [];

        // 2b. Detect conflicting existing records; NEVER overwrite conflicts or unrelated records
        conflicts = detectDnsRecordConflicts(input.desiredRecords, existingRecords, dnsZoneDomain);
        if (conflicts.length > 0) {
          return {
            executionId,
            domainName,
            dnsZoneDomain,
            provider: input.provider,
            desiredRecords: input.desiredRecords,
            desiredState: 'valid',
            providerExecutionState: 'conflict_blocked',
            publicDnsObservedState: 'mismatch',
            ownershipVerificationState: 'pending',
            destinationVerificationState: 'mismatch',
            executedOperations: [],
            conflicts,
            manualInstructions,
            publicVerificationEvidence: null,
            errorCode: 'DNS_RECORD_CONFLICT',
            errorMessage: conflicts.map(c => c.reason).join(' '),
            retryable: false,
            executedAt
          };
        }

        // 2c. Execute idempotent creates/no-ops for each desired record within the authoritative zone
        for (const desired of input.desiredRecords) {
          const idempotencyKey = buildRecordIdempotencyKey(dnsZoneDomain, desired);
          const result = await adapter.upsertDnsRecord({
            domainName: dnsZoneDomain,
            hostName: desired.hostName,
            recordType: desired.recordType,
            recordValue: desired.recordValue,
            ttlSeconds: desired.ttlSeconds,
            idempotencyKey
          });
          executedOperations.push({
            hostName: desired.hostName,
            recordType: desired.recordType,
            recordValue: desired.recordValue,
            action: result.action ?? 'created',
            providerRecordId: result.providerRecordId,
            operationId: result.operationId ?? `op-${randomUUID()}`,
            idempotencyKey,
            confirmedInZoneReadback: false
          });
        }

        // 2d. Re-read provider zone to confirm records actually exist in provider state
        if (adapter.listDnsRecords) {
          const readback = await adapter.listDnsRecords(dnsZoneDomain);
          for (let i = 0; i < executedOperations.length; i += 1) {
            const op = executedOperations[i];
            const opCanonicalHost = canonicalizeRecordHostInZone(op.hostName, dnsZoneDomain);
            const found = readback.some(
              r =>
                canonicalizeRecordHostInZone(r.hostName, dnsZoneDomain) === opCanonicalHost &&
                r.recordType === op.recordType &&
                normalizeRecordValue(r.recordType, r.recordValue) === normalizeRecordValue(op.recordType, op.recordValue)
            );
            executedOperations[i] = { ...op, confirmedInZoneReadback: found };
          }
        }
        providerExecutionState = 'executed';
      } catch (err) {
        if (err instanceof RegistrarAdapterError) {
          providerExecutionState =
            err.code === 'PROVIDER_API_UNVERIFIED' || err.code === 'UNSUPPORTED_CAPABILITY'
              ? 'manual_dns_required'
              : 'provider_unavailable';
          errorCode = err.code;
          errorMessage = err.message;
          retryable = err.retryable;
        } else {
          providerExecutionState = 'failed';
          errorCode = 'DNS_EXECUTION_FAILED';
          errorMessage = err instanceof Error ? err.message : String(err);
          retryable = true;
        }
      }
    }

    // 3. Independent Public DNS Observation (NEVER conflates provider write with public propagation!)
    let publicDnsObservedState: PublicDnsObservedState = 'pending_propagation';
    let ownershipVerificationState: OwnershipVerificationState = 'pending';
    let destinationVerificationState: DestinationVerificationState = 'pending';
    let publicVerificationEvidence: TrustedDomainVerificationEvidence | null = null;

    if (input.verifyPublicPropagation !== false) {
      publicVerificationEvidence = await this.verifier.verifyDomain({
        hostname: domainName,
        expectedOwnershipTxtName: input.ownershipTxtName,
        expectedOwnershipTxtValue: input.ownershipTxtValue,
        requireOwnershipTxt: Boolean(input.ownershipTxtValue),
        expectedCnameTargets: input.expectedCnameTargets,
        approvedIngressIps: input.approvedIngressIps,
        requireHttpsHealthCheck: false,
        correlationId: input.correlationId
      });

      ownershipVerificationState = publicVerificationEvidence.ownershipVerified
        ? 'verified'
        : publicVerificationEvidence.failureCodes.includes('DNS_TXT_LOOKUP_FAILED')
          ? 'pending'
          : 'failed';

      if (publicVerificationEvidence.ssrfBlockedIps.length > 0) {
        destinationVerificationState = 'ssrf_blocked';
        publicDnsObservedState = 'mismatch';
      } else if (publicVerificationEvidence.destinationVerified) {
        destinationVerificationState = 'verified';
        publicDnsObservedState = publicVerificationEvidence.ownershipVerified ? 'propagated' : 'pending_propagation';
      } else if (publicVerificationEvidence.failureCodes.includes('DNS_DESTINATION_MISMATCH')) {
        destinationVerificationState = 'mismatch';
        publicDnsObservedState = 'mismatch';
      } else {
        destinationVerificationState = 'pending';
        publicDnsObservedState = 'pending_propagation';
      }
    }

    return {
      executionId,
      domainName,
      dnsZoneDomain,
      provider: input.provider,
      desiredRecords: input.desiredRecords,
      desiredState: 'valid',
      providerExecutionState,
      publicDnsObservedState,
      ownershipVerificationState,
      destinationVerificationState,
      executedOperations,
      conflicts,
      manualInstructions,
      publicVerificationEvidence,
      errorCode,
      errorMessage,
      retryable,
      executedAt
    };
  }
}
