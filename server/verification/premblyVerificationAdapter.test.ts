import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { ScmeService } from '../scme/scmeService';
import { PremblyScmeCredentialManager } from './premblyScmeCredentials';
import {
  PremblyVerificationAdapter,
  type PremblyFetchLike
} from './premblyVerificationAdapter';

const SYNTHETIC_API_KEY = 'test_sk_prembly_adapter_wp33_0123456789abcdef';
const SYNTHETIC_WEBHOOK_SECRET = 'whsec_prembly_adapter_wp33_9876543210fedcba';

async function createConfiguredManager(): Promise<PremblyScmeCredentialManager> {
  process.env.STORAGE_VAULT_KEYS = JSON.stringify({
    wp33_v1: randomBytes(32).toString('base64')
  });
  process.env.STORAGE_VAULT_ACTIVE_KEY_ID = 'wp33_v1';

  const scme = new ScmeService({
    getPool: () => undefined,
    requireDurableHydration: false,
    allowInMemoryRegistryForTest: true
  });
  await scme.initialize();

  const manager = new PremblyScmeCredentialManager({
    scmeService: scme,
    environment: 'DEVELOPMENT',
    baseUrl: 'https://api.prembly.com'
  });

  await manager.registerPremblyCredentialsInScme(
    {
      environment: 'DEVELOPMENT',
      apiKeyValue: SYNTHETIC_API_KEY,
      webhookSecretValue: SYNTHETIC_WEBHOOK_SECRET,
      ownerIdentifier: 'compliance-security@curriculumserver.com.ng',
      ownerTeam: 'platform-compliance'
    },
    {
      actorId: 'scme-admin@curriculumserver.com.ng',
      actorRole: 'SUPER_ADMIN',
      principalType: 'platform_admin',
      permissions: ['*']
    }
  );

  return manager;
}

function mockRawResponse(status: number, rawText: string): PremblyFetchLike {
  return async () => ({
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return JSON.parse(rawText);
    },
    async text() {
      return rawText;
    }
  });
}

test('WP3.3: Prembly CAC fails closed on missing data, missing status, malformed/non-object HTTP 200 bodies, and transport errors', async () => {
  const manager = await createConfiguredManager();

  // 1. Missing `data` payload despite status=true and response_code='00' -> NEVER verified
  const missingDataAdapter = new PremblyVerificationAdapter({
    credentialsManager: manager,
    fetchImpl: mockRawResponse(200, JSON.stringify({ status: true, response_code: '00' }))
  });
  const missingDataRes = await missingDataAdapter.verifyCorporateEntity({
    jurisdictionCode: 'NG',
    registrationNumber: 'RC1234567',
    expectedLegalName: 'Greenfield Academy Limited'
  });
  assert.equal(missingDataRes.verified, false);
  assert.equal(missingDataRes.outcome, 'failed');
  assert.ok(missingDataRes.mismatchReasons.includes('CAC_PROVIDER_DATA_MISSING'));
  assert.equal(missingDataRes.registryEntityStatus, null);

  // 2. Missing entity status field -> NEVER silently defaults to ACTIVE / verified
  const missingStatusAdapter = new PremblyVerificationAdapter({
    credentialsManager: manager,
    fetchImpl: mockRawResponse(
      200,
      JSON.stringify({
        status: true,
        response_code: '00',
        verification: { status: 'VERIFIED', reference: 'ref-no-status' },
        data: {
          company_name: 'GREENFIELD ACADEMY LIMITED',
          rc_number: 'RC1234567'
        }
      })
    )
  });
  const missingStatusRes = await missingStatusAdapter.verifyCorporateEntity({
    jurisdictionCode: 'NG',
    registrationNumber: 'RC1234567',
    expectedLegalName: 'Greenfield Academy Limited'
  });
  assert.equal(missingStatusRes.verified, false);
  assert.equal(missingStatusRes.outcome, 'mismatch');
  assert.equal(missingStatusRes.registryEntityStatus, null);
  assert.ok(missingStatusRes.mismatchReasons.includes('CAC_ENTITY_STATUS_MISSING'));

  // 3. Malformed HTML body on HTTP 200 -> transportOk=false, fail closed
  const html200Adapter = new PremblyVerificationAdapter({
    credentialsManager: manager,
    fetchImpl: mockRawResponse(200, '<html><body>Gateway Maintenance</body></html>')
  });
  const html200Res = await html200Adapter.verifyCorporateEntity({
    jurisdictionCode: 'NG',
    registrationNumber: 'RC1234567',
    expectedLegalName: 'Greenfield Academy Limited'
  });
  assert.equal(html200Res.verified, false);
  assert.equal(html200Res.outcome, 'failed');
  assert.ok(html200Res.mismatchReasons.includes('PROVIDER_TRANSPORT_ERROR'));

  // 4. Non-object JSON array/null on HTTP 200 -> fail closed
  const arrayPayloadAdapter = new PremblyVerificationAdapter({
    credentialsManager: manager,
    fetchImpl: mockRawResponse(200, JSON.stringify(['unexpected', 'array']))
  });
  const arrayRes = await arrayPayloadAdapter.verifyCorporateEntity({
    jurisdictionCode: 'NG',
    registrationNumber: 'RC1234567',
    expectedLegalName: 'Greenfield Academy Limited'
  });
  assert.equal(arrayRes.verified, false);
  assert.equal(arrayRes.outcome, 'failed');

  // 5. Network / transport exception redacts API key and fails closed
  const errorAdapter = new PremblyVerificationAdapter({
    credentialsManager: manager,
    fetchImpl: async () => {
      throw new Error(`Connection reset while sending key=${SYNTHETIC_API_KEY}`);
    }
  });
  const errorRes = await errorAdapter.verifyCorporateEntity({
    jurisdictionCode: 'NG',
    registrationNumber: 'RC1234567',
    expectedLegalName: 'Greenfield Academy Limited'
  });
  assert.equal(errorRes.verified, false);
  assert.equal(errorRes.outcome, 'failed');
  assert.ok(!errorRes.message.includes(SYNTHETIC_API_KEY));
});

