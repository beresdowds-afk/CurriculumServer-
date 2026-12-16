import { PlatformAuditRecord } from '../types';

export interface EnterpriseAuditEvent extends PlatformAuditRecord {
  sequenceNumber: number;
  previousEntryHash: string;
  entryHash: string;
  signature: string;
  signingKeyVersion?: string;
  signingAlgorithm?: 'CLOUD_KMS_ECDSA_P256_SHA256' | 'LOCAL_DEV_ECDSA_P256_SHA256' | 'LEGACY_HMAC_SHA256';
  actorId?: string;
  resourceType?: string;
  resourceId?: string;
  outcome?: 'SUCCESS' | 'FAILURE' | 'BLOCKED';
  reason?: string;
  correlationId?: string;
  redactedMetadata?: Record<string, unknown>;
}

export type TamperEvidentAuditEntry = EnterpriseAuditEvent;

export type AuditIntegrityFailureCode =
  | 'EVENT_PARSE_ERROR'
  | 'EVENT_SEQUENCE_BROKEN'
  | 'EVENT_HASH_POINTER_MISMATCH'
  | 'EVENT_PAYLOAD_TAMPERED'
  | 'EVENT_SIGNATURE_INVALID'
  | 'LEDGER_TRUNCATED'
  | 'CHAIN_HEAD_MISMATCH'
  | 'CHECKPOINT_CORRUPTED_OR_INCOMPLETE'
  | 'CHECKPOINT_INVALID_RANGE'
  | 'CHECKPOINT_EVENT_COUNT_MISMATCH'
  | 'CHECKPOINT_DUPLICATE'
  | 'CHECKPOINT_REORDERED'
  | 'CHECKPOINT_SIGNATURE_INVALID'
  | 'CHECKPOINT_ROOT_HASH_MISMATCH'
  | 'CHECKPOINT_MISSING'
  | 'CHECKPOINT_ROLLBACK_DETECTED'
  | 'CHECKPOINT_HEAD_INCONSISTENCY'
  | 'CHECKPOINT_ARCHIVE_MISMATCH';

export interface AuditCheckpointVerificationSummary {
  isValid: boolean;
  totalCheckpoints: number;
  expectedCheckpointCount: number;
  verifiedCheckpointCount: number;
  expectedCheckpointSequences: number[];
  missingCheckpointSequences: number[];
  highestVerifiedCheckpointSequence: number;
  corruptedCheckpointId?: string;
  corruptedAtSequence?: number;
  failureCode?: AuditIntegrityFailureCode;
  reason?: string;
}

export interface AuditLedgerIntegrityResult {
  isValid: boolean;
  totalRecords: number;
  corruptedAtSequence?: number;
  corruptedCheckpointId?: string;
  failureCode?: AuditIntegrityFailureCode;
  reason?: string;
  lastVerifiedHash?: string;
  lastCheckpointSequence?: number;
  checkpointVerification?: AuditCheckpointVerificationSummary;
}

export interface AuditLogOptions {
  actor: string;
  actorRole: string;
  action: PlatformAuditRecord['action'];
  target: string;
  result: 'SUCCESS' | 'FAILED' | 'PENDING' | 'BLOCKED' | (string & {});
  details: string;
  tenantId?: string;
  tenantSchoolName?: string;
  ipAddress?: string;
  deviceMetadata?: string;
  actorId?: string;
  resourceType?: string;
  resourceId?: string;
  outcome?: 'SUCCESS' | 'FAILURE' | 'BLOCKED';
  reason?: string;
  correlationId?: string;
  metadata?: Record<string, unknown>;
}

export interface IServerAuditBackend {
  logPlatformAction(record: AuditLogOptions): EnterpriseAuditEvent;
  getAuditRecords(tenantId?: string): EnterpriseAuditEvent[];
  verifyLedgerIntegrity(): AuditLedgerIntegrityResult;
  queryAuditEvents(filters: {
    tenantId?: string;
    actor?: string;
    action?: string;
    startDate?: string;
    endDate?: string;
    limit?: number;
  }): EnterpriseAuditEvent[];
  exportAuditReport(tenantId?: string, format?: 'json' | 'csv'): string;
  logPlatformActionAsync?(record: AuditLogOptions): Promise<EnterpriseAuditEvent>;
  getAuditRecordsAsync?(tenantId?: string): Promise<EnterpriseAuditEvent[]>;
  verifyLedgerIntegrityAsync?(): Promise<AuditLedgerIntegrityResult>;
  queryAuditEventsAsync?(filters: {
    tenantId?: string;
    actor?: string;
    action?: string;
    startDate?: string;
    endDate?: string;
    limit?: number;
  }): Promise<EnterpriseAuditEvent[]>;
  exportAuditReportAsync?(tenantId?: string, format?: 'json' | 'csv'): Promise<string>;
  flushPendingDurableWrites?(): Promise<void>;
  getStorageMode?(): 'postgresql' | 'file_local_dev';
}

