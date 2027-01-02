import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  DnsExecutionService,
  resolveAuthoritativeDnsZone,
  detectDnsRecordConflicts
} from './dnsExecutionService';
import { DomainLifecycleService } from './domainLifecycleService';
import {
  InMemoryDomainLifecycleRepository,
  PostgresDomainLifecycleRepository,
  type AuthoritativeWorkloadPlacementRecord
} from './domainLifecycleRepository';
import {
  TrustedDomainVerificationService,
  type TrustedDomainVerificationEvidence
} from './domainVerificationService';
import type {
  DnsRecordType,
  DomainRegistrarAdapter,
  ProviderDnsRecord,
  RegistrarCapabilities
} from './registrarAdapters';
import { CsTameApplicationRouter } from '../cstame/applicationRouter';
import { CsTamePolicyEngine } from '../cstame/policyEngine';
import { InMemoryCsTameStore } from '../cstame/repository';
import {
  executeDomainManagerJob,
  type DomainManagerJobRequest
} from '../../apps/jobs/domain-manager/index';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import type { QueryResult, QueryResultRow } from 'pg';
import { createVerifiedTenantPrincipal } from '../db/tenantContext';
import type { RuntimeIdentityAttestor } from '../../apps/jobs/shared/jobRuntime';

const REPO_ROOT = process.cwd();

const stubDomainManagerAttestor: RuntimeIdentityAttestor = async () =>
  'domain-manager@curious-subject-477114-e4.iam.gserviceaccount.com';

function buildVerifiedEvidence(
  hostname: string,
  overrides: Partial<TrustedDomainVerificationEvidence> = {}
): TrustedDomainVerificationEvidence {
  return {
    verificationId: 'ver-workstream-d-001',
    correlationId: 'corr-workstream-d-001',
    verifierId: 'trusted-domain-verifier-test',
    verifiedAt: '2027-01-02T10:00:00.000Z',
    hostname,
    isIdn: false,
    ownershipRequired: true,
    ownershipVerified: true,
    ownershipTxtName: `_curriculumserver-verify.${hostname}`,
    observedTxtRecords: ['cs-verify=token-abc'],
    destinationVerified: true,
    destinationMatchKind: 'cname',
    expectedCnameTargets: ['ghs.googlehosted.com'],
    approvedIngressIps: [],
    observedCnameRecords: ['ghs.googlehosted.com'],
    observedARecords: ['216.239.32.21'],
    observedAaaaRecords: [],
    ssrfBlockedIps: [],
    tlsVerified: true,
    tls: {
      connected: true,
      authorized: true,
      authorizationError: null,
      hostnameMatchesCert: true,
      protocol: 'TLSv1.3',
      issuer: 'Google Trust Services',
      subject: hostname,
      sanList: [hostname],
      fingerprint256: 'AA:BB:CC:DD',
      validFrom: '2027-01-01T00:00:00.000Z',
      validTo: '2027-04-01T00:00:00.000Z',
      expired: false,
      notYetValid: false,
      daysRemaining: 89,
      revoked: false,
      revocationChecked: true,
      error: null
    },
    httpsHealthRequired: false,
    httpsHealthVerified: true,
    httpsHealth: {
      reachable: true,
      statusCode: 200,
      redirectBlocked: false,
      redirectLocation: null,
      expectedAppIdentityMatched: true,
      observedAppIdentity: 'curriculum-flow',
      latencyMs: 12,
      error: null
    },
    eligibleForActivation: true,
    failureCodes: [],
    errors: [],
    evidenceHash: 'sha256:workstream-d-evidence',
    ...overrides
  };
}

interface RecordingUpsertInput {
  domainName: string;
  hostName: string;
  recordType: DnsRecordType;
  recordValue: string;
  ttlSeconds: number;
  idempotencyKey?: string;
}

