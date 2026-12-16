import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  TamperEvidentAuditService,
  redactSensitiveMetadata,
  sanitizeAuditText,
  sanitizeAuditEventForExport,
  type EnterpriseAuditEvent
} from '../src/services/tamperEvidentAuditService';
import { ServerAuditLedger } from './serverAuditLedger';
import { runAuditLedgerTestSuite } from './serverAuditLedgerTests';

// Distinct synthetic test sentinels (must NEVER appear in events, disk ledger, or exports)
const SENTINEL_PASSWORD = 'P@ssw0rd_TestSentinel_99812';
const SENTINEL_API_KEY = 'sk_live_AuditSentinelKey_776655443322';
const SENTINEL_JWT = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzEiLCJyb2xlIjoiYWRtaW4ifQ.AuditSentinelSig_887766';
const SENTINEL_BEARER = 'Bearer AuditSentinelBearerToken_4455667788';
const SENTINEL_DB_PASS = 'PgProdSentinelPass_112233';
const SENTINEL_QUERY_TOKEN = 'QuerySentinelToken_665544';
const SENTINEL_WEBHOOK = 'whsec_AuditSentinelWebhook_9988776655';
const SENTINEL_HEX_TOKEN = 'abcdef0123456789abcdef0123456789abcdef01';
const SENTINEL_PEM = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj\n-----END PRIVATE KEY-----';

const ALL_SENTINELS = [
  SENTINEL_PASSWORD,
  SENTINEL_API_KEY,
  SENTINEL_JWT,
  'AuditSentinelBearerToken_4455667788',
  SENTINEL_DB_PASS,
  SENTINEL_QUERY_TOKEN,
  SENTINEL_WEBHOOK,
  SENTINEL_HEX_TOKEN,
  'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj'
];

function assertNoSentinels(serialized: string, label: string): void {
  for (const sentinel of ALL_SENTINELS) {
    assert.equal(
      serialized.includes(sentinel),
      false,
      `${label} leaked test sentinel '${sentinel.slice(0, 14)}...'`
    );
  }
}

test('01. Plaintext secrets in metadata are redacted and raw metadata / stray caller properties are never retained', () => {
  TamperEvidentAuditService.setServerBackend(null as unknown as Parameters<typeof TamperEvidentAuditService.setServerBackend>[0]);
  TamperEvidentAuditService.clearLedger();

  const dirtyInput: Record<string, unknown> = {
    actor: 'admin@curriculumserver.ng',
    actorRole: 'super_admin',
    action: 'admin_action',
    target: 'tenant:school-01',
    result: 'SUCCESS',
    details: 'Updated provider settings',
    tenantId: 'tenant-sec-01',
    // Raw metadata containing plaintext secrets
    metadata: {
      provider: 'paystack',
      password: SENTINEL_PASSWORD,
      apiKey: SENTINEL_API_KEY,
      authorization: SENTINEL_BEARER,
      credentialName: 'payment.paystack.school01',
      rawHexToken: SENTINEL_HEX_TOKEN,
      opaquePayload: SENTINEL_HEX_TOKEN
    },
    // Stray properties that would previously survive via `...record` spread
    headers: { authorization: SENTINEL_BEARER },
    body: { password: SENTINEL_PASSWORD },
    password: SENTINEL_PASSWORD,
    env: { DATABASE_URL: `postgres://app:${SENTINEL_DB_PASS}@db.internal:5432/app` }
  };

  const event = TamperEvidentAuditService.logPlatformAction(
    dirtyInput as unknown as Parameters<typeof TamperEvidentAuditService.logPlatformAction>[0]
  );

  // Raw `metadata` and arbitrary extra keys MUST NOT exist on the constructed event
  assert.equal('metadata' in (event as unknown as Record<string, unknown>), false);
  assert.equal('headers' in (event as unknown as Record<string, unknown>), false);
  assert.equal('body' in (event as unknown as Record<string, unknown>), false);
  assert.equal('password' in (event as unknown as Record<string, unknown>), false);
  assert.equal('env' in (event as unknown as Record<string, unknown>), false);

  assert.equal(event.redactedMetadata?.provider, 'paystack');
  assert.equal(event.redactedMetadata?.credentialName, 'payment.paystack.school01');
  assert.equal(event.redactedMetadata?.password, '[REDACTED_SENSITIVE_FIELD]');
  assert.equal(event.redactedMetadata?.apiKey, '[REDACTED_SENSITIVE_FIELD]');
  assert.equal(event.redactedMetadata?.authorization, '[REDACTED_SENSITIVE_FIELD]');
  assert.equal(event.redactedMetadata?.rawHexToken, '[REDACTED_SENSITIVE_FIELD]');
  assert.equal(event.redactedMetadata?.opaquePayload, '[REDACTED_CRYPTO_TOKEN]');

  assertNoSentinels(JSON.stringify(event), 'In-memory EnterpriseAuditEvent');
  assertNoSentinels(JSON.stringify(TamperEvidentAuditService.getAuditRecords()), 'In-memory getAuditRecords');

  const integrity = TamperEvidentAuditService.verifyLedgerIntegrity();
  assert.equal(integrity.isValid, true);
  assert.equal(integrity.totalRecords, 1);
});

