import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { GoogleAuth } from 'google-auth-library';

export type TextbookStorageProviderKind = 'local_durable' | 'google_cloud_storage';

export interface StoredMediaArtifact {
  storageProvider: TextbookStorageProviderKind;
  storageBucket?: string | null;
  storageKey: string;
  checksumSha256: string;
  bytesSize: number;
  editionVersion?: string | null;
  immutableLocked?: boolean;
}

export interface StorageWriteOptions {
  editionVersion?: string | null;
  immutable?: boolean;
  contentType?: string;
  actor?: string;
  correlationId?: string | null;
}

export interface StorageDeleteOptions {
  allowImmutableOverride?: boolean;
  actor?: string;
  correlationId?: string | null;
}

export interface StorageAuditEvent {
  storageProvider: TextbookStorageProviderKind;
  storageBucket?: string | null;
  storageKey: string;
  operation: 'write' | 'read' | 'delete' | 'signed_url' | 'integrity_check' | 'publish_lock';
  outcome: 'success' | 'failure';
  checksumSha256?: string | null;
  bytesSize?: number | null;
  actor: string;
  errorCode?: string | null;
  correlationId?: string | null;
  recordedAt: string;
}

export type StorageAuditHook = (event: StorageAuditEvent) => void | Promise<void>;

export interface TextbookStorageProvider {
  readonly providerName: TextbookStorageProviderKind;
  readonly bucketName?: string | null;
  writeMedia(
    textbookId: string,
    fileName: string,
    content: Buffer,
    options?: StorageWriteOptions
  ): Promise<StoredMediaArtifact>;
  readMedia(storageKey: string, expectedChecksumSha256?: string): Promise<Buffer>;
  deleteMedia(storageKey: string, options?: StorageDeleteOptions): Promise<boolean>;
  verifyIntegrity(storageKey: string, expectedChecksumSha256: string): Promise<boolean>;
  getSignedReadUrl?(storageKey: string, ttlSeconds?: number): Promise<{ url: string; expiresAt: string }>;
}

const SAFE_SEGMENT = /^[a-zA-Z0-9._-]+$/;

function sanitizeSegment(input: string, fallback: string): string {
  const cleaned = input.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^\.+/, '').slice(0, 100);
  return cleaned && SAFE_SEGMENT.test(cleaned) ? cleaned : fallback;
}

export function validateStorageKey(storageKey: string): string[] {
  if (!storageKey || typeof storageKey !== 'string') {
    throw new Error('INVALID_STORAGE_KEY');
  }
  const normalized = storageKey.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.includes('..') || normalized.includes('\u0000')) {
    throw new Error('INVALID_STORAGE_KEY');
  }
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length < 2 || parts.some(p => p === '.' || p === '..' || !SAFE_SEGMENT.test(p))) {
    throw new Error('INVALID_STORAGE_KEY');
  }
  return parts;
}

export function isImmutablePublishedStorageKey(storageKey: string): boolean {
  return storageKey.startsWith('published/') || storageKey.includes('/published/');
}

function buildObjectKey(
  textbookId: string,
  fileName: string,
  options?: StorageWriteOptions
): string {
  const safeBookId = sanitizeSegment(textbookId, 'textbook');
  const safeName = sanitizeSegment(path.basename(fileName), 'asset.bin');
  const timestamp = Date.now();
  const nonce = crypto.randomBytes(4).toString('hex');

  if (options?.immutable && options.editionVersion) {
    const safeVersion = sanitizeSegment(options.editionVersion, 'v1');
    return `published/${safeBookId}/${safeVersion}/${timestamp}-${nonce}-${safeName}`;
  }
  if (options?.editionVersion) {
    const safeVersion = sanitizeSegment(options.editionVersion, 'draft');
    return `drafts/${safeBookId}/${safeVersion}/${timestamp}-${nonce}-${safeName}`;
  }
  return `${safeBookId}/${timestamp}-${safeName}`;
}

/**
 * Durable private filesystem storage provider for central textbook media assets
 * (development and automated test runtime).
 * Enforces strict path traversal protection, atomic write-and-rename, SHA-256 verification,
 * and immutability protection for published edition assets.
 */
export class CentralTextbookStorageProvider implements TextbookStorageProvider {
  readonly providerName: TextbookStorageProviderKind = 'local_durable';
  readonly bucketName = null;
  private readonly baseDir: string;
  private readonly onAudit?: StorageAuditHook;

