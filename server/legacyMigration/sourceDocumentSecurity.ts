import crypto from 'node:crypto';
import path from 'node:path';
import type {
  LegacyDocumentScanStatus,
  LegacySourceFileFormat
} from '../../packages/shared-types/src/legacyDataMigration';

export const ALLOWED_LEGACY_SOURCE_FORMATS: readonly LegacySourceFileFormat[] = [
  'jpg',
  'jpeg',
  'png',
  'pdf',
  'xlsx',
  'xls',
  'csv',
  'json',
  'docx',
  'txt',
  'sql'
] as const;

export const ALLOWED_MIME_BY_FORMAT: Readonly<Record<LegacySourceFileFormat, readonly string[]>> = Object.freeze({
  jpg: ['image/jpeg', 'image/jpg'],
  jpeg: ['image/jpeg', 'image/jpg'],
  png: ['image/png'],
  pdf: ['application/pdf'],
  xlsx: [
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/zip',
    'application/octet-stream'
  ],
  xls: ['application/vnd.ms-excel', 'application/octet-stream'],
  csv: ['text/csv', 'application/csv', 'text/plain'],
  json: ['application/json', 'text/json', 'text/plain'],
  docx: [
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/zip',
    'application/octet-stream'
  ],
  txt: ['text/plain'],
  sql: ['application/sql', 'text/x-sql', 'text/plain', 'application/octet-stream']
});

export interface MalwareScannerHook {
  readonly engineName: string;
  scan(input: {
    fileName: string;
    mimeType: string;
    content: Buffer;
  }): Promise<{ clean: boolean; findings: string[] }>;
}

export interface LegacySourceValidationInput {
  originalFileName: string;
  declaredMimeType: string;
  content: Buffer;
  maxUploadSizeMb: number;
  isProduction?: boolean;
  requireExternalMalwareScannerInProduction?: boolean;
  externalScanner?: MalwareScannerHook | null;
}

export interface LegacySourceValidationResult {
  readonly accepted: boolean;
  readonly format: LegacySourceFileFormat | null;
  readonly sanitizedFileName: string;
  readonly normalizedMimeType: string;
  readonly sizeBytes: number;
  readonly sha256Checksum: string;
  readonly scanStatus: LegacyDocumentScanStatus;
  readonly scanEngine: string;
  readonly scanFindings: readonly string[];
  readonly rejectionReason: string | null;
}

export interface LegacyEvidenceObjectStore {
  putImmutable(key: string, content: Buffer, metadata: Record<string, string>): Promise<void>;
  get(key: string): Promise<Buffer | null>;
  exists(key: string): Promise<boolean>;
}

export class InMemoryImmutableEvidenceStore implements LegacyEvidenceObjectStore {
  private readonly objects = new Map<string, { content: Buffer; metadata: Record<string, string> }>();

  async putImmutable(key: string, content: Buffer, metadata: Record<string, string>): Promise<void> {
    if (this.objects.has(key)) {
      throw new Error(`Immutable source evidence already exists for storage key: ${key}`);
    }
    this.objects.set(key, {
      content: Buffer.from(content),
      metadata: { ...metadata }
    });
  }

  async get(key: string): Promise<Buffer | null> {
    const entry = this.objects.get(key);
    return entry ? Buffer.from(entry.content) : null;
  }

  async exists(key: string): Promise<boolean> {
    return this.objects.has(key);
  }
}

export function sanitizeLegacyFileName(rawName: string): string {
  const base = path.basename(rawName || 'legacy-source').trim();
  const stripped = base
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^\.+/, '')
    .replace(/_{2,}/g, '_');
  if (!stripped || stripped === '.' || stripped === '..') {
    return 'legacy_source_document';
  }
  return stripped.slice(0, 180);
}

export function detectExtensionFormat(fileName: string): LegacySourceFileFormat | null {
  const ext = path.extname(fileName).replace(/^\./, '').toLowerCase();
  if ((ALLOWED_LEGACY_SOURCE_FORMATS as readonly string[]).includes(ext)) {
    return ext as LegacySourceFileFormat;
  }
  return null;
}

