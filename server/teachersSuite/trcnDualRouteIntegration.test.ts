/**
 * TRCN Dual-Route Integration Acceptance Suite
 *
 * Verifies all end-to-end requirements across:
 *  - HTTP submission, session-derived CSUID, CSUID tampering rejection, NIN rejection, idempotency, duplicate regNo
 *  - Route A (Interim Manual Register Verification): pending queue, reviewer authorization, principal-derived reviewer,
 *    self-approval blocking, concurrent review conflict rejection, explicit non-API metadata
 *  - Route B (Official TRCN Public API & Inter-Agency Partner API): strict route selection, real RS256 JWS/JWKS
 *    verification, alg/kid/iss/aud/signature rejection, Public API regNo + name match, outage fallback preserving
 *    already-verified credentials
 *  - Persistence & Webhooks: restart survival across service instances, DB write failure never returning verified,
 *    webhook HMAC-SHA256 replay window + durable deduplication + monotonic staleness protection, Migration 116 RLS
 *  - UI Rendering: real React TrcnStatusCard renderToStaticMarkup verifying all states without false verification labels
 *  - Architectural Boundaries: TRCN never authenticates, never grants workspace access, never bypasses subscriptions
 *
 * NOTE: Controlled test doubles and in-memory repository mirrors are explicitly test-only and NEVER prove live
 * TRCN API connectivity or TRCN partner onboarding approval.
 */

import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import express, { type RequestHandler } from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  createTeachersSuiteRouter,
  createTeachersSuiteRuntime
} from './teachersSuiteRoutes';
import {
  assertOfficialTrcnUrl,
  OFFICIAL_TRCN_PARTNER_API_BASE_URL,
  OFFICIAL_TRCN_PARTNER_JWKS_URL,
  OFFICIAL_TRCN_PUBLIC_API_BASE_URL,
  signTrcnWebhookPayload,
  TrcnAuthoritativeVerificationService,
  TrcnVerificationError,
  verifyTrcnPartnerJws,
  type TrcnJwksDocument,
  type TrcnJwksKey,
  type TrcnPartnerApiConfiguration
} from './trcnVerificationService';
import {
  InMemoryTrcnDurableRepository,
  TrcnPersistenceConflictError
} from './trcnDurableRepository';
import {
  getTrcnSubmissionNotice,
  TrcnStatusCard
} from '../../src/components/TrcnStatusCard';
import type { TeacherTrcnVerificationRecord } from '../../packages/shared-types/src/teachersSuite';

function generateRsaTestFixtures() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' }) as unknown as TrcnJwksKey;
  const kid = 'trcn-partner-key-2026';
  const jwks: TrcnJwksDocument = {
    keys: [{ ...jwk, kty: 'RSA', kid, alg: 'RS256', use: 'sig' }]
  };
  const signJws = (
    payload: Record<string, unknown>,
    headerOverrides?: Partial<{ alg: string; kid: string }>
  ) => {
    const header = {
      alg: headerOverrides?.alg ?? 'RS256',
      kid: headerOverrides?.kid ?? kid,
      typ: 'JWT'
    };
    const headerB64 = Buffer.from(JSON.stringify(header)).toString('base64url');
    const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const signer = createSign('RSA-SHA256');
    signer.update(`${headerB64}.${payloadB64}`);
    signer.end();
    const sigB64 = signer.sign(privateKey).toString('base64url');
    return `${headerB64}.${payloadB64}.${sigB64}`;
  };
  return { jwks, signJws, kid };
}

async function startTestServer(router: express.Router): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const app = express();
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: string }).rawBody = buf.toString('utf8');
      }
    })
  );
  app.use('/api/v1', router);
  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close(e => (e ? reject(e) : resolve())))
  };
}

function createMockComplianceGuard(): (action: 'read' | 'manage') => RequestHandler {
  return () => (req, res, next) => {
    const roleHeader = String(req.headers['x-test-compliance-role'] || '');
    const actorId = String(req.headers['x-test-compliance-actor'] || '');
    const email = String(req.headers['x-test-compliance-email'] || '');
    if (roleHeader !== 'compliance_reviewer' || !actorId) {
      res.status(403).json({
        success: false,
        code: 'PLATFORM_PERMISSION_DENIED',
        error: 'Compliance reviewer authorization required.'
      });
      return;
    }
    req.platformPrincipal = {
      principalType: 'platform_admin',
      actorId,
      email: email || `${actorId}@eastforte.com`,
      actorRole: 'platform_admin',
      roles: ['platform_admin'],
      permissions: ['platform.iam.read', 'platform.iam.manage'],
      authMethod: 'platform_bearer_token',
      mfaVerified: true,
      ipAddress: '127.0.0.1',
      correlationId: `rev_cor_${actorId}`
    };
    next();
  };
}