function createRecordingDnsAdapter(initialZoneRecords: Record<string, ProviderDnsRecord[]>) {
  const zones = new Map<string, ProviderDnsRecord[]>();
  for (const [zone, records] of Object.entries(initialZoneRecords)) {
    zones.set(zone.toLowerCase(), structuredClone(records));
  }

  const listCalls: string[] = [];
  const upsertCalls: RecordingUpsertInput[] = [];
  const deleteCalls: Array<{ domainName: string; providerRecordId: string }> = [];

  const capabilities: RegistrarCapabilities = {
    officialApiVerified: true,
    domainAvailability: false,
    domainRegistration: false,
    dnsZoneRead: true,
    dnsZoneWrite: true,
    nameserverInspection: true,
    nameserverUpdate: false,
    sandboxAvailable: false,
    documentationUrl: null,
    notes: 'Test recording DNS adapter'
  };

  const adapter: DomainRegistrarAdapter = {
    provider: 'cloudflare',
    apiVersion: 'v4-test',
    capabilities,
    async checkAvailability() {
      throw new Error('Not used in DNS tests');
    },
    async listDnsRecords(domainName: string): Promise<ProviderDnsRecord[]> {
      const clean = domainName.trim().toLowerCase();
      listCalls.push(clean);
      return structuredClone(zones.get(clean) ?? []);
    },
    async upsertDnsRecord(input: RecordingUpsertInput) {
      const cleanZone = input.domainName.trim().toLowerCase();
      upsertCalls.push(structuredClone(input));
      const list = zones.get(cleanZone) ?? [];
      const providerRecordId = `rec-${list.length + 1}`;
      list.push({
        providerRecordId,
        hostName: input.hostName,
        recordType: input.recordType,
        recordValue: input.recordValue,
        ttlSeconds: input.ttlSeconds
      });
      zones.set(cleanZone, list);
      return {
        provider: 'cloudflare',
        hostName: input.hostName,
        recordType: input.recordType,
        recordValue: input.recordValue,
        ttlSeconds: input.ttlSeconds,
        providerRecordId,
        action: 'created',
        operationId: `op-${providerRecordId}`,
        idempotencyKey: input.idempotencyKey
      };
    },
    async deleteDnsRecord(input) {
      const cleanZone = input.domainName.trim().toLowerCase();
      deleteCalls.push({
        domainName: cleanZone,
        providerRecordId: input.providerRecordId ?? `${input.recordType}:${input.hostName}`
      });
      const list = zones.get(cleanZone) ?? [];
      zones.set(
        cleanZone,
        list.filter((r) =>
          input.providerRecordId
            ? r.providerRecordId !== input.providerRecordId
            : !(r.hostName === input.hostName && r.recordType === input.recordType)
        )
      );
      return {
        provider: 'cloudflare',
        deleted: true,
        providerRecordId: input.providerRecordId,
        operationId: `del-${input.providerRecordId ?? input.hostName}`,
        hostName: input.hostName,
        recordType: input.recordType,
        recordValue: input.recordValue
      };
    }
  };

  return { adapter, zones, listCalls, upsertCalls, deleteCalls };
}

function createBaseJobEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    GCP_PROJECT_ID: 'curious-subject-477114-e4',
    GCP_REGION: 'europe-west1',
    DOMAIN_MANAGER_SERVICE_ACCOUNT: 'domain-manager@curious-subject-477114-e4.iam.gserviceaccount.com',
    CLOUD_RUN_EXECUTION: 'exec-workstream-d-001',
    ...overrides
  };
}

// ============================================================================
// Workstream D1 — Domain Manager Dockerfile Import-Closure Verification
// ============================================================================

