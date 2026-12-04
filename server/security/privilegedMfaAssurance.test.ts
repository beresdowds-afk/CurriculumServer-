import assert from 'node:assert/strict';
import { createHmac, createSign, generateKeyPairSync } from 'node:crypto';
import express from 'express';
import { test } from 'node:test';
import {
  classifyMfaAssuranceLevel,
  createPrivilegedMfaMiddleware,
  createProductionPrivilegedMfaVerifier,
  detectClientSuppliedMfaBoolean,
  PrivilegedMfaAssuranceVerifier,
  type PrivilegedMfaAuditEvidence
} from './privilegedMfaAssurance';
import { createAuthorizationMiddleware } from '../authorization/middleware';
import { ServerTenantTokenService } from '../tenantTokenService';

function b64url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function signTestJwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  opts: { alg: 'RS256' | 'ES256' | 'HS256' | 'none'; privateKeyPem?: string; sharedSecret?: string }
): string {
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  const signingInput = `${h}.${p}`;
  if (opts.alg === 'none') {
    return `${signingInput}.`;
  }
  if (opts.alg === 'HS256') {
    const sig = createHmac('sha256', opts.sharedSecret!).update(signingInput, 'utf8').digest();
    return `${signingInput}.${b64url(sig)}`;
  }
  if (opts.alg === 'RS256') {
    const signer = createSign('RSA-SHA256');
    signer.update(signingInput, 'utf8');
    signer.end();
    return `${signingInput}.${b64url(signer.sign(opts.privateKeyPem!))}`;
  }
  const signer = createSign('SHA256');
  signer.update(signingInput, 'utf8');
  signer.end();
  return `${signingInput}.${b64url(signer.sign({ key: opts.privateKeyPem!, dsaEncoding: 'ieee-p1363' }))}`;
}

const rsaPair = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
});

const ecPair = generateKeyPairSync('ec', {
  namedCurve: 'prime256v1',
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
});

const ISSUER = 'https://idp.curriculum-server.test';
const AUDIENCE = 'curriculum-server-control-plane';

test('WP-B CS-PROD-04: verifies RS256 and ES256 IdP MFA assertions, classifies AAL1/AAL2/AAL3, and records structured audit evidence', () => {
  const audits: PrivilegedMfaAuditEvidence[] = [];
  const verifier = new PrivilegedMfaAssuranceVerifier({
    trustedIssuers: [ISSUER],
    expectedAudience: AUDIENCE,
    keys: [
      { kid: 'rsa-2026', alg: 'RS256', publicKeyPem: rsaPair.publicKey },
      { kid: 'ec-2026', alg: 'ES256', publicKeyPem: ecPair.publicKey }
    ],
    onAuditEvent: e => audits.push(e)
  });

  const now = Math.floor(Date.now() / 1000);
  const rs256Aal2 = signTestJwt(
    { alg: 'RS256', typ: 'JWT', kid: 'rsa-2026' },
    {
      iss: ISSUER,
      aud: AUDIENCE,
      sub: 'idp-user-001',
      email: 'admin@curriculum.edu',
      email_verified: true,
      amr: ['pwd', 'totp'],
      acr: 'urn:nist:800-63:aal:2',
      auth_time: now - 60,
      iat: now - 60,
      exp: now + 600,
      jti: 'jti-rs256-001'
    },
    { alg: 'RS256', privateKeyPem: rsaPair.privateKey }
  );

  const okAal2 = verifier.verifyAssertion({
    assertionJwt: rs256Aal2,
    operationClass: 'platform_admin_mutation',
    expectedEmail: 'admin@curriculum.edu',
    endpoint: '/api/v1/server/admin/deploy',
    nowSeconds: now
  });
  assert.equal(okAal2.ok, true);
  if (okAal2.ok) {
    assert.equal(okAal2.evidence.assuranceLevel, 'AAL2_PRIVILEGED_MFA');
    assert.equal(okAal2.evidence.algorithm, 'RS256');
    assert.equal(okAal2.evidence.issuer, ISSUER);
    assert.deepEqual(okAal2.evidence.amr, ['pwd', 'totp']);
    assert.equal(okAal2.evidence.freshnessSeconds, 60);
    assert.match(okAal2.evidence.evidenceHash, /^[0-9a-f]{64}$/);
  }
  assert.equal(audits.length, 1);
  assert.equal(audits[0].outcome, 'ALLOW');
  assert.equal(audits[0].jti, 'jti-rs256-001');

  // AAL2 is NOT sufficient for destructive_operation (which requires AAL3_HARDWARE_MFA_FRESH)
  const deniedDestructive = verifier.verifyAssertion({
    assertionJwt: rs256Aal2,
    operationClass: 'destructive_operation',
    expectedEmail: 'admin@curriculum.edu',
    nowSeconds: now
  });
  assert.equal(deniedDestructive.ok, false);
  if (!deniedDestructive.ok) {
    assert.equal(deniedDestructive.code, 'MFA_ASSURANCE_INSUFFICIENT');
    assert.equal(deniedDestructive.achievedLevel, 'AAL2_PRIVILEGED_MFA');
  }

  // ES256 hardware-key assertion satisfies AAL3 destructive_operation
  const es256Aal3 = signTestJwt(
    { alg: 'ES256', typ: 'JWT', kid: 'ec-2026' },
    {
      iss: ISSUER,
      aud: [AUDIENCE, 'other-aud'],
      sub: 'idp-user-001',
      email: 'admin@curriculum.edu',
      email_verified: true,
      amr: ['pwd', 'hwk', 'webauthn'],
      acr: 'aal3',
      auth_time: now - 30,
      iat: now - 30,
      exp: now + 300,
      jti: 'jti-es256-002'
    },
    { alg: 'ES256', privateKeyPem: ecPair.privateKey }
  );

  const okAal3 = verifier.verifyAssertion({
    assertionJwt: es256Aal3,
    operationClass: 'destructive_operation',
    expectedEmail: 'admin@curriculum.edu',
    nowSeconds: now
  });
  assert.equal(okAal3.ok, true);
  if (okAal3.ok) {
    assert.equal(okAal3.evidence.assuranceLevel, 'AAL3_HARDWARE_MFA_FRESH');
    assert.equal(okAal3.evidence.algorithm, 'ES256');
  }

  assert.equal(classifyMfaAssuranceLevel(['pwd'], null), 'AAL1_ORDINARY');
  assert.equal(classifyMfaAssuranceLevel(['pwd', 'otp'], null), 'AAL2_PRIVILEGED_MFA');
  assert.equal(classifyMfaAssuranceLevel(['webauthn'], null), 'AAL3_HARDWARE_MFA_FRESH');
});