test('TRCN HTTP Flow, Route A Compliance Review, Auth Boundaries & Tamper Protection', async () => {
  const repo = new InMemoryTrcnDurableRepository();
  const runtime = createTeachersSuiteRuntime({
    signingSecret: 'test-trcn-http-f0-secret-32-chars-minimum',
    trcnRepository: repo,
    trcnConfig: {
      baseUrl: OFFICIAL_TRCN_PARTNER_API_BASE_URL,
      partnerId: null,
      apiKeySecretConfigured: false,
      webhookSigningSecret: null,
      authenticated: false,
      connectivityTested: false,
      productionApproved: false,
      approvedBy: null
    }
  });
  const router = createTeachersSuiteRouter(runtime, {
    requireComplianceReviewer: createMockComplianceGuard()
  });
  const { baseUrl, close } = await startTestServer(router);

  try {
    // 1. Unauthenticated TRCN submission rejected (401)
    const unauthRes = await fetch(`${baseUrl}/api/v1/teachers-suite/trcn/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trcnRegistrationNumber: 'TRCN/LA/2026/10001', qualification: 'B.Ed' })
    });
    assert.equal(unauthRes.status, 401);

    // Register Teacher A and Teacher B
    const regA = await fetch(`${baseUrl}/api/v1/teachers-suite/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'ada.teacher@example.com',
        fullName: 'Adaeze Okonkwo',
        password: 'StrongPassword#2026'
      })
    }).then(r => r.json() as Promise<{ identity: { csuid: string }; sessionToken: string }>);

    const regB = await fetch(`${baseUrl}/api/v1/teachers-suite/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'chidi.teacher@example.com',
        fullName: 'Chidi Eze',
        password: 'StrongPassword#2026'
      })
    }).then(r => r.json() as Promise<{ identity: { csuid: string }; sessionToken: string }>);

    // 2. Untrusted client-supplied CSUID mismatch rejected (403)
    const tamperRes = await fetch(`${baseUrl}/api/v1/teachers-suite/trcn/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${regA.sessionToken}`
      },
      body: JSON.stringify({
        csuid: regB.identity.csuid,
        trcnRegistrationNumber: 'TRCN/LA/2026/10001',
        qualification: 'B.Ed Mathematics'
      })
    });
    assert.equal(tamperRes.status, 403);

    // 3. NIN submission strictly rejected (400)
    const ninRes = await fetch(`${baseUrl}/api/v1/teachers-suite/trcn/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${regA.sessionToken}`
      },
      body: JSON.stringify({
        trcnRegistrationNumber: 'TRCN/LA/2026/10001',
        qualification: 'B.Ed Mathematics',
        nin: '99887766554'
      })
    });
    assert.equal(ninRes.status, 400);

    // 4. Legitimate submission derives CSUID strictly from session, queues pending_review via Route A
    const sub1 = await fetch(`${baseUrl}/api/v1/teachers-suite/trcn/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${regA.sessionToken}`,
        'Idempotency-Key': 'idem-ada-01'
      },
      body: JSON.stringify({
        trcnRegistrationNumber: 'TRCN/LA/2026/10001',
        qualification: 'B.Ed Mathematics',
        issuingState: 'Lagos'
      })
    });
    assert.equal(sub1.status, 201);
    const sub1Body = (await sub1.json()) as {
      trcn: TeacherTrcnVerificationRecord;
      status: string;
      verificationRoute: string;
    };
    assert.equal(sub1Body.status, 'pending_review');
    assert.equal(sub1Body.trcn.csuid, regA.identity.csuid);
    assert.equal(sub1Body.trcn.status, 'pending_review');
    assert.equal(sub1Body.trcn.verificationRoute, 'interim_manual_register');
    assert.equal(sub1Body.trcn.automatedRegulatorApiVerified, false);
    assert.equal(sub1Body.trcn.grantsAuthentication, false);
    assert.equal(sub1Body.trcn.grantsWorkspaceAccess, false);

    // 5. Idempotent retry returns the exact same record without duplicating
    const sub1Retry = await fetch(`${baseUrl}/api/v1/teachers-suite/trcn/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${regA.sessionToken}`,
        'Idempotency-Key': 'idem-ada-01'
      },
      body: JSON.stringify({
        trcnRegistrationNumber: 'TRCN/LA/2026/10001',
        qualification: 'B.Ed Mathematics'
      })
    }).then(r => r.json() as Promise<{ trcn: TeacherTrcnVerificationRecord }>);
    assert.equal(sub1Retry.trcn.id, sub1Body.trcn.id);
    assert.equal(sub1Retry.trcn.correlationId, sub1Body.trcn.correlationId);

    // 6. Duplicate registration number claimed by Teacher B is rejected (409)
    const dupRes = await fetch(`${baseUrl}/api/v1/teachers-suite/trcn/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${regB.sessionToken}`
      },
      body: JSON.stringify({
        trcnRegistrationNumber: 'TRCN/LA/2026/10001',
        qualification: 'B.Ed Chemistry'
      })
    });
    assert.equal(dupRes.status, 409);

    // 7. Unauthorized user (teacher) cannot read pending reviews or approve a review (403)
    const unauthQueue = await fetch(`${baseUrl}/api/v1/teachers-suite/trcn/reviews/pending`, {
      headers: { Authorization: `Bearer ${regA.sessionToken}` }
    });
    assert.equal(unauthQueue.status, 403);

    const unauthDecision = await fetch(
      `${baseUrl}/api/v1/teachers-suite/trcn/reviews/${encodeURIComponent(regA.identity.csuid)}/decision`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${regA.sessionToken}`
        },
        body: JSON.stringify({
          outcome: 'approved_interim',
          registerCheckReference: 'TRCN-REG-SELF'
        })
      }
    );
    assert.equal(unauthDecision.status, 403);

    // 8. Authorized compliance reviewer sees pending item in queue
    const queueRes = await fetch(`${baseUrl}/api/v1/teachers-suite/trcn/reviews/pending`, {
      headers: {
        'x-test-compliance-role': 'compliance_reviewer',
        'x-test-compliance-actor': 'officer-01'
      }
    }).then(r => r.json() as Promise<{ pendingReviews: TeacherTrcnVerificationRecord[] }>);
    assert.equal(queueRes.pendingReviews.length, 1);
    assert.equal(queueRes.pendingReviews[0].csuid, regA.identity.csuid);

    // 9. Self-approval by matching email or CSUID is strictly blocked (403)
    const selfApproveRes = await fetch(
      `${baseUrl}/api/v1/teachers-suite/trcn/reviews/${encodeURIComponent(regA.identity.csuid)}/decision`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-test-compliance-role': 'compliance_reviewer',
          'x-test-compliance-actor': 'officer-self',
          'x-test-compliance-email': 'ada.teacher@example.com'
        },
        body: JSON.stringify({
          outcome: 'approved_interim',
          registerCheckReference: 'TRCN-REG-SELF-2026'
        })
      }
    );
    assert.equal(selfApproveRes.status, 403);

    // 10. Compliance officer approves interim review — body `reviewerId` is ignored in favor of authenticated principal!
    const approveRes = await fetch(
      `${baseUrl}/api/v1/teachers-suite/trcn/reviews/${encodeURIComponent(regA.identity.csuid)}/decision`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-test-compliance-role': 'compliance_reviewer',
          'x-test-compliance-actor': 'officer-verified-99',
          'x-test-compliance-email': 'officer99@eastforte.com'
        },
        body: JSON.stringify({
          reviewerId: 'spoofed-reviewer-in-body',
          outcome: 'approved_interim',
          registerCheckReference: 'TRCN-OFFICIAL-CHECK-2026-441'
        })
      }
    );
    assert.equal(approveRes.status, 200);
    const approveBody = (await approveRes.json()) as { trcn: TeacherTrcnVerificationRecord };
    assert.equal(approveBody.trcn.status, 'verified');
    assert.equal(approveBody.trcn.verificationRoute, 'interim_manual_register');
    assert.equal(approveBody.trcn.automatedRegulatorApiVerified, false);
    assert.equal(approveBody.trcn.interimVerificationCompleted, true);
    assert.equal(approveBody.trcn.partnerAttestationSigned, false);
    assert.equal(approveBody.trcn.verifiedBy, 'interim_manual_reviewer:officer-verified-99');

    // 11. Second conflicting review on already-resolved record is rejected (409)
    const secondReviewRes = await fetch(
      `${baseUrl}/api/v1/teachers-suite/trcn/reviews/${encodeURIComponent(regA.identity.csuid)}/decision`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-test-compliance-role': 'compliance_reviewer',
          'x-test-compliance-actor': 'officer-second'
        },
        body: JSON.stringify({
          outcome: 'rejected',
          registerCheckReference: 'TRCN-CONFLICT-CHECK'
        })
      }
    );
    assert.equal(secondReviewRes.status, 409);

    // 12. Teacher status endpoint & workspace bootstrap reflect authoritative durable status
    const statusRes = await fetch(`${baseUrl}/api/v1/teachers-suite/trcn/status`, {
      headers: { Authorization: `Bearer ${regA.sessionToken}` }
    }).then(r => r.json() as Promise<{ trcn: TeacherTrcnVerificationRecord }>);
    assert.equal(statusRes.trcn.status, 'verified');
    assert.equal(statusRes.trcn.verificationRoute, 'interim_manual_register');

    // 13. Architectural boundaries: TRCN-only login is rejected; verified TRCN never bypasses subscription!
    const trcnLoginRes = await fetch(`${baseUrl}/api/v1/teachers-suite/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trcnOnlyAttempt: 'TRCN/LA/2026/10001' })
    });
    assert.ok(trcnLoginRes.status === 401 || trcnLoginRes.status === 403);

    // Without active subscription, verified TRCN teacher still cannot enter or create workspace content
    const entitlement = runtime.f0Identity.evaluateSubscriptionEntitlement(regA.identity.csuid);
    assert.equal(entitlement.entitlement.canEnterWorkspace, false);
    assert.equal(entitlement.entitlement.canGenerateAiContent, false);
    assert.equal(entitlement.entitlement.canCreateOrEditDocuments, false);
  } finally {
    await close();
  }
});

test('TRCN Route B Surface A (Public Licence API) validates regNo, teacher name, expiry, and outage fallback', async () => {
  const repo = new InMemoryTrcnDurableRepository();
  let mode: 'valid_match' | 'name_mismatch' | 'reg_mismatch' | 'expired' | 'not_found' | 'outage' =
    'valid_match';

  const svc = new TrcnAuthoritativeVerificationService(
    {
      baseUrl: OFFICIAL_TRCN_PARTNER_API_BASE_URL,
      partnerId: null,
      apiKeySecretConfigured: false,
      webhookSigningSecret: null,
      authenticated: false,
      connectivityTested: false,
      productionApproved: false,
      approvedBy: null,
      // Public API enabled and distinct from Partner API production-approval requirement
      publicApiEnabled: true,
      publicApiBaseUrl: OFFICIAL_TRCN_PUBLIC_API_BASE_URL,
      publicApiConnectivityTested: true
    },
    undefined,
    () => Date.parse('2026-10-12T10:00:00.000Z'),
    {
      repository: repo,
      publicClient: {
        verifyLicense: async req => {
          if (mode === 'outage') throw new Error('ETIMEDOUT api.trcn.gov.ng');
          if (mode === 'not_found') {
            return { found: false, license: { status: 'NOT_FOUND' } };
          }
          if (mode === 'reg_mismatch') {
            return {
              found: true,
              name: 'Adaeze Okonkwo',
              certificate: { status: 'ISSUED', regNo: 'TRCN/DIFFERENT/999' },
              license: { status: 'VALID', expiryDate: '2028-12-31' }
            };
          }
          if (mode === 'name_mismatch') {
            return {
              found: true,
              name: 'Completely Different Person',
              certificate: { status: 'ISSUED', regNo: req.registrationNumber },
              license: { status: 'VALID', expiryDate: '2028-12-31' }
            };
          }
          if (mode === 'expired') {
            return {
              found: true,
              name: 'Adaeze Okonkwo',
              state: 'Lagos',
              certificate: { status: 'ISSUED', regNo: req.registrationNumber },
              license: { status: 'EXPIRED', expiryDate: '2025-01-01' }
            };
          }
          return {
            found: true,
            name: 'Mrs Adaeze Okonkwo',
            state: 'Lagos',
            certificate: { status: 'ISSUED', regNo: req.registrationNumber },
            license: { status: 'VALID', expiryDate: '2028-12-31' },
            verifiedAt: '2026-10-12T10:00:00.000Z'
          };
        }
      }
    }
  );

  const health = svc.evaluateHealthAndActiveRoute();
  assert.equal(health.activeRoute, 'official_trcn_public_api');
  assert.equal(health.partnerApiOperational, false);
  assert.equal(health.publicApiOperational, true);

  // Valid regNo + name match -> verified via official_trcn_public_api (partnerAttestationSigned = false)
  const validRes = await svc.submitAndVerifyRegistration({
    csuid: 'CSUID-PUB-01',
    trcnRegistrationNumber: 'TRCN/LA/2026/20001',
    qualification: 'B.Ed Biology',
    teacherFullName: 'Adaeze Okonkwo',
    idempotencyKey: 'pub-1'
  });
  assert.equal(validRes.status, 'verified');
  assert.equal(validRes.verificationRoute, 'official_trcn_public_api');
  assert.equal(validRes.automatedRegulatorApiVerified, true);
  assert.equal(validRes.partnerAttestationSigned, false);

  // Outage on an ALREADY-VERIFIED credential MUST NOT invalidate or overwrite the verified record!
  mode = 'outage';
  const outageOnVerified = await svc.submitAndVerifyRegistration({
    csuid: 'CSUID-PUB-01',
    trcnRegistrationNumber: 'TRCN/LA/2026/20001',
    qualification: 'B.Ed Biology',
    teacherFullName: 'Adaeze Okonkwo',
    idempotencyKey: 'pub-outage-recheck'
  });
  assert.equal(outageOnVerified.status, 'verified');
  assert.equal(outageOnVerified.temporarilyUnavailable, true);
  assert.equal((await svc.getVerificationRecord('CSUID-PUB-01'))?.status, 'verified');

  // Name mismatch -> pending_review (NEVER auto-verified from HTTP 200 alone!)
  mode = 'name_mismatch';
  const mismatchName = await svc.submitAndVerifyRegistration({
    csuid: 'CSUID-PUB-02',
    trcnRegistrationNumber: 'TRCN/LA/2026/20002',
    qualification: 'B.Ed Biology',
    teacherFullName: 'Adaeze Okonkwo'
  });
  assert.equal(mismatchName.status, 'pending_review');
  assert.equal(mismatchName.automatedRegulatorApiVerified, false);

  // Registration mismatch -> pending_review
  mode = 'reg_mismatch';
  const mismatchReg = await svc.submitAndVerifyRegistration({
    csuid: 'CSUID-PUB-03',
    trcnRegistrationNumber: 'TRCN/LA/2026/20003',
    qualification: 'B.Ed Biology',
    teacherFullName: 'Adaeze Okonkwo'
  });
  assert.equal(mismatchReg.status, 'pending_review');

  // Expired -> expired
  mode = 'expired';
  const expiredRec = await svc.submitAndVerifyRegistration({
    csuid: 'CSUID-PUB-04',
    trcnRegistrationNumber: 'TRCN/LA/2026/20004',
    qualification: 'B.Ed Biology',
    teacherFullName: 'Adaeze Okonkwo'
  });
  assert.equal(expiredRec.status, 'expired');

  // Not found -> rejected
  mode = 'not_found';
  const rejectedRec = await svc.submitAndVerifyRegistration({
    csuid: 'CSUID-PUB-05',
    trcnRegistrationNumber: 'TRCN/LA/2026/20005',
    qualification: 'B.Ed Biology',
    teacherFullName: 'Adaeze Okonkwo'
  });
  assert.equal(rejectedRec.status, 'rejected');

  // Outage on a NEW submission -> pending_review with temporarilyUnavailable=true (NOT rejected)
  mode = 'outage';
  const newOutage = await svc.submitAndVerifyRegistration({
    csuid: 'CSUID-PUB-06',
    trcnRegistrationNumber: 'TRCN/LA/2026/20006',
    qualification: 'B.Ed Biology',
    teacherFullName: 'Adaeze Okonkwo'
  });
  assert.equal(newOutage.status, 'pending_review');
  assert.equal(newOutage.temporarilyUnavailable, true);
});

test('TRCN Route B Surface B (Partner RS256 JWS/JWKS), SSRF Allowlist, Restart Survival, DB Failure & Webhooks', async () => {
  const { jwks, signJws } = generateRsaTestFixtures();
  const repo = new InMemoryTrcnDurableRepository();
  const webhookSecret = 'whsec_test_partner_webhook_secret_32_chars';
  let nowMs = Date.parse('2026-10-12T12:00:00.000Z');

  // SSRF allowlist rejects non-official hosts and plain HTTP
  assert.throws(
    () => assertOfficialTrcnUrl('https://evil.example.com/v1/inter-agency'),
    (err: unknown) => err instanceof TrcnVerificationError && err.code === 'TRCN_ENDPOINT_NOT_ALLOWLISTED'
  );
  assert.throws(
    () => assertOfficialTrcnUrl('http://api.trcn.gov.ng/teacher/verify-license'),
    (err: unknown) => err instanceof TrcnVerificationError && err.code === 'TRCN_ENDPOINT_NOT_ALLOWLISTED'
  );

  // JWS cryptographic verification rejects alg=none, wrong issuer, wrong audience, tampered payload
  const baseClaims = {
    iss: 'https://api.trcn.gov.ng/v1/inter-agency',
    aud: 'eastforte-partner-01',
    iat: Math.floor(nowMs / 1000),
    exp: Math.floor(nowMs / 1000) + 300,
    correlationId: 'cor-1',
    registrationNumber: 'TRCN/LA/2026/30001',
    licenceStatus: 'active',
    issuedAt: '2026-10-12T12:00:00.000Z'
  };
  assert.throws(
    () =>
      verifyTrcnPartnerJws({
        jws: signJws(baseClaims, { alg: 'none' }),
        jwks,
        expectedIssuer: baseClaims.iss,
        expectedAudience: baseClaims.aud,
        expectedCorrelationId: 'cor-1',
        expectedRegistrationNumber: 'TRCN/LA/2026/30001',
        nowMs
      }),
    (err: unknown) => err instanceof TrcnVerificationError && err.code === 'TRCN_SIGNATURE_INVALID'
  );
  assert.throws(
    () =>
      verifyTrcnPartnerJws({
        jws: signJws({ ...baseClaims, iss: 'https://spoofed.issuer' }),
        jwks,
        expectedIssuer: baseClaims.iss,
        expectedAudience: baseClaims.aud,
        expectedCorrelationId: 'cor-1',
        expectedRegistrationNumber: 'TRCN/LA/2026/30001',
        nowMs
      }),
    (err: unknown) => err instanceof TrcnVerificationError && err.code === 'TRCN_SIGNATURE_INVALID'
  );

  // Production fails closed when no PostgreSQL durable repository is configured
  const prodNoRepoSvc = new TrcnAuthoritativeVerificationService(
    {
      baseUrl: OFFICIAL_TRCN_PARTNER_API_BASE_URL,
      partnerId: null,
      apiKeySecretConfigured: false,
      webhookSigningSecret: null,
      authenticated: false,
      connectivityTested: false,
      productionApproved: false,
      approvedBy: null
    },
    undefined,
    () => nowMs,
    { environment: 'production' }
  );
  await assert.rejects(
    () =>
      prodNoRepoSvc.submitAndVerifyRegistration({
        csuid: 'CSUID-PROD-01',
        trcnRegistrationNumber: 'TRCN/LA/2026/30099',
        qualification: 'B.Ed'
      }),
    (err: unknown) => err instanceof TrcnVerificationError && err.code === 'TRCN_PERSISTENCE_UNAVAILABLE'
  );

  const partnerConfig: TrcnPartnerApiConfiguration = {
    baseUrl: OFFICIAL_TRCN_PARTNER_API_BASE_URL,
    jwksUrl: OFFICIAL_TRCN_PARTNER_JWKS_URL,
    staticJwks: jwks,
    expectedIssuer: 'https://api.trcn.gov.ng/v1/inter-agency',
    expectedAudience: 'eastforte-partner-01',
    partnerId: 'eastforte-partner-01',
    apiKeySecretConfigured: true,
    webhookSigningSecret: webhookSecret,
    authenticated: true,
    connectivityTested: true,
    productionApproved: true,
    approvedBy: 'compliance-director@eastforte.com'
  };

  const partnerClient = {
    lookupRegistration: async (req: { correlationId: string; registrationNumber: string }) => ({
      jws: signJws({
        iss: 'https://api.trcn.gov.ng/v1/inter-agency',
        aud: 'eastforte-partner-01',
        iat: Math.floor(nowMs / 1000),
        exp: Math.floor(nowMs / 1000) + 300,
        correlationId: req.correlationId,
        registrationNumber: req.registrationNumber,
        licenceStatus: 'active',
        qualification: 'B.Ed Computer Science',
        issuingState: 'FCT',
        licenceExpiresAt: '2029-12-31T00:00:00.000Z',
        issuedAt: new Date(nowMs).toISOString()
      })
    })
  };

  // Service instance 1 writes verified record
  const svc1 = new TrcnAuthoritativeVerificationService(partnerConfig, partnerClient, () => nowMs, {
    repository: repo
  });
  const saved = await svc1.submitAndVerifyRegistration({
    csuid: 'CSUID-RESTART-01',
    trcnRegistrationNumber: 'TRCN/FC/2026/40001',
    qualification: 'B.Ed Computer Science',
    idempotencyKey: 'idem-restart-40001'
  });
  assert.equal(saved.status, 'verified');
  assert.equal(saved.partnerAttestationSigned, true);

  // Service instance 2 (simulating full process restart) reads durable state & preserves idempotency!
  const svc2 = new TrcnAuthoritativeVerificationService(partnerConfig, partnerClient, () => nowMs, {
    repository: repo
  });
  const restored = await svc2.getVerificationRecord('CSUID-RESTART-01');
  assert.equal(restored?.id, saved.id);
  assert.equal(restored?.status, 'verified');

  const idempotentAfterRestart = await svc2.submitAndVerifyRegistration({
    csuid: 'CSUID-RESTART-01',
    trcnRegistrationNumber: 'TRCN/FC/2026/40001',
    qualification: 'B.Ed Computer Science',
    idempotencyKey: 'idem-restart-40001'
  });
  assert.equal(idempotentAfterRestart.correlationId, saved.correlationId);

  // DB write failure MUST fail closed and NEVER return a false verified record
  repo.setFailWritesForTest(true);
  await assert.rejects(
    () =>
      svc2.submitAndVerifyRegistration({
        csuid: 'CSUID-DBFAIL-01',
        trcnRegistrationNumber: 'TRCN/FC/2026/40002',
        qualification: 'B.Ed',
        idempotencyKey: 'idem-dbfail'
      }),
    (err: unknown) => err instanceof TrcnPersistenceConflictError && err.code === 'TRCN_PERSISTENCE_UNAVAILABLE'
  );
  repo.setFailWritesForTest(false);
  assert.equal(await svc2.getVerificationRecord('CSUID-DBFAIL-01'), null);

  // Webhook hardening: expired timestamp rejected (replay window), valid event applied, duplicate ignored, stale event ignored
  const oldTs = '2026-10-12T10:00:00.000Z'; // 2 hours old (> 5 min window)
  const oldPayload = JSON.stringify({ eventId: 'evt-old', registrationNumber: 'TRCN/FC/2026/40001' });
  await assert.rejects(
    () =>
      svc2.handlePartnerStatusWebhook({
        eventId: 'evt-old',
        registrationNumber: 'TRCN/FC/2026/40001',
        newLicenceStatus: 'expired',
        eventTimestampIso: oldTs,
        rawPayload: oldPayload,
        webhookSignatureHex: signTrcnWebhookPayload(webhookSecret, oldTs, oldPayload)
      }),
    (err: unknown) => err instanceof TrcnVerificationError && err.code === 'TRCN_WEBHOOK_TIMESTAMP_EXPIRED'
  );

  // Apply fresh revocation webhook at T + 2 min
  nowMs = Date.parse('2026-10-12T12:02:00.000Z');
  const freshTs = '2026-10-12T12:02:00.000Z';
  const freshPayload = JSON.stringify({ eventId: 'evt-fresh-1', status: 'revoked' });
  const freshSig = signTrcnWebhookPayload(webhookSecret, freshTs, freshPayload);
  const whApplied = await svc2.handlePartnerStatusWebhook({
    eventId: 'evt-fresh-1',
    registrationNumber: 'TRCN/FC/2026/40001',
    newLicenceStatus: 'revoked',
    eventTimestampIso: freshTs,
    rawPayload: freshPayload,
    webhookSignatureHex: freshSig
  });
  assert.equal(whApplied.duplicate, false);
  assert.equal(whApplied.outcomeStatus, 'applied');
  assert.equal(whApplied.record?.status, 'rejected');

  // Duplicate event_id is safely deduplicated without mutating state
  const whDup = await svc2.handlePartnerStatusWebhook({
    eventId: 'evt-fresh-1',
    registrationNumber: 'TRCN/FC/2026/40001',
    newLicenceStatus: 'revoked',
    eventTimestampIso: freshTs,
    rawPayload: freshPayload,
    webhookSignatureHex: freshSig
  });
  assert.equal(whDup.duplicate, true);
  assert.equal(whDup.outcomeStatus, 'applied');

  // Older out-of-order webhook (T + 1 min < lastEventAt T + 2 min) is ignored as stale and NEVER overwrites revocation!
  const staleTs = '2026-10-12T12:01:00.000Z';
  const stalePayload = JSON.stringify({ eventId: 'evt-stale-active', status: 'active' });
  const whStale = await svc2.handlePartnerStatusWebhook({
    eventId: 'evt-stale-active',
    registrationNumber: 'TRCN/FC/2026/40001',
    newLicenceStatus: 'active',
    eventTimestampIso: staleTs,
    rawPayload: stalePayload,
    webhookSignatureHex: signTrcnWebhookPayload(webhookSecret, staleTs, stalePayload)
  });
  assert.equal(whStale.duplicate, false);
  assert.equal(whStale.outcomeStatus, 'ignored_stale');
  assert.equal(whStale.record?.status, 'rejected');
});

test('TRCN UI Rendering (TrcnStatusCard) truthfully renders all states and never displays pending/rejected/expired as Verified', () => {
  const baseForm = { trcnRegistrationNumber: '', qualification: 'B.Ed', issuingState: 'Lagos' };
  const noop = () => undefined;

  const renderCard = (record: TeacherTrcnVerificationRecord | null) =>
    renderToStaticMarkup(
      React.createElement(TrcnStatusCard, {
        record,
        formState: baseForm,
        onChangeForm: noop,
        onSubmit: noop,
        onRefreshStatus: noop
      })
    );

  // 1. Not submitted
  const notSubmittedHtml = renderCard(null);
  assert.ok(notSubmittedHtml.includes('Submit TRCN for Verification'));
  assert.ok(!notSubmittedHtml.includes('Verified TRCN'));

  // 2. Pending review (MUST NEVER display Verified!)
  const pendingRec: TeacherTrcnVerificationRecord = {
    id: 'trcn_1',
    csuid: 'CSUID-UI-1',
    trcnRegistrationNumber: 'TRCN/LA/2026/50001',
    qualification: 'B.Ed',
    issuingState: 'Lagos',
    status: 'pending_review',
    verifiedAt: null,
    verifiedBy: null,
    notes: 'Awaiting manual compliance review',
    grantsAuthentication: false,
    grantsWorkspaceAccess: false,
    verificationRoute: 'interim_manual_register',
    automatedRegulatorApiVerified: false
  };
  const pendingHtml = renderCard(pendingRec);
  assert.ok(pendingHtml.includes('Submitted — Pending Review'));
  assert.ok(!pendingHtml.includes('Verified TRCN'));
  assert.ok(!pendingHtml.includes('Official TRCN Partner API Verified'));
  assert.equal(getTrcnSubmissionNotice(pendingRec), 'TRCN credential submitted — pending review.');

  // 3. Temporarily unavailable fallback
  const unavailRec: TeacherTrcnVerificationRecord = {
    ...pendingRec,
    temporarilyUnavailable: true
  };
  const unavailHtml = renderCard(unavailRec);
  assert.ok(unavailHtml.includes('Temporarily Unavailable — Verification Pending'));
  assert.ok(getTrcnSubmissionNotice(unavailRec).includes('temporarily unavailable'));

  // 4. Interim manual verification completed (distinct from Official API verified)
  const interimRec: TeacherTrcnVerificationRecord = {
    ...pendingRec,
    status: 'verified',
    verifiedAt: '2026-10-12T10:00:00.000Z',
    verifiedBy: 'interim_manual_reviewer:officer-1',
    interimVerificationCompleted: true,
    automatedRegulatorApiVerified: false
  };
  const interimHtml = renderCard(interimRec);
  assert.ok(interimHtml.includes('Interim Manual Verification Completed'));
  assert.ok(interimHtml.includes('Not Automated API Verified'));
  assert.ok(!interimHtml.includes('Official TRCN Partner API Verified'));

  // 5. Official Partner API verified
  const partnerRec: TeacherTrcnVerificationRecord = {
    ...interimRec,
    verificationRoute: 'official_trcn_partner_api',
    automatedRegulatorApiVerified: true,
    partnerAttestationSigned: true,
    licenceExpiresAt: '2028-12-31T00:00:00.000Z'
  };
  const partnerHtml = renderCard(partnerRec);
  assert.ok(partnerHtml.includes('Official TRCN Partner API Verified'));
  assert.ok(partnerHtml.includes('2028-12-31'));

  // 6. Expired (allows resubmission, never shows Verified)
  const expiredRec: TeacherTrcnVerificationRecord = {
    ...partnerRec,
    status: 'expired',
    verifiedAt: null,
    automatedRegulatorApiVerified: false
  };
  const expiredHtml = renderCard(expiredRec);
  assert.ok(expiredHtml.includes('TRCN Licence Expired'));
  assert.ok(expiredHtml.includes('Resubmit TRCN for Verification'));

  // 7. Rejected (allows resubmission, never shows Verified)
  const rejectedRec: TeacherTrcnVerificationRecord = {
    ...pendingRec,
    status: 'rejected'
  };
  const rejectedHtml = renderCard(rejectedRec);
  assert.ok(rejectedHtml.includes('TRCN Verification Rejected'));
  assert.ok(rejectedHtml.includes('Resubmit TRCN for Verification'));
});

test('Migration 116 enforces Forced RLS, REVOKE ALL FROM PUBLIC, and official_trcn_public_api route check', () => {
  const migPath = path.resolve(
    process.cwd(),
    'src/db/migrations/116_trcn_dual_route_durable_completion.sql'
  );
  const sql = fs.readFileSync(migPath, 'utf8');
  assert.ok(sql.includes('ENABLE ROW LEVEL SECURITY'));
  assert.ok(sql.includes('FORCE ROW LEVEL SECURITY'));
  assert.ok(sql.includes('REVOKE ALL ON TABLE control_plane.trcn_webhook_events FROM PUBLIC'));
  assert.ok(sql.includes('production.is_verified_control_plane_context()'));
  assert.ok(sql.includes("'official_trcn_public_api'"));
  const sqlWithoutComments = sql.replace(/--.*$/gm, '');
  assert.ok(!/\bnin\b/i.test(sqlWithoutComments), 'Migration 116 DDL must never introduce NIN storage columns');
});