  constructor(baseDir?: string, options?: { onAudit?: StorageAuditHook }) {
    this.baseDir = path.resolve(
      baseDir || process.env.CENTRAL_TEXTBOOK_MEDIA_DIR || path.join(process.cwd(), '.data', 'central-textbook-media')
    );
    this.onAudit = options?.onAudit;
  }

  private async emitAudit(event: Omit<StorageAuditEvent, 'storageProvider' | 'storageBucket' | 'recordedAt'>): Promise<void> {
    if (!this.onAudit) return;
    try {
      await this.onAudit({
        ...event,
        storageProvider: this.providerName,
        storageBucket: null,
        recordedAt: new Date().toISOString()
      });
    } catch {
      // Never allow audit telemetry failure to corrupt storage I/O
    }
  }

  private resolveSafePath(storageKey: string): string {
    const parts = validateStorageKey(storageKey);
    const resolved = path.resolve(this.baseDir, ...parts);
    const relative = path.relative(this.baseDir, resolved);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('STORAGE_PATH_TRAVERSAL_REJECTED');
    }
    return resolved;
  }

  async writeMedia(
    textbookId: string,
    fileName: string,
    content: Buffer,
    options?: StorageWriteOptions
  ): Promise<StoredMediaArtifact> {
    if (!Buffer.isBuffer(content) || content.length === 0) {
      throw new Error('EMPTY_MEDIA_BUFFER');
    }
    const storageKey = buildObjectKey(textbookId, fileName, options);
    const targetPath = this.resolveSafePath(storageKey);

    if (options?.immutable) {
      try {
        await fs.access(targetPath);
        await this.emitAudit({
          storageKey,
          operation: 'write',
          outcome: 'failure',
          actor: options.actor || 'system',
          errorCode: 'IMMUTABLE_ASSET_OVERWRITE_BLOCKED',
          correlationId: options.correlationId || null
        });
        throw new Error('IMMUTABLE_ASSET_OVERWRITE_BLOCKED');
      } catch (err) {
        if (err instanceof Error && err.message === 'IMMUTABLE_ASSET_OVERWRITE_BLOCKED') {
          throw err;
        }
      }
    }

    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    const tempPath = `${targetPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const checksumSha256 = crypto.createHash('sha256').update(content).digest('hex');

    try {
      await fs.writeFile(tempPath, content, { mode: 0o600 });
      // Post-write verification before atomic publish
      const written = await fs.readFile(tempPath);
      const writtenHash = crypto.createHash('sha256').update(written).digest('hex');
      if (writtenHash !== checksumSha256) {
        throw new Error('TEXTBOOK_MEDIA_WRITE_CHECKSUM_MISMATCH');
      }
      await fs.rename(tempPath, targetPath);
    } catch (err) {
      await fs.unlink(tempPath).catch(() => {});
      await this.emitAudit({
        storageKey,
        operation: 'write',
        outcome: 'failure',
        checksumSha256,
        bytesSize: content.length,
        actor: options?.actor || 'system',
        errorCode: err instanceof Error ? err.message : 'STORAGE_WRITE_FAILED',
        correlationId: options?.correlationId || null
      });
      throw err;
    }

    await this.emitAudit({
      storageKey,
      operation: 'write',
      outcome: 'success',
      checksumSha256,
      bytesSize: content.length,
      actor: options?.actor || 'system',
      correlationId: options?.correlationId || null
    });

    return {
      storageProvider: 'local_durable',
      storageBucket: null,
      storageKey,
      checksumSha256,
      bytesSize: content.length,
      editionVersion: options?.editionVersion || null,
      immutableLocked: Boolean(options?.immutable)
    };
  }

  async readMedia(storageKey: string, expectedChecksumSha256?: string): Promise<Buffer> {
    const targetPath = this.resolveSafePath(storageKey);
    const buffer = await fs.readFile(targetPath);
    if (expectedChecksumSha256) {
      const actual = crypto.createHash('sha256').update(buffer).digest('hex');
      if (actual !== expectedChecksumSha256) {
        await this.emitAudit({
          storageKey,
          operation: 'read',
          outcome: 'failure',
          checksumSha256: actual,
          bytesSize: buffer.length,
          actor: 'system',
          errorCode: 'TEXTBOOK_MEDIA_CHECKSUM_MISMATCH'
        });
        throw new Error('TEXTBOOK_MEDIA_CHECKSUM_MISMATCH');
      }
    }
    await this.emitAudit({
      storageKey,
      operation: 'read',
      outcome: 'success',
      checksumSha256: expectedChecksumSha256 || null,
      bytesSize: buffer.length,
      actor: 'system'
    });
    return buffer;
  }

  async verifyIntegrity(storageKey: string, expectedChecksumSha256: string): Promise<boolean> {
    try {
      await this.readMedia(storageKey, expectedChecksumSha256);
      return true;
    } catch {
      return false;
    }
  }

  async deleteMedia(storageKey: string, options?: StorageDeleteOptions): Promise<boolean> {
    const targetPath = this.resolveSafePath(storageKey);
    if (isImmutablePublishedStorageKey(storageKey) && !options?.allowImmutableOverride) {
      await this.emitAudit({
        storageKey,
        operation: 'delete',
        outcome: 'failure',
        actor: options?.actor || 'system',
        errorCode: 'IMMUTABLE_ASSET_DELETE_BLOCKED',
        correlationId: options?.correlationId || null
      });
      throw new Error('IMMUTABLE_ASSET_DELETE_BLOCKED');
    }
    try {
      await fs.unlink(targetPath);
      await this.emitAudit({
        storageKey,
        operation: 'delete',
        outcome: 'success',
        actor: options?.actor || 'system',
        correlationId: options?.correlationId || null
      });
      return true;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
      throw err;
    }
  }
}

export interface GcsTextbookStorageConfig {
  bucketName: string;
  keyPrefix?: string;
  signingServiceAccountEmail?: string;
  signedUrlSigner?: (bucket: string, objectName: string, ttlSeconds: number) => Promise<string>;
  tokenProvider?: () => Promise<string>;
  fetchImpl?: typeof fetch;
  onAudit?: StorageAuditHook;
}

/**
 * Production-grade Google Cloud Storage provider for Central Textbook media assets.
 *
 * Security & durability properties:
 * - Authenticates via Application Default Credentials (ADC) / attached runtime Service Account
 *   (no long-lived service account key JSON files, no static secrets).
 * - Never makes buckets or objects publicly writable or publicly readable (private uniform bucket access).
 * - Enforces path traversal rejection, SHA-256 verification on upload & download,
 *   `ifGenerationMatch=0` overwrite protection for immutable published editions,
 *   cleanup of partial uploads on integrity failure, keyless IAM signBlob V4 signed URLs,
 *   and structured audit hooks.
 */
export class GoogleCloudTextbookStorageProvider implements TextbookStorageProvider {
  readonly providerName: TextbookStorageProviderKind = 'google_cloud_storage';
  readonly bucketName: string;
  private readonly keyPrefix: string;
  private readonly signingServiceAccountEmail?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly tokenProvider?: () => Promise<string>;
  private readonly signedUrlSigner?: (bucket: string, objectName: string, ttlSeconds: number) => Promise<string>;
  private readonly onAudit?: StorageAuditHook;
  private googleAuth: GoogleAuth | null = null;

  constructor(config: GcsTextbookStorageConfig) {
    const bucket = (config.bucketName || '').trim();
    if (!bucket || !/^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/.test(bucket)) {
      throw new Error('INVALID_GCS_BUCKET_NAME');
    }
    this.bucketName = bucket;
    this.keyPrefix = (config.keyPrefix || 'central-textbooks').replace(/^\/+|\/+$/g, '');
    this.signingServiceAccountEmail = config.signingServiceAccountEmail?.trim() || undefined;
    this.fetchImpl = config.fetchImpl || globalThis.fetch.bind(globalThis);
    this.tokenProvider = config.tokenProvider;
    this.signedUrlSigner = config.signedUrlSigner;
    this.onAudit = config.onAudit;
  }

  private async getAccessToken(): Promise<string> {
    if (this.tokenProvider) {
      const token = await this.tokenProvider();
      if (!token) throw new Error('GCS_AUTH_TOKEN_UNAVAILABLE');
      return token;
    }
    if (!this.googleAuth) {
      this.googleAuth = new GoogleAuth({
        scopes: [
          'https://www.googleapis.com/auth/devstorage.read_write',
          'https://www.googleapis.com/auth/iam'
        ]
      });
    }
    const client = await this.googleAuth.getClient();
    const tokenResp = await client.getAccessToken();
    const token = typeof tokenResp === 'string' ? tokenResp : tokenResp?.token;
    if (!token) {
      throw new Error('GCS_AUTH_TOKEN_UNAVAILABLE');
    }
    return token;
  }

  private toFullObjectName(storageKey: string): string {
    const parts = validateStorageKey(storageKey);
    const normalized = parts.join('/');
    return this.keyPrefix ? `${this.keyPrefix}/${normalized}` : normalized;
  }

  private async emitAudit(event: Omit<StorageAuditEvent, 'storageProvider' | 'storageBucket' | 'recordedAt'>): Promise<void> {
    if (!this.onAudit) return;
    try {
      await this.onAudit({
        ...event,
        storageProvider: this.providerName,
        storageBucket: this.bucketName,
        recordedAt: new Date().toISOString()
      });
    } catch {
      // Never fail storage operation on telemetry listener error
    }
  }

  async writeMedia(
    textbookId: string,
    fileName: string,
    content: Buffer,
    options?: StorageWriteOptions
  ): Promise<StoredMediaArtifact> {
    if (!Buffer.isBuffer(content) || content.length === 0) {
      throw new Error('EMPTY_MEDIA_BUFFER');
    }

    const storageKey = buildObjectKey(textbookId, fileName, options);
    const objectName = this.toFullObjectName(storageKey);
    const checksumSha256 = crypto.createHash('sha256').update(content).digest('hex');
    const md5Base64 = crypto.createHash('md5').update(content).digest('base64');
    const token = await this.getAccessToken();

    const params = new URLSearchParams({
      uploadType: 'media',
      name: objectName
    });
    // Enforce atomic create-only (never overwrite an existing immutable published edition object)
    if (options?.immutable) {
      params.set('ifGenerationMatch', '0');
    }

    const uploadUrl = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(this.bucketName)}/o?${params.toString()}`;
    const response = await this.fetchImpl(uploadUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': options?.contentType || 'application/octet-stream',
        'Content-Length': String(content.length),
        'x-goog-meta-sha256': checksumSha256,
        'x-goog-meta-immutable': options?.immutable ? 'true' : 'false'
      },
      body: new Uint8Array(content)
    });

    if (response.status === 412 && options?.immutable) {
      await this.emitAudit({
        storageKey,
        operation: 'write',
        outcome: 'failure',
        checksumSha256,
        bytesSize: content.length,
        actor: options.actor || 'system',
        errorCode: 'IMMUTABLE_ASSET_OVERWRITE_BLOCKED',
        correlationId: options.correlationId || null
      });
      throw new Error('IMMUTABLE_ASSET_OVERWRITE_BLOCKED');
    }

    if (!response.ok) {
      const code = `GCS_UPLOAD_FAILED_${response.status}`;
      await this.emitAudit({
        storageKey,
        operation: 'write',
        outcome: 'failure',
        checksumSha256,
        bytesSize: content.length,
        actor: options?.actor || 'system',
        errorCode: code,
        correlationId: options?.correlationId || null
      });
      throw new Error(code);
    }

    const meta = (await response.json().catch(() => ({}))) as {
      md5Hash?: string;
      size?: string | number;
      metadata?: Record<string, string>;
    };

    // Verify server-reported MD5 or size integrity; clean up partial/corrupted upload on mismatch
    const sizeMismatch = meta.size !== undefined && Number(meta.size) !== content.length;
    const md5Mismatch = typeof meta.md5Hash === 'string' && meta.md5Hash !== md5Base64;
    if (sizeMismatch || md5Mismatch) {
      await this.deleteMedia(storageKey, { allowImmutableOverride: true, actor: options?.actor || 'system' }).catch(() => {});
      await this.emitAudit({
        storageKey,
        operation: 'write',
        outcome: 'failure',
        checksumSha256,
        bytesSize: content.length,
        actor: options?.actor || 'system',
        errorCode: 'TEXTBOOK_MEDIA_WRITE_CHECKSUM_MISMATCH',
        correlationId: options?.correlationId || null
      });
      throw new Error('TEXTBOOK_MEDIA_WRITE_CHECKSUM_MISMATCH');
    }

    await this.emitAudit({
      storageKey,
      operation: 'write',
      outcome: 'success',
      checksumSha256,
      bytesSize: content.length,
      actor: options?.actor || 'system',
      correlationId: options?.correlationId || null
    });

    return {
      storageProvider: 'google_cloud_storage',
      storageBucket: this.bucketName,
      storageKey,
      checksumSha256,
      bytesSize: content.length,
      editionVersion: options?.editionVersion || null,
      immutableLocked: Boolean(options?.immutable)
    };
  }

  async readMedia(storageKey: string, expectedChecksumSha256?: string): Promise<Buffer> {
    const objectName = this.toFullObjectName(storageKey);
    const token = await this.getAccessToken();
    const downloadUrl = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(this.bucketName)}/o/${encodeURIComponent(objectName)}?alt=media`;

    const response = await this.fetchImpl(downloadUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`
      }
    });

    if (response.status === 404) {
      await this.emitAudit({
        storageKey,
        operation: 'read',
        outcome: 'failure',
        actor: 'system',
        errorCode: 'GCS_OBJECT_NOT_FOUND'
      });
      throw new Error('GCS_OBJECT_NOT_FOUND');
    }
    if (!response.ok) {
      const code = `GCS_DOWNLOAD_FAILED_${response.status}`;
      await this.emitAudit({
        storageKey,
        operation: 'read',
        outcome: 'failure',
        actor: 'system',
        errorCode: code
      });
      throw new Error(code);
    }

    const arrayBuf = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuf);
    if (expectedChecksumSha256) {
      const actual = crypto.createHash('sha256').update(buffer).digest('hex');
      if (actual !== expectedChecksumSha256) {
        await this.emitAudit({
          storageKey,
          operation: 'read',
          outcome: 'failure',
          checksumSha256: actual,
          bytesSize: buffer.length,
          actor: 'system',
          errorCode: 'TEXTBOOK_MEDIA_CHECKSUM_MISMATCH'
        });
        throw new Error('TEXTBOOK_MEDIA_CHECKSUM_MISMATCH');
      }
    }

    await this.emitAudit({
      storageKey,
      operation: 'read',
      outcome: 'success',
      checksumSha256: expectedChecksumSha256 || null,
      bytesSize: buffer.length,
      actor: 'system'
    });

    return buffer;
  }

  async verifyIntegrity(storageKey: string, expectedChecksumSha256: string): Promise<boolean> {
    try {
      await this.readMedia(storageKey, expectedChecksumSha256);
      return true;
    } catch {
      return false;
    }
  }

  async deleteMedia(storageKey: string, options?: StorageDeleteOptions): Promise<boolean> {
    const objectName = this.toFullObjectName(storageKey);
    if (isImmutablePublishedStorageKey(storageKey) && !options?.allowImmutableOverride) {
      await this.emitAudit({
        storageKey,
        operation: 'delete',
        outcome: 'failure',
        actor: options?.actor || 'system',
        errorCode: 'IMMUTABLE_ASSET_DELETE_BLOCKED',
        correlationId: options?.correlationId || null
      });
      throw new Error('IMMUTABLE_ASSET_DELETE_BLOCKED');
    }

    const token = await this.getAccessToken();
    const deleteUrl = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(this.bucketName)}/o/${encodeURIComponent(objectName)}`;
    const response = await this.fetchImpl(deleteUrl, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${token}`
      }
    });

    if (response.status === 404) return false;
    if (!response.ok) {
      const code = `GCS_DELETE_FAILED_${response.status}`;
      await this.emitAudit({
        storageKey,
        operation: 'delete',
        outcome: 'failure',
        actor: options?.actor || 'system',
        errorCode: code,
        correlationId: options?.correlationId || null
      });
      throw new Error(code);
    }

    await this.emitAudit({
      storageKey,
      operation: 'delete',
      outcome: 'success',
      actor: options?.actor || 'system',
      correlationId: options?.correlationId || null
    });
    return true;
  }

  private async signV4ReadUrlWithIamCredentials(
    objectName: string,
    boundedTtl: number
  ): Promise<string> {
    const saEmail = this.signingServiceAccountEmail;
    if (!saEmail) {
      throw new Error('SIGNED_URL_SIGNER_NOT_CONFIGURED');
    }

    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const datestamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`;
    const amzDate = `${datestamp}T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`;
    const credentialScope = `${datestamp}/auto/storage/goog4_request`;
    const credential = `${saEmail}/${credentialScope}`;

    const encodePathSegment = (seg: string) =>
      encodeURIComponent(seg).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    const canonicalUri = `/${encodePathSegment(this.bucketName)}/${objectName
      .split('/')
      .map(encodePathSegment)
      .join('/')}`;

    const queryPairs: Array<[string, string]> = [
      ['X-Goog-Algorithm', 'GOOG4-RSA-SHA256'],
      ['X-Goog-Credential', credential],
      ['X-Goog-Date', amzDate],
      ['X-Goog-Expires', String(boundedTtl)],
      ['X-Goog-SignedHeaders', 'host']
    ];
    queryPairs.sort((a, b) => a[0].localeCompare(b[0]));

    const canonicalQueryString = queryPairs
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&');
    const canonicalHeaders = 'host:storage.googleapis.com\n';
    const signedHeaders = 'host';
    const canonicalRequest = [
      'GET',
      canonicalUri,
      canonicalQueryString,
      canonicalHeaders,
      signedHeaders,
      'UNSIGNED-PAYLOAD'
    ].join('\n');

    const canonicalRequestHash = crypto.createHash('sha256').update(canonicalRequest, 'utf8').digest('hex');
    const stringToSign = [
      'GOOG4-RSA-SHA256',
      amzDate,
      credentialScope,
      canonicalRequestHash
    ].join('\n');

    const token = await this.getAccessToken();
    const signUrl = `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(saEmail)}:signBlob`;
    const signResp = await this.fetchImpl(signUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        payload: Buffer.from(stringToSign, 'utf8').toString('base64')
      })
    });

    if (!signResp.ok) {
      throw new Error(`GCS_IAM_SIGNBLOB_FAILED_${signResp.status}`);
    }
    const signJson = (await signResp.json().catch(() => ({}))) as { signedBlob?: string };
    if (!signJson.signedBlob) {
      throw new Error('GCS_IAM_SIGNBLOB_EMPTY');
    }
    const signatureHex = Buffer.from(signJson.signedBlob, 'base64').toString('hex');
    return `https://storage.googleapis.com${canonicalUri}?${canonicalQueryString}&X-Goog-Signature=${signatureHex}`;
  }

  async getSignedReadUrl(
    storageKey: string,
    ttlSeconds = 900
  ): Promise<{ url: string; expiresAt: string }> {
    const objectName = this.toFullObjectName(storageKey);
    const boundedTtl = Math.max(60, Math.min(3600, Math.round(ttlSeconds)));
    let url: string;
    try {
      if (this.signedUrlSigner) {
        url = await this.signedUrlSigner(this.bucketName, objectName, boundedTtl);
      } else {
        url = await this.signV4ReadUrlWithIamCredentials(objectName, boundedTtl);
      }
    } catch (err) {
      const code = err instanceof Error ? err.message : 'SIGNED_URL_GENERATION_FAILED';
      await this.emitAudit({
        storageKey,
        operation: 'signed_url',
        outcome: 'failure',
        actor: 'system',
        errorCode: code
      });
      throw err;
    }
    const expiresAt = new Date(Date.now() + boundedTtl * 1000).toISOString();
    await this.emitAudit({
      storageKey,
      operation: 'signed_url',
      outcome: 'success',
      actor: 'system'
    });
    return { url, expiresAt };
  }
}