test('02. Nested objects, arrays of objects, arrays of primitive secrets, and circular references are recursively sanitized', () => {
  const circular: Record<string, unknown> = { label: 'loop' };
  circular.self = circular;

  const sanitized = redactSensitiveMetadata({
    nested: {
      level2: {
        secretKey: SENTINEL_API_KEY,
        safeField: 'preserved_value',
        headers: { 'x-api-key': SENTINEL_API_KEY },
        requestBody: { password: SENTINEL_PASSWORD }
      }
    },
    items: [
      SENTINEL_API_KEY,
      SENTINEL_BEARER,
      SENTINEL_JWT,
      {
        provider: 'termii',
        accessToken: SENTINEL_JWT,
        webhookSecret: SENTINEL_WEBHOOK,
        nestedArray: [
          { password: SENTINEL_PASSWORD, safeTag: 'ok' },
          `postgres://admin:${SENTINEL_DB_PASS}@10.0.0.5:5432/prod`
        ]
      }
    ],
    binaryData: Buffer.from(SENTINEL_PASSWORD, 'utf8'),
    circularRef: circular
  });

  const typedSanitized = sanitized as {
    items: [unknown, unknown, unknown, { provider: string; accessToken: string; webhookSecret: string; nestedArray: Array<{ safeTag?: string; password?: string }> }];
    nested: { level2: { safeField: string; secretKey: string; headers: string; requestBody: string } };
    binaryData: string;
    circularRef: { self: string };
  };

  // Arrays MUST remain actual arrays (not converted to objects)
  assert.equal(Array.isArray(typedSanitized.items), true);
  assert.equal(Array.isArray(typedSanitized.items[3].nestedArray), true);

  assert.equal(typedSanitized.nested.level2.safeField, 'preserved_value');
  assert.equal(typedSanitized.nested.level2.secretKey, '[REDACTED_SENSITIVE_FIELD]');
  assert.equal(typedSanitized.nested.level2.headers, '[REDACTED_SENSITIVE_FIELD]');
  assert.equal(typedSanitized.nested.level2.requestBody, '[REDACTED_SENSITIVE_FIELD]');
  assert.equal(typedSanitized.items[3].provider, 'termii');
  assert.equal(typedSanitized.items[3].accessToken, '[REDACTED_SENSITIVE_FIELD]');
  assert.equal(typedSanitized.items[3].webhookSecret, '[REDACTED_SENSITIVE_FIELD]');
  assert.equal(typedSanitized.items[3].nestedArray[0].safeTag, 'ok');
  assert.equal(typedSanitized.items[3].nestedArray[0].password, '[REDACTED_SENSITIVE_FIELD]');
  assert.equal(typedSanitized.binaryData, '[REDACTED_BINARY_PAYLOAD]');
  assert.equal(typedSanitized.circularRef.self, '[REDACTED_CIRCULAR_REF]');

  assertNoSentinels(JSON.stringify(sanitized), 'Recursively sanitized metadata');
});