test('D1.1: apps/jobs/domain-manager/Dockerfile COPY directives cover 100% of esbuild transitive local dependencies', () => {
  const dockerfilePath = path.join(REPO_ROOT, 'apps/jobs/domain-manager/Dockerfile');
  const dockerfile = fs.readFileSync(dockerfilePath, 'utf8');

  // Extract all source paths copied into the builder stage before `FROM ... AS runner`
  const builderStage = dockerfile.split(/^FROM\s+.*\s+AS\s+runner/m)[0] ?? dockerfile;
  const copiedEntries: string[] = [];
  for (const rawLine of builderStage.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('COPY ') || line.startsWith('COPY --from=')) continue;
    const tokens = line.split(/\s+/).slice(1);
    const sources = tokens.slice(0, -1);
    for (const src of sources) {
      copiedEntries.push(src.replace(/^\.\//, '').replace(/\/$/, ''));
    }
  }

  // Run esbuild with --metafile into a temp path to compute the exact transitive module graph
  const metaOut = path.join(REPO_ROOT, 'dist/jobs/.domain-manager-d1-meta.json');
  const bundleOut = path.join(REPO_ROOT, 'dist/jobs/.domain-manager-d1-check.cjs');
  try {
    execFileSync(
      'npx',
      [
        'esbuild',
        'apps/jobs/domain-manager/index.ts',
        '--bundle',
        '--platform=node',
        '--format=cjs',
        '--target=node22',
        '--external:pg',
        '--external:pg-native',
        '--external:dotenv/config',
        `--outfile=${bundleOut}`,
        `--metafile=${metaOut}`
      ],
      { cwd: REPO_ROOT, stdio: 'pipe' }
    );

    const meta = JSON.parse(fs.readFileSync(metaOut, 'utf8')) as {
      inputs: Record<string, unknown>;
    };
    const localInputs = Object.keys(meta.inputs).filter(
      (p) => !p.startsWith('node_modules/') && !p.startsWith('node:')
    );
    assert.ok(localInputs.length > 10, 'Expected domain-manager bundle to resolve transitive local modules');

    const uncovered = localInputs.filter((inputPath) => {
      const normalized = inputPath.replace(/^\.\//, '');
      return !copiedEntries.some(
        (copied) => normalized === copied || normalized.startsWith(`${copied}/`)
      );
    });

    assert.deepEqual(
      uncovered,
      [],
      `Dockerfile is missing COPY statements for transitive domain-manager imports: ${uncovered.join(', ')}`
    );

    // Specifically assert the three previously missing server/csiime/* modules are copied
    for (const requiredFile of [
      'server/csiime/executionPolicyEngine.ts',
      'server/csiime/gcpCapabilityRegistry.ts',
      'server/csiime/jobOrchestrationContracts.ts'
    ]) {
      assert.ok(
        localInputs.includes(requiredFile),
        `Expected ${requiredFile} to be part of the transitive import graph`
      );
      assert.ok(
        copiedEntries.includes(requiredFile),
        `Expected Dockerfile to COPY ${requiredFile}`
      );
    }
  } finally {
    if (fs.existsSync(metaOut)) fs.unlinkSync(metaOut);
    if (fs.existsSync(bundleOut)) fs.unlinkSync(bundleOut);
  }
});

// ============================================================================
// Workstream D2 — DNS Apex-Zone vs School-Subdomain Resolution
// ============================================================================

test('D2.1: resolveAuthoritativeDnsZone distinguishes apex zones, Nigerian multi-label TLDs, school subdomains, and zone mismatches', () => {
  const apexEduNg = resolveAuthoritativeDnsZone('kingsacademy.edu.ng');
  assert.equal(apexEduNg.zoneDomain, 'kingsacademy.edu.ng');
  assert.equal(apexEduNg.isApexHostname, true);
  assert.equal(apexEduNg.relativeRecordLabel, '@');

  const schoolSubEduNg = resolveAuthoritativeDnsZone('portal.kingsacademy.edu.ng');
  assert.equal(schoolSubEduNg.zoneDomain, 'kingsacademy.edu.ng');
  assert.equal(schoolSubEduNg.isApexHostname, false);
  assert.equal(schoolSubEduNg.relativeRecordLabel, 'portal');

  const platformSubComNg = resolveAuthoritativeDnsZone('kings.curriculumflow.com.ng');
  assert.equal(platformSubComNg.zoneDomain, 'curriculumflow.com.ng');
  assert.equal(platformSubComNg.isApexHostname, false);
  assert.equal(platformSubComNg.relativeRecordLabel, 'kings');

  const nestedSubCom = resolveAuthoritativeDnsZone('app.portal.school.com');
  assert.equal(nestedSubCom.zoneDomain, 'school.com');
  assert.equal(nestedSubCom.isApexHostname, false);
  assert.equal(nestedSubCom.relativeRecordLabel, 'app.portal');

  const explicitValid = resolveAuthoritativeDnsZone('portal.kingsacademy.edu.ng', 'kingsacademy.edu.ng');
  assert.equal(explicitValid.zoneDomain, 'kingsacademy.edu.ng');

  assert.throws(
    () => resolveAuthoritativeDnsZone('portal.kingsacademy.edu.ng', 'other-school.edu.ng'),
    /DNS_ZONE_MISMATCH/
  );
});

test('D2.2: DnsExecutionService targets authoritative apex zone for school subdomain, preserves unrelated MX/SPF/other records, and detects relative-label conflicts', async () => {
  const { adapter, zones, listCalls, upsertCalls } = createRecordingDnsAdapter({
    'kingsacademy.edu.ng': [
      {
        providerRecordId: 'mx-1',
        hostName: '@',
        recordType: 'MX',
        recordValue: '10 mail.kingsacademy.edu.ng',
        ttlSeconds: 3600
      },
      {
        providerRecordId: 'spf-1',
        hostName: '@',
        recordType: 'TXT',
        recordValue: 'v=spf1 include:_spf.google.com ~all',
        ttlSeconds: 3600
      },
      {
        providerRecordId: 'other-sub-1',
        hostName: 'library',
        recordType: 'CNAME',
        recordValue: 'library-host.example.net',
        ttlSeconds: 300
      }
    ]
  });

  const verifier = new TrustedDomainVerificationService();
  verifier.verifyDomain = async (req) => buildVerifiedEvidence(req.hostname);

  const dnsService = new DnsExecutionService({ cloudflare: adapter }, { verificationService: verifier });
  const report = await dnsService.executeDnsProvisioning({
    domainName: 'portal.kingsacademy.edu.ng',
    provider: 'cloudflare',
    desiredRecords: [
      {
        hostName: 'portal.kingsacademy.edu.ng',
        recordType: 'CNAME',
        recordValue: 'ghs.googlehosted.com',
        ttlSeconds: 300,
        purpose: 'ingress_routing'
      },
      {
        hostName: '_curriculumserver-verify.portal.kingsacademy.edu.ng',
        recordType: 'TXT',
        recordValue: 'cs-verify=token-abc',
        ttlSeconds: 300,
        purpose: 'ownership_txt'
      }
    ],
    expectedCnameTargets: ['ghs.googlehosted.com'],
    ownershipTxtName: '_curriculumserver-verify.portal.kingsacademy.edu.ng',
    ownershipTxtValue: 'cs-verify=token-abc',
    verifyPublicPropagation: true
  });

  assert.equal(report.dnsZoneDomain, 'kingsacademy.edu.ng');
  assert.equal(report.providerExecutionState, 'executed');
  assert.equal(report.publicDnsObservedState, 'propagated');
  assert.deepEqual(listCalls, ['kingsacademy.edu.ng', 'kingsacademy.edu.ng']);
  assert.equal(upsertCalls.length, 2);
  assert.ok(upsertCalls.every((c) => c.domainName === 'kingsacademy.edu.ng'));
  assert.ok(report.executedOperations.every((op) => op.confirmedInZoneReadback === true));

  // Unrelated records in apex zone must remain completely intact
  const zoneAfter = zones.get('kingsacademy.edu.ng') ?? [];
  assert.ok(zoneAfter.some((r) => r.providerRecordId === 'mx-1'));
  assert.ok(zoneAfter.some((r) => r.providerRecordId === 'spf-1'));
  assert.ok(zoneAfter.some((r) => r.providerRecordId === 'other-sub-1'));

  // Relative-label conflict detection: existing relative 'portal' A record conflicts with FQDN 'portal.kingsacademy.edu.ng' CNAME
  const conflicts = detectDnsRecordConflicts(
    [
      {
        hostName: 'portal.kingsacademy.edu.ng',
        recordType: 'CNAME',
        recordValue: 'ghs.googlehosted.com',
        ttlSeconds: 300,
        purpose: 'ingress_routing'
      }
    ],
    [
      {
        providerRecordId: 'existing-portal-a',
        hostName: 'portal',
        recordType: 'A',
        recordValue: '198.51.100.44',
        ttlSeconds: 300
      }
    ],
    'kingsacademy.edu.ng'
  );
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].hostName, 'portal.kingsacademy.edu.ng');
});