// Global server backend delegate (set by server.ts on Node startup)
let SERVER_BACKEND: IServerAuditBackend | null = null;

// In-memory fallback for browser runtime
const IN_MEMORY_LEDGER: EnterpriseAuditEvent[] = [];

/**
 * Standard pure-TS SHA-256 implementation
 * Guarantees zero Node-only external module dependencies for browser bundle
 */
function sha256Bytes(ascii: string): number[] {
  function rightRotate(value: number, amount: number) {
    return (value >>> amount) | (value << (32 - amount));
  }

  const mathPow = Math.pow;
  const maxWord = mathPow(2, 32);
  let i: number, j: number;
  const result: number[] = [];

  const words: number[] = [];
  const asciiBitLength = ascii.length * 8;

  let hash = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
  ];

  const k = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];

  let compositeClearHex = ascii + '\x80';
  while (compositeClearHex.length % 64 - 56) compositeClearHex += '\x00';
  for (i = 0; i < compositeClearHex.length; i++) {
    j = compositeClearHex.charCodeAt(i);
    words[i >> 2] |= j << ((3 - i % 4) * 8);
  }
  words[words.length] = ((asciiBitLength / maxWord) | 0);
  words[words.length] = (asciiBitLength | 0);

  for (j = 0; j < words.length;) {
    const w = words.slice(j, j += 16);
    const oldHash = hash;
    hash = hash.slice(0, 8);

    for (i = 0; i < 64; i++) {
      const _i2 = i + j;
      const w15 = w[i - 15], w2 = w[i - 2];
      const a = hash[0], e = hash[4];
      const temp1 = hash[7]
        + (rightRotate(e, 6) ^ rightRotate(e, 11) ^ rightRotate(e, 25))
        + ((e & hash[5]) ^ ((~e) & hash[6]))
        + k[i]
        + (w[i] = (i < 16) ? w[i] : (
            w[i - 16]
            + (rightRotate(w15, 7) ^ rightRotate(w15, 18) ^ (w15 >>> 3))
            + w[i - 7]
            + (rightRotate(w2, 17) ^ rightRotate(w2, 19) ^ (w2 >>> 10))
          ) | 0
        );
      const temp2 = (rightRotate(a, 2) ^ rightRotate(a, 13) ^ rightRotate(a, 22))
        + ((a & hash[1]) ^ (a & hash[2]) ^ (hash[1] & hash[2]));

      hash = [(temp1 + temp2) | 0].concat(hash);
      hash[4] = (hash[4] + temp1) | 0;
    }

    for (i = 0; i < 8; i++) {
      hash[i] = (hash[i] + oldHash[i]) | 0;
    }
  }

  for (i = 0; i < 8; i++) {
    for (j = 3; j + 1; j--) {
      const b = (hash[i] >> (j * 8)) & 255;
      result.push(b);
    }
  }
  return result;
}

export function computeSha256Hex(ascii: string): string {
  return sha256Bytes(ascii).map(b => b.toString(16).padStart(2, '0')).join('');
}