test('WP3.3: Prembly CAC handles pending, invalid/object references, dissolved entities, and verified fallback references', async () => {
  const manager = await createConfiguredManager();

  // 1. Pending verification status -> outcome 'pending', verified=false
  const pendingAdapter = new PremblyVerificationAdapter({
    credentialsManager: manager,
    fetchImpl: mockRawResponse(
      200,
      JSON.stringify({
        status: true,
        response_code: '00',
        verification: { status: 'PENDING', reference: 'cac-pending-001' }
      })
    )
  });
  const pendingRes = await pendingAdapter.verifyCorporateEntity({
    jurisdictionCode: 'NG',
    registrationNumber: 'RC1234567',
    expectedLegalName: 'Greenfield Academy Limited'
  });
  assert.equal(pendingRes.verified, false);
  assert.equal(pendingRes.outcome, 'pending');
  assert.equal(pendingRes.providerReference, 'cac-pending-001');

  // 2. Non-string object reference in `data.reference` safely narrows to null (never "[object Object]")
  const nonStringRefAdapter = new PremblyVerificationAdapter({
    credentialsManager: manager,
    fetchImpl: mockRawResponse(
      200,
      JSON.stringify({
        status: false,
        response_code: '01',
        data: { reference: { nested: 'not-a-string' } }
      })
    )
  });
  const nonStringRefRes = await nonStringRefAdapter.verifyCorporateEntity({
    jurisdictionCode: 'NG',
    registrationNumber: 'RC1234567',
    expectedLegalName: 'Greenfield Academy Limited'
  });
  assert.equal(nonStringRefRes.verified, false);
  assert.equal(nonStringRefRes.outcome, 'not_found');
  assert.equal(nonStringRefRes.providerReference, null);

  // 3. Dissolved entity fails verification cleanly
  const dissolvedAdapter = new PremblyVerificationAdapter({
    credentialsManager: manager,
    fetchImpl: mockRawResponse(
      200,
      JSON.stringify({
        status: true,
        response_code: '00',
        data: {
          reference: 'cac-data-ref-002',
          company_name: 'GREENFIELD ACADEMY LIMITED',
          rc_number: 'RC1234567',
          status: 'DISSOLVED'
        }
      })
    )
  });
  const dissolvedRes = await dissolvedAdapter.verifyCorporateEntity({
    jurisdictionCode: 'NG',
    registrationNumber: 'RC1234567',
    expectedLegalName: 'Greenfield Academy Limited'
  });
  assert.equal(dissolvedRes.verified, false);
  assert.equal(dissolvedRes.outcome, 'mismatch');
  assert.equal(dissolvedRes.providerReference, 'cac-data-ref-002');
  assert.ok(dissolvedRes.mismatchReasons.includes('CAC_ENTITY_STATUS_DISSOLVED'));

  // 4. Valid entity with `data.reference` fallback verifies cleanly
  const validAdapter = new PremblyVerificationAdapter({
    credentialsManager: manager,
    fetchImpl: mockRawResponse(
      200,
      JSON.stringify({
        status: true,
        response_code: '00',
        data: {
          reference: 'cac-data-ref-valid-003',
          company_name: 'GREENFIELD ACADEMY LIMITED',
          rc_number: 'RC1234567',
          status: 'ACTIVE'
        }
      })
    )
  });
  const validRes = await validAdapter.verifyCorporateEntity({
    jurisdictionCode: 'NG',
    registrationNumber: 'RC1234567',
    expectedLegalName: 'Greenfield Academy Limited'
  });
  assert.equal(validRes.verified, true);
  assert.equal(validRes.outcome, 'verified');
  assert.equal(validRes.providerReference, 'cac-data-ref-valid-003');
});

