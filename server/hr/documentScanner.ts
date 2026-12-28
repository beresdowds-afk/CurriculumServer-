import { createHash } from 'node:crypto';
import type { HrDocumentScanStatus } from '../../packages/shared-types/src/hrManagement';

export const ALLOWED_HR_DOCUMENT_MIMES = new Set<string>([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain'
]);

const SAFE_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._ -]{0,160}$/;
// Standard EICAR antivirus test signature (split to avoid static false positives while preserving exact byte match)
const EICAR_SIGNATURE =
  'X5O!P%@AP[4\\PZX54(P^)7CC)7}$' + 'EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';

export interface HrScannedDocumentResult {
  valid: boolean;
  sanitizedFileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256Hex: string;
  scanStatus: HrDocumentScanStatus;
  scanEngine: string;
  findings: string[];
  scannedAt: string;
}

export interface ScanHrDocumentInput {
  fileName: string;
  mimeType: string;
  contentBase64: string;
  maxSizeBytes: number;
  externalScannerUrl?: string;
  requireExternalScanner?: boolean;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

export interface HrMalwareScannerHealth {
  configured: boolean;
  requiredInCurrentEnv: boolean;
  mode: 'external_clamav' | 'quarantine_fail_closed' | 'local_heuristic_dev_only';
  status: 'ready' | 'degraded';
  endpointHost: string | null;
  reason: string;
}

const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  'metadata',
  '0.0.0.0'
]);

function validateExternalScannerUrl(raw: string): URL {
  const parsed = new URL(raw);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('INVALID_EXTERNAL_SCANNER_URL');
  }
  const host = parsed.hostname.toLowerCase();
  if (BLOCKED_METADATA_HOSTS.has(host)) {
    throw new Error('BLOCKED_SCANNER_METADATA_HOST');
  }
  return parsed;
}

export function resolveHrMalwareScannerPolicy(
  env: NodeJS.ProcessEnv = process.env,
  explicitRequireExternal?: boolean,
  explicitScannerUrl?: string
): {
  scannerUrl: string;
  isProduction: boolean;
  requireExternalScanner: boolean;
} {
  const scannerUrl = String(explicitScannerUrl ?? env.HR_CLAMAV_SCAN_URL ?? '').trim();
  const isProduction = env.NODE_ENV === 'production' || env.APP_ENV === 'production';
  const requireExternalScanner =
    explicitRequireExternal !== undefined
      ? explicitRequireExternal
      : isProduction || env.HR_REQUIRE_EXTERNAL_MALWARE_SCANNER === 'true';
  return { scannerUrl, isProduction, requireExternalScanner };
}

export function getHrMalwareScannerHealth(
  env: NodeJS.ProcessEnv = process.env
): HrMalwareScannerHealth {
  const policy = resolveHrMalwareScannerPolicy(env);
  if (policy.scannerUrl) {
    try {
      const parsed = validateExternalScannerUrl(policy.scannerUrl);
      return {
        configured: true,
        requiredInCurrentEnv: policy.requireExternalScanner,
        mode: 'external_clamav',
        status: 'ready',
        endpointHost: parsed.host,
        reason: 'External ClamAV/ICAP scanner endpoint is configured.'
      };
    } catch {
      return {
        configured: false,
        requiredInCurrentEnv: policy.requireExternalScanner,
        mode: 'quarantine_fail_closed',
        status: 'degraded',
        endpointHost: null,
        reason: 'HR_CLAMAV_SCAN_URL is invalid or points to a blocked host; uploads will fail closed into quarantine.'
      };
    }
  }

  if (policy.requireExternalScanner) {
    return {
      configured: false,
      requiredInCurrentEnv: true,
      mode: 'quarantine_fail_closed',
      status: 'degraded',
      endpointHost: null,
      reason:
        'HR_CLAMAV_SCAN_URL is not configured under production/strict malware policy; HR uploads fail closed into quarantine and remain non-downloadable.'
    };
  }

  return {
    configured: false,
    requiredInCurrentEnv: false,
    mode: 'local_heuristic_dev_only',
    status: 'degraded',
    endpointHost: null,
    reason:
      'HR_CLAMAV_SCAN_URL is not configured; local byte-signature inspection is active for non-production testing only. Production readiness requires HR_CLAMAV_SCAN_URL.'
  };
}