export function computeHmacSha256Hex(keyStr: string, message: string): string {
  const blockSize = 64;
  let keyBytes: number[] = [];
  for (let i = 0; i < keyStr.length; i++) {
    keyBytes.push(keyStr.charCodeAt(i) & 0xff);
  }

  if (keyBytes.length > blockSize) {
    keyBytes = sha256Bytes(keyStr);
  }
  while (keyBytes.length < blockSize) {
    keyBytes.push(0);
  }

  const oPad: number[] = [];
  const iPad: number[] = [];
  for (let i = 0; i < blockSize; i++) {
    oPad.push(keyBytes[i] ^ 0x5c);
    iPad.push(keyBytes[i] ^ 0x36);
  }

  const innerMsg = String.fromCharCode(...iPad) + message;
  const innerHash = sha256Bytes(innerMsg);
  const outerMsg = String.fromCharCode(...oPad) + String.fromCharCode(...innerHash);
  const outerHash = sha256Bytes(outerMsg);

  return outerHash.map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Deterministically serializes an object with sorted keys
 */
export function canonicalDeterministicStringify(obj: unknown): string {
  if (obj === null || typeof obj !== 'object') {
    return JSON.stringify(obj);
  }
  if (Array.isArray(obj)) {
    return '[' + obj.map(item => canonicalDeterministicStringify(item)).join(',') + ']';
  }
  const keys = Object.keys(obj).sort();
  return '{' + keys.map(key => JSON.stringify(key) + ':' + canonicalDeterministicStringify(obj[key])).join(',') + '}';
}

const SENSITIVE_KEY_PATTERN =
  /password|passwd|pwd|passphrase|secret|token|api[-_]?key|private[-_]?key|secret[-_]?key|access[-_]?key|signing[-_]?key|encryption[-_]?key|master[-_]?key|vault[-_]?key|key[-_]?material|credential|authorization|bearer|cookie|set[-_]?cookie|x[-_]?api[-_]?key|x[-_]?auth[-_]?token|x[-_]?serverless[-_]?authorization|jwt|otp|pin|cvv|pepper|salt|dsn|database[-_]?url|connection[-_]?string|pgpassword|request[-_]?body|raw[-_]?body|req[-_]?body|^body$|^headers$|^rawheaders$|^env$|^processenv$|^environmentvariables$|^key$|^keys$|key$/i;

/**
 * Benign structural identifier keys whose names happen to include 'key', 'token', or 'credential'
 * (e.g. 'credentialName', 'keyId', 'tokenCount'). Their string values are STILL passed through
 * sanitizeAuditText() so any embedded secret value is redacted.
 */
const SAFE_STRUCTURAL_IDENTIFIER_KEYS = new Set([
  'credentialid',
  'credentialname',
  'credentialtype',
  'credentialstatus',
  'keyid',
  'activekeyid',
  'previouskeyid',
  'keyversion',
  'keyversionorkmsref',
  'vaultkeyid',
  'idempotencykey',
  'providerkey',
  'cmagproviderkey',
  'tokencount',
  'tokenusage',
  'tokensused'
]);

const MAX_SANITIZE_DEPTH = 8;
const MAX_COLLECTION_ITEMS = 100;
const MAX_TEXT_LENGTH = 4096;

/**
 * Scrubs secrets, credentials, JWTs, auth headers, PEM blocks, database connection
 * passwords, query-string credentials, and encrypted envelopes from free-text fields.
 */
export function sanitizeAuditText(value: unknown, maxLength = MAX_TEXT_LENGTH): string {
  if (value === null || value === undefined) return '';
  let text = typeof value === 'string' ? value : String(value);
  if (!text) return '';

  // 1. PEM private key blocks
  text = text.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi,
    '[REDACTED_PRIVATE_KEY]'
  );

  // 2. Authorization / API key HTTP headers (e.g. Authorization: Bearer ..., x-api-key: ...)
  text = text.replace(
    /\b(authorization|proxy-authorization|x-serverless-authorization|x-api-key|x-auth-token)\s*[:=]\s*(?:bearer\s+|basic\s+)?[^\s,;'"}\]]+/gi,
    '$1: [REDACTED_AUTH_HEADER]'
  );

  // 3. Standalone Bearer / Basic credentials
  text = text.replace(
    /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    '$1 [REDACTED_AUTH_HEADER]'
  );

  // 4. JWTs (header.payload.signature)
  text = text.replace(
    /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g,
    '[REDACTED_JWT]'
  );

  // 5. Connection strings / URLs with embedded user:password@
  text = text.replace(
    /\b([a-z][a-z0-9+.-]*:\/\/)([^:@/\s]*):([^@/\s]+)@/gi,
    '$1$2:[REDACTED_CONNECTION_CREDENTIAL]@'
  );

  // 6. Query-string sensitive parameters in URLs
  text = text.replace(
    /([?&](?:api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|token|secret|password|passwd|pwd|auth|authorization|key|client[-_]?secret|signature|sig|session[-_]?id|code)=)[^&#\s]+/gi,
    '$1[REDACTED_SECRET]'
  );

  // 7. Inline key=value or "key":"value" secret assignments in free text
  text = text.replace(
    /(\b(?:password|passwd|pwd|passphrase|secret|api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|id[-_]?token|token|client[-_]?secret|private[-_]?key|webhook[-_]?secret|signing[-_]?key|encryption[-_]?key|master[-_]?key|cookie|set-cookie|pgpassword|database_url|control_plane_secret|audit_chain_secret|storage_vault_keys|cmag_master_key|gemini_api_key|paystack_secret_key|flutterwave_secret_key|opay_secret_key)\b["']?\s*[:=]\s*["']?)([^\s,;'"}\]]+)/gi,
    '$1[REDACTED_SECRET]'
  );

  // 8. Known provider / platform secret prefixes
  text = text.replace(
    /\b(?:sk_(?:live|test)_[A-Za-z0-9_-]{6,}|pk_(?:live|test)_[A-Za-z0-9_-]{6,}|FLWSECK(?:_TEST)?-[A-Za-z0-9_-]{6,}|whsec_[A-Za-z0-9_-]{10,}|cs_live_[A-Za-z0-9_-]{10,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|SG\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}|sq0(?:atp|csp)-[A-Za-z0-9_-]{12,})\b/g,
    '[REDACTED_SECRET]'
  );

  // 9. ServerSecretVault (v1.<keyId>.<iv>.<tag>.<ct>) & KMS (kms-v1....) envelopes
  text = text.replace(
    /\b(?:v1\.[A-Za-z0-9_-]{1,64}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]+|kms-v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g,
    '[REDACTED_ENCRYPTED_ENVELOPE]'
  );

  if (text.length > maxLength) {
    text = text.slice(0, maxLength) + '...[TRUNCATED]';
  }
  return text;
}

function isSensitiveKeyName(key: string): boolean {
  const normalized = key.trim().toLowerCase();
  if (SAFE_STRUCTURAL_IDENTIFIER_KEYS.has(normalized)) {
    return false;
  }
  return SENSITIVE_KEY_PATTERN.test(key);
}

/**
 * Recursively sanitizes arbitrary metadata values (primitives, arrays, nested objects,
 * Dates, Errors, binary buffers) with circular-reference and depth protection.
 */
export function sanitizeMetadataValue(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet()
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'boolean' || typeof value === 'number') {
    return Number.isFinite(value as number) || typeof value === 'boolean' ? value : null;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (typeof value === 'string') {
    const scrubbed = sanitizeAuditText(value);
    if (scrubbed.length > 32 && /\b[a-f0-9]{32,}\b/i.test(scrubbed)) {
      return '[REDACTED_CRYPTO_TOKEN]';
    }
    return scrubbed;
  }
  if (typeof value === 'function' || typeof value === 'symbol') {
    return undefined;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value instanceof Error) {
    return {
      name: sanitizeAuditText(value.name, 128),
      message: sanitizeAuditText(value.message, 512)
    };
  }
  if (typeof ArrayBuffer !== 'undefined' && (ArrayBuffer.isView(value) || value instanceof ArrayBuffer)) {
    return '[REDACTED_BINARY_PAYLOAD]';
  }
  if (depth >= MAX_SANITIZE_DEPTH) {
    return '[REDACTED_MAX_DEPTH]';
  }

  if (typeof value === 'object') {
    const obj = value as object;
    if (seen.has(obj)) {
      return '[REDACTED_CIRCULAR_REF]';
    }
    seen.add(obj);

    if (Array.isArray(value)) {
      const items = value
        .slice(0, MAX_COLLECTION_ITEMS)
        .map(item => sanitizeMetadataValue(item, depth + 1, seen));
      if (value.length > MAX_COLLECTION_ITEMS) {
        items.push(`[TRUNCATED_${value.length - MAX_COLLECTION_ITEMS}_ITEMS]`);
      }
      return items;
    }

    const cleaned: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>);
    let count = 0;
    for (const [k, v] of entries) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (count >= MAX_COLLECTION_ITEMS) {
        cleaned._truncatedKeys = entries.length - count;
        break;
      }
      count++;
      if (isSensitiveKeyName(k)) {
        cleaned[k] = '[REDACTED_SENSITIVE_FIELD]';
      } else {
        const sanitizedVal = sanitizeMetadataValue(v, depth + 1, seen);
        if (sanitizedVal !== undefined) {
          cleaned[k] = sanitizedVal;
        }
      }
    }
    return cleaned;
  }

  return sanitizeAuditText(value);
}

/**
 * Redacts sensitive credentials recursively across nested objects and arrays.
 */
export function redactSensitiveMetadata(metadata?: Record<string, unknown>): Record<string, unknown> {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return {};
  }
  const sanitized = sanitizeMetadataValue(metadata, 0, new WeakSet());
  return sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized)
    ? (sanitized as Record<string, unknown>)
    : {};
}