test('WP3.3: Prembly individual KYC fails closed on missing face_data, missing nin_data, pending status, and verifies valid face/NIN responses', async () => {
  const manager = await createConfiguredManager();

  // 1. Missing face_data on document_w_face MUST fail closed (never verified=true via undefined !== false!)
  const missingFaceAdapter = new PremblyVerificationAdapter({
    credentialsManager: manager,
    fetchImpl: mockRawResponse(
      200,
      JSON.stringify({
        status: true,
        response_code: '00',
        verification: { status: 'VERIFIED', reference: 'doc-face-missing' }
      })
    )
  });
  const missingFaceRes = await missingFaceAdapter.verifyIndividualIdentity({
    jurisdictionCode: 'NG',
    idType: 'document_w_face',
    expectedFullName: 'Amina Okafor',
    documentImageBase64: 'base64-doc',
    selfieImageBase64: 'base64-selfie'
  });
  assert.equal(missingFaceRes.verified, false);
  assert.equal(missingFaceRes.outcome, 'mismatch');

  // 2. Explicit face_data.status === true on document_w_face verifies cleanly
  const validFaceAdapter = new PremblyVerificationAdapter({
    credentialsManager: manager,
    fetchImpl: mockRawResponse(
      200,
      JSON.stringify({
        status: true,
        response_code: '00',
        verification: { status: 'VERIFIED', reference: 'doc-face-ok' },
        face_data: { status: true }
      })
    )
  });
  const validFaceRes = await validFaceAdapter.verifyIndividualIdentity({
    jurisdictionCode: 'NG',
    idType: 'document_w_face',
    expectedFullName: 'Amina Okafor',
    documentImageBase64: 'base64-doc',
    selfieImageBase64: 'base64-selfie'
  });
  assert.equal(validFaceRes.verified, true);
  assert.equal(validFaceRes.outcome, 'verified');

  // 3. Pending individual KYC status -> outcome 'pending', verified=false
  const pendingKycAdapter = new PremblyVerificationAdapter({
    credentialsManager: manager,
    fetchImpl: mockRawResponse(
      200,
      JSON.stringify({
        status: true,
        response_code: '00',
        verification: { status: 'IN_PROGRESS', reference: 'nin-pending-01' }
      })
    )
  });
  const pendingKycRes = await pendingKycAdapter.verifyIndividualIdentity({
    jurisdictionCode: 'NG',
    idType: 'nin',
    idNumber: '12345678901',
    expectedFullName: 'Amina Okafor'
  });
  assert.equal(pendingKycRes.verified, false);
  assert.equal(pendingKycRes.outcome, 'pending');

  // 4. Missing nin_data -> fails closed (verified=false)
  const missingNinAdapter = new PremblyVerificationAdapter({
    credentialsManager: manager,
    fetchImpl: mockRawResponse(
      200,
      JSON.stringify({
        status: true,
        response_code: '00',
        verification: { status: 'VERIFIED', reference: 'nin-empty-01' }
      })
    )
  });
  const missingNinRes = await missingNinAdapter.verifyIndividualIdentity({
    jurisdictionCode: 'NG',
    idType: 'nin',
    idNumber: '12345678901',
    expectedFullName: 'Amina Okafor'
  });
  assert.equal(missingNinRes.verified, false);
  assert.equal(missingNinRes.outcome, 'mismatch');
});
