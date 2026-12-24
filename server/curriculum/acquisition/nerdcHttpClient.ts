import crypto from 'node:crypto';
import path from 'node:path';
import type { AcquiredDocumentFormat } from './curriculumAcquisitionTypes';
import {
  assertOfficialNerdcUrl,
  isNerdcLoginGateUrl,
  type OfficialUrlValidationOptions,
} from './nerdcSourceRegistry';

export const ALLOWED_CURRICULUM_CONTENT_TYPES: readonly string[] = [
  'text/html',
  'application/xhtml+xml',
  'application/pdf',
  'application/json',
  'application/xml',
  'text/xml',
  'text/plain',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/msword',
  'application/octet-stream', // Validated against magic bytes/extension below
] as const;

export interface NerdcHttpClientOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxRetries?: number;
  baseBackoffMs?: number;
  minDelayBetweenHostRequestsMs?: number;
  maxRedirects?: number;
  maxBytes?: number;
  userAgent?: string;
  urlValidationOptions?: OfficialUrlValidationOptions;
}

export interface NerdcHttpDownloadResult {
  originalUrl: string;
  finalResolvedUrl: string;
  httpStatus: number;
  contentType: string;
  contentLength: number;
  sha256Checksum: string;
  documentFormat: AcquiredDocumentFormat;
  originalFilename: string;
  rawBytes: Buffer;
  etag: string | null;
  lastModified: string | null;
  retrievedAt: string;
  redirectChain: string[];
  authRequired: boolean;
  rateLimited: boolean;
}

export class NerdcHttpRetrievalError extends Error {
  readonly code:
    | 'NERDC_URL_REJECTED'
    | 'NERDC_HTTP_TIMEOUT'
    | 'NERDC_HTTP_NETWORK_ERROR'
    | 'NERDC_HTTP_STATUS_ERROR'
    | 'NERDC_AUTH_REQUIRED'
    | 'NERDC_RATE_LIMITED'
    | 'NERDC_TOO_MANY_REDIRECTS'
    | 'NERDC_CONTENT_TYPE_REJECTED'
    | 'NERDC_DOCUMENT_TOO_LARGE'
    | 'NERDC_EMPTY_RESPONSE';
  readonly httpStatus?: number;
  readonly finalUrl?: string;

  constructor(
    code: NerdcHttpRetrievalError['code'],
    message: string,
    extra?: { httpStatus?: number; finalUrl?: string },
  ) {
    super(message);
    this.name = 'NerdcHttpRetrievalError';
    this.code = code;
    this.httpStatus = extra?.httpStatus;
    this.finalUrl = extra?.finalUrl;
  }
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeMimeType(headerValue: string | null): string {
  if (!headerValue) return 'application/octet-stream';
  return headerValue.split(';')[0].trim().toLowerCase();
}

export function detectDocumentFormat(
  contentType: string,
  resolvedUrl: string,
  rawBytes: Buffer,
): AcquiredDocumentFormat {
  const mime = normalizeMimeType(contentType);
  const urlLower = resolvedUrl.toLowerCase();

  // Check magic bytes first for PDF/ZIP(DOCX)
  if (rawBytes.length >= 5 && rawBytes.subarray(0, 5).toString('ascii') === '%PDF-') {
    return 'pdf';
  }
  if (
    rawBytes.length >= 4 &&
    rawBytes[0] === 0x50 &&
    rawBytes[1] === 0x4b &&
    rawBytes[2] === 0x03 &&
    rawBytes[3] === 0x04 &&
    (urlLower.endsWith('.docx') || mime.includes('wordprocessingml'))
  ) {
    return 'docx';
  }

  if (mime === 'application/pdf' || urlLower.endsWith('.pdf')) return 'pdf';
  if (mime === 'text/html' || mime === 'application/xhtml+xml' || urlLower.endsWith('.html') || urlLower.endsWith('.aspx')) {
    return 'html';
  }
  if (mime === 'application/json' || urlLower.endsWith('.json')) return 'json';
  if (mime === 'application/xml' || mime === 'text/xml' || urlLower.endsWith('.xml')) return 'xml';
  if (mime.includes('wordprocessingml') || urlLower.endsWith('.docx')) return 'docx';
  if (mime === 'text/plain' || urlLower.endsWith('.txt')) return 'txt';
  return 'other';
}

export function deriveOriginalFilename(
  resolvedUrl: string,
  contentDisposition: string | null,
  documentFormat: AcquiredDocumentFormat,
): string {
  if (contentDisposition) {
    const match = contentDisposition.match(/filename\*?=(?:UTF-8'')?["']?([^"';\r\n]+)["']?/i);
    if (match?.[1]) {
      const cleaned = path.basename(decodeURIComponent(match[1])).replace(/[^a-zA-Z0-9._ -]/g, '_');
      if (cleaned.length > 0) return cleaned.slice(0, 240);
    }
  }

  try {
    const parsed = new URL(resolvedUrl);
    const decodedSegment = decodeURIComponent(path.basename(parsed.pathname || ''));
    const safeSegment = decodedSegment.replace(/[^a-zA-Z0-9._ -]/g, '_').trim();
    if (safeSegment && safeSegment !== '/' && safeSegment !== '.') {
      return safeSegment.slice(0, 240);
    }
  } catch {
    // fallback below
  }

  const ext = documentFormat === 'other' ? 'bin' : documentFormat;
  return `nerdc_document.${ext}`;
}

export class NerdcHttpClient {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly minDelayBetweenHostRequestsMs: number;
  private readonly maxRedirects: number;
  private readonly maxBytes: number;
  private readonly userAgent: string;
  private readonly urlValidationOptions: OfficialUrlValidationOptions;
  private readonly lastHostRequestAt = new Map<string, number>();