export function createTextbookStorageProvider(
  env: NodeJS.ProcessEnv = process.env,
  options?: { onAudit?: StorageAuditHook; baseDir?: string }
): TextbookStorageProvider {
  const configuredProvider = (env.TEXTBOOK_STORAGE_PROVIDER || '').trim().toLowerCase();
  const gcsBucket = (env.CENTRAL_TEXTBOOK_GCS_BUCKET || env.GCS_TEXTBOOK_BUCKET || '').trim();
  const isProd = (env.NODE_ENV || '').toLowerCase() === 'production';

  if (configuredProvider === 'google_cloud_storage' || gcsBucket) {
    if (!gcsBucket) {
      throw new Error('GCS_BUCKET_REQUIRED_WHEN_GCS_PROVIDER_SELECTED');
    }
    return new GoogleCloudTextbookStorageProvider({
      bucketName: gcsBucket,
      keyPrefix: env.CENTRAL_TEXTBOOK_GCS_PREFIX || 'central-textbooks',
      signingServiceAccountEmail:
        env.TEXTBOOK_GCS_SIGNING_SERVICE_ACCOUNT || env.GOOGLE_CLOUD_RUNTIME_SERVICE_ACCOUNT || undefined,
      onAudit: options?.onAudit
    });
  }

  if (isProd && configuredProvider && configuredProvider !== 'local_durable') {
    throw new Error(`UNSUPPORTED_TEXTBOOK_STORAGE_PROVIDER:${configuredProvider}`);
  }

  return new CentralTextbookStorageProvider(options?.baseDir || env.CENTRAL_TEXTBOOK_MEDIA_DIR, {
    onAudit: options?.onAudit
  });
}
