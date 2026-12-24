import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Pool } from 'pg';
import type { AcquiredDocumentStorageProvider } from './curriculumAcquisitionTypes';

export interface StoredImmutableDocumentResult {
  storageProvider: AcquiredDocumentStorageProvider;
  storageBucket: string | null;
  storageObjectKey: string;
  sha256Checksum: string;
  contentLength: number;
  alreadyExisted: boolean;
}

export interface CurriculumDocumentStorageAdapter {
  readonly provider: AcquiredDocumentStorageProvider;
  readonly bucketName: string | null;
  putImmutableDocument(params: {
    sha256Checksum: string;
    originalFilename: string;
    contentType: string;
    rawBytes: Buffer;
    metadata?: Record<string, string>;
  }): Promise<StoredImmutableDocumentResult>;
  getDocumentBytes(storageObjectKey: string): Promise<Buffer>;
  verifyDocumentChecksum(
    storageObjectKey: string,
    expectedSha256: string,
  ): Promise<{ verified: boolean; actualSha256: string; byteLength: number }>;
  putExtractedText(params: {
    documentId: string;
    rawTextSha256: string;
    extractedText: string;
  }): Promise<{ storageObjectKey: string; byteLength: number }>;
  deleteImmutableDocument(storageObjectKey: string): Promise<never>;
}

function sanitizeFilenameForObjectKey(filename: string): string {
  const base = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, '_');
  const trimmed = base.replace(/^\.+/, '').slice(0, 120);
  return trimmed.length > 0 ? trimmed : 'document.bin';
}

function assertSafeObjectKey(key: string): void {
  if (
    !key ||
    key.includes('..') ||
    key.startsWith('/') ||
    key.includes('\\') ||
    key.includes('\0')
  ) {
    throw new Error(`INVALID_STORAGE_OBJECT_KEY: Rejected unsafe object key "${key}".`);
  }
}

export function buildImmutableDocumentObjectKey(
  prefix: string,
  sha256Checksum: string,
  originalFilename: string,
): string {
  if (!/^[0-9a-f]{64}$/.test(sha256Checksum)) {
    throw new Error(`INVALID_SHA256_CHECKSUM: Expected 64 lowercase hex characters.`);
  }
  const cleanPrefix = prefix.replace(/^\/+|\/+$/g, '');
  const safeName = sanitizeFilenameForObjectKey(originalFilename);
  const key = `${cleanPrefix}/raw/${sha256Checksum}/${safeName}`;
  assertSafeObjectKey(key);
  return key;
}

function encodeObjectPathSegments(objectKey: string): string {
  return objectKey
    .split('/')
    .map(segment => encodeURIComponent(segment))
    .join('/');
}

/**
 * Production immutable object storage adapter backed by Supabase Storage.
 *
 * Architectural Rule:
 * - Supabase is the authoritative central database & storage platform for Curriculum Server.
 * - Google Cloud Storage buckets and Cloud SQL are reserved strictly for standalone school
 *   instances and SCME, and MUST NOT be provisioned for central curriculum artifacts.
 *
 * Uses `x-upsert: false` to enforce write-once create-only immutability and verifies
 * cryptographic SHA-256 integrity on upload, duplicate collision, and read.
 */