export interface SanitizedAuditInput {
  actor: string;
  actorRole: string;
  action: PlatformAuditRecord['action'];
  target: string;
  result: AuditLogOptions['result'];
  details: string;
  tenantId?: string;
  tenantSchoolName?: string;
  ipAddress?: string;
  deviceMetadata?: string;
  actorId: string;
  resourceType: string;
  resourceId: string;
  outcome: 'SUCCESS' | 'FAILURE' | 'BLOCKED';
  reason: string;
  correlationId?: string;
  redactedMetadata: Record<string, unknown>;
}

export const UNKNOWN_CLIENT_IP = 'unknown';

/**
 * Resolves a client IP address for audit provenance without fabricating loopback ("127.0.0.1")
 * when the real client IP is unavailable or unknown.
 */
export function resolveAuditClientIp(rawIp?: string | null): string {
  if (typeof rawIp !== 'string') return UNKNOWN_CLIENT_IP;
  const trimmed = rawIp.trim();
  if (!trimmed) return UNKNOWN_CLIENT_IP;
  const sanitized = sanitizeAuditText(trimmed, 128).trim();
  return sanitized || UNKNOWN_CLIENT_IP;
}

/**
 * Centralized audit sanitization boundary.
 * Explicitly allowlists event properties (never spreads caller objects), strips raw `metadata`,
 * request bodies, authorization headers, and scrubs secrets from all free-text fields BEFORE
 * canonical hashing, HMAC signing, caching, disk persistence, or export.
 */