test('D2.3: DomainLifecycleService.releaseDomain cleans up ONLY workflow-owned records in the authoritative apex zone', async () => {
  const { adapter, listCalls, deleteCalls, zones } = createRecordingDnsAdapter({
    'kingsacademy.edu.ng': [
      {
        providerRecordId: 'mx-keep',
        hostName: '@',
        recordType: 'MX',
        recordValue: '10 mail.kingsacademy.edu.ng',
        ttlSeconds: 3600
      },
      {
        providerRecordId: 'wf-cname',
        hostName: 'portal.kingsacademy.edu.ng',
        recordType: 'CNAME',
        recordValue: 'ghs.googlehosted.com',
        ttlSeconds: 300
      }
    ]
  });

  const csTameRepo = new InMemoryCsTameStore();
  const router = new CsTameApplicationRouter(csTameRepo, new CsTamePolicyEngine(csTameRepo));
  const verifier = new TrustedDomainVerificationService();
  const lifecycle = new DomainLifecycleService({
    verifier,
    router,
    registrarAdapters: { cloudflare: adapter }
  });

  lifecycle.registerManagedDomain({
    bindingId: 'bind-rel-001',
    tenantId: 'tenant-kings',
    schoolId: 'school-kings',
    applicationInstanceId: 'app-kings',
    placementId: 'plc-kings',
    hostname: 'portal.kingsacademy.edu.ng',
    routeType: 'custom_domain',
    registrarProvider: 'cloudflare',
    dnsZoneDomain: 'kingsacademy.edu.ng',
    deploymentModel: 'dedicated_cloud_run_shared_project',
    targetServiceName: 'school-kings-web',
    targetServiceUrl: 'https://school-kings-web-ew.a.run.app',
    ownershipTxtName: '_curriculumserver-verify.portal.kingsacademy.edu.ng',
    ownershipTxtValue: 'cs-verify=token-abc',
    status: 'verified_active',
    tlsStatus: 'active',
    tlsExpiresAt: '2027-04-01T00:00:00.000Z',
    lastVerificationEvidence: buildVerifiedEvidence('portal.kingsacademy.edu.ng'),
    workflowDnsRecords: [
      {
        hostName: 'portal.kingsacademy.edu.ng',
        recordType: 'CNAME',
        recordValue: 'ghs.googlehosted.com',
        workflowOwned: true
      }
    ],
    suspendedBy: null,
    suspendedReason: null,
    suspendedAt: null,
    releasedAt: null,
    reclaimEligibleAfter: null,
    auditTrail: []
  });

  const released = await lifecycle.releaseDomain({
    hostname: 'portal.kingsacademy.edu.ng',
    tenantId: 'tenant-kings',
    applicationInstanceId: 'app-kings',
    actorId: 'admin@kingsacademy.edu.ng',
    reason: 'School migrated hostname',
    authorizeDnsCleanup: true
  });

  assert.equal(released.state.status, 'released');
  assert.deepEqual(deleteCalls, [
    { domainName: 'kingsacademy.edu.ng', providerRecordId: 'CNAME:portal.kingsacademy.edu.ng' }
  ]);
  assert.ok((zones.get('kingsacademy.edu.ng') ?? []).some((r) => r.providerRecordId === 'mx-keep'));
  assert.ok(!(zones.get('kingsacademy.edu.ng') ?? []).some((r) => r.providerRecordId === 'wf-cname'));
});

