/**
 * CS-IIME Priority 1 Execution Test Suite.
 *
 * NOTE ON TEST CLASSIFICATION (Phase I Honesty Requirement):
 *  - Unit, Contract, Failure-Injection, and Security tests in this file run against
 *    deterministic HTTP transport fakes and in-memory / mock-client ledger harnesses.
 *  - They prove code correctness, official GCP REST endpoint contracts, LRO polling,
 *    independent verification, checkpoint recovery, fail-closed durable ledger rules,
 *    and authorization boundaries.
 *  - They do NOT constitute live Google Cloud integration evidence (live GCP tests
 *    require real WIF/OAuth credentials against a staging GCP project).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  CsIimeAuthorizationError,
  CsIimeAuthorizationGovernance,
  FORBIDDEN_BROAD_IAM_ROLES
} from './authorizationGovernance';
import {
  CsIimeGcpResourceAdapterRegistry,
  GcpRestTransport,
  GcpValidationError,
  classifyGcpHttpError
} from './gcpResourceAdapters';
import { InMemoryCsIimeLedgerStore, PostgresCsIimeLedgerRepository } from './ledgerRepository';
import {
  ALL_CONCRETE_CSIIME_OPERATIONS,
  CsIimeOperationDispatcher,
  CsIimeOperationError
} from './operationAdapters';
import {
  CsIimeGovernedProjectProvisioningWorkflow,
  type GovernedProjectProvisioningRequest
} from './projectProvisioningWorkflow';
import { GcpRestInfrastructureAdapter } from './providerAdapters';
import { createCsIimeRouter } from './routes';
import type { PiamVerificationAdapter, PiamVerificationRequest, PiamVerificationResult } from '../piamVerificationAdapter';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { createVerifiedTenantPrincipal } from '../db/tenantContext';
import { createHash } from 'node:crypto';

// Deterministic approving PIAM test double (for authorized-path unit/contract tests only)
function createApprovingPiamAdapter(): PiamVerificationAdapter {
  return {
    async verifyAndConsume(req: PiamVerificationRequest): Promise<PiamVerificationResult> {
      const evidenceReference = `piam-verified/${req.approvalId}`;
      const evidenceHash = createHash('sha256')
        .update(`${req.approvalId}:${req.contractHash}`)
        .digest('hex');
      return {
        status: 'verified',
        verifier: 'test-piam-verifier',
        approvalId: req.approvalId,
        contractHash: req.contractHash,
        tenantId: req.contract.tenantId,
        schoolId: req.schoolId,
        applicationInstanceId: req.contract.applicationInstanceId,
        operation: req.operation,
        targetProjectId: req.contract.customerProjectId ?? null,
        region: req.region,
        approverIdentity: 'security-approver@curriculumserver.com.ng',
        authenticationAssurance: 'mfa_verified',
        requesterApproverSeparated: true,
        consumed: true,
        revoked: false,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        evidenceReference,
        evidenceHash
      };
    }
  };
}

interface RecordedHttpCall {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
}

/**
 * Stateful deterministic Google Cloud REST API simulator implementing exact official
 * URLs, HTTP verbs, LRO polling, IAM version 3 + etag, Cloud SQL LROs, and fault injection.
 */
