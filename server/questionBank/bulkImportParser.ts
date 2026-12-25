import crypto from 'node:crypto';
import zlib from 'node:zlib';
import {
  buildQuestionFingerprint,
  evaluateQuestionUniqueness
} from '../assessments/uniquenessEngine';
import type {
  CreateQuestionInput,
  QuestionDifficulty,
  QuestionSourceType,
  QuestionType
} from './instanceQuestionBankTypes';
import {
  computeCanonicalStemSha256,
  mapProvenanceCategoryToSourceType,
  type CopyrightStatus,
  type ProvenanceCategory
} from './sampleExamDataset';

export type SupportedBulkImportFormat = 'csv' | 'xlsx' | 'json';

export interface BulkImportFieldMapping {
  subjectReferenceId?: string;
  classGradeName?: string;
  curriculumVersionId?: string;
  topicReferenceId?: string;
  questionType?: string;
  stem?: string;
  correctAnswer?: string;
  explanation?: string;
  marks?: string;
  difficulty?: string;
  cognitiveDemand?: string;
  sourceCategory?: string;
  sourceReference?: string;
  copyrightStatus?: string;
}

export interface BulkImportParseRequest {
  format: string;
  fileName?: string;
  /** Raw UTF-8 text (for CSV/JSON) or base64-encoded binary (for XLSX) or raw Buffer */
  content?: string | Buffer;
  contentBase64?: string;
  /** Direct structured JSON items (backward-compatible API shape) */
  items?: Array<Record<string, unknown>>;
  fieldMapping?: BulkImportFieldMapping;
  defaultSubjectReferenceId?: string;
  defaultClassGradeName?: string;
  defaultCurriculumVersionId?: string;
  maxRows?: number;
  maxBytes?: number;
}

export interface BulkImportRowIssue {
  code: string;
  field: string;
  message: string;
}

export interface BulkImportValidatedRow {
  rowNumber: number;
  status: 'valid' | 'duplicate' | 'rejected';
  errors: BulkImportRowIssue[];
  warnings: BulkImportRowIssue[];
  duplicateOf?: {
    scope: 'existing_bank' | 'within_batch';
    matchType: 'exact' | 'near_duplicate';
    existingQuestionId?: string;
    existingRowNumber?: number;
    similarity?: number;
  };
  formulaNeutralizedFields: string[];
  normalizedItem?: CreateQuestionInput & {
    provenanceCategory: ProvenanceCategory;
    copyrightStatus: CopyrightStatus;
    canonicalStemSha256: string;
  };
}

export interface BulkImportPreviewResult {
  format: SupportedBulkImportFormat;
  fileName: string;
  fileSha256: string;
  fileSizeBytes: number;
  totalRows: number;
  validRows: number;
  duplicateRows: number;
  rejectedRows: number;
  formulaSanitizationsCount: number;
  rows: BulkImportValidatedRow[];
}

export class BulkImportParseError extends Error {
  constructor(
    public readonly code:
      | 'UNSUPPORTED_IMPORT_FORMAT'
      | 'FILE_TOO_LARGE'
      | 'MALFORMED_FILE'
      | 'TOO_MANY_ROWS'
      | 'EMPTY_IMPORT',
    message: string,
    public readonly statusCode: number = 400
  ) {
    super(message);
    this.name = 'BulkImportParseError';
  }
}

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024; // 5 MB
const DEFAULT_MAX_ROWS = 500;
const MAX_XLSX_UNCOMPRESSED_BYTES = 15 * 1024 * 1024; // 15 MB zip-bomb guard
const MAX_XLSX_ENTRIES = 64;

const VALID_QUESTION_TYPES = new Set<string>([
  'objective',
  'true_false',
  'fill_in_the_gap',
  'short_answer',
  'structured',
  'theory',
  'essay',
  'calculation',
  'practical',
  'diagram',
  'application'
]);
const VALID_DIFFICULTIES = new Map<string, QuestionDifficulty>([
  ['easy', 'Easy'],
  ['medium', 'Medium'],
  ['hard', 'Hard']
]);
const VALID_PROVENANCE_CATEGORIES = new Set<string>([
  'officially_sourced_past_exam',
  'licensed_exam_material',
  'school_authorized_sample',
  'teacher_authored',
  'editorially_curated_sample',
  'ai_generated'
]);
const VALID_COPYRIGHT_STATUSES = new Set<string>([
  'cleared_original_editorial',
  'school_owned',
  'licensed_authorized',
  'public_official_specimen',
  'rights_review_required',
  'restricted'
]);

const OFFICIAL_CLAIM_RE = /\b(official|authentic|actual)\s+(waec|neco|jamb|bece|nabteb)\s+(?:\d{4}\s+)?(past\s+)?(question|paper|exam)\b/i;

/**
 * Neutralizes spreadsheet formula injection (CSV/Excel DDE & formula payloads)
 * and strips executable script/HTML vectors while preserving ordinary negative
 * numeric answers like "-12" or "-0.5".
 */
