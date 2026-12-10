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
  fetchImpl?: typeof fetch;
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

  // 1. Executable headers (Windows PE MZ, Linux ELF, macOS Mach-O, shell shebang)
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
 * built-in threat/malware scanning, and optional external ClamAV HTTP scanning.
 * Never treats an unscanned database flag as proof of scanning.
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

  // Optional external ClamAV / ICAP HTTP scanner integration (if configured)
  const scannerUrl = (input.externalScannerUrl || process.env.HR_CLAMAV_SCAN_URL || '').trim();
  if (scannerUrl && findings.length === 0) {
    const parsed = new URL(scannerUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('INVALID_EXTERNAL_SCANNER_URL');
    }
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
        findings.push(`EXTERNAL_SCANNER_HTTP_${response.status}`);
      } else {
        const body = (await response.json().catch(() => ({}))) as {
          clean?: boolean;
          status?: string;
          signature?: string;
          engine?: string;
        };
        scanEngine = body.engine ? `cf-hr-byte-scanner-v1+${body.engine}` : 'cf-hr-byte-scanner-v1+external-av';
        if (body.clean === false || body.status === 'infected' || body.status === 'blocked') {
          findings.push(body.signature ? `EXTERNAL_AV_THREAT:${body.signature}` : 'EXTERNAL_AV_THREAT_DETECTED');
        }
      }
    } catch {
      findings.push('EXTERNAL_SCANNER_UNREACHABLE_FAIL_CLOSED');
    }
  }

  const scanStatus: HrDocumentScanStatus = findings.length === 0 ? 'clean' : 'blocked';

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