test('03. Plaintext secrets embedded in free-text fields (details, target, reason, actor, deviceMetadata) are scrubbed', () => {
  TamperEvidentAuditService.setServerBackend(null as unknown as Parameters<typeof TamperEvidentAuditService.setServerBackend>[0]);
  TamperEvidentAuditService.clearLedger();

  const event = TamperEvidentAuditService.logPlatformAction({
    actor: `operator Authorization: ${SENTINEL_BEARER}`,
    actorId: `user?token=${SENTINEL_QUERY_TOKEN}`,
    actorRole: 'super_admin',
    action: 'control_plane_access_blocked',
    target: `/api/v1/payments/verify?api_key=${SENTINEL_API_KEY}&token=${SENTINEL_QUERY_TOKEN}`,
    result: 'BLOCKED',
    outcome: 'BLOCKED',
    reason: `Upstream failed with postgres://app:${SENTINEL_DB_PASS}@db.example:5432/cs and jwt ${SENTINEL_JWT}`,
    details: `Request failed: password=${SENTINEL_PASSWORD} webhook=${SENTINEL_WEBHOOK} pem=${SENTINEL_PEM}`,
    deviceMetadata: `curl/8.4 x-api-key: ${SENTINEL_API_KEY}`,
    tenantId: 'tenant-freetext-01'
  });

  assertNoSentinels(JSON.stringify(event), 'Free-text sanitized event');
  assert.ok(event.target.includes('[REDACTED_SECRET]'));
  assert.ok(event.reason?.includes('[REDACTED_CONNECTION_CREDENTIAL]'));
  assert.ok(event.reason?.includes('[REDACTED_JWT]'));
  assert.ok(event.details.includes('[REDACTED_PRIVATE_KEY]'));
  assert.ok(event.actor.includes('[REDACTED_AUTH_HEADER]'));

  // Hash & signature verification must succeed on the sanitized canonical payload
  const integrity = TamperEvidentAuditService.verifyLedgerIntegrity();
  assert.equal(integrity.isValid, true);
});