export function sanitizeAuditInput(
  record: AuditLogOptions | Omit<PlatformAuditRecord, 'id' | 'timestamp'>,
  defaultDeviceMetadata = 'Browser Client Environment'
): SanitizedAuditInput {
  const raw = record as AuditLogOptions & Record<string, unknown>;
  const actor = sanitizeAuditText(raw.actor ?? 'unknown', 256) || 'unknown';
  const actorRole = sanitizeAuditText(raw.actorRole ?? 'unknown', 128) || 'unknown';
  const action = (sanitizeAuditText(raw.action ?? 'admin_action', 128) || 'admin_action') as PlatformAuditRecord['action'];
  const target = sanitizeAuditText(raw.target ?? 'unknown', 512) || 'unknown';
  const result = (sanitizeAuditText(raw.result ?? 'SUCCESS', 64) || 'SUCCESS') as AuditLogOptions['result'];
  const details = sanitizeAuditText(raw.details ?? '', MAX_TEXT_LENGTH);
  const tenantId = raw.tenantId !== undefined && raw.tenantId !== null
    ? sanitizeAuditText(raw.tenantId, 128)
    : undefined;
  const tenantSchoolName = raw.tenantSchoolName !== undefined && raw.tenantSchoolName !== null
    ? sanitizeAuditText(raw.tenantSchoolName, 256)
    : undefined;
  const ipAddress = resolveAuditClientIp(typeof raw.ipAddress === 'string' ? raw.ipAddress : undefined);
  const deviceMetadata = sanitizeAuditText(raw.deviceMetadata || defaultDeviceMetadata, 512) || defaultDeviceMetadata;
  const actorId = sanitizeAuditText(raw.actorId || actor, 256) || actor;
  const resourceType = sanitizeAuditText(raw.resourceType || 'general', 128) || 'general';
  const resourceId = sanitizeAuditText(raw.resourceId || target, 512) || target;
  const outcome: 'SUCCESS' | 'FAILURE' | 'BLOCKED' =
    raw.outcome === 'SUCCESS' || raw.outcome === 'FAILURE' || raw.outcome === 'BLOCKED'
      ? raw.outcome
      : result === 'SUCCESS'
        ? 'SUCCESS'
        : result === 'BLOCKED'
          ? 'BLOCKED'
          : 'FAILURE';
  const reason = sanitizeAuditText(raw.reason !== undefined ? raw.reason : details, MAX_TEXT_LENGTH);
  const correlationId = raw.correlationId !== undefined && raw.correlationId !== null
    ? sanitizeAuditText(raw.correlationId, 256)
    : undefined;

  const rawMetaSource =
    raw.metadata && typeof raw.metadata === 'object' && !Array.isArray(raw.metadata)
      ? raw.metadata
      : raw.redactedMetadata && typeof raw.redactedMetadata === 'object' && !Array.isArray(raw.redactedMetadata)
        ? (raw.redactedMetadata as Record<string, unknown>)
        : {};
  const redactedMetadata = redactSensitiveMetadata(rawMetaSource);

  return {
    actor,
    actorRole,
    action,
    target,
    result,
    details,
    tenantId,
    tenantSchoolName,
    ipAddress,
    deviceMetadata,
    actorId,
    resourceType,
    resourceId,
    outcome,
    reason,
    correlationId,
    redactedMetadata
  };
}

/**
 * Builds the exact deterministic canonical payload used for SHA-256 hashing and HMAC signing.
 * Both creation and verification share this structure.
 */
export function buildCanonicalAuditPayload(input: {
  sequenceNumber: number;
  previousEntryHash: string;
  timestamp: string;
  actor: string;
  actorRole: string;
  action: PlatformAuditRecord['action'];
  target: string;
  result: string;
  details: string;
  tenantId?: string;
  outcome?: string;
  redactedMetadata?: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    sequenceNumber: input.sequenceNumber,
    previousEntryHash: input.previousEntryHash,
    timestamp: input.timestamp,
    actor: input.actor,
    actorRole: input.actorRole,
    action: input.action,
    target: input.target,
    result: input.result,
    details: input.details,
    tenantId: input.tenantId || 'global',
    outcome: input.outcome || (input.result === 'SUCCESS' ? 'SUCCESS' : 'FAILURE'),
    redactedMetadata: input.redactedMetadata || {}
  };
}

/**
 * Produces a strictly sanitized, allowlisted copy of an audit event for API reads and exports.
 * Guarantees legacy persisted events cannot leak raw `metadata`, stray caller properties,
 * or unsanitized text while preserving cryptographic chain hashes and signatures.
 */