export function sanitizeSpreadsheetText(
  rawValue: unknown,
  fieldName: string,
  neutralizedFields: string[]
): string {
  if (rawValue === null || rawValue === undefined) return '';
  let text = String(rawValue).replace(/\0/g, '').trim();
  if (!text) return '';

  // Strip dangerous HTML/script payloads
  const withoutScripts = text
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<\/?(iframe|object|embed|svg|math|form|input|button)\b[^>]*>/gi, '')
    .replace(/\bon[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript\s*:/gi, '');
  text = withoutScripts.trim();

  // Detect spreadsheet formula injection prefixes (=, +, -, @, leading tab/CR)
  const isSimpleSignedNumber = /^[+-]\d+(?:\.\d+)?$/.test(text);
  const startsWithFormulaTrigger =
    /^[=@\t\r]/.test(text) ||
    (!isSimpleSignedNumber && /^[+-]/.test(text) && /^[+-]\s*(?:[a-zA-Z_]|cmd|hyperlink|import|sum|avg|\()/i.test(text));

  if (startsWithFormulaTrigger) {
    neutralizedFields.push(fieldName);
    // Strip leading formula trigger characters so the cell can never execute in Excel/Sheets
    text = text.replace(/^[\t\r=@+-]+/, '').trim();
  }

  return text;
}

export function normalizeImportFormat(rawFormat: string, fileName?: string): SupportedBulkImportFormat {
  const f = String(rawFormat || '').trim().toLowerCase().replace(/^\./, '');
  if (f === 'csv' || f === 'text/csv') return 'csv';
  if (
    f === 'xlsx' ||
    f === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  ) {
    return 'xlsx';
  }
  if (f === 'json' || f === 'application/json') return 'json';

  if (fileName) {
    const lower = fileName.trim().toLowerCase();
    if (lower.endsWith('.csv')) return 'csv';
    if (lower.endsWith('.xlsx')) return 'xlsx';
    if (lower.endsWith('.json')) return 'json';
  }

  throw new BulkImportParseError(
    'UNSUPPORTED_IMPORT_FORMAT',
    `Unsupported bulk import format "${rawFormat || fileName || 'unknown'}". Supported formats are CSV, XLSX, and JSON.`,
    400
  );
}

/**
 * RFC 4180 compliant CSV parser handling quoted fields, embedded commas,
 * escaped double quotes, and CRLF/LF newlines.
 */
export function parseCsvRecords(csvText: string): Array<Record<string, unknown>> {
  const cleaned = csvText.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentField = '';
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    const next = cleaned[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        currentField += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        currentField += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      currentRow.push(currentField);
      currentField = '';
    } else if (ch === '\r' && next === '\n') {
      currentRow.push(currentField);
      rows.push(currentRow);
      currentRow = [];
      currentField = '';
      i += 1;
    } else if (ch === '\n' || ch === '\r') {
      currentRow.push(currentField);
      rows.push(currentRow);
      currentRow = [];
      currentField = '';
    } else {
      currentField += ch;
    }
  }

  if (inQuotes) {
    throw new BulkImportParseError('MALFORMED_FILE', 'Malformed CSV: unterminated quoted field.');
  }
  if (currentField.length > 0 || currentRow.length > 0) {
    currentRow.push(currentField);
    rows.push(currentRow);
  }

  const nonEmptyRows = rows.filter(r => r.some(cell => cell.trim().length > 0));
  if (nonEmptyRows.length < 2) {
    throw new BulkImportParseError('EMPTY_IMPORT', 'CSV must include a header row and at least one data row.');
  }

  const headers = nonEmptyRows[0].map(h => h.trim());
  if (headers.every(h => !h)) {
    throw new BulkImportParseError('MALFORMED_FILE', 'CSV header row is empty.');
  }

  const records: Array<Record<string, unknown>> = [];
  for (let r = 1; r < nonEmptyRows.length; r += 1) {
    const line = nonEmptyRows[r];
    const obj: Record<string, unknown> = {};
    for (let c = 0; c < headers.length; c += 1) {
      const header = headers[c];
      if (!header) continue;
      obj[header] = line[c] ?? '';
    }
    records.push(obj);
  }
  return records;
}

function decodeXmlEntities(xmlText: string): string {
  return xmlText
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&amp;/g, '&');
}

function columnLettersToIndex(colRef: string): number {
  let index = 0;
  for (let i = 0; i < colRef.length; i += 1) {
    index = index * 26 + (colRef.charCodeAt(i) - 64);
  }
  return Math.max(0, index - 1);
}

/**
 * Safely unpacks an OOXML .xlsx ZIP buffer using Node built-in zlib with
 * strict zip-bomb, entry-count, path-traversal, and XXE guards.
 */
function readZipEntriesSafely(buffer: Buffer): Map<string, Buffer> {
  if (buffer.length < 22) {
    throw new BulkImportParseError('MALFORMED_FILE', 'Invalid XLSX archive: file is too short.');
  }

  // Locate End of Central Directory (EOCD) signature 0x06054b50
  const maxCommentScan = Math.min(buffer.length, 65557);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= buffer.length - maxCommentScan; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new BulkImportParseError('MALFORMED_FILE', 'Invalid XLSX file: missing ZIP end-of-central-directory record.');
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const centralDirSize = buffer.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (totalEntries > MAX_XLSX_ENTRIES) {
    throw new BulkImportParseError('MALFORMED_FILE', 'XLSX archive exceeds maximum permitted internal entry count.');
  }
  if (centralDirOffset + centralDirSize > buffer.length) {
    throw new BulkImportParseError('MALFORMED_FILE', 'Invalid XLSX archive: corrupted central directory bounds.');
  }

  const entries = new Map<string, Buffer>();
  let totalUncompressed = 0;
  let offset = centralDirOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new BulkImportParseError('MALFORMED_FILE', 'Invalid XLSX archive: corrupted central directory entry.');
    }
    const compressionMethod = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const fileNameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const localHeaderOffset = buffer.readUInt32LE(offset + 42);

    const fileName = buffer.toString('utf8', offset + 46, offset + 46 + fileNameLen);
    offset += 46 + fileNameLen + extraLen + commentLen;

    if (fileName.includes('..') || fileName.startsWith('/')) {
      throw new BulkImportParseError('MALFORMED_FILE', 'Unsafe XLSX archive entry path detected.');
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_XLSX_UNCOMPRESSED_BYTES) {
      throw new BulkImportParseError('FILE_TOO_LARGE', 'XLSX archive exceeds maximum uncompressed size limit.');
    }

    if (fileName.endsWith('/')) continue;
    if (localHeaderOffset + 30 > buffer.length || buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new BulkImportParseError('MALFORMED_FILE', 'Invalid XLSX archive: corrupted local file header.');
    }
    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buffer.length) {
      throw new BulkImportParseError('MALFORMED_FILE', 'Invalid XLSX archive: truncated entry payload.');
    }

    const compressedSlice = buffer.subarray(dataStart, dataEnd);
    let content: Buffer;
    if (compressionMethod === 0) {
      content = Buffer.from(compressedSlice);
    } else if (compressionMethod === 8) {
      content = zlib.inflateRawSync(compressedSlice, { maxOutputLength: MAX_XLSX_UNCOMPRESSED_BYTES });
    } else {
      throw new BulkImportParseError('MALFORMED_FILE', `Unsupported XLSX ZIP compression method ${compressionMethod}.`);
    }
    entries.set(fileName, content);
  }

  return entries;
}