function sanitizeFileName(raw: string): string {
  const base = raw.replace(/\\/g, '/').split('/').pop()?.trim() || '';
  const cleaned = base.replace(/[^a-zA-Z0-9._ -]/g, '_').replace(/\.{2,}/g, '.');
  if (!cleaned || !SAFE_FILENAME_RE.test(cleaned)) {
    throw new Error('INVALID_FILENAME');
  }
  return cleaned;
}

function verifyMagicBytes(buffer: Buffer, mimeType: string): boolean {
  if (buffer.length < 4) return mimeType === 'text/plain' && buffer.length > 0;
  switch (mimeType) {
    case 'application/pdf':
      return buffer.subarray(0, 5).toString('ascii') === '%PDF-';
    case 'image/png':
      return (
        buffer.length >= 8 &&
        buffer[0] === 0x89 &&
        buffer[1] === 0x50 &&
        buffer[2] === 0x4e &&
        buffer[3] === 0x47
      );
    case 'image/jpeg':
      return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    case 'image/webp':
      return (
        buffer.length >= 12 &&
        buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buffer.subarray(8, 12).toString('ascii') === 'WEBP'
      );
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
      // OOXML ZIP archive header PK\x03\x04
      return (
        buffer[0] === 0x50 &&
        buffer[1] === 0x4b &&
        buffer[2] === 0x03 &&
        buffer[3] === 0x04
      );
    case 'text/plain': {
      // Reject binary NUL bytes in plain text uploads
      return !buffer.includes(0x00);
    }
    default:
      return false;
  }
}

function scanBufferForThreats(buffer: Buffer, mimeType: string): string[] {
  const findings: string[] = [];

  // 1. Executable headers (Windows PE MZ, Linux ELF, macOS Mach-O)
  if (buffer.length >= 2 && buffer[0] === 0x4d && buffer[1] === 0x5a) {
    findings.push('EXECUTABLE_PE_HEADER_DETECTED');
  }
  if (
    buffer.length >= 4 &&
    buffer[0] === 0x7f &&
    buffer[1] === 0x45 &&
    buffer[2] === 0x4c &&
    buffer[3] === 0x46
  ) {
    findings.push('EXECUTABLE_ELF_HEADER_DETECTED');
  }
  if (
    buffer.length >= 4 &&
    ((buffer[0] === 0xcf && buffer[1] === 0xfa && buffer[2] === 0xed && buffer[3] === 0xfe) ||
      (buffer[0] === 0xfe && buffer[1] === 0xed && buffer[2] === 0xfa && buffer[3] === 0xcf))
  ) {
    findings.push('EXECUTABLE_MACHO_HEADER_DETECTED');
  }

  // 2. EICAR test virus signature & embedded script/active payload threats
  const textView = buffer.toString('latin1');
  if (textView.includes(EICAR_SIGNATURE)) {
    findings.push('EICAR_MALWARE_SIGNATURE_DETECTED');
  }
  if (/<script[\s>]/i.test(textView) || /javascript:/i.test(textView) || /vbscript:/i.test(textView)) {
    findings.push('EMBEDDED_ACTIVE_SCRIPT_DETECTED');
  }
  if (mimeType === 'application/pdf') {
    if (/\/JavaScript\b/i.test(textView) || /\/JS\b/.test(textView) || /\/Launch\b/i.test(textView) || /\/OpenAction\b/i.test(textView)) {
      findings.push('PDF_ACTIVE_ACTION_OR_JAVASCRIPT_DETECTED');
    }
  }
  if (mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
    if (textView.includes('vbaProject.bin')) {
      findings.push('OOXML_EMBEDDED_VBA_MACRO_DETECTED');
    }
  }

  return findings;
}

/**
 * Performs real byte-level file validation, magic-byte inspection, SHA-256 hashing,
 * built-in threat/malware scanning, and external ClamAV HTTP scanning.
 * Under production or strict policy, an absent or unreachable external scanner NEVER
 * produces a clean scan — files fail closed into 'quarantined' and cannot be downloaded.
 */