test('WP-B CS-PROD-04: negative/adversarial JWT checks reject alg=none, tampered sig, untrusted issuer, wrong audience, expired, stale auth_time, single-factor session, and identity mismatch', () => {
  const verifier = new PrivilegedMfaAssuranceVerifier({
    trustedIssuers: [ISSUER],
    expectedAudience: AUDIENCE,
    keys: [{ kid: 'rsa-2026', alg: 'RS256', publicKeyPem: rsaPair.publicKey }]
  });
  const now = Math.floor(Date.now() / 1000);
  const basePayload = {
    iss: ISSUER,
    aud: AUDIENCE,
    sub: 'idp-user-001',
    email: 'admin@curriculum.edu',
    email_verified: true,
    amr: ['pwd', 'mfa'],
    acr: 'aal2',
    auth_time: now - 30,
    iat: now - 30,
    exp: now + 600
  };

  // 1. alg: none rejected
  const noneToken = signTestJwt({ alg: 'none', typ: 'JWT' }, basePayload, { alg: 'none' });
  const rNone = verifier.verifyAssertion({ assertionJwt: noneToken, operationClass: 'platform_admin_mutation', nowSeconds: now });
  assert.equal(rNone.ok, false);

  // 2. Tampered payload rejected
  const validToken = signTestJwt({ alg: 'RS256', kid: 'rsa-2026' }, basePayload, { alg: 'RS256', privateKeyPem: rsaPair.privateKey });
  const parts = validToken.split('.');
  const tamperedPayload = b64url(JSON.stringify({ ...basePayload, email: 'attacker@evil.invalid' }));
  const rTampered = verifier.verifyAssertion({
    assertionJwt: `${parts[0]}.${tamperedPayload}.${parts[2]}`,
    operationClass: 'platform_admin_mutation',
    nowSeconds: now
  });
  assert.equal(rTampered.ok, false);
  if (!rTampered.ok) assert.equal(rTampered.code, 'MFA_SIGNATURE_INVALID');

  // 3. Untrusted issuer rejected
  const wrongIss = signTestJwt({ alg: 'RS256', kid: 'rsa-2026' }, { ...basePayload, iss: 'https://evil-idp.invalid' }, { alg: 'RS256', privateKeyPem: rsaPair.privateKey });
  const rIss = verifier.verifyAssertion({ assertionJwt: wrongIss, operationClass: 'platform_admin_mutation', nowSeconds: now });
  assert.equal(rIss.ok, false);
  if (!rIss.ok) assert.equal(rIss.code, 'MFA_UNTRUSTED_ISSUER');

  // 4. Wrong audience rejected
  const wrongAud = signTestJwt({ alg: 'RS256', kid: 'rsa-2026' }, { ...basePayload, aud: 'some-other-service' }, { alg: 'RS256', privateKeyPem: rsaPair.privateKey });
  const rAud = verifier.verifyAssertion({ assertionJwt: wrongAud, operationClass: 'platform_admin_mutation', nowSeconds: now });
  assert.equal(rAud.ok, false);
  if (!rAud.ok) assert.equal(rAud.code, 'MFA_AUDIENCE_MISMATCH');

  // 5. Expired assertion rejected
  const expired = signTestJwt({ alg: 'RS256', kid: 'rsa-2026' }, { ...basePayload, exp: now - 120 }, { alg: 'RS256', privateKeyPem: rsaPair.privateKey });
  const rExp = verifier.verifyAssertion({ assertionJwt: expired, operationClass: 'platform_admin_mutation', nowSeconds: now });
  assert.equal(rExp.ok, false);
  if (!rExp.ok) assert.equal(rExp.code, 'MFA_ASSERTION_EXPIRED');

  // 6. Stale auth_time (> 900s for platform_admin_mutation) rejected even when exp is still valid
  const staleAuth = signTestJwt({ alg: 'RS256', kid: 'rsa-2026' }, { ...basePayload, auth_time: now - 1800 }, { alg: 'RS256', privateKeyPem: rsaPair.privateKey });
  const rStale = verifier.verifyAssertion({ assertionJwt: staleAuth, operationClass: 'platform_admin_mutation', nowSeconds: now });
  assert.equal(rStale.ok, false);
  if (!rStale.ok) assert.equal(rStale.code, 'MFA_AUTH_TIME_STALE');

  // 7. Ordinary single-factor session (amr=['pwd'], even with spoofed mfa: true boolean in JWT) is REJECTED
  const ordinaryWithSpoofedBoolean = signTestJwt(
    { alg: 'RS256', kid: 'rsa-2026' },
    { ...basePayload, amr: ['pwd'], acr: 'aal1', mfa: true, mfa_verified: true },
    { alg: 'RS256', privateKeyPem: rsaPair.privateKey }
  );
  const rOrd = verifier.verifyAssertion({ assertionJwt: ordinaryWithSpoofedBoolean, operationClass: 'platform_admin_mutation', nowSeconds: now });
  assert.equal(rOrd.ok, false);
  if (!rOrd.ok) {
    assert.equal(rOrd.code, 'MFA_ASSURANCE_INSUFFICIENT');
    assert.equal(rOrd.achievedLevel, 'AAL1_ORDINARY');
  }

  // 8. Email mismatch between authenticated admin and IdP assertion rejected
  const rMismatch = verifier.verifyAssertion({
    assertionJwt: validToken,
    operationClass: 'platform_admin_mutation',
    expectedEmail: 'other-admin@curriculum.edu',
    nowSeconds: now
  });
  assert.equal(rMismatch.ok, false);
  if (!rMismatch.ok) assert.equal(rMismatch.code, 'MFA_IDENTITY_MISMATCH');

  // 9. Unconfigured production verifier fails closed with 503
  const unconfigured = createProductionPrivilegedMfaVerifier({});
  assert.equal(unconfigured.isConfigured(), false);
  const rUnconf = unconfigured.verifyAssertion({ assertionJwt: validToken, operationClass: 'platform_admin_mutation', nowSeconds: now });
  assert.equal(rUnconf.ok, false);
  if (!rUnconf.ok) {
    assert.equal(rUnconf.code, 'MFA_VERIFIER_UNCONFIGURED');
    assert.equal(rUnconf.httpStatus, 503);
  }
});