// ============================================================================
// Workstream D3 — Authoritative Placement Resolution & Transactional Route Sync
// ============================================================================

test('D3.1: Dedicated school placement is resolved authoritatively and synced transactionally into CS-IIME tenant workload routes', async () => {
  const domainRepo = new InMemoryDomainLifecycleRepository();
  const dedicatedPlacement: AuthoritativeWorkloadPlacementRecord = {
    placementId: 'plc-dedicated-kings-001',
    tenantId: 'tenant-kings',
    schoolId: 'school-kings',
    applicationInstanceId: 'app-inst-kings-dedicated',
    deploymentModel: 'dedicated_cloud_run_shared_project',
    targetProjectId: 'curious-subject-477114-e4',
    targetServiceName: 'cs-school-kings-academy',
    targetServiceUrl: 'https://cs-school-kings-academy-ew.a.run.app',
    status: 'active'
  };
  domainRepo.registerAuthoritativePlacement(dedicatedPlacement);

  const verifier = new TrustedDomainVerificationService();
  verifier.verifyDomain = async (req) => buildVerifiedEvidence(req.hostname);

  const result = await executeDomainManagerJob(
    {
      operation: 'verify_domain',
      tenantId: 'tenant-kings',
      schoolId: 'school-kings',
      hostname: 'portal.kingsacademy.edu.ng',
      ownershipTxtName: '_curriculumserver-verify.portal.kingsacademy.edu.ng',
      ownershipTxtValue: 'cs-verify=token-abc',
      authorizationDecision: 'PIAM_APPROVED_D3_DEDICATED'
    },
    createBaseJobEnv(),
    { domainRepository: domainRepo, verifier, identityAttestor: stubDomainManagerAttestor }
  );

  assert.equal(result.domainState?.deploymentModel, 'dedicated_cloud_run_shared_project');
  assert.equal(result.domainState?.targetServiceName, 'cs-school-kings-academy');
  assert.equal(result.domainState?.targetServiceUrl, 'https://cs-school-kings-academy-ew.a.run.app');
  assert.equal(result.domainState?.placementId, 'plc-dedicated-kings-001');
  assert.equal(result.domainState?.dnsZoneDomain, 'kingsacademy.edu.ng');

  // Verify CS-IIME route was transactionally synchronized
  const syncedRoute = await domainRepo.getSyncedTenantWorkloadRoute('portal.kingsacademy.edu.ng');
  assert.ok(syncedRoute, 'Verified domain must synchronize into CS-IIME tenant workload routes');
  assert.equal(syncedRoute.tenantId, 'tenant-kings');
  assert.equal(syncedRoute.placementId, 'plc-dedicated-kings-001');
  assert.equal(syncedRoute.targetServiceName, 'cs-school-kings-academy');
  assert.equal(syncedRoute.targetServiceUrl, 'https://cs-school-kings-academy-ew.a.run.app');
  assert.equal(syncedRoute.routeType, 'custom_school_domain');
  assert.equal(syncedRoute.verificationStatus, 'verified');
  assert.equal(syncedRoute.tlsStatus, 'verified');
  assert.equal(syncedRoute.active, true);

  // Suspending the domain must transactionally deactivate the synced route
  await executeDomainManagerJob(
    {
      operation: 'suspend_domain',
      tenantId: 'tenant-kings',
      schoolId: 'school-kings',
      hostname: 'portal.kingsacademy.edu.ng',
      actorId: 'ops-admin@curriculumflow.com.ng',
      reason: 'Scheduled billing suspension',
      authorizationDecision: 'PIAM_APPROVED_SUSPEND'
    },
    createBaseJobEnv(),
    { domainRepository: domainRepo, verifier, identityAttestor: stubDomainManagerAttestor }
  );

  const routeAfterSuspend = await domainRepo.getSyncedTenantWorkloadRoute('portal.kingsacademy.edu.ng');
  assert.equal(routeAfterSuspend?.active, false);
});