export function parseXlsxRecords(buffer: Buffer): Array<Record<string, unknown>> {
  const entries = readZipEntriesSafely(buffer);

  // Guard against XML External Entities (XXE) / DOCTYPE in any XML entry
  for (const [name, data] of entries.entries()) {
    if (name.endsWith('.xml')) {
      const sample = data.toString('utf8');
      if (/<!DOCTYPE\b|<!ENTITY\b/i.test(sample)) {
        throw new BulkImportParseError('MALFORMED_FILE', 'Unsafe XML DOCTYPE/ENTITY declaration detected in XLSX file.');
      }
    }
  }

  // Parse shared strings if present
  const sharedStrings: string[] = [];
  const sharedXmlBuf = entries.get('xl/sharedStrings.xml');
  if (sharedXmlBuf) {
    const sharedXml = sharedXmlBuf.toString('utf8');
    const siMatches = sharedXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/gi);
    for (const m of siMatches) {
      const parts: string[] = [];
      for (const tMatch of m[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/gi)) {
        parts.push(decodeXmlEntities(tMatch[1]));
      }
      sharedStrings.push(parts.join(''));
    }
  }

  // Find first worksheet
  const sheetKey =
    entries.has('xl/worksheets/sheet1.xml')
      ? 'xl/worksheets/sheet1.xml'
      : Array.from(entries.keys()).find(k => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k));
  if (!sheetKey) {
    throw new BulkImportParseError('MALFORMED_FILE', 'XLSX archive contains no worksheet (xl/worksheets/sheet1.xml).');
  }

  const sheetXml = entries.get(sheetKey)!.toString('utf8');
  const matrix: string[][] = [];

  for (const rowMatch of sheetXml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/gi)) {
    const rowValues: string[] = [];
    let implicitCol = 0;
    for (const cellMatch of rowMatch[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/gi)) {
      const attrs = cellMatch[1];
      const inner = cellMatch[2];
      const refMatch = attrs.match(/\br="([A-Z]+)\d+"/i);
      const colIdx = refMatch ? columnLettersToIndex(refMatch[1].toUpperCase()) : implicitCol;
      implicitCol = colIdx + 1;

      const typeMatch = attrs.match(/\bt="([^"]+)"/i);
      const cellType = typeMatch ? typeMatch[1] : 'n';

      // Note: ignore <f> formula elements; read only evaluated <v> or inline <t>, and still pass through formula sanitizer later
      let value = '';
      if (cellType === 's') {
        const vMatch = inner.match(/<v\b[^>]*>([\s\S]*?)<\/v>/i);
        const idx = vMatch ? Number(vMatch[1].trim()) : -1;
        value = Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : '';
      } else if (cellType === 'inlineStr') {
        const parts: string[] = [];
        for (const tMatch of inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/gi)) {
          parts.push(decodeXmlEntities(tMatch[1]));
        }
        value = parts.join('');
      } else {
        const vMatch = inner.match(/<v\b[^>]*>([\s\S]*?)<\/v>/i);
        value = vMatch ? decodeXmlEntities(vMatch[1]) : '';
      }

      while (rowValues.length <= colIdx) {
        rowValues.push('');
      }
      rowValues[colIdx] = value;
    }
    if (rowValues.some(v => v.trim().length > 0)) {
      matrix.push(rowValues);
    }
  }

  if (matrix.length < 2) {
    throw new BulkImportParseError('EMPTY_IMPORT', 'XLSX worksheet must contain a header row and at least one data row.');
  }

  const headers = matrix[0].map(h => h.trim());
  const records: Array<Record<string, unknown>> = [];
  for (let r = 1; r < matrix.length; r += 1) {
    const row = matrix[r];
    const obj: Record<string, unknown> = {};
    for (let c = 0; c < headers.length; c += 1) {
      const header = headers[c];
      if (!header) continue;
      obj[header] = row[c] ?? '';
    }
    records.push(obj);
  }
  return records;
}

/**
 * Helper to create a valid minimal OOXML .xlsx Buffer (for export templates & automated tests).
 */