function hasMagicBytes(buf: Buffer, sig: readonly number[]): boolean {
  if (buf.length < sig.length) return false;
  for (let i = 0; i < sig.length; i += 1) {
    if (buf[i] !== sig[i]) return false;
  }
  return true;
}

function isLikelyUtf8Text(buf: Buffer): boolean {
  if (buf.length === 0) return false;
  const sample = buf.subarray(0, Math.min(buf.length, 4096));
  let nullCount = 0;
  let nonPrintable = 0;
  for (let i = 0; i < sample.length; i += 1) {
    const b = sample[i];
    if (b === 0) nullCount += 1;
    if (b < 0x09 || (b > 0x0d && b < 0x20)) nonPrintable += 1;
  }
  return nullCount === 0 && nonPrintable / sample.length < 0.05;
}

export function verifyMagicBytesForFormat(format: LegacySourceFileFormat, content: Buffer): boolean {
  if (content.length === 0) return false;
  switch (format) {
    case 'jpg':
    case 'jpeg':
      return hasMagicBytes(content, [0xff, 0xd8, 0xff]);
    case 'png':
      return hasMagicBytes(content, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case 'pdf':
      return content.subarray(0, 5).toString('ascii') === '%PDF-';
    case 'xlsx':
    case 'docx':
      // ZIP local file header PK\x03\x04 (or empty ZIP PK\x05\x06)
      return (
        hasMagicBytes(content, [0x50, 0x4b, 0x03, 0x04]) ||
        hasMagicBytes(content, [0x50, 0x4b, 0x05, 0x06])
      );
    case 'xls':
      // Legacy OLE2 Compound Document OR XML/CSV-in-XLS legacy export fallback
      return (
        hasMagicBytes(content, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]) ||
        isLikelyUtf8Text(content)
      );
    case 'csv':
    case 'txt':
    case 'sql':
      return isLikelyUtf8Text(content);
    case 'json': {
      if (!isLikelyUtf8Text(content)) return false;
      const trimmed = content.toString('utf8').trim();
      return (
        (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
        (trimmed.startsWith('[') && trimmed.endsWith(']'))
      );
    }
    default:
      return false;
  }
}

const EICAR_SIGNATURE =
  'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';

export function inspectBufferForMalwareAndThreats(
  format: LegacySourceFileFormat,
  content: Buffer
): string[] {
  const findings: string[] = [];
  const latin1 = content.toString('latin1');

  if (latin1.includes(EICAR_SIGNATURE)) {
    findings.push('MALWARE_EICAR_TEST_SIGNATURE_DETECTED');
  }

  // Executable binary signatures (PE/MZ, ELF, Mach-O, Java Class)
  if (
    hasMagicBytes(content, [0x4d, 0x5a]) || // MZ (Windows PE)
    hasMagicBytes(content, [0x7f, 0x45, 0x4c, 0x46]) || // ELF
    hasMagicBytes(content, [0xfe, 0xed, 0xfa, 0xce]) ||
    hasMagicBytes(content, [0xfe, 0xed, 0xfa, 0xcf]) ||
    hasMagicBytes(content, [0xcf, 0xfa, 0xed, 0xfe]) ||
    hasMagicBytes(content, [0xca, 0xfe, 0xba, 0xbe])
  ) {
    findings.push('DISALLOWED_EXECUTABLE_BINARY_HEADER');
  }

  if (format === 'pdf') {
    if (/\/JavaScript\b|\/JS\b/i.test(latin1)) {
      findings.push('PDF_EMBEDDED_JAVASCRIPT_DETECTED');
    }
    if (/\/OpenAction\b|\/AA\b|\/Launch\b/i.test(latin1)) {
      findings.push('PDF_ACTIVE_OPENACTION_OR_LAUNCH_DETECTED');
    }
  }

  if (format === 'xlsx' || format === 'docx') {
    if (/vbaProject\.bin/i.test(latin1) || /xl\/macrosheets\//i.test(latin1)) {
      findings.push('OOXML_VBA_MACRO_PAYLOAD_DETECTED');
    }
    if (/<!ENTITY\s+/i.test(latin1)) {
      findings.push('OOXML_XXE_ENTITY_DECLARATION_DETECTED');
    }
  }

  if (format === 'sql') {
    const utf8 = content.toString('utf8');
    if (
      /\b(DROP\s+TABLE|DROP\s+SCHEMA|DROP\s+DATABASE|TRUNCATE\s+TABLE|ALTER\s+ROLE|CREATE\s+USER|GRANT\s+ALL|COPY\s+.*FROM\s+PROGRAM|pg_read_file|lo_import)\b/i.test(
        utf8
      )
    ) {
      findings.push('SQL_DANGEROUS_DDL_OR_PRIVILEGED_STATEMENT_DETECTED');
    }
  }

  if (format === 'csv' || format === 'txt' || format === 'json') {
    const utf8 = content.toString('utf8');
    if (/<script\b[^>]*>[\s\S]*?<\/script>/i.test(utf8)) {
      findings.push('EMBEDDED_SCRIPT_TAG_DETECTED');
    }
  }

  return findings;
}

export function createHttpClamAvScanner(endpoint: string): MalwareScannerHook {
  return {
    engineName: 'clamav_http_scanner',
    async scan(input) {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'x-legacy-file-name': sanitizeLegacyFileName(input.fileName),
          'x-legacy-mime-type': input.mimeType
        },
        body: new Uint8Array(input.content)
      });
      if (!response.ok) {
        throw new Error(`External malware scanner returned HTTP ${response.status}`);
      }
      const payload = (await response.json()) as { clean?: boolean; findings?: string[] };
      return {
        clean: payload.clean === true,
        findings: Array.isArray(payload.findings) ? payload.findings.map(String) : []
      };
    }
  };
}