test('WP-B CS-PROD-04: Express step-up middleware separates ordinary platform session from MFA-verified privileged routes and blocks client-supplied mfa=true spoofing', async () => {
  const prevSecret = process.env.CONTROL_PLANE_SECRET;
  const prevAdmins = process.env.PLATFORM_ADMIN_CREDENTIALS_JSON;
  process.env.CONTROL_PLANE_SECRET = 'test-only-control-plane-secret-at-least-32-chars';
  process.env.PLATFORM_ADMIN_CREDENTIALS_JSON = JSON.stringify({
    'admin@curriculum.edu': 'test-only-platform-admin-security-key-32-chars'
  });

  try {
    const audits: PrivilegedMfaAuditEvidence[] = [];
    const verifier = new PrivilegedMfaAssuranceVerifier({
      trustedIssuers: [ISSUER],
      expectedAudience: AUDIENCE,
      keys: [{ kid: 'rsa-2026', alg: 'RS256', publicKeyPem: rsaPair.publicKey }],
      onAuditEvent: e => audits.push(e)
    });

    const authMw = createAuthorizationMiddleware({
      verifyToken: token => ServerTenantTokenService.verifyTenantToken(token),
      signingConfigured: () => true,
      authorization: () => { throw new Error('unused'); },
      platformAdministratorAllowed: email => email.toLowerCase() === 'admin@curriculum.edu',
      privilegedMfaVerifier: () => verifier
    });

    const app = express();
    app.use(express.json());
    app.post('/privileged-op', authMw.requirePrivilegedMfa('iam_governance'), (req, res) => {
      res.json({ success: true, mfa: (req as any).privilegedMfaEvidence });
    });

    const server = await new Promise<import('node:http').Server>(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as import('node:net').AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const adminToken = ServerTenantTokenService.issuePlatformAdminToken('admin@curriculum.edu');

    try {
      // 1. Ordinary platform admin token WITHOUT IdP MFA assertion is blocked (403)
      const noMfaRes = await fetch(`${baseUrl}/privileged-op`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'rotate-iam' })
      });
      assert.equal(noMfaRes.status, 403);
      const noMfaJson = (await noMfaRes.json()) as { code: string };
      assert.equal(noMfaJson.code, 'MFA_ASSERTION_REQUIRED');

      // 2. Client-supplied spoofed header `x-mfa-verified: true` or body `{ mfa: true }` is explicitly rejected (403)
      assert.equal(detectClientSuppliedMfaBoolean({ headers: { 'x-mfa-verified': 'true' } }), true);
      assert.equal(detectClientSuppliedMfaBoolean({ body: { mfa: true } }), true);
      const spoofRes = await fetch(`${baseUrl}/privileged-op`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
          'X-MFA-Verified': 'true'
        },
        body: JSON.stringify({ mfa: true })
      });
      assert.equal(spoofRes.status, 403);
      const spoofJson = (await spoofRes.json()) as { code: string };
      assert.equal(spoofJson.code, 'MFA_CLIENT_BOOLEAN_REJECTED');

      // 3. Valid cryptographically signed IdP MFA assertion succeeds (200) and attaches evidence
      const now = Math.floor(Date.now() / 1000);
      const mfaJwt = signTestJwt(
        { alg: 'RS256', typ: 'JWT', kid: 'rsa-2026' },
        {
          iss: ISSUER,
          aud: AUDIENCE,
          sub: 'idp-admin-01',
          email: 'admin@curriculum.edu',
          email_verified: true,
          amr: ['pwd', 'totp'],
          acr: 'aal2',
          auth_time: now - 15,
          iat: now - 15,
          exp: now + 300,
          jti: 'jti-stepup-1'
        },
        { alg: 'RS256', privateKeyPem: rsaPair.privateKey }
      );
      const okRes = await fetch(`${baseUrl}/privileged-op`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
          'X-Privileged-MFA-Assertion': mfaJwt
        },
        body: JSON.stringify({ action: 'rotate-iam' })
      });
      assert.equal(okRes.status, 200);
      const okJson = (await okRes.json()) as { success: boolean; mfa: { assuranceLevel: string } };
      assert.equal(okJson.success, true);
      assert.equal(okJson.mfa.assuranceLevel, 'AAL2_PRIVILEGED_MFA');

      // Confirm direct middleware helper works too
      assert.equal(typeof createPrivilegedMfaMiddleware(() => verifier, 'privileged_read'), 'function');
      assert.ok(audits.some(a => a.outcome === 'DENY' && a.failureCode === 'MFA_CLIENT_BOOLEAN_REJECTED'));
      assert.ok(audits.some(a => a.outcome === 'ALLOW' && a.jti === 'jti-stepup-1'));
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  } finally {
    if (prevSecret === undefined) delete process.env.CONTROL_PLANE_SECRET;
    else process.env.CONTROL_PLANE_SECRET = prevSecret;
    if (prevAdmins === undefined) delete process.env.PLATFORM_ADMIN_CREDENTIALS_JSON;
    else process.env.PLATFORM_ADMIN_CREDENTIALS_JSON = prevAdmins;
  }
});