export function createMinimalXlsxBuffer(headers: string[], rows: Array<Array<string | number>>): Buffer {
  const escapeXml = (s: string) =>
    s
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const toColName = (idx: number) => {
    let n = idx + 1;
    let out = '';
    while (n > 0) {
      const rem = (n - 1) % 26;
      out = String.fromCharCode(65 + rem) + out;
      n = Math.floor((n - 1) / 26);
    }
    return out;
  };

  const allRows: Array<Array<string | number>> = [headers, ...rows];
  const sheetRowsXml = allRows
    .map((row, rIdx) => {
      const cellsXml = row
        .map((val, cIdx) => {
          const ref = `${toColName(cIdx)}${rIdx + 1}`;
          return `<c r="${ref}" t="inlineStr"><is><t>${escapeXml(String(val ?? ''))}</t></is></c>`;
        })
        .join('');
      return `<row r="${rIdx + 1}">${cellsXml}</row>`;
    })
    .join('');

  const files: Array<{ name: string; data: Buffer }> = [
    {
      name: '[Content_Types].xml',
      data: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8"?>' +
          '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
          '<Default Extension="xml" ContentType="application/xml"/>' +
          '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
          '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
          '</Types>',
        'utf8'
      )
    },
    {
      name: '_rels/.rels',
      data: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
          '</Relationships>',
        'utf8'
      )
    },
    {
      name: 'xl/workbook.xml',
      data: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8"?>' +
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
          '<sheets><sheet name="Questions" sheetId="1" r:id="rId1"/></sheets>' +
          '</workbook>',
        'utf8'
      )
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
          '</Relationships>',
        'utf8'
      )
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRowsXml}</sheetData></worksheet>`,
        'utf8'
      )
    }
  ];

  // Build valid ZIP archive (stored method 0) with CRC32
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf: Buffer) => {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      crc = crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  };

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8');
    const crc = crc32(file.data);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8); // store
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(file.data.length, 18);
    localHeader.writeUInt32LE(file.data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(file.data.length, 20);
    centralHeader.writeUInt32LE(file.data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    localParts.push(localHeader, nameBuf, file.data);
    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + file.data.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

function pickField(
  raw: Record<string, unknown>,
  mappedKey: string | undefined,
  aliases: string[]
): unknown {
  const candidates = mappedKey ? [mappedKey, ...aliases] : aliases;
  const lowerMap = new Map<string, unknown>();
  for (const [k, v] of Object.entries(raw)) {
    lowerMap.set(k.trim().toLowerCase(), v);
  }
  for (const key of candidates) {
    if (Object.prototype.hasOwnProperty.call(raw, key) && raw[key] !== undefined && raw[key] !== '') {
      return raw[key];
    }
    const lowerVal = lowerMap.get(key.trim().toLowerCase());
    if (lowerVal !== undefined && lowerVal !== '') {
      return lowerVal;
    }
  }
  return undefined;
}

function parseOptionsField(
  raw: Record<string, unknown>,
  neutralizedFields: string[]
): Array<{ key: string; text: string }> | null {
  const rawOptions = pickField(raw, undefined, ['options', 'choices']);
  if (Array.isArray(rawOptions) && rawOptions.length > 0) {
    return rawOptions
      .map((entry, idx) => {
        if (typeof entry === 'string') {
          const letters = ['A', 'B', 'C', 'D', 'E'];
          return {
            key: letters[idx] || String(idx + 1),
            text: sanitizeSpreadsheetText(entry, `options[${idx}]`, neutralizedFields)
          };
        }
        const obj = entry as Record<string, unknown>;
        return {
          key: sanitizeSpreadsheetText(obj.key, `options[${idx}].key`, neutralizedFields).toUpperCase(),
          text: sanitizeSpreadsheetText(obj.text, `options[${idx}].text`, neutralizedFields)
        };
      })
      .filter(o => o.key && o.text);
  }
  if (typeof rawOptions === 'string' && rawOptions.trim()) {
    try {
      const parsed = JSON.parse(rawOptions);
      if (Array.isArray(parsed)) {
        return parseOptionsField({ options: parsed }, neutralizedFields);
      }
    } catch {
      // Pipe-delimited format: "A: text | B: text | C: text | D: text"
      const parts = rawOptions.split('|').map(p => p.trim()).filter(Boolean);
      const parsed: Array<{ key: string; text: string }> = [];
      for (let i = 0; i < parts.length; i += 1) {
        const m = parts[i].match(/^([A-E])\s*[:.)-]\s*(.+)$/i);
        if (m) {
          parsed.push({
            key: m[1].toUpperCase(),
            text: sanitizeSpreadsheetText(m[2], `options[${i}]`, neutralizedFields)
          });
        }
      }
      if (parsed.length > 0) return parsed;
    }
  }

  // Flat spreadsheet columns: optionA, optionB, optionC, optionD, optionE
  const flat: Array<{ key: string; text: string }> = [];
  for (const letter of ['A', 'B', 'C', 'D', 'E']) {
    const val = pickField(raw, undefined, [`option${letter}`, `option_${letter.toLowerCase()}`, `choice_${letter.toLowerCase()}`]);
    if (val !== undefined && String(val).trim()) {
      flat.push({
        key: letter,
        text: sanitizeSpreadsheetText(val, `option${letter}`, neutralizedFields)
      });
    }
  }
  return flat.length > 0 ? flat : null;
}

function parseRubricField(
  raw: Record<string, unknown>,
  neutralizedFields: string[]
): Array<{ stepDescription: string; marksAwarded: number; keywords?: string[] }> | null {
  const rawRubric = pickField(raw, undefined, ['markingRubric', 'marking_rubric', 'markingCriteria', 'marking_criteria', 'rubric']);
  if (!rawRubric) return null;
  if (Array.isArray(rawRubric)) {
    const out = rawRubric
      .map((entry, idx) => {
        const obj = entry as Record<string, unknown>;
        return {
          stepDescription: sanitizeSpreadsheetText(
            obj.stepDescription ?? obj.step ?? obj.description,
            `markingRubric[${idx}]`,
            neutralizedFields
          ),
          marksAwarded: Number(obj.marksAwarded ?? obj.marks ?? 0),
          ...(Array.isArray(obj.keywords)
            ? { keywords: obj.keywords.map(k => sanitizeSpreadsheetText(k, `markingRubric[${idx}].keywords`, neutralizedFields)).filter(Boolean) }
            : {})
        };
      })
      .filter(s => s.stepDescription);
    return out.length > 0 ? out : null;
  }
  if (typeof rawRubric === 'string' && rawRubric.trim()) {
    try {
      const parsed = JSON.parse(rawRubric);
      if (Array.isArray(parsed)) {
        return parseRubricField({ markingRubric: parsed }, neutralizedFields);
      }
    } catch {
      // Semicolon format: "Step 1 description (4); Step 2 description (6)" or "Step 1:4; Step 2:6"
      const parts = rawRubric.split(';').map(s => s.trim()).filter(Boolean);
      const steps: Array<{ stepDescription: string; marksAwarded: number }> = [];
      for (let i = 0; i < parts.length; i += 1) {
        const m = parts[i].match(/^(.+?)\s*(?:\((\d+)\)|:\s*(\d+))$/);
        if (m) {
          steps.push({
            stepDescription: sanitizeSpreadsheetText(m[1], `markingRubric[${i}]`, neutralizedFields),
            marksAwarded: Number(m[2] ?? m[3])
          });
        }
      }
      if (steps.length > 0) return steps;
    }
  }
  return null;
}

export interface ExistingQuestionForDedup {
  id: string;
  stem: string;
  subjectReferenceId: string;
  classGradeName: string;
}

export function parseAndValidateBulkImport(
  request: BulkImportParseRequest,
  existingSchoolQuestions: ExistingQuestionForDedup[] = []
): BulkImportPreviewResult {
  const maxBytes = request.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRows = request.maxRows ?? DEFAULT_MAX_ROWS;
  const format = normalizeImportFormat(request.format, request.fileName);
  const fileName = String(request.fileName || `import.${format}`).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 160);

  let rawBuffer: Buffer;
  let rawRecords: Array<Record<string, unknown>>;

  if (format === 'json' && Array.isArray(request.items)) {
    rawBuffer = Buffer.from(JSON.stringify(request.items), 'utf8');
    if (rawBuffer.length > maxBytes) {
      throw new BulkImportParseError('FILE_TOO_LARGE', `Import payload exceeds maximum allowed size (${maxBytes} bytes).`, 413);
    }
    rawRecords = request.items;
  } else {
    if (Buffer.isBuffer(request.content)) {
      rawBuffer = request.content;
    } else if (typeof request.contentBase64 === 'string' && request.contentBase64.trim()) {
      rawBuffer = Buffer.from(request.contentBase64, 'base64');
    } else if (typeof request.content === 'string') {
      rawBuffer = Buffer.from(request.content, 'utf8');
    } else {
      throw new BulkImportParseError('EMPTY_IMPORT', 'No import file content or items array was provided.');
    }

    if (rawBuffer.length === 0) {
      throw new BulkImportParseError('EMPTY_IMPORT', 'Uploaded import file is empty.');
    }
    if (rawBuffer.length > maxBytes) {
      throw new BulkImportParseError('FILE_TOO_LARGE', `Import file exceeds maximum allowed size of ${Math.round(maxBytes / (1024 * 1024))} MB.`, 413);
    }

    if (format === 'csv') {
      rawRecords = parseCsvRecords(rawBuffer.toString('utf8'));
    } else if (format === 'xlsx') {
      rawRecords = parseXlsxRecords(rawBuffer);
    } else {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBuffer.toString('utf8'));
      } catch {
        throw new BulkImportParseError('MALFORMED_FILE', 'Malformed JSON import payload.');
      }
      if (Array.isArray(parsed)) {
        rawRecords = parsed as Array<Record<string, unknown>>;
      } else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).items)) {
        rawRecords = (parsed as Record<string, unknown>).items as Array<Record<string, unknown>>;
      } else {
        throw new BulkImportParseError('MALFORMED_FILE', 'JSON import must be an array of question objects or an object containing an "items" array.');
      }
    }
  }

  if (rawRecords.length === 0) {
    throw new BulkImportParseError('EMPTY_IMPORT', 'Import contains zero question rows.');
  }
  if (rawRecords.length > maxRows) {
    throw new BulkImportParseError('TOO_MANY_ROWS', `Import exceeds maximum row limit of ${maxRows} questions per batch.`);
  }

  const fileSha256 = crypto.createHash('sha256').update(rawBuffer).digest('hex');

  // Pre-build fingerprints for existing school bank items for exact & near-duplicate detection
  const existingFingerprints = existingSchoolQuestions.map(q => ({
    questionId: q.id,
    subjectKey: q.subjectReferenceId.trim().toLowerCase(),
    classKey: q.classGradeName.trim().toLowerCase(),
    canonicalStemSha256: computeCanonicalStemSha256(q.stem),
    fingerprint: buildQuestionFingerprint({ stem: q.stem })
  }));

  const batchAcceptedFingerprints: Array<{
    rowNumber: number;
    subjectKey: string;
    classKey: string;
    canonicalStemSha256: string;
    fingerprint: ReturnType<typeof buildQuestionFingerprint>;
  }> = [];

  const rows: BulkImportValidatedRow[] = [];
  let formulaSanitizationsCount = 0;

  for (let i = 0; i < rawRecords.length; i += 1) {
    const rowNumber = i + 1;
    const raw = rawRecords[i];
    const errors: BulkImportRowIssue[] = [];
    const warnings: BulkImportRowIssue[] = [];
    const neutralizedFields: string[] = [];

    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      rows.push({
        rowNumber,
        status: 'rejected',
        errors: [{ code: 'INVALID_ROW', field: 'row', message: 'Row must be a valid key-value object.' }],
        warnings: [],
        formulaNeutralizedFields: []
      });
      continue;
    }

    // Security invariant: never honour client-supplied approval claims in bulk import
    const suppliedReviewStatus = String(pickField(raw, undefined, ['reviewStatus', 'review_status', 'status']) || '').trim().toLowerCase();
    if (suppliedReviewStatus === 'approved' || pickField(raw, undefined, ['reviewerId', 'reviewer_id', 'approvalTimestamp', 'approval_timestamp'])) {
      warnings.push({
        code: 'APPROVAL_CLAIM_IGNORED',
        field: 'reviewStatus',
        message: 'Client-supplied approval metadata is ignored. Imported questions always enter pending_review.'
      });
    }

    const mapping = request.fieldMapping || {};
    const subjectReferenceId = sanitizeSpreadsheetText(
      pickField(raw, mapping.subjectReferenceId, ['subjectReferenceId', 'subject_reference_id', 'subject', 'subjectName']) ??
        request.defaultSubjectReferenceId,
      'subjectReferenceId',
      neutralizedFields
    );
    const classGradeName = sanitizeSpreadsheetText(
      pickField(raw, mapping.classGradeName, ['classGradeName', 'class_grade_name', 'class_grade', 'classGrade', 'class', 'grade', 'grade_level']) ??
        request.defaultClassGradeName,
      'classGradeName',
      neutralizedFields
    );
    const curriculumVersionId = sanitizeSpreadsheetText(
      pickField(raw, mapping.curriculumVersionId, ['curriculumVersionId', 'curriculum_version_id', 'curriculumVersion']) ??
        request.defaultCurriculumVersionId ??
        'NERDC-9YEAR-BASIC-2024',
      'curriculumVersionId',
      neutralizedFields
    );
    const topicReferenceId = sanitizeSpreadsheetText(
      pickField(raw, mapping.topicReferenceId, ['topicReferenceId', 'topic_reference_id', 'topic', 'topicTitle']) ?? 'general',
      'topicReferenceId',
      neutralizedFields
    );
    const questionTypeRaw = sanitizeSpreadsheetText(
      pickField(raw, mapping.questionType, ['questionType', 'question_type', 'type']) ?? 'objective',
      'questionType',
      neutralizedFields
    ).toLowerCase();
    const stem = sanitizeSpreadsheetText(
      pickField(raw, mapping.stem, ['stem', 'question', 'questionText', 'prompt']),
      'stem',
      neutralizedFields
    );
    const correctAnswer = sanitizeSpreadsheetText(
      pickField(raw, mapping.correctAnswer, ['correctAnswer', 'correct_answer', 'answer', 'answerKey', 'expectedAnswer']),
      'correctAnswer',
      neutralizedFields
    );
    const explanation = sanitizeSpreadsheetText(
      pickField(raw, mapping.explanation, ['explanation', 'rationale', 'markingNotes']) ?? '',
      'explanation',
      neutralizedFields
    );
    const rawMarks = pickField(raw, mapping.marks, ['marks', 'score', 'points']);
    const marks = rawMarks !== undefined && String(rawMarks).trim() !== '' ? Number(rawMarks) : 2;
    const difficultyRaw = sanitizeSpreadsheetText(
      pickField(raw, mapping.difficulty, ['difficulty', 'level']) ?? 'Medium',
      'difficulty',
      neutralizedFields
    ).toLowerCase();
    const cognitiveDemand = sanitizeSpreadsheetText(
      pickField(raw, mapping.cognitiveDemand, ['cognitiveDemand', 'cognitive_demand', 'bloomLevel']) ?? 'Applying',
      'cognitiveDemand',
      neutralizedFields
    );
    const sourceReference = sanitizeSpreadsheetText(
      pickField(raw, mapping.sourceReference, ['sourceReference', 'source_reference', 'source']) ?? '',
      'sourceReference',
      neutralizedFields
    );
    const rawProvenanceCategory = sanitizeSpreadsheetText(
      pickField(raw, mapping.sourceCategory, ['sourceCategory', 'source_category', 'provenanceCategory', 'provenance_category']) ?? '',
      'sourceCategory',
      neutralizedFields
    ).toLowerCase();
    const rawSourceType = sanitizeSpreadsheetText(
      pickField(raw, undefined, ['sourceType', 'source_type']) ?? '',
      'sourceType',
      neutralizedFields
    ).toLowerCase();
    const rawCopyrightStatus = sanitizeSpreadsheetText(
      pickField(raw, mapping.copyrightStatus, ['copyrightStatus', 'copyright_status', 'rightsStatus']) ?? 'school_owned',
      'copyrightStatus',
      neutralizedFields
    ).toLowerCase();
    const verificationEvidence = sanitizeSpreadsheetText(
      pickField(raw, undefined, ['sourceEvidence', 'verificationEvidence', 'verification_evidence']) ?? '',
      'verificationEvidence',
      neutralizedFields
    );

    if (neutralizedFields.length > 0) {
      formulaSanitizationsCount += neutralizedFields.length;
      warnings.push({
        code: 'FORMULA_INJECTION_NEUTRALIZED',
        field: neutralizedFields.join(','),
        message: `Spreadsheet formula prefix neutralized on field(s): ${neutralizedFields.join(', ')}.`
      });
    }

    // Core field validation
    if (!subjectReferenceId) {
      errors.push({ code: 'MISSING_SUBJECT', field: 'subjectReferenceId', message: 'Subject is required.' });
    }
    if (!classGradeName) {
      errors.push({ code: 'MISSING_CLASS_GRADE', field: 'classGradeName', message: 'Class/grade level is required.' });
    }
    if (!VALID_QUESTION_TYPES.has(questionTypeRaw)) {
      errors.push({
        code: 'INVALID_QUESTION_TYPE',
        field: 'questionType',
        message: `Invalid questionType "${questionTypeRaw}". Must be one of: ${Array.from(VALID_QUESTION_TYPES).join(', ')}.`
      });
    }
    if (stem.length < 8) {
      errors.push({ code: 'INVALID_STEM', field: 'stem', message: 'Question stem must be at least 8 characters.' });
    }
    if (!Number.isInteger(marks) || marks <= 0 || marks > 100) {
      errors.push({ code: 'INVALID_MARKS', field: 'marks', message: 'Marks must be a whole number between 1 and 100.' });
    }
    const difficulty = VALID_DIFFICULTIES.get(difficultyRaw);
    if (!difficulty) {
      errors.push({
        code: 'INVALID_DIFFICULTY',
        field: 'difficulty',
        message: `Invalid difficulty "${difficultyRaw}". Must be Easy, Medium, or Hard.`
      });
    }

    // Provenance & copyright validation
    const copyrightStatus = (VALID_COPYRIGHT_STATUSES.has(rawCopyrightStatus)
      ? rawCopyrightStatus
      : 'rights_review_required') as CopyrightStatus;
    if (!VALID_COPYRIGHT_STATUSES.has(rawCopyrightStatus)) {
      errors.push({
        code: 'INVALID_COPYRIGHT_STATUS',
        field: 'copyrightStatus',
        message: `Unsupported copyrightStatus "${rawCopyrightStatus}".`
      });
    }
    if (copyrightStatus === 'restricted') {
      errors.push({
        code: 'RESTRICTED_COPYRIGHT_BLOCKED',
        field: 'copyrightStatus',
        message: 'Questions with restricted copyright cannot be imported.'
      });
    }

    let provenanceCategory: ProvenanceCategory = 'school_authorized_sample';
    if (rawProvenanceCategory) {
      if (!VALID_PROVENANCE_CATEGORIES.has(rawProvenanceCategory)) {
        errors.push({
          code: 'INVALID_PROVENANCE_CATEGORY',
          field: 'sourceCategory',
          message: `Unsupported provenance category "${rawProvenanceCategory}".`
        });
      } else {
        provenanceCategory = rawProvenanceCategory as ProvenanceCategory;
      }
    } else if (rawSourceType === 'verified_past_question') {
      provenanceCategory = 'officially_sourced_past_exam';
    } else if (rawSourceType === 'teacher_authored') {
      provenanceCategory = 'teacher_authored';
    } else if (rawSourceType === 'ai_practice') {
      provenanceCategory = 'ai_generated';
    } else if (rawSourceType === 'official_sample') {
      provenanceCategory = 'school_authorized_sample';
    }

    // Prevent unsubstantiated claims of official external past exams
    if (
      (provenanceCategory === 'officially_sourced_past_exam' || rawSourceType === 'verified_past_question') &&
      (!sourceReference || !verificationEvidence)
    ) {
      errors.push({
        code: 'UNVERIFIED_PAST_EXAM_CLAIM',
        field: 'sourceReference',
        message:
          'Questions claiming officially_sourced_past_exam / verified_past_question provenance require both sourceReference and verificationEvidence.'
      });
    }
    if (
      provenanceCategory !== 'officially_sourced_past_exam' &&
      (OFFICIAL_CLAIM_RE.test(stem) || OFFICIAL_CLAIM_RE.test(sourceReference))
    ) {
      errors.push({
        code: 'MISREPRESENTED_OFFICIAL_PAST_EXAM',
        field: 'sourceCategory',
        message: 'Non-official sample or teacher items must not claim to be official WAEC/NECO/BECE/JAMB past papers.'
      });
    }

    // Options / answer key / rubric validation
    const options = parseOptionsField(raw, neutralizedFields);
    const markingRubric = parseRubricField(raw, neutralizedFields);

    if (questionTypeRaw === 'objective') {
      if (!options || options.length < 2) {
        errors.push({
          code: 'MISSING_OPTIONS',
          field: 'options',
          message: 'Objective questions must provide at least 2 distinct options (options array or optionA..optionD columns).'
        });
      } else {
        const seenOptKeys = new Set<string>();
        const seenOptTexts = new Set<string>();
        for (const opt of options) {
          if (seenOptKeys.has(opt.key)) {
            errors.push({ code: 'DUPLICATE_OPTION_KEY', field: 'options', message: `Duplicate option key "${opt.key}".` });
          }
          if (seenOptTexts.has(opt.text.toLowerCase())) {
            errors.push({ code: 'DUPLICATE_OPTION_TEXT', field: 'options', message: `Duplicate option text "${opt.text}".` });
          }
          seenOptKeys.add(opt.key);
          seenOptTexts.add(opt.text.toLowerCase());
        }
        const normalizedKey = correctAnswer.toUpperCase();
        const matchesKey = seenOptKeys.has(normalizedKey);
        const matchesText = options.some(o => o.text.toLowerCase() === correctAnswer.toLowerCase());
        if (!correctAnswer || (!matchesKey && !matchesText)) {
          errors.push({
            code: 'INVALID_ANSWER_KEY',
            field: 'correctAnswer',
            message: `Objective correctAnswer "${correctAnswer}" must match one of the provided option keys (${Array.from(seenOptKeys).join(', ')}).`
          });
        }
      }
    } else if (questionTypeRaw === 'true_false') {
      const normTf = correctAnswer.trim().toLowerCase();
      if (!['true', 'false', 't', 'f'].includes(normTf)) {
        errors.push({
          code: 'INVALID_ANSWER_KEY',
          field: 'correctAnswer',
          message: `True/False correctAnswer must be "True" or "False" (got "${correctAnswer}").`
        });
      }
    } else if (questionTypeRaw === 'fill_in_the_gap') {
      if (!correctAnswer) {
        errors.push({
          code: 'MISSING_EXPECTED_ANSWER',
          field: 'correctAnswer',
          message: 'Fill-in-the-gap questions require a non-empty expected answer.'
        });
      }
    } else {
      if (!correctAnswer) {
        errors.push({
          code: 'MISSING_EXPECTED_ANSWER',
          field: 'correctAnswer',
          message: `${questionTypeRaw} questions require an expected/model answer.`
        });
      }
      if (markingRubric) {
        const sum = markingRubric.reduce((acc, step) => acc + Number(step.marksAwarded || 0), 0);
        if (sum !== marks) {
          errors.push({
            code: 'RUBRIC_MARK_MISMATCH',
            field: 'markingRubric',
            message: `Marking criteria total (${sum}) does not equal question marks (${marks}).`
          });
        }
      } else if (questionTypeRaw === 'theory' || questionTypeRaw === 'practical' || questionTypeRaw === 'essay' || questionTypeRaw === 'structured') {
        errors.push({
          code: 'MISSING_MARKING_CRITERIA',
          field: 'markingRubric',
          message: `${questionTypeRaw} questions require structured markingRubric criteria summing to marks.`
        });
      }
    }

    if (errors.length > 0) {
      rows.push({
        rowNumber,
        status: 'rejected',
        errors,
        warnings,
        formulaNeutralizedFields: neutralizedFields
      });
      continue;
    }

    // Duplicate & near-duplicate detection against existing school bank and earlier batch rows
    const canonicalStemSha256 = computeCanonicalStemSha256(stem);
    const candidateFp = buildQuestionFingerprint({ stem });
    const subjectKey = subjectReferenceId.toLowerCase();
    const classKey = classGradeName.toLowerCase();

    let duplicateOf: BulkImportValidatedRow['duplicateOf'];

    // 1. Exact or near-duplicate against existing school question bank
    const sameScopeExisting = existingFingerprints.filter(
      e => e.subjectKey === subjectKey && e.classKey === classKey
    );
    const exactExisting = sameScopeExisting.find(e => e.canonicalStemSha256 === canonicalStemSha256);
    if (exactExisting) {
      duplicateOf = {
        scope: 'existing_bank',
        matchType: 'exact',
        existingQuestionId: exactExisting.questionId,
        similarity: 1
      };
    } else if (sameScopeExisting.length > 0) {
      const evalExisting = evaluateQuestionUniqueness({
        candidate: candidateFp,
        existingFingerprints: sameScopeExisting.map(e => ({
          isSameTenant: true,
          assessmentTier: 'high_stakes_exam',
          canonicalHash: e.fingerprint.canonicalHash,
          skeletonHash: e.fingerprint.skeletonHash,
          shingleHashes: e.fingerprint.shingleHashes,
          semanticVector: e.fingerprint.semanticVector,
          embeddingModel: e.fingerprint.embeddingModel
        })),
        batchFingerprints: [],
        tier: 'high_stakes_exam'
      });
      if (!evalExisting.unique) {
        duplicateOf = {
          scope: 'existing_bank',
          matchType: evalExisting.reason === 'exact_canonical_duplicate' ? 'exact' : 'near_duplicate',
          similarity: evalExisting.similarityScore
        };
      }
    }

    // 2. Exact or near-duplicate within the same upload batch
    if (!duplicateOf) {
      const sameScopeBatch = batchAcceptedFingerprints.filter(
        b => b.subjectKey === subjectKey && b.classKey === classKey
      );
      const exactBatch = sameScopeBatch.find(b => b.canonicalStemSha256 === canonicalStemSha256);
      if (exactBatch) {
        duplicateOf = {
          scope: 'within_batch',
          matchType: 'exact',
          existingRowNumber: exactBatch.rowNumber,
          similarity: 1
        };
      } else if (sameScopeBatch.length > 0) {
        const evalBatch = evaluateQuestionUniqueness({
          candidate: candidateFp,
          existingFingerprints: [],
          batchFingerprints: sameScopeBatch.map(b => b.fingerprint),
          tier: 'high_stakes_exam'
        });
        if (!evalBatch.unique) {
          duplicateOf = {
            scope: 'within_batch',
            matchType: evalBatch.reason === 'exact_canonical_duplicate' ? 'exact' : 'near_duplicate',
            existingRowNumber: sameScopeBatch[0]?.rowNumber,
            similarity: evalBatch.similarityScore
          };
        }
      }
    }

    if (duplicateOf) {
      rows.push({
        rowNumber,
        status: 'duplicate',
        errors: [],
        warnings: [
          ...warnings,
          {
            code: duplicateOf.matchType === 'exact' ? 'EXACT_DUPLICATE' : 'NEAR_DUPLICATE',
            field: 'stem',
            message:
              duplicateOf.scope === 'existing_bank'
                ? `Matches existing school question bank item (${duplicateOf.matchType}).`
                : `Duplicates earlier row #${duplicateOf.existingRowNumber} in this upload batch (${duplicateOf.matchType}).`
          }
        ],
        duplicateOf,
        formulaNeutralizedFields: neutralizedFields
      });
      continue;
    }

    // Normalize objective correctAnswer to uppercase key if matched by option text
    let finalCorrectAnswer = correctAnswer;
    if (questionTypeRaw === 'objective' && options) {
      const upperKey = correctAnswer.toUpperCase();
      const matchedByKey = options.find(o => o.key === upperKey);
      if (matchedByKey) {
        finalCorrectAnswer = matchedByKey.key;
      } else {
        const matchedByText = options.find(o => o.text.toLowerCase() === correctAnswer.toLowerCase());
        if (matchedByText) finalCorrectAnswer = matchedByText.key;
      }
    }

    const mappedSourceType: QuestionSourceType = mapProvenanceCategoryToSourceType(
      provenanceCategory,
      Boolean(verificationEvidence),
      copyrightStatus
    );

    const learningObjectivesRaw = pickField(raw, undefined, ['learningObjectiveIds', 'learningObjectives', 'learning_objectives']);
    const learningObjectiveIds = Array.isArray(learningObjectivesRaw)
      ? learningObjectivesRaw.map(v => sanitizeSpreadsheetText(v, 'learningObjectiveIds', neutralizedFields)).filter(Boolean)
      : typeof learningObjectivesRaw === 'string' && learningObjectivesRaw.trim()
      ? learningObjectivesRaw
          .split(';')
          .map(v => sanitizeSpreadsheetText(v, 'learningObjectiveIds', neutralizedFields))
          .filter(Boolean)
      : [];

    const normalizedItem: BulkImportValidatedRow['normalizedItem'] = {
      subjectReferenceId,
      classGradeName,
      curriculumVersionId,
      topicReferenceId,
      learningObjectiveIds,
      questionType: questionTypeRaw as QuestionType,
      stem,
      options: questionTypeRaw === 'objective' ? options : null,
      correctAnswer: finalCorrectAnswer,
      explanation,
      markingRubric: questionTypeRaw === 'objective' ? null : markingRubric,
      marks,
      difficulty: difficulty!,
      cognitiveDemand,
      sourceType: mappedSourceType,
      sourceReference: sourceReference || `Bulk Import (${fileName})`,
      creationMethod: 'imported',
      // HARD INVARIANT: Imported questions ALWAYS start in pending_review
      reviewStatus: 'pending_review',
      provenanceCategory,
      copyrightStatus,
      canonicalStemSha256,
      metadata: {
        provenanceCategory,
        copyrightStatus,
        verificationEvidence: verificationEvidence || null,
        importedFileName: fileName,
        importedRowNumber: rowNumber,
        canonicalStemSha256,
        formulaSanitized: neutralizedFields.length > 0
      }
    };

    batchAcceptedFingerprints.push({
      rowNumber,
      subjectKey,
      classKey,
      canonicalStemSha256,
      fingerprint: candidateFp
    });

    rows.push({
      rowNumber,
      status: 'valid',
      errors: [],
      warnings,
      formulaNeutralizedFields: neutralizedFields,
      normalizedItem
    });
  }

  return {
    format,
    fileName,
    fileSha256,
    fileSizeBytes: rawBuffer.length,
    totalRows: rawRecords.length,
    validRows: rows.filter(r => r.status === 'valid').length,
    duplicateRows: rows.filter(r => r.status === 'duplicate').length,
    rejectedRows: rows.filter(r => r.status === 'rejected').length,
    formulaSanitizationsCount,
    rows
  };
}