export function computeSha256(content: Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

export async function validateAndScanLegacySourceUpload(
  input: LegacySourceValidationInput
): Promise<LegacySourceValidationResult> {
  const sanitizedFileName = sanitizeLegacyFileName(input.originalFileName);
  const sizeBytes = input.content.length;
  const sha256Checksum = computeSha256(input.content);
  const normalizedMimeType = (input.declaredMimeType || '').split(';')[0].trim().toLowerCase();

  if (sizeBytes === 0) {
    return {
      accepted: false,
      format: null,
      sanitizedFileName,
      normalizedMimeType,
      sizeBytes,
      sha256Checksum,
      scanStatus: 'blocked',
      scanEngine: 'sldm_static_inspector_v1',
      scanFindings: ['EMPTY_FILE_UPLOAD'],
      rejectionReason: 'Uploaded file is empty.'
    };
  }

  const maxBytes = Math.max(1, input.maxUploadSizeMb) * 1024 * 1024;
  if (sizeBytes > maxBytes) {
    return {
      accepted: false,
      format: null,
      sanitizedFileName,
      normalizedMimeType,
      sizeBytes,
      sha256Checksum,
      scanStatus: 'blocked',
      scanEngine: 'sldm_static_inspector_v1',
      scanFindings: ['FILE_SIZE_LIMIT_EXCEEDED'],
      rejectionReason: `File exceeds maximum allowed size of ${input.maxUploadSizeMb} MB.`
    };
  }

  const format = detectExtensionFormat(sanitizedFileName);
  if (!format) {
    return {
      accepted: false,
      format: null,
      sanitizedFileName,
      normalizedMimeType,
      sizeBytes,
      sha256Checksum,
      scanStatus: 'blocked',
      scanEngine: 'sldm_static_inspector_v1',
      scanFindings: ['UNSUPPORTED_FILE_EXTENSION'],
      rejectionReason: `Unsupported file format for "${sanitizedFileName}". Allowed formats: ${ALLOWED_LEGACY_SOURCE_FORMATS.join(', ')}.`
    };
  }

  const allowedMimes = ALLOWED_MIME_BY_FORMAT[format];
  if (!allowedMimes.includes(normalizedMimeType)) {
    return {
      accepted: false,
      format,
      sanitizedFileName,
      normalizedMimeType,
      sizeBytes,
      sha256Checksum,
      scanStatus: 'blocked',
      scanEngine: 'sldm_static_inspector_v1',
      scanFindings: ['INVALID_OR_MISMATCHED_MIME_TYPE'],
      rejectionReason: `Declared MIME type "${normalizedMimeType || 'empty'}" is not valid for .${format} files.`
    };
  }

  const magicValid = verifyMagicBytesForFormat(format, input.content);
  if (!magicValid) {
    return {
      accepted: false,
      format,
      sanitizedFileName,
      normalizedMimeType,
      sizeBytes,
      sha256Checksum,
      scanStatus: 'blocked',
      scanEngine: 'sldm_static_inspector_v1',
      scanFindings: ['MAGIC_BYTE_SIGNATURE_MISMATCH'],
      rejectionReason: `File binary signature does not match declared .${format} format.`
    };
  }

  const staticFindings = inspectBufferForMalwareAndThreats(format, input.content);
  if (staticFindings.length > 0) {
    return {
      accepted: false,
      format,
      sanitizedFileName,
      normalizedMimeType,
      sizeBytes,
      sha256Checksum,
      scanStatus: 'quarantined',
      scanEngine: 'sldm_static_inspector_v1',
      scanFindings: staticFindings,
      rejectionReason: `File quarantined due to security findings: ${staticFindings.join(', ')}.`
    };
  }

  const isProd = input.isProduction ?? process.env.NODE_ENV === 'production';
  const externalScanner =
    input.externalScanner ??
    (process.env.CLAMAV_SCAN_ENDPOINT ? createHttpClamAvScanner(process.env.CLAMAV_SCAN_ENDPOINT) : null);

  if (externalScanner) {
    try {
      const scanOutcome = await externalScanner.scan({
        fileName: sanitizedFileName,
        mimeType: normalizedMimeType,
        content: input.content
      });
      if (!scanOutcome.clean) {
        return {
          accepted: false,
          format,
          sanitizedFileName,
          normalizedMimeType,
          sizeBytes,
          sha256Checksum,
          scanStatus: 'quarantined',
          scanEngine: externalScanner.engineName,
          scanFindings:
            scanOutcome.findings.length > 0 ? scanOutcome.findings : ['EXTERNAL_SCANNER_THREAT_DETECTED'],
          rejectionReason: 'File quarantined by external malware scanner.'
        };
      }
      return {
        accepted: true,
        format,
        sanitizedFileName,
        normalizedMimeType,
        sizeBytes,
        sha256Checksum,
        scanStatus: 'clean',
        scanEngine: `sldm_static_inspector_v1+${externalScanner.engineName}`,
        scanFindings: [],
        rejectionReason: null
      };
    } catch (error) {
      return {
        accepted: false,
        format,
        sanitizedFileName,
        normalizedMimeType,
        sizeBytes,
        sha256Checksum,
        scanStatus: 'quarantined',
        scanEngine: externalScanner.engineName,
        scanFindings: ['EXTERNAL_SCANNER_UNAVAILABLE_FAIL_CLOSED'],
        rejectionReason:
          error instanceof Error
            ? `Malware scanner failed closed: ${error.message}`
            : 'Malware scanner unavailable; file quarantined fail-closed.'
      };
    }
  }

  if (isProd && input.requireExternalMalwareScannerInProduction !== false) {
    return {
      accepted: false,
      format,
      sanitizedFileName,
      normalizedMimeType,
      sizeBytes,
      sha256Checksum,
      scanStatus: 'quarantined',
      scanEngine: 'sldm_static_inspector_v1',
      scanFindings: ['EXTERNAL_MALWARE_SCANNER_REQUIRED_IN_PRODUCTION'],
      rejectionReason:
        'Production uploads require an external malware scanner (CLAMAV_SCAN_ENDPOINT); file quarantined fail-closed.'
    };
  }

  return {
    accepted: true,
    format,
    sanitizedFileName,
    normalizedMimeType,
    sizeBytes,
    sha256Checksum,
    scanStatus: 'clean',
    scanEngine: 'sldm_static_inspector_v1',
    scanFindings: [],
    rejectionReason: null
  };
}