export class SupabaseStorageCurriculumDocumentStore implements CurriculumDocumentStorageAdapter {
  readonly provider: AcquiredDocumentStorageProvider = 'supabase_storage';
  readonly bucketName: string;
  private readonly supabaseUrl: string;
  private readonly serviceRoleKey: string;
  private readonly prefix: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: {
    supabaseUrl: string;
    serviceRoleKey: string;
    bucketName?: string;
    prefix?: string;
    fetchImpl?: typeof fetch;
  }) {
    const cleanUrl = options.supabaseUrl.trim().replace(/\/+$/, '');
    if (!cleanUrl.startsWith('https://')) {
      throw new Error(
        'SUPABASE_URL_INVALID: SUPABASE_URL must be an HTTPS URL for Supabase Storage.',
      );
    }
    if (!options.serviceRoleKey || options.serviceRoleKey.trim().length < 16) {
      throw new Error(
        'SUPABASE_SERVICE_ROLE_KEY_REQUIRED: Server-side SUPABASE_SERVICE_ROLE_KEY is required for Supabase Storage.',
      );
    }
    const bucket = (options.bucketName ?? 'central-curriculum-artifacts').trim();
    if (bucket.length < 3 || !/^[a-z0-9][a-z0-9._-]{2,62}$/i.test(bucket)) {
      throw new Error(`SUPABASE_BUCKET_INVALID: Invalid Supabase Storage bucket name "${bucket}".`);
    }
    this.supabaseUrl = cleanUrl;
    this.serviceRoleKey = options.serviceRoleKey.trim();
    this.bucketName = bucket;
    this.prefix = (options.prefix ?? 'nerdc-curriculum').replace(/^\/+|\/+$/g, '');
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  private buildObjectUrl(objectKey: string): string {
    return `${this.supabaseUrl}/storage/v1/object/${encodeURIComponent(this.bucketName)}/${encodeObjectPathSegments(objectKey)}`;
  }

  async putImmutableDocument(params: {
    sha256Checksum: string;
    originalFilename: string;
    contentType: string;
    rawBytes: Buffer;
    metadata?: Record<string, string>;
  }): Promise<StoredImmutableDocumentResult> {
    const computedSha = crypto.createHash('sha256').update(params.rawBytes).digest('hex');
    if (computedSha !== params.sha256Checksum) {
      throw new Error(
        `SHA256_INTEGRITY_MISMATCH: Refusing to store document whose bytes (${computedSha}) do not match declared checksum (${params.sha256Checksum}).`,
      );
    }

    const objectKey = buildImmutableDocumentObjectKey(
      this.prefix,
      params.sha256Checksum,
      params.originalFilename,
    );
    const uploadUrl = this.buildObjectUrl(objectKey);

    const response = await this.fetchImpl(uploadUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.serviceRoleKey}`,
        apikey: this.serviceRoleKey,
        'Content-Type': params.contentType || 'application/octet-stream',
        'x-upsert': 'false',
        'cache-control': 'max-age=31536000, immutable',
      },
      body: new Uint8Array(params.rawBytes),
    });

    if (response.status === 409 || response.status === 400) {
      const errText = await response.text().catch(() => '');
      const isDuplicate =
        response.status === 409 ||
        /already exists|duplicate/i.test(errText);
      if (isDuplicate) {
        const verify = await this.verifyDocumentChecksum(objectKey, params.sha256Checksum);
        if (!verify.verified) {
          throw new Error(
            `IMMUTABLE_OBJECT_CORRUPTION: Existing Supabase Storage object "${objectKey}" failed SHA-256 verification.`,
          );
        }
        return {
          storageProvider: this.provider,
          storageBucket: this.bucketName,
          storageObjectKey: objectKey,
          sha256Checksum: params.sha256Checksum,
          contentLength: params.rawBytes.length,
          alreadyExisted: true,
        };
      }
      throw new Error(
        `SUPABASE_STORAGE_UPLOAD_FAILED: HTTP ${response.status} uploading immutable curriculum document "${objectKey}": ${errText.slice(0, 300)}`,
      );
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(
        `SUPABASE_STORAGE_UPLOAD_FAILED: HTTP ${response.status} uploading immutable curriculum document "${objectKey}": ${errText.slice(0, 300)}`,
      );
    }

    return {
      storageProvider: this.provider,
      storageBucket: this.bucketName,
      storageObjectKey: objectKey,
      sha256Checksum: params.sha256Checksum,
      contentLength: params.rawBytes.length,
      alreadyExisted: false,
    };
  }

  async getDocumentBytes(storageObjectKey: string): Promise<Buffer> {
    assertSafeObjectKey(storageObjectKey);
    const downloadUrl = this.buildObjectUrl(storageObjectKey);
    const response = await this.fetchImpl(downloadUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${this.serviceRoleKey}`,
        apikey: this.serviceRoleKey,
      },
    });

    if (!response.ok) {
      throw new Error(
        `SUPABASE_STORAGE_DOWNLOAD_FAILED: HTTP ${response.status} retrieving "${storageObjectKey}".`,
      );
    }
    const ab = await response.arrayBuffer();
    return Buffer.from(ab);
  }

  async verifyDocumentChecksum(
    storageObjectKey: string,
    expectedSha256: string,
  ): Promise<{ verified: boolean; actualSha256: string; byteLength: number }> {
    const bytes = await this.getDocumentBytes(storageObjectKey);
    const actualSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    return {
      verified: actualSha256 === expectedSha256,
      actualSha256,
      byteLength: bytes.length,
    };
  }

  async putExtractedText(params: {
    documentId: string;
    rawTextSha256: string;
    extractedText: string;
  }): Promise<{ storageObjectKey: string; byteLength: number }> {
    const objectKey = `${this.prefix}/extracted/${sanitizeFilenameForObjectKey(params.documentId)}/${params.rawTextSha256}.txt`;
    assertSafeObjectKey(objectKey);
    const bytes = Buffer.from(params.extractedText, 'utf8');
    const uploadUrl = this.buildObjectUrl(objectKey);

    const response = await this.fetchImpl(uploadUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.serviceRoleKey}`,
        apikey: this.serviceRoleKey,
        'Content-Type': 'text/plain; charset=utf-8',
        'x-upsert': 'false',
      },
      body: new Uint8Array(bytes),
    });

    if (!response.ok && response.status !== 409) {
      const errText = await response.text().catch(() => '');
      if (!(response.status === 400 && /already exists|duplicate/i.test(errText))) {
        throw new Error(
          `SUPABASE_STORAGE_EXTRACTED_TEXT_UPLOAD_FAILED: HTTP ${response.status} uploading "${objectKey}".`,
        );
      }
    }

    return { storageObjectKey: objectKey, byteLength: bytes.length };
  }

  async deleteImmutableDocument(storageObjectKey: string): Promise<never> {
    throw new Error(
      `IMMUTABLE_DOCUMENT_DELETE_FORBIDDEN: Original acquired NERDC document "${storageObjectKey}" cannot be deleted.`,
    );
  }
}

/**
 * Production immutable document store backed directly by Curriculum Server's central
 * Supabase PostgreSQL database (`central_curriculum.curriculum_document_blobs`).
 *
 * Protected by database-level `trg_prevent_curriculum_document_blob_mutation`
 * (BEFORE UPDATE OR DELETE) + Forced RLS so no GCS bucket or external storage
 * provisioning is required for central Curriculum Server.
 */
export class SupabasePostgresBlobCurriculumDocumentStore implements CurriculumDocumentStorageAdapter {
  readonly provider: AcquiredDocumentStorageProvider = 'supabase_postgres';
  readonly bucketName: string = 'central_curriculum.curriculum_document_blobs';
  private readonly pool: Pick<Pool, 'query'>;
  private readonly prefix: string;

  constructor(options: { pool: Pick<Pool, 'query'>; prefix?: string }) {
    this.pool = options.pool;
    this.prefix = (options.prefix ?? 'nerdc-curriculum').replace(/^\/+|\/+$/g, '');
  }

  async putImmutableDocument(params: {
    sha256Checksum: string;
    originalFilename: string;
    contentType: string;
    rawBytes: Buffer;
    metadata?: Record<string, string>;
  }): Promise<StoredImmutableDocumentResult> {
    const computedSha = crypto.createHash('sha256').update(params.rawBytes).digest('hex');
    if (computedSha !== params.sha256Checksum) {
      throw new Error(
        `SHA256_INTEGRITY_MISMATCH: Refusing to store document whose bytes (${computedSha}) do not match declared checksum (${params.sha256Checksum}).`,
      );
    }

    const objectKey = buildImmutableDocumentObjectKey(
      this.prefix,
      params.sha256Checksum,
      params.originalFilename,
    );

    const insertResult = await this.pool.query(
      `INSERT INTO central_curriculum.curriculum_document_blobs (
         storage_object_key,
         sha256_checksum,
         content_type,
         content_length,
         blob_kind,
         raw_bytes,
         metadata
       ) VALUES ($1, $2, $3, $4, 'raw_document', $5, $6::jsonb)
       ON CONFLICT (storage_object_key) DO NOTHING
       RETURNING storage_object_key`,
      [
        objectKey,
        params.sha256Checksum,
        params.contentType || 'application/octet-stream',
        params.rawBytes.length,
        params.rawBytes,
        JSON.stringify(params.metadata ?? {}),
      ],
    );

    const alreadyExisted = (insertResult.rowCount ?? insertResult.rows.length) === 0;
    if (alreadyExisted) {
      const verify = await this.verifyDocumentChecksum(objectKey, params.sha256Checksum);
      if (!verify.verified) {
        throw new Error(
          `IMMUTABLE_OBJECT_CORRUPTION: Existing Supabase PostgreSQL blob "${objectKey}" failed SHA-256 verification.`,
        );
      }
    }

    return {
      storageProvider: this.provider,
      storageBucket: this.bucketName,
      storageObjectKey: objectKey,
      sha256Checksum: params.sha256Checksum,
      contentLength: params.rawBytes.length,
      alreadyExisted,
    };
  }

  async getDocumentBytes(storageObjectKey: string): Promise<Buffer> {
    assertSafeObjectKey(storageObjectKey);
    const res = await this.pool.query(
      `SELECT raw_bytes
       FROM central_curriculum.curriculum_document_blobs
       WHERE storage_object_key = $1`,
      [storageObjectKey],
    );
    const row = res.rows[0] as { raw_bytes?: Buffer | Uint8Array | string } | undefined;
    if (!row || row.raw_bytes === undefined || row.raw_bytes === null) {
      throw new Error(
        `SUPABASE_POSTGRES_BLOB_NOT_FOUND: Curriculum artifact "${storageObjectKey}" was not found.`,
      );
    }
    if (Buffer.isBuffer(row.raw_bytes)) return row.raw_bytes;
    if (row.raw_bytes instanceof Uint8Array) return Buffer.from(row.raw_bytes);
    return Buffer.from(String(row.raw_bytes), 'utf8');
  }

  async verifyDocumentChecksum(
    storageObjectKey: string,
    expectedSha256: string,
  ): Promise<{ verified: boolean; actualSha256: string; byteLength: number }> {
    const bytes = await this.getDocumentBytes(storageObjectKey);
    const actualSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    return {
      verified: actualSha256 === expectedSha256,
      actualSha256,
      byteLength: bytes.length,
    };
  }

  async putExtractedText(params: {
    documentId: string;
    rawTextSha256: string;
    extractedText: string;
  }): Promise<{ storageObjectKey: string; byteLength: number }> {
    const objectKey = `${this.prefix}/extracted/${sanitizeFilenameForObjectKey(params.documentId)}/${params.rawTextSha256}.txt`;
    assertSafeObjectKey(objectKey);
    const bytes = Buffer.from(params.extractedText, 'utf8');
    const sha = crypto.createHash('sha256').update(bytes).digest('hex');

    await this.pool.query(
      `INSERT INTO central_curriculum.curriculum_document_blobs (
         storage_object_key,
         sha256_checksum,
         content_type,
         content_length,
         blob_kind,
         raw_bytes,
         metadata
       ) VALUES ($1, $2, 'text/plain; charset=utf-8', $3, 'extracted_text', $4, $5::jsonb)
       ON CONFLICT (storage_object_key) DO NOTHING`,
      [
        objectKey,
        sha,
        bytes.length,
        bytes,
        JSON.stringify({ documentId: params.documentId }),
      ],
    );

    return { storageObjectKey: objectKey, byteLength: bytes.length };
  }

  async deleteImmutableDocument(storageObjectKey: string): Promise<never> {
    throw new Error(
      `IMMUTABLE_DOCUMENT_DELETE_FORBIDDEN: Original acquired NERDC document "${storageObjectKey}" cannot be deleted.`,
    );
  }
}

/**
 * Local dev/test immutable object store.
 * STRICTLY BLOCKED in production (`NODE_ENV === 'production'`).
 */
export class LocalDevTestCurriculumDocumentStore implements CurriculumDocumentStorageAdapter {
  readonly provider: AcquiredDocumentStorageProvider = 'local_dev_test';
  readonly bucketName: string | null = null;
  private readonly rootDir: string;
  private readonly prefix: string;

  constructor(options: { rootDir?: string; prefix?: string } = {}) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'PRODUCTION_SUPABASE_STORAGE_REQUIRED: LocalDevTestCurriculumDocumentStore is forbidden in production. Use Supabase PostgreSQL or Supabase Storage.',
      );
    }
    this.rootDir = path.resolve(
      options.rootDir ?? path.join(os.tmpdir(), 'curriculum-server-nerdc-artifacts'),
    );
    this.prefix = (options.prefix ?? 'nerdc-curriculum').replace(/^\/+|\/+$/g, '');
  }

  private resolveSafePath(objectKey: string): string {
    assertSafeObjectKey(objectKey);
    const target = path.resolve(this.rootDir, objectKey);
    if (!target.startsWith(`${this.rootDir}${path.sep}`)) {
      throw new Error(`STORAGE_PATH_TRAVERSAL_BLOCKED: "${objectKey}" escaped storage root.`);
    }
    return target;
  }

  async putImmutableDocument(params: {
    sha256Checksum: string;
    originalFilename: string;
    contentType: string;
    rawBytes: Buffer;
    metadata?: Record<string, string>;
  }): Promise<StoredImmutableDocumentResult> {
    const computedSha = crypto.createHash('sha256').update(params.rawBytes).digest('hex');
    if (computedSha !== params.sha256Checksum) {
      throw new Error(
        `SHA256_INTEGRITY_MISMATCH: Declared checksum ${params.sha256Checksum} does not match actual ${computedSha}.`,
      );
    }

    const objectKey = buildImmutableDocumentObjectKey(
      this.prefix,
      params.sha256Checksum,
      params.originalFilename,
    );
    const fullPath = this.resolveSafePath(objectKey);
    await fs.mkdir(path.dirname(fullPath), { recursive: true });

    try {
      // 'wx' enforces exclusive create-only immutability (never overwrites existing file)
      await fs.writeFile(fullPath, params.rawBytes, { flag: 'wx' });
      return {
        storageProvider: this.provider,
        storageBucket: null,
        storageObjectKey: objectKey,
        sha256Checksum: params.sha256Checksum,
        contentLength: params.rawBytes.length,
        alreadyExisted: false,
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
        const verification = await this.verifyDocumentChecksum(objectKey, params.sha256Checksum);
        if (!verification.verified) {
          throw new Error(
            `IMMUTABLE_OBJECT_CORRUPTION: Existing artifact "${objectKey}" failed SHA-256 integrity verification.`,
          );
        }
        return {
          storageProvider: this.provider,
          storageBucket: null,
          storageObjectKey: objectKey,
          sha256Checksum: params.sha256Checksum,
          contentLength: params.rawBytes.length,
          alreadyExisted: true,
        };
      }
      throw err;
    }
  }

  async getDocumentBytes(storageObjectKey: string): Promise<Buffer> {
    const fullPath = this.resolveSafePath(storageObjectKey);
    return fs.readFile(fullPath);
  }

  async verifyDocumentChecksum(
    storageObjectKey: string,
    expectedSha256: string,
  ): Promise<{ verified: boolean; actualSha256: string; byteLength: number }> {
    const bytes = await this.getDocumentBytes(storageObjectKey);
    const actualSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    return {
      verified: actualSha256 === expectedSha256,
      actualSha256,
      byteLength: bytes.length,
    };
  }

  async putExtractedText(params: {
    documentId: string;
    rawTextSha256: string;
    extractedText: string;
  }): Promise<{ storageObjectKey: string; byteLength: number }> {
    const objectKey = `${this.prefix}/extracted/${sanitizeFilenameForObjectKey(params.documentId)}/${params.rawTextSha256}.txt`;
    const fullPath = this.resolveSafePath(objectKey);
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    const bytes = Buffer.from(params.extractedText, 'utf8');
    try {
      await fs.writeFile(fullPath, bytes, { flag: 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        throw err;
      }
    }
    return { storageObjectKey: objectKey, byteLength: bytes.length };
  }

  async deleteImmutableDocument(storageObjectKey: string): Promise<never> {
    throw new Error(
      `IMMUTABLE_DOCUMENT_DELETE_FORBIDDEN: Original acquired NERDC document "${storageObjectKey}" cannot be deleted.`,
    );
  }
}

export function createCurriculumDocumentStoreFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: { pool?: Pick<Pool, 'query'>; fetchImpl?: typeof fetch } = {},
): CurriculumDocumentStorageAdapter {
  // Architectural Policy Guard:
  // Supabase is the central database/storage authority for Curriculum Server.
  // Google Cloud Storage buckets and Cloud SQL are reserved strictly for standalone
  // school instances and SCME — NEVER for central curriculum acquisition artifacts.
  if (
    (env.CURRICULUM_ARTIFACTS_GCS_BUCKET && env.CURRICULUM_ARTIFACTS_GCS_BUCKET.trim().length > 0) ||
    (env.CENTRAL_CURRICULUM_GCS_BUCKET && env.CENTRAL_CURRICULUM_GCS_BUCKET.trim().length > 0)
  ) {
    throw new Error(
      'CENTRAL_CURRICULUM_GCS_FORBIDDEN: Google Cloud Storage buckets are not allowed for central Curriculum Server curriculum artifacts. Supabase is the central database/storage authority (Cloud SQL and GCS provisioning are strictly for standalone school instances and SCME).',
    );
  }

  const prefix = (
    env.CURRICULUM_ARTIFACTS_STORAGE_PREFIX ||
    'nerdc-curriculum'
  ).trim();
  const mode = (env.CURRICULUM_ARTIFACTS_STORAGE_MODE || '').trim().toLowerCase();
  const supabaseUrl = (env.SUPABASE_URL || '').trim();
  const supabaseServiceRoleKey = (env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const supabaseBucket = (
    env.CURRICULUM_ARTIFACTS_SUPABASE_BUCKET ||
    'central-curriculum-artifacts'
  ).trim();

  if (
    mode !== 'supabase_postgres' &&
    supabaseUrl.length > 0 &&
    supabaseServiceRoleKey.length > 0
  ) {
    return new SupabaseStorageCurriculumDocumentStore({
      supabaseUrl,
      serviceRoleKey: supabaseServiceRoleKey,
      bucketName: supabaseBucket,
      prefix,
      fetchImpl: options.fetchImpl,
    });
  }

  if (options.pool) {
    return new SupabasePostgresBlobCurriculumDocumentStore({
      pool: options.pool,
      prefix,
    });
  }

  if (env.NODE_ENV === 'production') {
    throw new Error(
      'PRODUCTION_SUPABASE_STORAGE_REQUIRED: Central Curriculum Server requires Supabase PostgreSQL (pool) or Supabase Storage (SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY + CURRICULUM_ARTIFACTS_SUPABASE_BUCKET) in production. Local filesystem storage and GCS buckets are forbidden.',
    );
  }

  return new LocalDevTestCurriculumDocumentStore({ prefix });
}