  constructor(options: NerdcHttpClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.maxRetries = options.maxRetries ?? 2;
    this.baseBackoffMs = options.baseBackoffMs ?? 400;
    this.minDelayBetweenHostRequestsMs = options.minDelayBetweenHostRequestsMs ?? 150;
    this.maxRedirects = options.maxRedirects ?? 5;
    this.maxBytes = options.maxBytes ?? 25 * 1024 * 1024; // 25 MiB cap
    this.userAgent =
      options.userAgent ??
      'CurriculumServer-NERDC-Acquisition/1.0 (+https://curriculumserver.edu.ng; official public curriculum archiver)';
    this.urlValidationOptions = options.urlValidationOptions ?? {};
  }

  private async enforceHostRateLimit(hostname: string): Promise<void> {
    if (this.minDelayBetweenHostRequestsMs <= 0) return;
    const now = Date.now();
    const last = this.lastHostRequestAt.get(hostname) ?? 0;
    const waitMs = this.minDelayBetweenHostRequestsMs - (now - last);
    if (waitMs > 0) {
      await sleep(waitMs);
    }
    this.lastHostRequestAt.set(hostname, Date.now());
  }

  async retrieve(
    rawUrl: string,
    conditionalHeaders?: { ifNoneMatch?: string; ifModifiedSince?: string },
  ): Promise<NerdcHttpDownloadResult> {
    let initialValidated;
    try {
      initialValidated = assertOfficialNerdcUrl(rawUrl, this.urlValidationOptions);
    } catch (error) {
      throw new NerdcHttpRetrievalError(
        'NERDC_URL_REJECTED',
        error instanceof Error ? error.message : String(error),
      );
    }

    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        return await this.retrieveOnce(initialValidated.normalizedUrl, conditionalHeaders);
      } catch (error) {
        lastError = error;
        const isRetryable =
          error instanceof NerdcHttpRetrievalError &&
          (error.code === 'NERDC_HTTP_TIMEOUT' ||
            error.code === 'NERDC_HTTP_NETWORK_ERROR' ||
            error.code === 'NERDC_RATE_LIMITED' ||
            (error.code === 'NERDC_HTTP_STATUS_ERROR' &&
              error.httpStatus !== undefined &&
              error.httpStatus >= 500));

        if (!isRetryable || attempt >= this.maxRetries) {
          throw error;
        }
        await sleep(this.baseBackoffMs * Math.pow(2, attempt));
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private async retrieveOnce(
    startUrl: string,
    conditionalHeaders?: { ifNoneMatch?: string; ifModifiedSince?: string },
  ): Promise<NerdcHttpDownloadResult> {
    let currentUrl = startUrl;
    const redirectChain: string[] = [];

    for (let hop = 0; hop <= this.maxRedirects; hop++) {
      const validated = assertOfficialNerdcUrl(currentUrl, this.urlValidationOptions);
      await this.enforceHostRateLimit(validated.hostname);

      const controller = new AbortController();
      const timeoutHandle = setTimeout(() => controller.abort(), this.timeoutMs);

      let response: Response;
      try {
        const headers: Record<string, string> = {
          'User-Agent': this.userAgent,
          Accept:
            'text/html,application/xhtml+xml,application/pdf,application/json,application/xml;q=0.9,*/*;q=0.5',
        };
        if (conditionalHeaders?.ifNoneMatch) {
          headers['If-None-Match'] = conditionalHeaders.ifNoneMatch;
        }
        if (conditionalHeaders?.ifModifiedSince) {
          headers['If-Modified-Since'] = conditionalHeaders.ifModifiedSince;
        }

        response = await this.fetchImpl(currentUrl, {
          method: 'GET',
          headers,
          redirect: 'manual',
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timeoutHandle);
        if (err instanceof Error && err.name === 'AbortError') {
          throw new NerdcHttpRetrievalError(
            'NERDC_HTTP_TIMEOUT',
            `Request to ${currentUrl} timed out after ${this.timeoutMs}ms.`,
            { finalUrl: currentUrl },
          );
        }
        throw new NerdcHttpRetrievalError(
          'NERDC_HTTP_NETWORK_ERROR',
          `Network error retrieving ${currentUrl}: ${err instanceof Error ? err.message : String(err)}`,
          { finalUrl: currentUrl },
        );
      } finally {
        clearTimeout(timeoutHandle);
      }

      // Handle redirects manually so EVERY hop is validated against SSRF & NERDC allowlist
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) {
          throw new NerdcHttpRetrievalError(
            'NERDC_HTTP_STATUS_ERROR',
            `Redirect HTTP ${response.status} without Location header from ${currentUrl}.`,
            { httpStatus: response.status, finalUrl: currentUrl },
          );
        }
        const resolvedNext = new URL(location, currentUrl).toString();
        redirectChain.push(resolvedNext);

        // Respect NERDC login gates — never attempt authentication bypass
        if (isNerdcLoginGateUrl(resolvedNext)) {
          throw new NerdcHttpRetrievalError(
            'NERDC_AUTH_REQUIRED',
            `Official NERDC resource redirected to login gate (${resolvedNext}); Curriculum Server respects authentication boundaries and will not bypass login.`,
            { httpStatus: response.status, finalUrl: resolvedNext },
          );
        }

        try {
          assertOfficialNerdcUrl(resolvedNext, this.urlValidationOptions);
        } catch (err) {
          throw new NerdcHttpRetrievalError(
            'NERDC_URL_REJECTED',
            `Redirect target rejected by official NERDC allowlist/SSRF guard: ${err instanceof Error ? err.message : String(err)}`,
            { httpStatus: response.status, finalUrl: resolvedNext },
          );
        }

        currentUrl = resolvedNext;
        continue;
      }

      if (response.status === 401 || response.status === 403) {
        throw new NerdcHttpRetrievalError(
          'NERDC_AUTH_REQUIRED',
          `Source ${currentUrl} returned HTTP ${response.status}; access restricted.`,
          { httpStatus: response.status, finalUrl: currentUrl },
        );
      }

      if (response.status === 429) {
        throw new NerdcHttpRetrievalError(
          'NERDC_RATE_LIMITED',
          `Source ${currentUrl} returned HTTP 429 Too Many Requests.`,
          { httpStatus: 429, finalUrl: currentUrl },
        );
      }

      if (response.status < 200 || response.status >= 300) {
        throw new NerdcHttpRetrievalError(
          'NERDC_HTTP_STATUS_ERROR',
          `Source ${currentUrl} returned HTTP ${response.status}.`,
          { httpStatus: response.status, finalUrl: currentUrl },
        );
      }

      const contentTypeHeader = response.headers.get('content-type');
      const normalizedMime = normalizeMimeType(contentTypeHeader);
      if (!ALLOWED_CURRICULUM_CONTENT_TYPES.includes(normalizedMime)) {
        throw new NerdcHttpRetrievalError(
          'NERDC_CONTENT_TYPE_REJECTED',
          `Unsupported content-type "${normalizedMime}" returned by ${currentUrl}.`,
          { httpStatus: response.status, finalUrl: currentUrl },
        );
      }

      const declaredLength = Number(response.headers.get('content-length') ?? '0');
      if (Number.isFinite(declaredLength) && declaredLength > this.maxBytes) {
        throw new NerdcHttpRetrievalError(
          'NERDC_DOCUMENT_TOO_LARGE',
          `Document at ${currentUrl} declares ${declaredLength} bytes, exceeding ${this.maxBytes}-byte limit.`,
          { httpStatus: response.status, finalUrl: currentUrl },
        );
      }

      const rawBytes = await this.readBoundedBody(response, currentUrl);
      if (rawBytes.length === 0) {
        throw new NerdcHttpRetrievalError(
          'NERDC_EMPTY_RESPONSE',
          `Empty response body returned by ${currentUrl}.`,
          { httpStatus: response.status, finalUrl: currentUrl },
        );
      }

      const documentFormat = detectDocumentFormat(normalizedMime, currentUrl, rawBytes);
      if (normalizedMime === 'application/octet-stream' && documentFormat === 'other') {
        throw new NerdcHttpRetrievalError(
          'NERDC_CONTENT_TYPE_REJECTED',
          `Opaque binary stream from ${currentUrl} did not match a valid PDF, DOCX, HTML, JSON, XML, or TXT curriculum document.`,
          { httpStatus: response.status, finalUrl: currentUrl },
        );
      }

      const sha256Checksum = crypto.createHash('sha256').update(rawBytes).digest('hex');
      const originalFilename = deriveOriginalFilename(
        currentUrl,
        response.headers.get('content-disposition'),
        documentFormat,
      );

      return {
        originalUrl: startUrl,
        finalResolvedUrl: currentUrl,
        httpStatus: response.status,
        contentType: normalizedMime,
        contentLength: rawBytes.length,
        sha256Checksum,
        documentFormat,
        originalFilename,
        rawBytes,
        etag: response.headers.get('etag'),
        lastModified: response.headers.get('last-modified'),
        retrievedAt: new Date().toISOString(),
        redirectChain,
        authRequired: false,
        rateLimited: false,
      };
    }

    throw new NerdcHttpRetrievalError(
      'NERDC_TOO_MANY_REDIRECTS',
      `Exceeded maximum redirect depth (${this.maxRedirects}) starting from ${startUrl}.`,
      { finalUrl: currentUrl },
    );
  }

  private async readBoundedBody(response: Response, currentUrl: string): Promise<Buffer> {
    if (!response.body || typeof response.body.getReader !== 'function') {
      const ab = await response.arrayBuffer();
      if (ab.byteLength > this.maxBytes) {
        throw new NerdcHttpRetrievalError(
          'NERDC_DOCUMENT_TOO_LARGE',
          `Document at ${currentUrl} (${ab.byteLength} bytes) exceeds ${this.maxBytes}-byte limit.`,
          { httpStatus: response.status, finalUrl: currentUrl },
        );
      }
      return Buffer.from(ab);
    }

    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > this.maxBytes) {
          await reader.cancel().catch(() => {});
          throw new NerdcHttpRetrievalError(
            'NERDC_DOCUMENT_TOO_LARGE',
            `Document at ${currentUrl} exceeded ${this.maxBytes}-byte streaming cap.`,
            { httpStatus: response.status, finalUrl: currentUrl },
          );
        }
        chunks.push(Buffer.from(value));
      }
    }

    return Buffer.concat(chunks, total);
  }
}