test('04. ServerAuditLedger persists strictly sanitized events, keeps hash/HMAC valid, and strips secrets from JSON & CSV exports', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-audit-sec-remediation-'));
  try {
    const ledger = new ServerAuditLedger({ baseDir: tmpDir });
    ledger.resetLedgerForTesting();
    const ledgerStreamFile = path.join(tmpDir, 'ledger.jsonl');

    const dirtyServerRecord: Record<string, unknown> = {
      actor: `=CMD|' /C calc'!A0 ${SENTINEL_BEARER}`,
      actorRole: 'super_admin',
      action: 'admin_action',
      target: `/api/v1/scme/test?token=${SENTINEL_QUERY_TOKEN}`,
      result: 'SUCCESS',
      outcome: 'SUCCESS',
      tenantId: 'tenant-export-01',
      details: `Rotated key ${SENTINEL_API_KEY} with password=${SENTINEL_PASSWORD}`,
      reason: `Auth failure with ${SENTINEL_JWT}`,
      metadata: {
        secret: SENTINEL_WEBHOOK,
        nested: [{ token: SENTINEL_JWT }, SENTINEL_API_KEY],
        safeNote: 'rotation_completed'
      },
      headers: { authorization: SENTINEL_BEARER },
      body: { password: SENTINEL_PASSWORD }
    };

    const logged = ledger.logPlatformAction(
      dirtyServerRecord as unknown as Parameters<typeof ledger.logPlatformAction>[0]
    );

    // 1. Returned object has no raw metadata or stray properties
    assert.equal('metadata' in (logged as unknown as Record<string, unknown>), false);
    assert.equal('headers' in (logged as unknown as Record<string, unknown>), false);
    assert.equal('body' in (logged as unknown as Record<string, unknown>), false);
    assert.equal(logged.redactedMetadata?.safeNote, 'rotation_completed');
    assertNoSentinels(JSON.stringify(logged), 'ServerAuditLedger returned event');

    // 2. Durable ledger.jsonl on disk contains ZERO sentinels and ZERO raw metadata key
    const diskContent = fs.readFileSync(ledgerStreamFile, 'utf8');
    assertNoSentinels(diskContent, 'Persisted ledger.jsonl');
    assert.equal(diskContent.includes('"metadata":'), false);

    // 3. Cryptographic chain & HMAC verification succeeds on persisted ledger
    const integrity = ledger.verifyLedgerIntegrity();
    assert.equal(integrity.isValid, true);
    assert.equal(integrity.totalRecords, 2); // genesis + logged

    // 4. JSON export contains zero sentinels and preserves integrity proof
    const jsonExport = ledger.exportAuditReport('tenant-export-01', 'json');
    assertNoSentinels(jsonExport, 'ServerAuditLedger JSON export');
    const parsedJson = JSON.parse(jsonExport);
    assert.equal(parsedJson.cryptographicChainIntegrity.isValid, true);
    assert.equal(parsedJson.records.length, 1);
    assert.equal('metadata' in parsedJson.records[0], false);

    // 5. CSV export contains zero sentinels AND neutralizes formula injection prefix
    const csvExport = ledger.exportAuditReport('tenant-export-01', 'csv');
    assertNoSentinels(csvExport, 'ServerAuditLedger CSV export');
    assert.ok(csvExport.includes('"\'=CMD'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('05. Export boundary strips legacy raw metadata even from pre-remediation historical event objects', () => {
  const legacyEventWithLeakedMetadata = {
    id: 'evt_legacy_001',
    timestamp: new Date().toISOString(),
    sequenceNumber: 2,
    previousEntryHash: '0'.repeat(64),
    entryHash: 'a'.repeat(64),
    signature: 'b'.repeat(64),
    actor: 'legacy@curriculumserver.ng',
    actorRole: 'admin',
    action: 'admin_action',
    target: `/legacy?secret=${SENTINEL_QUERY_TOKEN}`,
    result: 'SUCCESS',
    details: `Legacy detail with ${SENTINEL_API_KEY}`,
    redactedMetadata: { safe: true },
    // Simulated pre-remediation leaked properties
    metadata: { password: SENTINEL_PASSWORD, apiKey: SENTINEL_API_KEY },
    headers: { authorization: SENTINEL_BEARER }
  } as unknown as EnterpriseAuditEvent;

  const exported = sanitizeAuditEventForExport(legacyEventWithLeakedMetadata);
  assert.equal('metadata' in (exported as unknown as Record<string, unknown>), false);
  assert.equal('headers' in (exported as unknown as Record<string, unknown>), false);
  assert.equal(exported.entryHash, 'a'.repeat(64));
  assert.equal(exported.signature, 'b'.repeat(64));
  assertNoSentinels(JSON.stringify(exported), 'Exported legacy event');
});

test('06. Sanitize helper preserves benign text and normal URLs without false corruption', () => {
  const benign = 'Created school instance for Apex College (tenant: 11111111-1111-4111-8111-111111111111) at /api/v1/schools/onboarding';
  assert.equal(sanitizeAuditText(benign), benign);
});

test('07. Existing Enterprise Audit Ledger Verification Test Suite (10 tests) continues passing 100%', async () => {
  const results = await runAuditLedgerTestSuite();
  assert.equal(results.length, 10);
  for (const r of results) {
    assert.equal(r.passed, true, `Existing audit test ${r.testId} (${r.name}) failed: ${r.details}`);
  }
});