test('D3.2: Shared multitenant placement resolves accurately and untrusted caller placement overrides are blocked fail-closed', async () => {
  const domainRepo = new InMemoryDomainLifecycleRepository();
  domainRepo.registerAuthoritativePlacement({
    placementId: 'plc-shared-stmarks-001',
    tenantId: 'tenant-stmarks',
    schoolId: 'school-stmarks',
    applicationInstanceId: 'app-inst-stmarks-shared',
    deploymentModel: 'shared_multitenant',
    targetProjectId: 'curious-subject-477114-e4',
    targetServiceName: 'curriculum-flow',
    targetServiceUrl: 'https://curriculumflow.com.ng',
    status: 'active'
  });

  const verifier = new TrustedDomainVerificationService();
  verifier.verifyDomain = async (req) => buildVerifiedEvidence(req.hostname);

  // Untrusted caller override MUST be rejected before touching DNS or DB
  const forgedRequest = {
    operation: 'verify_domain',
    tenantId: 'tenant-stmarks',
    schoolId: 'school-stmarks',
    hostname: 'stmarks.curriculumflow.com.ng',
    targetServiceUrl: 'https://evil-attacker.example.com',
    authorizationDecision: 'PIAM_APPROVED'
  } as unknown as DomainManagerJobRequest;

  await assert.rejects(
    () =>
      executeDomainManagerJob(forgedRequest, createBaseJobEnv(), {
        domainRepository: domainRepo,
        verifier,
        identityAttestor: stubDomainManagerAttestor
      }),
    /UNTRUSTED_PLACEMENT_OVERRIDE_BLOCKED/
  );

  // Valid shared platform subdomain resolves authoritative shared placement
  const res = await executeDomainManagerJob(
    {
      operation: 'verify_domain',
      tenantId: 'tenant-stmarks',
      schoolId: 'school-stmarks',
      hostname: 'stmarks.curriculumflow.com.ng',
      authorizationDecision: 'PIAM_APPROVED'
    },
    createBaseJobEnv(),
    { domainRepository: domainRepo, verifier, identityAttestor: stubDomainManagerAttestor }
  );

  assert.equal(res.domainState?.deploymentModel, 'shared_multitenant');
  assert.equal(res.domainState?.targetServiceName, 'curriculum-flow');
  const route = await domainRepo.getSyncedTenantWorkloadRoute('stmarks.curriculumflow.com.ng');
  assert.equal(route?.routeType, 'platform_subdomain');
  assert.equal(route?.targetServiceName, 'curriculum-flow');
  assert.equal(route?.active, true);
});