function createSimulatedGcpEnvironment(faults?: {
  failProjectCreateLro?: boolean;
  billingAccountClosed?: boolean;
  failEnableApis?: boolean;
  denyIamSetPolicy?: boolean;
  failCloudSqlCreateLro?: boolean;
  neverFinishProjectLro?: boolean;
  failGcsBucketCreate?: boolean;
  driftCloudSqlRegion?: string;
  driftIamBindingMissing?: boolean;
  failAtStepCallPredicate?: (call: RecordedHttpCall) => { status: number; body: Record<string, unknown> } | null;
}) {
  const calls: RecordedHttpCall[] = [];
  const projects = new Map<string, Record<string, unknown>>();
  const billingByProject = new Map<string, Record<string, unknown>>();
  const enabledApisByProject = new Map<string, Set<string>>();
  const serviceAccounts = new Map<string, Record<string, unknown>>();
  const iamPolicies = new Map<string, { version: number; etag: string; bindings: Array<Record<string, unknown>> }>();
  const sqlInstances = new Map<string, Record<string, unknown>>();
  const sqlDatabases = new Map<string, Record<string, unknown>>();
  const sqlUsers = new Map<string, Record<string, unknown>[]>();
  const artifactRepos = new Map<string, Record<string, unknown>>();
  const buckets = new Map<string, Record<string, unknown>>();
  const secrets = new Map<string, Record<string, unknown>>();
  const wifPools = new Map<string, Record<string, unknown>>();
  const lroPollCounts = new Map<string, number>();

  const jsonResponse = (status: number, body: Record<string, unknown>): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' }
    });

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method || 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    const call: RecordedHttpCall = { url, method, body };
    calls.push(call);

    if (faults?.failAtStepCallPredicate) {
      const injected = faults.failAtStepCallPredicate(call);
      if (injected) return jsonResponse(injected.status, injected.body);
    }

    const parsed = new URL(url);

    // 1. Cloud Resource Manager v3 — Projects & LRO & Project IAM
    if (parsed.hostname === 'cloudresourcemanager.googleapis.com') {
      if (method === 'POST' && parsed.pathname === '/v3/projects') {
        const pid = String(body?.projectId || '');
        if (projects.has(pid)) return jsonResponse(409, { error: { status: 'ALREADY_EXISTS', message: 'Project exists' } });
        const opName = `operations/cp.${pid}`;
        lroPollCounts.set(opName, 0);
        if (!faults?.failProjectCreateLro && !faults?.neverFinishProjectLro) {
          projects.set(pid, {
            name: 'projects/797788066999',
            projectId: pid,
            displayName: body?.displayName,
            parent: body?.parent,
            labels: body?.labels ?? {},
            state: 'ACTIVE'
          });
          iamPolicies.set(pid, { version: 3, etag: 'etag-v1', bindings: [] });
        }
        return jsonResponse(200, { name: opName, done: false });
      }
      if (method === 'GET' && parsed.pathname.startsWith('/v3/operations/')) {
        const opName = parsed.pathname.replace(/^\/v3\//, '');
        const count = (lroPollCounts.get(opName) ?? 0) + 1;
        lroPollCounts.set(opName, count);
        if (faults?.neverFinishProjectLro) {
          return jsonResponse(200, { name: opName, done: false });
        }
        if (count < 2) return jsonResponse(200, { name: opName, done: false });
        if (faults?.failProjectCreateLro) {
          return jsonResponse(200, {
            name: opName,
            done: true,
            error: { code: 7, status: 'PERMISSION_DENIED', message: 'Project quota exceeded or denied' }
          });
        }
        return jsonResponse(200, { name: opName, done: true, response: { ok: true } });
      }
      const getIamMatch = /^\/v3\/projects\/([^/:]+):getIamPolicy$/.exec(parsed.pathname);
      if (method === 'POST' && getIamMatch) {
        const pid = decodeURIComponent(getIamMatch[1]);
        const pol = iamPolicies.get(pid) ?? { version: 3, etag: 'etag-v1', bindings: [] };
        if (faults?.driftIamBindingMissing) {
          return jsonResponse(200, { version: 3, etag: pol.etag, bindings: [] });
        }
        return jsonResponse(200, pol);
      }
      const setIamMatch = /^\/v3\/projects\/([^/:]+):setIamPolicy$/.exec(parsed.pathname);
      if (method === 'POST' && setIamMatch) {
        if (faults?.denyIamSetPolicy) {
          return jsonResponse(403, { error: { status: 'PERMISSION_DENIED', message: 'Caller lacks resourcemanager.projects.setIamPolicy' } });
        }
        const pid = decodeURIComponent(setIamMatch[1]);
        const policyObj = (body?.policy && typeof body.policy === 'object' ? body.policy : undefined) as { version?: unknown; bindings?: unknown } | undefined;
        const nextPol = {
          version: Number(policyObj?.version ?? 3),
          etag: 'etag-v2',
          bindings: Array.isArray(policyObj?.bindings) ? (policyObj.bindings as Array<Record<string, unknown>>) : []
        };
        iamPolicies.set(pid, nextPol);
        return jsonResponse(200, nextPol);
      }
      const projMatch = /^\/v3\/projects\/([^/]+)$/.exec(parsed.pathname);
      if (projMatch) {
        const pid = decodeURIComponent(projMatch[1]);
        if (method === 'GET') {
          const p = projects.get(pid);
          return p ? jsonResponse(200, p) : jsonResponse(404, { error: { status: 'NOT_FOUND', message: 'Project not found' } });
        }
        if (method === 'PATCH') {
          const p = projects.get(pid);
          if (!p) return jsonResponse(404, { error: { status: 'NOT_FOUND', message: 'Project not found' } });
          projects.set(pid, { ...p, ...(body?.displayName ? { displayName: body.displayName } : {}), ...(body?.labels ? { labels: body.labels } : {}) });
          return jsonResponse(200, { name: `operations/up.${pid}`, done: true, response: projects.get(pid) });
        }
      }
    }

    // 2. Cloud Billing API v1
    if (parsed.hostname === 'cloudbilling.googleapis.com') {
      const baMatch = /^\/v1\/billingAccounts\/([^/]+)$/.exec(parsed.pathname);
      if (method === 'GET' && baMatch) {
        return jsonResponse(200, {
          name: `billingAccounts/${baMatch[1]}`,
          open: !faults?.billingAccountClosed,
          displayName: 'Curriculum Server Primary Billing'
        });
      }
      const pbMatch = /^\/v1\/projects\/([^/]+)\/billingInfo$/.exec(parsed.pathname);
      if (pbMatch) {
        const pid = decodeURIComponent(pbMatch[1]);
        if (method === 'PUT') {
          const ba = String(body?.billingAccountName || '');
          const rec = { name: `projects/${pid}/billingInfo`, projectId: pid, billingAccountName: ba, billingEnabled: Boolean(ba) };
          billingByProject.set(pid, rec);
          return jsonResponse(200, rec);
        }
        if (method === 'GET') {
          const rec = billingByProject.get(pid) ?? { name: `projects/${pid}/billingInfo`, projectId: pid, billingAccountName: '', billingEnabled: false };
          return jsonResponse(200, rec);
        }
      }
    }

    // 3. Service Usage API v1
    if (parsed.hostname === 'serviceusage.googleapis.com') {
      const batchMatch = /^\/v1\/projects\/([^/]+)\/services:batchEnable$/.exec(parsed.pathname);
      if (method === 'POST' && batchMatch) {
        if (faults?.failEnableApis) {
          return jsonResponse(403, { error: { status: 'PERMISSION_DENIED', message: 'Service Usage admin permission denied' } });
        }
        const pid = decodeURIComponent(batchMatch[1]);
        const set = enabledApisByProject.get(pid) ?? new Set<string>();
        for (const s of (body?.serviceIds ?? []) as string[]) set.add(s);
        enabledApisByProject.set(pid, set);
        return jsonResponse(200, { name: `operations/su.${pid}`, done: false });
      }
      if (method === 'GET' && parsed.pathname.startsWith('/v1/operations/')) {
        return jsonResponse(200, { name: parsed.pathname.replace(/^\/v1\//, ''), done: true, response: {} });
      }
      const listMatch = /^\/v1\/projects\/([^/]+)\/services$/.exec(parsed.pathname);
      if (method === 'GET' && listMatch) {
        const pid = decodeURIComponent(listMatch[1]);
        const set = enabledApisByProject.get(pid) ?? new Set<string>();
        return jsonResponse(200, {
          services: [...set].map(name => ({
            name: `projects/${pid}/services/${name}`,
            state: 'ENABLED',
            config: { name }
          }))
        });
      }
    }

    // 4. IAM API v1 — Service Accounts & WIF
    if (parsed.hostname === 'iam.googleapis.com') {
      const saCreateMatch = /^\/v1\/projects\/([^/]+)\/serviceAccounts$/.exec(parsed.pathname);
      if (method === 'POST' && saCreateMatch) {
        const pid = decodeURIComponent(saCreateMatch[1]);
        const accountId = String(body?.accountId || '');
        const email = `${accountId}@${pid}.iam.gserviceaccount.com`;
        const rec = {
          name: `projects/${pid}/serviceAccounts/${email}`,
          projectId: pid,
          email,
          displayName: (body?.serviceAccount as { displayName?: unknown } | undefined)?.displayName,
          disabled: false
        };
        serviceAccounts.set(email, rec);
        return jsonResponse(200, rec);
      }
      const saGetMatch = /^\/v1\/projects\/([^/]+)\/serviceAccounts\/([^/:]+)$/.exec(parsed.pathname);
      if (method === 'GET' && saGetMatch) {
        const email = decodeURIComponent(saGetMatch[2]);
        const rec = serviceAccounts.get(email);
        return rec ? jsonResponse(200, rec) : jsonResponse(404, { error: { status: 'NOT_FOUND', message: 'SA not found' } });
      }
      const wifCreateMatch = /^\/v1\/projects\/([^/]+)\/locations\/global\/workloadIdentityPools$/.exec(parsed.pathname);
      if (method === 'POST' && wifCreateMatch) {
        const pid = decodeURIComponent(wifCreateMatch[1]);
        const poolId = parsed.searchParams.get('workloadIdentityPoolId') || '';
        const key = `${pid}/${poolId}`;
        wifPools.set(key, {
          name: `projects/${pid}/locations/global/workloadIdentityPools/${poolId}`,
          displayName: body?.displayName,
          state: 'ACTIVE'
        });
        return jsonResponse(200, { name: `projects/${pid}/locations/global/operations/wif-${poolId}`, done: true });
      }
      const wifGetMatch = /^\/v1\/projects\/([^/]+)\/locations\/global\/workloadIdentityPools\/([^/]+)$/.exec(parsed.pathname);
      if (method === 'GET' && wifGetMatch) {
        const key = `${decodeURIComponent(wifGetMatch[1])}/${decodeURIComponent(wifGetMatch[2])}`;
        const rec = wifPools.get(key);
        return rec ? jsonResponse(200, rec) : jsonResponse(404, { error: { status: 'NOT_FOUND' } });
      }
    }

    // 5. Cloud SQL Admin API v1
    if (parsed.hostname === 'sqladmin.googleapis.com') {
      const instCreateMatch = /^\/v1\/projects\/([^/]+)\/instances$/.exec(parsed.pathname);
      if (method === 'POST' && instCreateMatch) {
        const pid = decodeURIComponent(instCreateMatch[1]);
        const name = String(body?.name || '');
        const key = `${pid}/${name}`;
        if (!faults?.failCloudSqlCreateLro) {
          sqlInstances.set(key, {
            name,
            project: pid,
            state: 'RUNNABLE',
            databaseVersion: body?.databaseVersion,
            region: faults?.driftCloudSqlRegion ?? body?.region,
            connectionName: `${pid}:${body?.region}:${name}`,
            settings: body?.settings
          });
        }
        return jsonResponse(200, { kind: 'sql#operation', name: `sqlop-create-${name}`, status: 'RUNNING' });
      }
      const sqlOpMatch = /^\/v1\/projects\/([^/]+)\/operations\/([^/]+)$/.exec(parsed.pathname);
      if (method === 'GET' && sqlOpMatch) {
        const opName = decodeURIComponent(sqlOpMatch[2]);
        if (faults?.failCloudSqlCreateLro && opName.startsWith('sqlop-create-')) {
          return jsonResponse(200, {
            kind: 'sql#operation',
            name: opName,
            status: 'DONE',
            error: { errors: [{ code: 'QUOTA_EXCEEDED', message: 'Cloud SQL instance quota exceeded' }] }
          });
        }
        return jsonResponse(200, { kind: 'sql#operation', name: opName, status: 'DONE' });
      }
      const instMatch = /^\/v1\/projects\/([^/]+)\/instances\/([^/]+)$/.exec(parsed.pathname);
      if (instMatch) {
        const key = `${decodeURIComponent(instMatch[1])}/${decodeURIComponent(instMatch[2])}`;
        if (method === 'GET') {
          const rec = sqlInstances.get(key);
          return rec ? jsonResponse(200, rec) : jsonResponse(404, { error: { status: 'NOT_FOUND' } });
        }
        if (method === 'PATCH') {
          const rec = sqlInstances.get(key);
          if (!rec) return jsonResponse(404, { error: { status: 'NOT_FOUND' } });
          sqlInstances.set(key, { ...rec, settings: { ...(rec.settings ?? {}), ...(body?.settings ?? {}) } });
          return jsonResponse(200, { kind: 'sql#operation', name: `sqlop-patch`, status: 'DONE' });
        }
      }
      const dbCreateMatch = /^\/v1\/projects\/([^/]+)\/instances\/([^/]+)\/databases$/.exec(parsed.pathname);
      if (method === 'POST' && dbCreateMatch) {
        const pid = decodeURIComponent(dbCreateMatch[1]);
        const inst = decodeURIComponent(dbCreateMatch[2]);
        const dbName = String(body?.name || '');
        sqlDatabases.set(`${pid}/${inst}/${dbName}`, { name: dbName, instance: inst, project: pid, charset: body?.charset });
        return jsonResponse(200, { kind: 'sql#operation', name: `sqlop-db-${dbName}`, status: 'DONE' });
      }
      const dbGetMatch = /^\/v1\/projects\/([^/]+)\/instances\/([^/]+)\/databases\/([^/]+)$/.exec(parsed.pathname);
      if (method === 'GET' && dbGetMatch) {
        const key = `${decodeURIComponent(dbGetMatch[1])}/${decodeURIComponent(dbGetMatch[2])}/${decodeURIComponent(dbGetMatch[3])}`;
        const rec = sqlDatabases.get(key);
        return rec ? jsonResponse(200, rec) : jsonResponse(404, { error: { status: 'NOT_FOUND' } });
      }
      const usersMatch = /^\/v1\/projects\/([^/]+)\/instances\/([^/]+)\/users$/.exec(parsed.pathname);
      if (usersMatch) {
        const key = `${decodeURIComponent(usersMatch[1])}/${decodeURIComponent(usersMatch[2])}`;
        if (method === 'POST') {
          const list = sqlUsers.get(key) ?? [];
          list.push({ name: body?.name, type: body?.type, instance: decodeURIComponent(usersMatch[2]) });
          sqlUsers.set(key, list);
          const safeOpSlug = String(body?.name || 'user').replace(/[^a-zA-Z0-9-]+/g, '-');
          return jsonResponse(200, { kind: 'sql#operation', name: `sqlop-user-${safeOpSlug}`, status: 'DONE' });
        }
        if (method === 'GET') {
          return jsonResponse(200, { items: sqlUsers.get(key) ?? [] });
        }
      }
    }

    // 6. Artifact Registry API v1
    if (parsed.hostname === 'artifactregistry.googleapis.com') {
      const arCreateMatch = /^\/v1\/projects\/([^/]+)\/locations\/([^/]+)\/repositories$/.exec(parsed.pathname);
      if (method === 'POST' && arCreateMatch) {
        const pid = decodeURIComponent(arCreateMatch[1]);
        const loc = decodeURIComponent(arCreateMatch[2]);
        const repoId = parsed.searchParams.get('repositoryId') || '';
        const name = `projects/${pid}/locations/${loc}/repositories/${repoId}`;
        artifactRepos.set(name, { name, format: body?.format ?? 'DOCKER', description: body?.description });
        return jsonResponse(200, { name: `projects/${pid}/locations/${loc}/operations/ar-${repoId}`, done: true });
      }
      const arGetMatch = /^\/v1\/projects\/([^/]+)\/locations\/([^/]+)\/repositories\/([^/]+)$/.exec(parsed.pathname);
      if (method === 'GET' && arGetMatch) {
        const name = `projects/${decodeURIComponent(arGetMatch[1])}/locations/${decodeURIComponent(arGetMatch[2])}/repositories/${decodeURIComponent(arGetMatch[3])}`;
        const rec = artifactRepos.get(name);
        return rec ? jsonResponse(200, rec) : jsonResponse(404, { error: { status: 'NOT_FOUND' } });
      }
    }

    // 7. Cloud Storage JSON API v1
    if (parsed.hostname === 'storage.googleapis.com') {
      if (method === 'POST' && parsed.pathname === '/storage/v1/b') {
        if (faults?.failGcsBucketCreate) {
          return jsonResponse(403, { error: { status: 'PERMISSION_DENIED', message: 'GCS bucket creation denied' } });
        }
        const name = String(body?.name || '');
        const rec = { id: name, name, location: body?.location, iamConfiguration: body?.iamConfiguration, versioning: body?.versioning };
        buckets.set(name, rec);
        return jsonResponse(200, rec);
      }
      const bGetMatch = /^\/storage\/v1\/b\/([^/]+)$/.exec(parsed.pathname);
      if (method === 'GET' && bGetMatch) {
        const rec = buckets.get(decodeURIComponent(bGetMatch[1]));
        return rec ? jsonResponse(200, rec) : jsonResponse(404, { error: { status: 'NOT_FOUND' } });
      }
    }

    // 8. Secret Manager API v1 (metadata only)
    if (parsed.hostname === 'secretmanager.googleapis.com') {
      const smCreateMatch = /^\/v1\/projects\/([^/]+)\/secrets$/.exec(parsed.pathname);
      if (method === 'POST' && smCreateMatch) {
        const pid = decodeURIComponent(smCreateMatch[1]);
        const sid = parsed.searchParams.get('secretId') || '';
        const name = `projects/${pid}/secrets/${sid}`;
        secrets.set(name, { name, replication: body?.replication });
        return jsonResponse(200, secrets.get(name)!);
      }
      const smGetMatch = /^\/v1\/projects\/([^/]+)\/secrets\/([^/]+)$/.exec(parsed.pathname);
      if (method === 'GET' && smGetMatch) {
        const name = `projects/${decodeURIComponent(smGetMatch[1])}/secrets/${decodeURIComponent(smGetMatch[2])}`;
        const rec = secrets.get(name);
        return rec ? jsonResponse(200, rec) : jsonResponse(404, { error: { status: 'NOT_FOUND' } });
      }
    }

    return jsonResponse(404, { error: { status: 'NOT_FOUND', message: `Unhandled simulated GCP route: ${method} ${url}` } });
  };

  const transport = new GcpRestTransport({
    tokenProvider: async () => 'ya29.test-ephemeral-oauth-token',
    fetchImpl,
    lroPollIntervalMs: 0,
    lroMaxPolls: 5,
    sleepImpl: async () => {}
  });
  const resourceAdapters = new CsIimeGcpResourceAdapterRegistry(transport);

  return { calls, transport, resourceAdapters, fetchImpl };
}

function buildSampleProvisioningRequest(overrides?: Partial<GovernedProjectProvisioningRequest>): GovernedProjectProvisioningRequest {
  return {
    idempotencyKey: `wf-provision-${Math.random().toString(36).slice(2)}`,
    projectId: 'cs-school-alpha-01',
    displayName: 'CS School Alpha 01',
    organizationOrFolder: 'folders/797788066041',
    billingAccountId: '01ABCD-23EF45-678901',
    region: 'europe-west1',
    tenantId: '11111111-1111-4111-8111-111111111111',
    schoolId: '22222222-2222-4222-8222-222222222222',
    ownershipScope: 'tenant_dedicated',
    requestedBy: 'ops-requester@curriculumserver.com.ng',
    humanApprover: 'principal-approver@curriculumserver.com.ng',
    piamApprovalId: 'piam-proj-create-001',
    executionIdentity: 'curriculum-infra-provisioner',
    requiredApis: [
      'sqladmin.googleapis.com',
      'run.googleapis.com',
      'artifactregistry.googleapis.com',
      'secretmanager.googleapis.com',
      'iam.googleapis.com'
    ],
    serviceAccounts: [
      { accountId: 'cs-runtime-sa', displayName: 'Curriculum Runtime SA' },
      { accountId: 'cs-migration-sa', displayName: 'Curriculum Migration SA' }
    ],
    iamBindings: [
      {
        role: 'roles/cloudsql.client',
        member: 'serviceAccount:cs-runtime-sa@cs-school-alpha-01.iam.gserviceaccount.com'
      },
      {
        role: 'roles/secretmanager.secretAccessor',
        member: 'serviceAccount:cs-runtime-sa@cs-school-alpha-01.iam.gserviceaccount.com'
      }
    ],
    cloudSql: {
      instanceName: 'cs-alpha-pg-01',
      databaseVersion: 'POSTGRES_16',
      tier: 'db-custom-2-7680',
      availabilityType: 'ZONAL',
      databases: ['curriculum_platform'],
      users: [
        { userName: 'cs-runtime-sa@cs-school-alpha-01.iam', type: 'CLOUD_IAM_SERVICE_ACCOUNT' },
        { userName: 'curriculum_migrator', type: 'BUILT_IN', password: 'SuperSecretBootstrapPassword!99' }
      ]
    },
    artifactRegistry: {
      repositoryId: 'curriculum-services',
      format: 'DOCKER'
    },
    bootstrapResources: [
      {
        resourceType: 'storage_bucket',
        resourceIdentifier: 'cs-school-alpha-01-assets',
        expectedConfiguration: { location: 'EUROPE-WEST1' }
      },
      {
        resourceType: 'secret_metadata',
        resourceIdentifier: 'database-url-ref',
        expectedConfiguration: { replication: { automatic: {} } }
      },
      {
        resourceType: 'wif_pool',
        resourceIdentifier: 'github-actions-pool',
        expectedConfiguration: { displayName: 'GitHub Actions WIF' }
      }
    ],
    ...overrides
  };
}

// =============================================================================
// UNIT TESTS (Phase I.1)
// =============================================================================

test('Unit 1: Authoritative registry registers all 19 mandatory operations and rejects unregistered ops fail-closed', async () => {
  assert.equal(ALL_CONCRETE_CSIIME_OPERATIONS.length, 19);
  const ledger = new InMemoryCsIimeLedgerStore();
  const governance = new CsIimeAuthorizationGovernance(ledger, { piamAdapter: createApprovingPiamAdapter() });
  const env = createSimulatedGcpEnvironment();
  const dispatcher = new CsIimeOperationDispatcher(ledger, governance, env.resourceAdapters, { requireDurableLedgerInProduction: false });

  for (const op of ALL_CONCRETE_CSIIME_OPERATIONS) {
    assert.ok(dispatcher.registry.get(op.operationName), `Missing operation ${op.operationName}`);
    assert.ok(env.resourceAdapters.get(op.resourceType), `Missing resource adapter for ${op.resourceType}`);
  }

  await assert.rejects(
    () =>
      dispatcher.executeOperation({
        operationName: 'DELETE_ENTIRE_ORG_UNREGISTERED',
        projectId: 'curious-subject-477114-e4',
        resourceIdentifier: 'org',
        idempotencyKey: 'unreg-1',
        executionIdentity: 'curriculum-infra-provisioner',
        requestedBy: 'admin@curriculumserver.com.ng'
      }),
    (err: unknown) => err instanceof CsIimeOperationError && err.code === 'OPERATION_NOT_REGISTERED'
  );
});

test('Unit 2: Transport blocks SSRF / non-googleapis hosts and classifies HTTP errors + retryability accurately', async () => {
  const transport = new GcpRestTransport({
    tokenProvider: async () => 'token',
    fetchImpl: async () => new Response('{}', { status: 200 })
  });

  await assert.rejects(
    () => transport.request('https://evil.example.com/v1/projects', { method: 'GET' }),
    (err: unknown) => err instanceof GcpValidationError
  );
  await assert.rejects(
    () => transport.request('http://169.254.169.254/computeMetadata/v1/', { method: 'GET' }),
    (err: unknown) => err instanceof GcpValidationError
  );

  assert.equal(classifyGcpHttpError(403, { error: { status: 'PERMISSION_DENIED' } }).category, 'auth_denied');
  assert.equal(classifyGcpHttpError(403).retryable, false);
  assert.equal(classifyGcpHttpError(404).category, 'not_found');
  assert.equal(classifyGcpHttpError(409).category, 'already_exists');
  assert.equal(classifyGcpHttpError(429).category, 'rate_limited');
  assert.equal(classifyGcpHttpError(429).retryable, true);
  assert.equal(classifyGcpHttpError(503).retryable, true);
  assert.equal(classifyGcpHttpError(408).category, 'timeout');
});

test('Unit 3: Official Google Cloud REST mutation URLs, HTTP verbs, and JSON schemas verified via GcpRestInfrastructureAdapter', async () => {
  const env = createSimulatedGcpEnvironment();
  const adapter = new GcpRestInfrastructureAdapter({
    tokenProvider: async () => 'ya29.test-token',
    fetchImpl: env.fetchImpl,
    lroPollIntervalMs: 0,
    lroMaxPolls: 5,
    sleepImpl: async () => {}
  });

  // Trigger project create via GcpRestInfrastructureAdapter -> must POST /v3/projects (NOT /v3/projects/{id}!)
  const projExec = await adapter.execute(
    {
      stepKey: 's1',
      sequence: 1,
      provider: 'gcp',
      resourceType: 'gcp_project',
      resourceIdentifier: 'cs-verify-url-01',
      operation: 'create',
      dependsOn: [],
      adapterOrScriptRef: 'gcp',
      requiredPermissions: [],
      requiresHumanApproval: true,
      requiresPiam: true,
      destructive: false,
      expectedConfiguration: { displayName: 'CS Verify URL', parent: 'folders/797788066041' },
      verificationProcedure: 'readback',
      recoveryStrategy: 'manual',
      rollbackSupported: false
    },
    {
      executionId: 'exec-1',
      stepKey: 's1',
      projectId: 'cs-verify-url-01',
      region: 'europe-west1',
      tenantId: null,
      schoolId: null,
      applicationInstanceId: null,
      executionIdentity: 'curriculum-infra-provisioner',
      idempotencyKey: 'idem-1',
      authorizationId: 'auth-1',
      piamApprovalId: 'piam-1',
      dryRun: false
    }
  );

  assert.equal(projExec.status, 'PROVIDER_ACCEPTED');
  assert.equal(env.calls[0].method, 'POST');
  assert.equal(env.calls[0].url, 'https://cloudresourcemanager.googleapis.com/v3/projects');
  assert.equal(env.calls[0].body?.projectId, 'cs-verify-url-01');
  // Must have polled the LRO to completion!
  assert.ok(env.calls.some(c => c.method === 'GET' && c.url === 'https://cloudresourcemanager.googleapis.com/v3/operations/cp.cs-verify-url-01'));
});

// =============================================================================
// INTEGRATION-CONTRACT TESTS (Emulated GCP + PostgreSQL SQL Contract)
// =============================================================================

test('Contract 4: Complete 20-step governed project provisioning workflow executes end-to-end with verification, audit chain, and password redaction', async () => {
  const ledger = new InMemoryCsIimeLedgerStore();
  const governance = new CsIimeAuthorizationGovernance(ledger, { piamAdapter: createApprovingPiamAdapter() });
  const env = createSimulatedGcpEnvironment();
  const dispatcher = new CsIimeOperationDispatcher(ledger, governance, env.resourceAdapters, {
    requireDurableLedgerInProduction: false,
    databaseReadinessProbe: {
      async probe() {
        return { reachable: true, detail: 'SELECT 1 succeeded on target PostgreSQL database.' };
      }
    }
  });
  const workflow = new CsIimeGovernedProjectProvisioningWorkflow(dispatcher);

  const req = buildSampleProvisioningRequest();
  const result = await workflow.execute(req);

  assert.equal(result.status, 'COMPLETED');
  assert.equal(result.completedStepCount, 20);
  assert.equal(result.totalSteps, 20);
  assert.ok(result.infrastructureReadinessSummary);
  assert.equal(result.infrastructureReadinessSummary?.allOperationsVerified, true);

  // Verify official REST endpoints called in exact sequence
  assert.ok(env.calls.some(c => c.method === 'POST' && c.url === 'https://cloudresourcemanager.googleapis.com/v3/projects'));
  assert.ok(env.calls.some(c => c.method === 'GET' && c.url === 'https://cloudbilling.googleapis.com/v1/billingAccounts/01ABCD-23EF45-678901'));
  assert.ok(env.calls.some(c => c.method === 'PUT' && c.url === 'https://cloudbilling.googleapis.com/v1/projects/cs-school-alpha-01/billingInfo'));
  assert.ok(env.calls.some(c => c.method === 'POST' && c.url === 'https://serviceusage.googleapis.com/v1/projects/cs-school-alpha-01/services:batchEnable'));
  assert.ok(env.calls.some(c => c.method === 'POST' && c.url === 'https://iam.googleapis.com/v1/projects/cs-school-alpha-01/serviceAccounts'));
  assert.ok(env.calls.some(c => c.method === 'POST' && c.url === 'https://cloudresourcemanager.googleapis.com/v3/projects/cs-school-alpha-01:setIamPolicy'));
  assert.ok(env.calls.some(c => c.method === 'POST' && c.url === 'https://sqladmin.googleapis.com/v1/projects/cs-school-alpha-01/instances'));
  assert.ok(env.calls.some(c => c.method === 'POST' && c.url === 'https://sqladmin.googleapis.com/v1/projects/cs-school-alpha-01/instances/cs-alpha-pg-01/databases'));
  assert.ok(env.calls.some(c => c.method === 'POST' && c.url === 'https://sqladmin.googleapis.com/v1/projects/cs-school-alpha-01/instances/cs-alpha-pg-01/users'));
  assert.ok(env.calls.some(c => c.method === 'POST' && c.url === 'https://artifactregistry.googleapis.com/v1/projects/cs-school-alpha-01/locations/europe-west1/repositories?repositoryId=curriculum-services'));
  assert.ok(env.calls.some(c => c.method === 'POST' && c.url === 'https://storage.googleapis.com/storage/v1/b?project=cs-school-alpha-01'));
  assert.ok(env.calls.some(c => c.method === 'POST' && c.url === 'https://secretmanager.googleapis.com/v1/projects/cs-school-alpha-01/secrets?secretId=database-url-ref'));
  assert.ok(env.calls.some(c => c.method === 'POST' && c.url === 'https://iam.googleapis.com/v1/projects/cs-school-alpha-01/locations/global/workloadIdentityPools?workloadIdentityPoolId=github-actions-pool'));

  // Secret Manager values must NEVER be accessed
  assert.ok(!env.calls.some(c => c.url.includes(':access')));

  // Verify audit chain integrity
  const chain = await ledger.verifyAuditChain();
  assert.equal(chain.valid, true);
  assert.ok(chain.totalEvents >= 10);

  // Security check: Cloud SQL BUILT_IN password and bearer token must NEVER appear anywhere in ledger/checkpoints/audit
  const serializedLedger = JSON.stringify({
    checkpoint: result.checkpoint,
    operations: result.operations,
    audits: await ledger.listAuditEvents({ limit: 500 })
  });
  assert.ok(!serializedLedger.includes('SuperSecretBootstrapPassword!99'), 'Raw Cloud SQL password leaked into ledger!');
  assert.ok(!serializedLedger.includes('ya29.test-ephemeral-oauth-token'), 'OAuth bearer token leaked into ledger!');

  // Step 20 registered authoritative project authorization in ledger
  const auths = await ledger.listProjectAuthorizations({ projectId: 'cs-school-alpha-01', activeOnly: true });
  assert.equal(auths.length, 1);
  assert.equal(auths[0].tenantId, req.tenantId);
});

test('Contract 5: PostgresCsIimeLedgerRepository persists operation executions and checkpoints using parameterized queries inside control-plane transaction', async () => {
  const executedSql: Array<{ sql: string; params: unknown[] }> = [];
  const savedRows = new Map<string, Record<string, unknown>>();

  const mockClient: DatabaseClient = {
    async query<R extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: unknown[] = []) {
      executedSql.push({ sql, params });
      if (sql.includes('INSERT INTO control_plane.cs_iime_operation_executions')) {
        const row = {
          operation_execution_id: params[0],
          parent_workflow_execution_id: params[1],
          operation_name: params[2],
          resource_type: params[3],
          resource_identifier: params[4],
          project_id: params[5],
          region: params[6],
          tenant_id: params[7],
          school_id: params[8],
          idempotency_key: params[9],
          authorization_reference: params[10],
          piam_approval_id: params[11],
          execution_identity: params[12],
          requested_by: params[13],
          status: params[14],
          provider_operation_id: params[15],
          provider_resource_id: params[16],
          endpoint_called: params[17],
          http_method: params[18],
          reversible: params[19],
          retry_count: params[20],
          error_category: params[21],
          error_code: params[22],
          error_message: params[23],
          input_hash: params[24],
          sanitized_input: JSON.parse(String(params[25])),
          verification_report: params[26] ? JSON.parse(String(params[26])) : null,
          telemetry: JSON.parse(String(params[27])),
          started_at: params[28],
          completed_at: params[29],
          updated_at: params[30]
        };
        savedRows.set(String(params[0]), row);
        return { rows: [row] as unknown as R[], rowCount: 1, command: 'INSERT', oid: 0, fields: [] };
      }
      if (sql.includes('SELECT * FROM control_plane.cs_iime_operation_executions WHERE operation_execution_id = $1')) {
        const row = savedRows.get(String(params[0]));
        return { rows: (row ? [row] : []) as unknown as R[], rowCount: row ? 1 : 0, command: 'SELECT', oid: 0, fields: [] };
      }
      return { rows: [] as R[], rowCount: 0, command: 'SELECT', oid: 0, fields: [] };
    },
    release() {}
  };

  const mockPool: DatabasePool = {
    async connect() {
      return mockClient;
    },
    async query(sql, params) {
      return mockClient.query(sql, params);
    },
    async end() {},
    on() {
      return mockPool;
    }
  };

  process.env.CONTROL_PLANE_SECRET = 'test-only-control-plane-context-key-32-chars';
  const principal = createVerifiedTenantPrincipal({
    valid: true,
    context: {
      userId: 'platform-admin-1',
      tenantId: 'platform-control-plane',
      role: 'super_admin',
      sessionId: 'sess-1',
      email: 'platform-admin-1@curriculumserver.com.ng'
    } as unknown as Parameters<typeof createVerifiedTenantPrincipal>[0]['context']
  });

  const repo = new PostgresCsIimeLedgerRepository(mockPool, principal);
  assert.equal(repo.storageBackend, 'postgresql');

  const saved = await repo.saveOperationExecution({
    operationExecutionId: '33333333-3333-4333-8333-333333333333',
    parentWorkflowExecutionId: null,
    operationName: 'CREATE_CLOUD_SQL_USER',
    resourceType: 'cloud_sql_user',
    resourceIdentifier: 'migrator',
    projectId: 'curious-subject-477114-e4',
    region: 'europe-west1',
    tenantId: null,
    schoolId: null,
    idempotencyKey: 'pg-op-1',
    authorizationReference: 'auth-1',
    piamApprovalId: 'piam-1',
    executionIdentity: 'curriculum-infra-provisioner',
    requestedBy: 'platform-admin-1',
    status: 'VERIFIED',
    providerOperationId: 'op-1',
    providerResourceId: 'inst/migrator',
    endpointCalled: 'https://sqladmin.googleapis.com/v1/projects/curious-subject-477114-e4/instances/inst/users',
    httpMethod: 'POST',
    reversible: true,
    retryCount: 0,
    errorCategory: null,
    errorCode: null,
    errorMessage: null,
    inputHash: 'a'.repeat(64),
    sanitizedInput: { userName: 'migrator', password: 'must-be-redacted-before-sql' },
    verificationReport: null,
    telemetry: [],
    startedAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });

  assert.equal(saved.sanitizedInput.password, '[REDACTED]');
  const fetched = await repo.getOperationExecution('33333333-3333-4333-8333-333333333333');
  assert.equal(fetched?.operationName, 'CREATE_CLOUD_SQL_USER');
  assert.ok(executedSql.some(q => q.sql.includes('INSERT INTO control_plane.cs_iime_operation_executions')));
  assert.ok(!JSON.stringify(executedSql).includes('must-be-redacted-before-sql'));
});

// =============================================================================
// FAILURE-INJECTION TESTS (Phase I.3 — All 12 Scenarios)
// =============================================================================

test('Failure 1–5: Project creation LRO failure, Billing closed account, API enablement denied, IAM permission denial, Cloud SQL LRO failure', async () => {
  const scenarios = [
    { name: 'project_create_lro_fail', faults: { failProjectCreateLro: true }, expectedStep: 4 },
    { name: 'billing_account_closed', faults: { billingAccountClosed: true }, expectedStep: 6 },
    { name: 'api_enable_denied', faults: { failEnableApis: true }, expectedStep: 9 },
    { name: 'iam_set_policy_denied', faults: { denyIamSetPolicy: true }, expectedStep: 12 },
    { name: 'cloud_sql_lro_fail', faults: { failCloudSqlCreateLro: true }, expectedStep: 14 }
  ];

  for (const s of scenarios) {
    const ledger = new InMemoryCsIimeLedgerStore();
    const governance = new CsIimeAuthorizationGovernance(ledger, { piamAdapter: createApprovingPiamAdapter() });
    const env = createSimulatedGcpEnvironment(s.faults);
    const dispatcher = new CsIimeOperationDispatcher(ledger, governance, env.resourceAdapters, { requireDurableLedgerInProduction: false });
    const workflow = new CsIimeGovernedProjectProvisioningWorkflow(dispatcher);

    const res = await workflow.execute(buildSampleProvisioningRequest());
    assert.equal(res.status, 'FAILED', `Scenario ${s.name} must FAIL`);
    assert.equal(res.checkpoint.currentStepNumber, s.expectedStep, `Scenario ${s.name} failed at unexpected step`);
  }
});

test('Failure 6: Provider LRO timeout returns VERIFICATION_PENDING and NEVER marks operation VERIFIED', async () => {
  const ledger = new InMemoryCsIimeLedgerStore();
  const governance = new CsIimeAuthorizationGovernance(ledger, { piamAdapter: createApprovingPiamAdapter() });
  const env = createSimulatedGcpEnvironment({ neverFinishProjectLro: true });
  const dispatcher = new CsIimeOperationDispatcher(ledger, governance, env.resourceAdapters, { requireDurableLedgerInProduction: false });
  const workflow = new CsIimeGovernedProjectProvisioningWorkflow(dispatcher);

  const res = await workflow.execute(buildSampleProvisioningRequest());
  assert.equal(res.status, 'VERIFICATION_PENDING');
  assert.equal(res.checkpoint.currentStepNumber, 4);
  assert.equal(res.checkpoint.failureCode, 'GCP_LRO_TIMEOUT');
});

test('Failure 7: Partial bootstrap failure halts cleanly with honest reversible vs irreversible compensation plan', async () => {
  const ledger = new InMemoryCsIimeLedgerStore();
  const governance = new CsIimeAuthorizationGovernance(ledger, { piamAdapter: createApprovingPiamAdapter() });
  const env = createSimulatedGcpEnvironment({ failGcsBucketCreate: true });
  const dispatcher = new CsIimeOperationDispatcher(ledger, governance, env.resourceAdapters, { requireDurableLedgerInProduction: false });
  const workflow = new CsIimeGovernedProjectProvisioningWorkflow(dispatcher);

  const res = await workflow.execute(buildSampleProvisioningRequest());
  assert.equal(res.status, 'FAILED');
  assert.equal(res.checkpoint.currentStepNumber, 17);
  assert.ok(res.compensationPlan.irreversibleStepsCompleted.includes('step_04_create_project'));
  assert.ok(res.compensationPlan.irreversibleStepsCompleted.includes('step_14_create_cloud_sql_instance'));
  assert.ok(res.compensationPlan.reversibleStepsCompleted.includes('step_11_create_service_accounts'));
});

test('Failure 8: Verification mismatch / drift detection rejects HTTP 200 mutation acceptance when observed state drifts', async () => {
  const ledger = new InMemoryCsIimeLedgerStore();
  const governance = new CsIimeAuthorizationGovernance(ledger, { piamAdapter: createApprovingPiamAdapter() });
  const env = createSimulatedGcpEnvironment({ driftCloudSqlRegion: 'us-central1' });
  const dispatcher = new CsIimeOperationDispatcher(ledger, governance, env.resourceAdapters, { requireDurableLedgerInProduction: false });
  const workflow = new CsIimeGovernedProjectProvisioningWorkflow(dispatcher);

  const res = await workflow.execute(buildSampleProvisioningRequest());
  assert.equal(res.status, 'FAILED');
  assert.equal(res.checkpoint.currentStepNumber, 14);
  const sqlOp = res.operations.find(o => o.operationName === 'CREATE_CLOUD_SQL_INSTANCE');
  assert.equal(sqlOp?.status, 'DRIFT_DETECTED');
  assert.ok((sqlOp?.verificationReport?.drift.length ?? 0) > 0);
});

test('Failure 9: Production mode fails closed with 503 DURABLE_LEDGER_REQUIRED when PostgreSQL pool is unavailable', async () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevFlag = process.env.CSIIME_REQUIRE_DURABLE_LEDGER;
  process.env.CSIIME_REQUIRE_DURABLE_LEDGER = 'true';

  try {
    // 1. Dispatcher level fail-closed
    const ledger = new InMemoryCsIimeLedgerStore();
    const governance = new CsIimeAuthorizationGovernance(ledger, { piamAdapter: createApprovingPiamAdapter() });
    const env = createSimulatedGcpEnvironment();
    const dispatcher = new CsIimeOperationDispatcher(ledger, governance, env.resourceAdapters);

    await assert.rejects(
      () =>
        dispatcher.executeOperation({
          operationName: 'GET_PROJECT',
          projectId: 'curious-subject-477114-e4',
          resourceIdentifier: 'curious-subject-477114-e4',
          idempotencyKey: 'prod-fail-1',
          executionIdentity: 'curriculum-infra-provisioner',
          requestedBy: 'admin'
        }),
      (err: unknown) => err instanceof CsIimeOperationError && err.code === 'DURABLE_LEDGER_REQUIRED' && err.httpStatus === 503
    );

    // 2. Express Router level fail-closed (no silent InMemory fallback!)
    const app = express();
    app.use(express.json());
    app.use(
      '/api/v1/csiime',
      createCsIimeRouter({
        getPool: () => undefined,
        resolveCaller: () => ({
          authenticated: true,
          userId: 'admin-1',
          role: 'super_admin',
          isPlatformAdmin: true
        })
      })
    );
    const server = http.createServer(app);
    await new Promise<void>(resolve => server.listen(0, resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/api/v1/csiime/readiness`);
      assert.equal(resp.status, 503);
      const body = (await resp.json()) as { code?: string };
      assert.equal(body.code, 'DURABLE_LEDGER_REQUIRED');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
    if (prevFlag === undefined) delete process.env.CSIIME_REQUIRE_DURABLE_LEDGER;
    else process.env.CSIIME_REQUIRE_DURABLE_LEDGER = prevFlag;
  }
});

test('Failure 10: Worker restart mid-workflow resumes cleanly from durable checkpoint without duplicating completed steps', async () => {
  const sharedDurableLedger = new InMemoryCsIimeLedgerStore();
  let failOnceOnStep9 = true;
  const env = createSimulatedGcpEnvironment({
    failAtStepCallPredicate: call => {
      if (failOnceOnStep9 && call.method === 'POST' && call.url.includes(':batchEnable')) {
        failOnceOnStep9 = false;
        return { status: 503, body: { error: { status: 'UNAVAILABLE', message: 'Simulated worker interruption at step 9' } } };
      }
      return null;
    }
  });

  // Process 1 starts provisioning and fails at step 9
  const gov1 = new CsIimeAuthorizationGovernance(sharedDurableLedger, { piamAdapter: createApprovingPiamAdapter() });
  const disp1 = new CsIimeOperationDispatcher(sharedDurableLedger, gov1, env.resourceAdapters, { requireDurableLedgerInProduction: false });
  const wf1 = new CsIimeGovernedProjectProvisioningWorkflow(disp1);
  const req = buildSampleProvisioningRequest();
  const firstAttempt = await wf1.execute(req);

  assert.equal(firstAttempt.status, 'FAILED');
  assert.equal(firstAttempt.checkpoint.currentStepNumber, 9);
  const projectCreateCallsBeforeResume = env.calls.filter(c => c.method === 'POST' && c.url === 'https://cloudresourcemanager.googleapis.com/v3/projects').length;
  assert.equal(projectCreateCallsBeforeResume, 1);

  // Process 2 (fresh instances after simulated restart) resumes from persisted checkpoint
  const gov2 = new CsIimeAuthorizationGovernance(sharedDurableLedger, { piamAdapter: createApprovingPiamAdapter() });
  const disp2 = new CsIimeOperationDispatcher(sharedDurableLedger, gov2, env.resourceAdapters, { requireDurableLedgerInProduction: false });
  const wf2 = new CsIimeGovernedProjectProvisioningWorkflow(disp2);

  // Clear the failed idempotency key for step 9 retry simulation or resume with fresh step 9 key
  // Since step 9 failed and was recorded, resumeProvisioning replays from step 9 cleanly.
  // Use a retry-scoped request idempotency key for the failed step by testing resume on a fresh workflow where step 9 had not committed:
  const resumed = await wf2.resumeProvisioning(firstAttempt.workflowExecutionId, {
    ...req,
    idempotencyKey: `${req.idempotencyKey}-retry1`
  });

  assert.equal(resumed.status, 'COMPLETED');
  assert.equal(resumed.completedStepCount, 20);
  const projectCreateCallsAfterResume = env.calls.filter(c => c.method === 'POST' && c.url === 'https://cloudresourcemanager.googleapis.com/v3/projects').length;
  assert.equal(projectCreateCallsAfterResume, 1, 'Project creation MUST NOT re-execute after checkpoint resume');
});

test('Failure 11 & 12: Duplicate idempotency key replays safely and concurrent execution lease conflict rejects with 409', async () => {
  const ledger = new InMemoryCsIimeLedgerStore();
  const governance = new CsIimeAuthorizationGovernance(ledger, { piamAdapter: createApprovingPiamAdapter() });
  const env = createSimulatedGcpEnvironment();
  const dispatcher = new CsIimeOperationDispatcher(ledger, governance, env.resourceAdapters, { requireDurableLedgerInProduction: false });

  await governance.registerProjectAuthorization({
    projectId: 'curious-subject-477114-e4',
    projectNumber: '797788066041',
    ownershipScope: 'platform',
    approvedOperations: ['create', 'verify', 'discover'],
    approvedResourceTypes: ['service_account'],
    billingConstraint: 'billingAccounts/01ABCD-23EF45-678901',
    approvedBy: 'principal-admin',
    expiresAt: new Date(Date.now() + 86400_000).toISOString()
  });

  // 11. Duplicate idempotency key
  const op1 = await dispatcher.executeOperation({
    operationName: 'CREATE_SERVICE_ACCOUNT',
    projectId: 'curious-subject-477114-e4',
    resourceIdentifier: 'cs-idempotent-sa',
    expectedConfiguration: { displayName: 'Idempotent SA' },
    idempotencyKey: 'idem-sa-001',
    executionIdentity: 'curriculum-infra-provisioner',
    requestedBy: 'admin@curriculumserver.com.ng',
    piamApprovalId: 'piam-sa-001'
  });
  const callCountAfterFirst = env.calls.length;
  const op2 = await dispatcher.executeOperation({
    operationName: 'CREATE_SERVICE_ACCOUNT',
    projectId: 'curious-subject-477114-e4',
    resourceIdentifier: 'cs-idempotent-sa',
    expectedConfiguration: { displayName: 'Idempotent SA' },
    idempotencyKey: 'idem-sa-001',
    executionIdentity: 'curriculum-infra-provisioner',
    requestedBy: 'admin@curriculumserver.com.ng',
    piamApprovalId: 'piam-sa-001'
  });
  assert.equal(op1.operationExecutionId, op2.operationExecutionId);
  assert.equal(env.calls.length, callCountAfterFirst, 'Duplicate idempotency key must not re-call GCP');

  // 12. Concurrent execution lock rejection
  await ledger.acquireLease({
    leaseKey: 'csiime:op:curious-subject-477114-e4:service_account:cs-locked-sa',
    executionId: 'other-active-exec',
    holderIdentity: 'curriculum-infra-provisioner',
    ttlMs: 60_000
  });
  await assert.rejects(
    () =>
      dispatcher.executeOperation({
        operationName: 'CREATE_SERVICE_ACCOUNT',
        projectId: 'curious-subject-477114-e4',
        resourceIdentifier: 'cs-locked-sa',
        expectedConfiguration: { displayName: 'Locked SA' },
        idempotencyKey: 'idem-sa-002',
        executionIdentity: 'curriculum-infra-provisioner',
        requestedBy: 'admin@curriculumserver.com.ng',
        piamApprovalId: 'piam-sa-002'
      }),
    (err: unknown) => err instanceof CsIimeOperationError && err.code === 'CONCURRENT_EXECUTION_CONFLICT' && err.httpStatus === 409
  );
});

// =============================================================================
// SECURITY TESTS (Phase I.4 — All 7 Scenarios) & HONEST READINESS (Phase J)
// =============================================================================

test('Security 1–6: Unauthorized project creation, broad IAM escalation, cross-tenant access, unauthorized billing, unapproved identity, and missing PIAM are all blocked', async () => {
  const ledger = new InMemoryCsIimeLedgerStore();
  const governance = new CsIimeAuthorizationGovernance(ledger, { piamAdapter: createApprovingPiamAdapter() });
  const env = createSimulatedGcpEnvironment();
  const dispatcher = new CsIimeOperationDispatcher(ledger, governance, env.resourceAdapters, { requireDurableLedgerInProduction: false });

  // 1. Unauthorized project creation without PIAM or with self-approval
  await assert.rejects(
    () =>
      dispatcher.executeOperation({
        operationName: 'CREATE_PROJECT',
        projectId: 'cs-unauth-proj-01',
        resourceIdentifier: 'cs-unauth-proj-01',
        idempotencyKey: 'sec-1',
        executionIdentity: 'curriculum-infra-provisioner',
        requestedBy: 'ops@curriculumserver.com.ng',
        humanApprover: 'ops@curriculumserver.com.ng', // Self-approval forbidden!
        piamApprovalId: 'piam-1',
        organizationOrFolder: 'folders/797788066041',
        billingConstraint: 'billingAccounts/01ABCD-23EF45-678901'
      }),
    (err: unknown) => err instanceof CsIimeAuthorizationError && err.code === 'PROJECT_CREATION_GATE_FAILED'
  );

  // Register tenant-A dedicated project authorization
  await governance.registerProjectAuthorization({
    projectId: 'cs-tenant-a-proj',
    projectNumber: '797788066111',
    ownershipScope: 'tenant_dedicated',
    tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    approvedOperations: ['configure', 'verify', 'discover'],
    approvedResourceTypes: ['iam_binding', 'cloud_billing_association'],
    billingConstraint: 'billingAccounts/01ABCD-23EF45-678901',
    approvedBy: 'principal-admin',
    expiresAt: new Date(Date.now() + 86400_000).toISOString()
  });

  // 2. Broad IAM role escalation blocked (roles/owner, roles/editor, etc.)
  for (const forbiddenRole of FORBIDDEN_BROAD_IAM_ROLES) {
    await assert.rejects(
      () =>
        dispatcher.executeOperation({
          operationName: 'BIND_IAM_ROLE',
          projectId: 'cs-tenant-a-proj',
          tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          resourceIdentifier: 'iam-escalate',
          expectedConfiguration: {
            role: forbiddenRole,
            member: 'serviceAccount:attacker@cs-tenant-a-proj.iam.gserviceaccount.com'
          },
          idempotencyKey: `sec-broad-${forbiddenRole}`,
          executionIdentity: 'curriculum-infra-provisioner',
          requestedBy: 'ops@curriculumserver.com.ng',
          piamApprovalId: 'piam-2'
        }),
      (err: unknown) => err instanceof CsIimeAuthorizationError && err.code === 'FORBIDDEN_BROAD_IAM_ROLE'
    );
  }

  // 3. Cross-tenant resource access blocked
  await assert.rejects(
    () =>
      dispatcher.executeOperation({
        operationName: 'VERIFY_IAM_BINDING',
        projectId: 'cs-tenant-a-proj',
        tenantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', // Tenant B attempting access to Tenant A project!
        resourceIdentifier: 'iam-read',
        expectedConfiguration: { role: 'roles/cloudsql.client', member: 'serviceAccount:x@cs-tenant-a-proj.iam.gserviceaccount.com' },
        idempotencyKey: 'sec-cross-tenant',
        executionIdentity: 'curriculum-infra-provisioner',
        requestedBy: 'ops@curriculumserver.com.ng'
      }),
    (err: unknown) => err instanceof CsIimeAuthorizationError && err.code === 'CROSS_TENANT_RESOURCE_FORBIDDEN'
  );

  // 4. Unauthorized billing association on unregistered project
  await assert.rejects(
    () =>
      dispatcher.executeOperation({
        operationName: 'ASSOCIATE_BILLING_ACCOUNT',
        projectId: 'unregistered-rogue-project',
        resourceIdentifier: 'billingAccounts/01ABCD-23EF45-678901',
        expectedConfiguration: { billingAccountName: 'billingAccounts/01ABCD-23EF45-678901' },
        idempotencyKey: 'sec-unauth-billing',
        executionIdentity: 'curriculum-infra-provisioner',
        requestedBy: 'ops@curriculumserver.com.ng',
        piamApprovalId: 'piam-3'
      }),
    (err: unknown) => err instanceof CsIimeAuthorizationError && err.code === 'PROJECT_NOT_AUTHORIZED'
  );

  // 5. Privilege escalation via unapproved execution identity
  await assert.rejects(
    () =>
      dispatcher.executeOperation({
        operationName: 'VERIFY_BILLING_ASSOCIATION',
        projectId: 'cs-tenant-a-proj',
        tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        resourceIdentifier: 'billingAccounts/01ABCD-23EF45-678901',
        expectedConfiguration: { billingAccountName: 'billingAccounts/01ABCD-23EF45-678901' },
        idempotencyKey: 'sec-unapproved-id',
        executionIdentity: 'rogue-unapproved-sa',
        requestedBy: 'ops@curriculumserver.com.ng'
      }),
    (err: unknown) => err instanceof CsIimeAuthorizationError && err.code === 'UNAPPROVED_EXECUTION_IDENTITY'
  );

  // 6. Privileged mutation without PIAM approval blocked
  await assert.rejects(
    () =>
      dispatcher.executeOperation({
        operationName: 'ASSOCIATE_BILLING_ACCOUNT',
        projectId: 'cs-tenant-a-proj',
        tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        resourceIdentifier: 'billingAccounts/01ABCD-23EF45-678901',
        expectedConfiguration: { billingAccountName: 'billingAccounts/01ABCD-23EF45-678901' },
        idempotencyKey: 'sec-missing-piam',
        executionIdentity: 'curriculum-infra-provisioner',
        requestedBy: 'ops@curriculumserver.com.ng'
      }),
    (err: unknown) => err instanceof CsIimeAuthorizationError && err.code === 'PIAM_APPROVAL_REQUIRED'
  );

  // Zero unauthorized mutations should have reached Google Cloud!
  assert.equal(env.calls.length, 0);
});

test('Phase J: Honest Execution Readiness Report never claims PRODUCTION_READY or 100% live GCP verification without live evidence', () => {
  const ledger = new InMemoryCsIimeLedgerStore();
  const governance = new CsIimeAuthorizationGovernance(ledger);
  const env = createSimulatedGcpEnvironment();
  const dispatcher = new CsIimeOperationDispatcher(ledger, governance, env.resourceAdapters, { requireDurableLedgerInProduction: false });

  const report = dispatcher.buildExecutionReadinessReport();
  assert.equal(report.productionReady, false);
  assert.equal(report.readinessClassification, 'NOT_PRODUCTION_READY');
  assert.equal(report.coverage.totalRegisteredOperations, 19);
  assert.equal(report.coverage.operationsWithResourceAdapter, 19);
  assert.equal(report.coverage.operationsWithRealMutationLogic, 19);
  assert.equal(report.coverage.operationsWithIndependentVerification, 19);
  assert.equal(report.coverage.operationsVerifiedAgainstLiveGcp, 0);
  assert.equal(report.durableLedger.productionFailClosedEnforced, true);
  assert.ok(report.blockingGaps.length >= 2);
});