export async function validateAndScanHrDocument(
  input: ScanHrDocumentInput
): Promise<HrScannedDocumentResult> {
  const sanitizedFileName = sanitizeFileName(input.fileName);
  const mimeType = String(input.mimeType || '').trim().toLowerCase();
  if (!ALLOWED_HR_DOCUMENT_MIMES.has(mimeType)) {
    throw new Error(`UNSUPPORTED_DOCUMENT_MIME:${mimeType || 'empty'}`);
  }

  const normalizedBase64 = String(input.contentBase64 || '').replace(/\s+/g, '');
  if (!normalizedBase64 || !/^[A-Za-z0-9+/=]+$/.test(normalizedBase64)) {
    throw new Error('INVALID_DOCUMENT_PAYLOAD');
  }
  const buffer = Buffer.from(normalizedBase64, 'base64');
  if (buffer.length === 0) {
    throw new Error('EMPTY_DOCUMENT_PAYLOAD');
  }
  if (buffer.length > input.maxSizeBytes) {
    throw new Error(`DOCUMENT_EXCEEDS_MAX_SIZE:${input.maxSizeBytes}`);
  }

  const sha256Hex = createHash('sha256').update(buffer).digest('hex');
  const findings: string[] = [];

  if (!verifyMagicBytes(buffer, mimeType)) {
    findings.push(`MAGIC_BYTE_MISMATCH_FOR_${mimeType.toUpperCase()}`);
  }
  findings.push(...scanBufferForThreats(buffer, mimeType));

  let scanEngine = 'cf-hr-byte-scanner-v1';
  let quarantined = false;

  const policy = resolveHrMalwareScannerPolicy(
    input.env ?? process.env,
    input.requireExternalScanner,
    input.externalScannerUrl
  );

  if (findings.length === 0) {
    if (policy.scannerUrl) {
      const parsed = validateExternalScannerUrl(policy.scannerUrl);
      const fetchFn = input.fetchImpl ?? fetch;
      try {
        const response = await fetchFn(parsed.toString(), {
          method: 'POST',
          headers: {
            'content-type': 'application/octet-stream',
            'x-document-sha256': sha256Hex
          },
          body: buffer
        });
        if (!response.ok) {
          quarantined = true;
          scanEngine = 'quarantine_external_scanner_error';
          findings.push(`EXTERNAL_SCANNER_HTTP_${response.status}_QUARANTINED`);
        } else {
          const body = (await response.json().catch(() => ({}))) as {
            clean?: boolean;
            status?: string;
            signature?: string;
            engine?: string;
          };
          scanEngine = body.engine
            ? `cf-hr-byte-scanner-v1+${body.engine}`
            : 'cf-hr-byte-scanner-v1+external-av';
          if (body.clean === false || body.status === 'infected' || body.status === 'blocked') {
            findings.push(
              body.signature ? `EXTERNAL_AV_THREAT:${body.signature}` : 'EXTERNAL_AV_THREAT_DETECTED'
            );
          } else if (body.clean !== true && body.status !== 'clean') {
            quarantined = true;
            findings.push('EXTERNAL_SCANNER_INCONCLUSIVE_QUARANTINED');
          }
        }
      } catch {
        quarantined = true;
        scanEngine = 'quarantine_external_scanner_unreachable';
        findings.push('EXTERNAL_SCANNER_UNREACHABLE_QUARANTINED');
      }
    } else if (policy.requireExternalScanner) {
      quarantined = true;
      scanEngine = 'quarantine_external_scanner_not_configured';
      findings.push('EXTERNAL_SCANNER_NOT_CONFIGURED_QUARANTINED');
    }
  }

  const scanStatus: HrDocumentScanStatus =
    findings.length === 0 ? 'clean' : quarantined ? 'quarantined' : 'blocked';

  return {
    valid: scanStatus === 'clean',
    sanitizedFileName,
    mimeType,
    sizeBytes: buffer.length,
    sha256Hex,
    scanStatus,
    scanEngine,
    findings,
    scannedAt: new Date().toISOString()
  };
}