test('D3.3: Unverified domain NEVER creates an active CS-IIME route, and production fails closed when authoritative placement is missing', async () => {
  const domainRepo = new InMemoryDomainLifecycleRepository();
  domainRepo.registerAuthoritativePlacement({
    placementId: 'plc-unverified-001',
    tenantId: 'tenant-unverified',
    schoolId: 'school-unverified',
    applicationInstanceId: 'app-unverified',
    deploymentModel: 'dedicated_cloud_run_shared_project',
    targetProjectId: 'curious-subject-477114-e4',
    targetServiceName: 'cs-school-unverified',
    targetServiceUrl: 'https://cs-school-unverified-ew.a.run.app',
    status: 'active'
  });

  const failingVerifier = new TrustedDomainVerificationService();
  failingVerifier.verifyDomain = async (req) =>
    buildVerifiedEvidence(req.hostname, {
      ownershipVerified: false,
      eligibleForActivation: false,
      failureCodes: ['DNS_TXT_MISSING'],
      errors: ['Ownership TXT not found']
    });

  await assert.rejects(
    () =>
      executeDomainManagerJob(
        {
          operation: 'verify_domain',
          tenantId: 'tenant-unverified',
          schoolId: 'school-unverified',
          hostname: 'portal.unverified.edu.ng',
          authorizationDecision: 'PIAM_APPROVED'
        },
        createBaseJobEnv(),
        { domainRepository: domainRepo, verifier: failingVerifier, identityAttestor: stubDomainManagerAttestor }
      ),
    /Domain verification failed/
  );

  const syncedRoute = await domainRepo.getSyncedTenantWorkloadRoute('portal.unverified.edu.ng');
  assert.equal(syncedRoute, null, 'Unverified domain must NEVER write a verified CS-IIME route');

  // Production mode with NO authoritative placement MUST fail closed (never default to shared_multitenant)
  const emptyRepo = new InMemoryDomainLifecycleRepository();
  const passingVerifier = new TrustedDomainVerificationService();
  passingVerifier.verifyDomain = async (req) => buildVerifiedEvidence(req.hostname);

  await assert.rejects(
    () =>
      executeDomainManagerJob(
        {
          operation: 'verify_domain',
          tenantId: 'tenant-missing-placement',
          schoolId: 'school-missing-placement',
          hostname: 'portal.missing-placement.edu.ng',
          authorizationDecision: 'PIAM_APPROVED'
        },
        createBaseJobEnv({
          NODE_ENV: 'production',
          CONTROL_PLANE_SECRET: 'test-control-plane-secret-min-32-chars'
        }),
        {
          domainRepository: emptyRepo,
          verifier: passingVerifier,
          identityAttestor: stubDomainManagerAttestor
        }
      ),
    /AUTHORITATIVE_PLACEMENT_NOT_FOUND/
  );
});