export function sanitizeAuditEventForExport(event: EnterpriseAuditEvent): EnterpriseAuditEvent {
  const sanitized: EnterpriseAuditEvent = {
    id: event.id,
    timestamp: event.timestamp,
    sequenceNumber: event.sequenceNumber,
    previousEntryHash: event.previousEntryHash,
    entryHash: event.entryHash,
    signature: event.signature,
    ...(event.signingKeyVersion !== undefined ? { signingKeyVersion: sanitizeAuditText(event.signingKeyVersion, 256) } : {}),
    ...(event.signingAlgorithm !== undefined ? { signingAlgorithm: event.signingAlgorithm } : {}),
    actor: sanitizeAuditText(event.actor, 256),
    actorRole: sanitizeAuditText(event.actorRole, 128),
    action: event.action,
    target: sanitizeAuditText(event.target, 512),
    result: event.result,
    details: sanitizeAuditText(event.details, MAX_TEXT_LENGTH),
    tenantId: event.tenantId !== undefined ? sanitizeAuditText(event.tenantId, 128) : undefined,
    tenantSchoolName:
      event.tenantSchoolName !== undefined ? sanitizeAuditText(event.tenantSchoolName, 256) : undefined,
    ipAddress: event.ipAddress !== undefined ? sanitizeAuditText(event.ipAddress, 128) : undefined,
    deviceMetadata:
      event.deviceMetadata !== undefined ? sanitizeAuditText(event.deviceMetadata, 512) : undefined,
    actorId: event.actorId !== undefined ? sanitizeAuditText(event.actorId, 256) : undefined,
    resourceType: event.resourceType !== undefined ? sanitizeAuditText(event.resourceType, 128) : undefined,
    resourceId: event.resourceId !== undefined ? sanitizeAuditText(event.resourceId, 512) : undefined,
    outcome: event.outcome,
    reason: event.reason !== undefined ? sanitizeAuditText(event.reason, MAX_TEXT_LENGTH) : undefined,
    correlationId: event.correlationId !== undefined ? sanitizeAuditText(event.correlationId, 256) : undefined,
    redactedMetadata: redactSensitiveMetadata(event.redactedMetadata || {})
  };
  return sanitized;
}

/**
 * Escapes a CSV cell and neutralizes spreadsheet formula injection prefixes on untrusted text.
 */