test('D3.4: PostgresDomainLifecycleRepository executes Migration 119 reconciled SQL + control_plane CS-IIME placement/route queries transactionally', async () => {
  const executedSql: Array<{ sql: string; params: unknown[] }> = [];

  const mockClient: DatabaseClient = {
    async query<R extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]): Promise<QueryResult<R>> {
      const sql = text.trim();
      executedSql.push({ sql, params: params ?? [] });

      if (sql.includes('FROM control_plane.cs_iime_workload_placements')) {
        return {
          command: 'SELECT',
          oid: 0,
          fields: [],
          rows: [
            {
              placement_id: 'plc-pg-dedicated-001',
              tenant_id: 'tenant-pg-1',
              school_id: '11111111-2222-4333-8444-555555555555',
              application_instance_id: 'app-pg-1',
              infrastructure_architecture: 'dedicated_cloud_run_shared_project',
              project_id: 'curious-subject-477114-e4',
              target_service_name: 'cs-school-pg-1',
              target_service_url: 'https://cs-school-pg-1-ew.a.run.app',
              status: 'active'
            }
          ] as unknown as R[],
          rowCount: 1
        };
      }

      // SELECT ... FOR UPDATE on bindings or routes returns empty (new domain / new route)
      return { command: 'SELECT', oid: 0, fields: [], rows: [] as R[], rowCount: 0 };
    },
    release() {
      // no-op
    }
  };

  const mockPool: DatabasePool = {
    async query<R extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]): Promise<QueryResult<R>> {
      return mockClient.query<R>(text, params);
    },
    async connect() {
      return mockClient;
    },
    async end() {
      // no-op
    },
    on() {
      return mockPool;
    }
  };

  const prevSecret = process.env.CONTROL_PLANE_SECRET;
  process.env.CONTROL_PLANE_SECRET = 'test-control-plane-signing-secret-workstream-d-2027-secure';
  try {
    const principal = createVerifiedTenantPrincipal({
      valid: true,
      context: {
        tenantId: 'control-plane',
        userId: 'domain-manager@curious-subject-477114-e4.iam.gserviceaccount.com',
        role: 'super_admin',
        sessionId: 'sess-workstream-d-001'
      } as never
    });

    const pgRepo = new PostgresDomainLifecycleRepository(mockPool, principal);
    const placement = await pgRepo.resolveAuthoritativePlacement({
      tenantId: 'tenant-pg-1',
      schoolId: '11111111-2222-4333-8444-555555555555'
    });
    assert.ok(placement);
    assert.equal(placement.targetServiceName, 'cs-school-pg-1');
    assert.equal(placement.deploymentModel, 'dedicated_cloud_run_shared_project');

    await pgRepo.saveDomainState(
      {
        bindingId: '22222222-3333-4444-8555-666666666666',
        tenantId: 'tenant-pg-1',
        schoolId: '11111111-2222-4333-8444-555555555555',
        applicationInstanceId: 'app-pg-1',
        placementId: placement.placementId,
        hostname: 'portal.pgschool.edu.ng',
        routeType: 'custom_domain',
        registrarProvider: 'cloudflare',
        dnsZoneDomain: 'pgschool.edu.ng',
        deploymentModel: placement.deploymentModel,
        targetServiceName: placement.targetServiceName,
        targetServiceUrl: placement.targetServiceUrl,
        ownershipTxtName: '_curriculumserver-verify.portal.pgschool.edu.ng',
        ownershipTxtValue: 'cs-verify=token-pg',
        status: 'verified_active',
        tlsStatus: 'active',
        tlsExpiresAt: '2027-04-01T00:00:00.000Z',
        lastVerificationEvidence: buildVerifiedEvidence('portal.pgschool.edu.ng'),
        workflowDnsRecords: [
          {
            hostName: 'portal.pgschool.edu.ng',
            recordType: 'CNAME',
            recordValue: 'ghs.googlehosted.com',
            workflowOwned: true
          }
        ],
        suspendedBy: null,
        suspendedReason: null,
        suspendedAt: null,
        releasedAt: null,
        reclaimEligibleAfter: null,
        auditTrail: []
      },
      {
        actorId: 'domain-manager@curious-subject-477114-e4.iam.gserviceaccount.com',
        authorizationDecision: 'PIAM_APPROVED_PG',
        correlationId: 'corr-pg-001',
        authoritativePlacement: placement
      }
    );

    // Confirm Migration 119 reconciled columns & CS-IIME route upsert were executed inside the transaction
    const bindingInsert = executedSql.find((q) => q.sql.includes('INSERT INTO production.custom_domain_bindings'));
    assert.ok(bindingInsert, 'Expected INSERT into production.custom_domain_bindings');
    assert.ok(bindingInsert.sql.includes('placement_ref_id'), 'Expected Migration 119 placement_ref_id column');
    assert.ok(bindingInsert.sql.includes('suspended_by_actor_id'), 'Expected Migration 119 suspended_by_actor_id column');

    const dnsInsert = executedSql.find((q) => q.sql.includes('INSERT INTO production.custom_domain_dns_records'));
    assert.ok(dnsInsert, 'Expected INSERT into production.custom_domain_dns_records');
    assert.ok(dnsInsert.sql.includes('record_lifecycle_state'), 'Expected Migration 119 record_lifecycle_state column');
    assert.ok(dnsInsert.params.includes('executed'), 'Expected canonical Migration 089 execution_state value');
    assert.ok(dnsInsert.params.includes('verified'), 'Expected Migration 119 record_lifecycle_state value');

    const routeLock = executedSql.find(
      (q) => q.sql.includes('FROM control_plane.cs_iime_tenant_workload_routes') && q.sql.includes('FOR UPDATE')
    );
    assert.ok(routeLock, 'Expected row-level FOR UPDATE lock on control_plane.cs_iime_tenant_workload_routes');

    const routeInsert = executedSql.find((q) =>
      q.sql.includes('INSERT INTO control_plane.cs_iime_tenant_workload_routes')
    );
    assert.ok(routeInsert, 'Expected transactional INSERT into control_plane.cs_iime_tenant_workload_routes');
    assert.ok(routeInsert.params.includes('cs-school-pg-1'));
    assert.ok(routeInsert.params.includes('https://cs-school-pg-1-ew.a.run.app'));
  } finally {
    if (prevSecret === undefined) delete process.env.CONTROL_PLANE_SECRET;
    else process.env.CONTROL_PLANE_SECRET = prevSecret;
  }
});