export function escapeCsvAuditCell(value: unknown, neutralizeFormula = true): string {
  let str = sanitizeAuditText(value ?? '', MAX_TEXT_LENGTH);
  if (neutralizeFormula && /^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

function generateBrowserSafeEventSuffix(): string {
  if (typeof globalThis !== 'undefined' && globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(6);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  }
  return `${Date.now().toString(36)}${String(IN_MEMORY_LEDGER.length + 1).padStart(4, '0')}`;
}

/**
 * Legacy synchronous HMAC key accessor retained strictly for local development,
 * automated tests, and browser fallback.
 *
 * SECURITY:
 *  - Implicit fallback to CONTROL_PLANE_SECRET has been permanently removed.
 *  - In production mode, synchronous HMAC signing FAILS CLOSED; production audit
 *    signing must use the dedicated Cloud KMS asymmetric signing key via
 *    AuditSigningKeyGovernanceService (AUDIT_SIGNING_KMS_ACTIVE_KEY_VERSION).
 */
export function getAuditSigningKey(): string {
  const isProd = typeof process !== 'undefined' && process.env?.NODE_ENV === 'production';
  if (isProd) {
    throw new Error(
      'FATAL SECURITY ERROR: Legacy synchronous HMAC audit signing is disabled in production and implicit CONTROL_PLANE_SECRET fallback has been removed. Configure Cloud KMS asymmetric audit signing (AUDIT_SIGNING_KMS_ACTIVE_KEY_VERSION).'
    );
  }
  const envKey = typeof process !== 'undefined' && process.env ? process.env.AUDIT_CHAIN_SECRET : undefined;
  if (!envKey || envKey.trim() === '' || envKey === 'default_insecure_secret') {
    return 'dev_insecure_audit_chain_fallback_secret_curriculum_server_2026';
  }
  return envKey;
}

export class TamperEvidentAuditService {
  /**
   * Sets the authoritative server-side storage backend (called on Node startup)
   */
  static setServerBackend(backend: IServerAuditBackend | null): void {
    SERVER_BACKEND = backend;
  }

  static getServerBackend(): IServerAuditBackend | null {
    return SERVER_BACKEND;
  }

  /**
   * Appends an enterprise, cryptographically hash-chained audit record.
   * Sanitizes ALL fields through the centralized boundary before hashing, signing, or storage.
   */
  static logPlatformAction(record: AuditLogOptions | Omit<PlatformAuditRecord, 'id' | 'timestamp'>): EnterpriseAuditEvent {
    if (SERVER_BACKEND) {
      return SERVER_BACKEND.logPlatformAction(record as AuditLogOptions);
    }

    // In-memory fallback (client-side or when backend not wired)
    const now = new Date().toISOString();
    const id = `evt_aud_${Date.now()}_${generateBrowserSafeEventSuffix()}`;
    const seq = IN_MEMORY_LEDGER.length + 1;
    const prevHash = IN_MEMORY_LEDGER.length > 0
      ? IN_MEMORY_LEDGER[IN_MEMORY_LEDGER.length - 1].entryHash
      : '0000000000000000000000000000000000000000000000000000000000000000';

    const sanitized = sanitizeAuditInput(record, 'Browser Client Environment');
    const canonicalPayload = buildCanonicalAuditPayload({
      sequenceNumber: seq,
      previousEntryHash: prevHash,
      timestamp: now,
      actor: sanitized.actor,
      actorRole: sanitized.actorRole,
      action: sanitized.action,
      target: sanitized.target,
      result: sanitized.result,
      details: sanitized.details,
      tenantId: sanitized.tenantId,
      outcome: sanitized.outcome,
      redactedMetadata: sanitized.redactedMetadata
    });

    const canonicalSerialized = canonicalDeterministicStringify(canonicalPayload);
    const entryHash = computeSha256Hex(canonicalSerialized);
    const secret = getAuditSigningKey();
    const signature = computeHmacSha256Hex(secret, entryHash);

    // Explicit allowlisted construction — NEVER spread raw caller `record`
    const entry: EnterpriseAuditEvent = {
      id,
      timestamp: now,
      sequenceNumber: seq,
      previousEntryHash: prevHash,
      entryHash,
      signature,
      actor: sanitized.actor,
      actorRole: sanitized.actorRole,
      action: sanitized.action,
      target: sanitized.target,
      result: sanitized.result,
      details: sanitized.details,
      tenantId: sanitized.tenantId,
      tenantSchoolName: sanitized.tenantSchoolName,
      ipAddress: sanitized.ipAddress,
      deviceMetadata: sanitized.deviceMetadata,
      actorId: sanitized.actorId,
      resourceType: sanitized.resourceType,
      resourceId: sanitized.resourceId,
      outcome: sanitized.outcome,
      reason: sanitized.reason,
      correlationId: sanitized.correlationId || `corr_${id}`,
      redactedMetadata: sanitized.redactedMetadata
    };

    IN_MEMORY_LEDGER.push(entry);
    return sanitizeAuditEventForExport(entry);
  }

  static getAuditRecords(tenantId?: string): EnterpriseAuditEvent[] {
    if (SERVER_BACKEND) {
      return SERVER_BACKEND.getAuditRecords(tenantId).map(sanitizeAuditEventForExport);
    }
    const list = [...IN_MEMORY_LEDGER].reverse().map(sanitizeAuditEventForExport);
    if (tenantId) {
      return list.filter(r => r.tenantId?.toLowerCase() === tenantId.toLowerCase());
    }
    return list;
  }

  static exportAuditReport(tenantId?: string, format: 'json' | 'csv' = 'json'): string {
    if (SERVER_BACKEND) {
      return SERVER_BACKEND.exportAuditReport(tenantId, format);
    }
    const events = this.getAuditRecords(tenantId);
    const integrity = this.verifyLedgerIntegrity();
    if (format === 'csv') {
      const headers = ['Sequence', 'ID', 'Timestamp', 'Actor', 'Role', 'Tenant', 'Action', 'Target', 'Result', 'Outcome', 'SHA256_Hash', 'Signature'];
      const rows = events.map(e => [
        e.sequenceNumber,
        escapeCsvAuditCell(e.id, false),
        escapeCsvAuditCell(e.timestamp, false),
        escapeCsvAuditCell(e.actor),
        escapeCsvAuditCell(e.actorRole),
        escapeCsvAuditCell(e.tenantId || ''),
        escapeCsvAuditCell(e.action),
        escapeCsvAuditCell(e.target),
        escapeCsvAuditCell(e.result),
        escapeCsvAuditCell(e.outcome || ''),
        escapeCsvAuditCell(e.entryHash, false),
        escapeCsvAuditCell(e.signature, false)
      ]);
      return [headers.join(','), ...rows.map(r => r.join(','))].join('\r\n');
    }
    return JSON.stringify({
      exportTimestamp: new Date().toISOString(),
      tenantScope: tenantId || 'ALL_TENANTS',
      totalRecords: events.length,
      cryptographicChainIntegrity: integrity,
      records: events
    }, null, 2);
  }

  static verifyLedgerIntegrity(): AuditLedgerIntegrityResult {
    if (SERVER_BACKEND) {
      return SERVER_BACKEND.verifyLedgerIntegrity();
    }

    if (IN_MEMORY_LEDGER.length === 0) {
      return { isValid: true, totalRecords: 0 };
    }

    let expectedPrevHash = IN_MEMORY_LEDGER[0].previousEntryHash;
    const secret = getAuditSigningKey();

    for (let i = 0; i < IN_MEMORY_LEDGER.length; i++) {
      const entry = IN_MEMORY_LEDGER[i];

      if (entry.sequenceNumber !== i + 1) {
        return {
          isValid: false,
          totalRecords: IN_MEMORY_LEDGER.length,
          corruptedAtSequence: entry.sequenceNumber,
          reason: `Broken sequence ordering at index ${i}. Expected sequence ${i + 1} but found ${entry.sequenceNumber}. (Possible deletion or reordering)`
        };
      }

      if (entry.previousEntryHash !== expectedPrevHash) {
        return {
          isValid: false,
          totalRecords: IN_MEMORY_LEDGER.length,
          corruptedAtSequence: entry.sequenceNumber,
          reason: `Hash pointer mismatch at sequence ${entry.sequenceNumber}. Previous hash does not match preceding block.`
        };
      }

      const canonicalPayload = buildCanonicalAuditPayload({
        sequenceNumber: entry.sequenceNumber,
        previousEntryHash: entry.previousEntryHash,
        timestamp: entry.timestamp,
        actor: entry.actor,
        actorRole: entry.actorRole,
        action: entry.action,
        target: entry.target,
        result: entry.result,
        details: entry.details,
        tenantId: entry.tenantId,
        outcome: entry.outcome,
        redactedMetadata: entry.redactedMetadata
      });

      const calculatedHash = computeSha256Hex(canonicalDeterministicStringify(canonicalPayload));
      if (calculatedHash !== entry.entryHash) {
        return {
          isValid: false,
          totalRecords: IN_MEMORY_LEDGER.length,
          corruptedAtSequence: entry.sequenceNumber,
          reason: `Payload tamper detected at sequence ${entry.sequenceNumber}. Calculated hash (${calculatedHash}) does not match entry hash (${entry.entryHash}).`
        };
      }

      const expectedSig = computeHmacSha256Hex(secret, entry.entryHash);
      if (entry.signature !== expectedSig) {
        return {
          isValid: false,
          totalRecords: IN_MEMORY_LEDGER.length,
          corruptedAtSequence: entry.sequenceNumber,
          reason: `Cryptographic signature mismatch at sequence ${entry.sequenceNumber}. HMAC forgery detected.`
        };
      }

      expectedPrevHash = entry.entryHash;
    }

    return {
      isValid: true,
      totalRecords: IN_MEMORY_LEDGER.length,
      lastVerifiedHash: IN_MEMORY_LEDGER[IN_MEMORY_LEDGER.length - 1].entryHash
    };
  }

  /**
   * Authoritative async durable write for multi-instance backends (e.g., PostgreSQL).
   * Falls back to synchronous logging when no async backend method is attached.
   */
  static async logPlatformActionAsync(
    record: AuditLogOptions | Omit<PlatformAuditRecord, 'id' | 'timestamp'>
  ): Promise<EnterpriseAuditEvent> {
    if (SERVER_BACKEND?.logPlatformActionAsync) {
      return SERVER_BACKEND.logPlatformActionAsync(record as AuditLogOptions);
    }
    return this.logPlatformAction(record);
  }

  static async getAuditRecordsAsync(tenantId?: string): Promise<EnterpriseAuditEvent[]> {
    if (SERVER_BACKEND?.getAuditRecordsAsync) {
      return (await SERVER_BACKEND.getAuditRecordsAsync(tenantId)).map(sanitizeAuditEventForExport);
    }
    return this.getAuditRecords(tenantId);
  }

  static async queryAuditEventsAsync(filters: {
    tenantId?: string;
    actor?: string;
    action?: string;
    startDate?: string;
    endDate?: string;
    limit?: number;
  }): Promise<EnterpriseAuditEvent[]> {
    if (SERVER_BACKEND?.queryAuditEventsAsync) {
      return (await SERVER_BACKEND.queryAuditEventsAsync(filters)).map(sanitizeAuditEventForExport);
    }
    if (SERVER_BACKEND) {
      return SERVER_BACKEND.queryAuditEvents(filters).map(sanitizeAuditEventForExport);
    }
    return this.getAuditRecords(filters.tenantId);
  }

  static async verifyLedgerIntegrityAsync(): Promise<AuditLedgerIntegrityResult> {
    if (SERVER_BACKEND?.verifyLedgerIntegrityAsync) {
      return SERVER_BACKEND.verifyLedgerIntegrityAsync();
    }
    return this.verifyLedgerIntegrity();
  }

  static async exportAuditReportAsync(
    tenantId?: string,
    format: 'json' | 'csv' = 'json'
  ): Promise<string> {
    if (SERVER_BACKEND?.exportAuditReportAsync) {
      return SERVER_BACKEND.exportAuditReportAsync(tenantId, format);
    }
    return this.exportAuditReport(tenantId, format);
  }

  static async flushPendingDurableWrites(): Promise<void> {
    if (SERVER_BACKEND?.flushPendingDurableWrites) {
      await SERVER_BACKEND.flushPendingDurableWrites();
    }
  }

  static clearLedger(): void {
    IN_MEMORY_LEDGER.length = 0;
  }
}
