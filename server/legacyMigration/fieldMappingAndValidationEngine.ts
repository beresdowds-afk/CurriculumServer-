import type {
  LegacyFieldMappingRule,
  LegacyMigrationDomain,
  LegacyMigrationStagingRecord,
  LegacyValidationClassification,
  LegacyValidationIssue,
  LegacyValidationReportSummary
} from '../../packages/shared-types/src/legacyDataMigration';

export interface DomainCanonicalFieldDef {
  readonly canonicalField: string;
  readonly aliases: readonly string[];
  readonly transform: LegacyFieldMappingRule['transform'];
}

const DOMAIN_FIELD_ALIASES: Readonly<Record<string, readonly DomainCanonicalFieldDef[]>> = Object.freeze({
  student_records: [
    {
      canonicalField: 'admissionNumber',
      aliases: ['admission no', 'admission number', 'adm no', 'adm_no', 'student id', 'reg number', 'reg no', 'registration no', 'admissionnumber'],
      transform: 'uppercase'
    },
    {
      canonicalField: 'fullName',
      aliases: ['full name', 'student name', 'name', 'pupil name', 'learner name', 'fullname'],
      transform: 'trim'
    },
    {
      canonicalField: 'firstName',
      aliases: ['first name', 'firstname', 'given name', 'other names'],
      transform: 'trim'
    },
    {
      canonicalField: 'lastName',
      aliases: ['last name', 'lastname', 'surname', 'family name'],
      transform: 'trim'
    },
    {
      canonicalField: 'gender',
      aliases: ['gender', 'sex'],
      transform: 'gender_normalize'
    },
    {
      canonicalField: 'dateOfBirth',
      aliases: ['dob', 'date of birth', 'birth date', 'dateofbirth'],
      transform: 'iso_date'
    },
    {
      canonicalField: 'className',
      aliases: ['class', 'class name', 'grade', 'level', 'form', 'arm', 'classname'],
      transform: 'trim'
    },
    {
      canonicalField: 'academicSession',
      aliases: ['session', 'academic session', 'year', 'academic year', 'academicsession'],
      transform: 'academic_session_normalize'
    },
    {
      canonicalField: 'lifecycleStatus',
      aliases: ['status', 'student status', 'enrollment status', 'enrolment status', 'lifecyclestatus'],
      transform: 'lifecycle_status_normalize'
    },
    {
      canonicalField: 'admissionDate',
      aliases: ['admission date', 'date admitted', 'enrolled date', 'admissiondate'],
      transform: 'iso_date'
    },
    {
      canonicalField: 'graduationDate',
      aliases: ['graduation date', 'date graduated', 'exit date', 'left date', 'graduationdate'],
      transform: 'iso_date'
    }
  ],
  guardian_family_records: [
    {
      canonicalField: 'studentAdmissionNumber',
      aliases: ['admission no', 'student id', 'reg no', 'student admission number', 'studentadmissionnumber'],
      transform: 'uppercase'
    },
    {
      canonicalField: 'guardianName',
      aliases: ['guardian name', 'parent name', 'father name', 'mother name', 'name', 'guardianname'],
      transform: 'trim'
    },
    {
      canonicalField: 'relationship',
      aliases: ['relationship', 'relation', 'guardian type'],
      transform: 'trim'
    },
    {
      canonicalField: 'phoneNumber',
      aliases: ['phone', 'phone number', 'mobile', 'tel', 'gsm', 'phonenumber'],
      transform: 'trim'
    },
    {
      canonicalField: 'email',
      aliases: ['email', 'email address', 'parent email'],
      transform: 'trim'
    }
  ],
  academic_results: [
    {
      canonicalField: 'admissionNumber',
      aliases: ['admission no', 'admission number', 'student id', 'reg number', 'reg no', 'admissionnumber'],
      transform: 'uppercase'
    },
    {
      canonicalField: 'studentName',
      aliases: ['student name', 'full name', 'name', 'studentname'],
      transform: 'trim'
    },
    {
      canonicalField: 'academicSession',
      aliases: ['session', 'academic session', 'year', 'academicsession'],
      transform: 'academic_session_normalize'
    },
    {
      canonicalField: 'term',
      aliases: ['term', 'academic term', 'semester'],
      transform: 'academic_term_normalize'
    },
    {
      canonicalField: 'className',
      aliases: ['class', 'class name', 'grade', 'level', 'classname'],
      transform: 'trim'
    },
    {
      canonicalField: 'subjectName',
      aliases: ['subject', 'subject name', 'course', 'subjectname'],
      transform: 'trim'
    },
    {
      canonicalField: 'caScore',
      aliases: ['ca', 'ca score', 'continuous assessment', 'test score', 'cascore'],
      transform: 'numeric_score'
    },
    {
      canonicalField: 'examScore',
      aliases: ['exam', 'exam score', 'examination', 'examscore'],
      transform: 'numeric_score'
    },
    {
      canonicalField: 'totalScore',
      aliases: ['total', 'total score', 'score', 'mark', 'totalscore'],
      transform: 'numeric_score'
    },
    {
      canonicalField: 'grade',
      aliases: ['grade', 'letter grade', 'remark'],
      transform: 'uppercase'
    }
  ],
  student_attendance: [
    {
      canonicalField: 'admissionNumber',
      aliases: ['admission no', 'student id', 'reg no', 'admissionnumber'],
      transform: 'uppercase'
    },
    {
      canonicalField: 'attendanceDate',
      aliases: ['date', 'attendance date', 'day', 'attendancedate'],
      transform: 'iso_date'
    },
    {
      canonicalField: 'status',
      aliases: ['status', 'attendance', 'attendance status', 'mark'],
      transform: 'attendance_status_normalize'
    },
    {
      canonicalField: 'academicSession',
      aliases: ['session', 'academic session', 'academicsession'],
      transform: 'academic_session_normalize'
    },
    {
      canonicalField: 'term',
      aliases: ['term', 'academic term'],
      transform: 'academic_term_normalize'
    },
    {
      canonicalField: 'className',
      aliases: ['class', 'class name', 'classname'],
      transform: 'trim'
    }
  ],
  staff_employee_records: [
    {
      canonicalField: 'staffNumber',
      aliases: ['staff no', 'staff id', 'employee id', 'employee no', 'file no', 'staffnumber'],
      transform: 'uppercase'
    },
    {
      canonicalField: 'fullName',
      aliases: ['full name', 'staff name', 'teacher name', 'employee name', 'name', 'fullname'],
      transform: 'trim'
    },
    {
      canonicalField: 'designation',
      aliases: ['designation', 'role', 'job title', 'position', 'post'],
      transform: 'trim'
    },
    {
      canonicalField: 'department',
      aliases: ['department', 'dept', 'unit'],
      transform: 'trim'
    },
    {
      canonicalField: 'hireDate',
      aliases: ['hire date', 'date employed', 'appointment date', 'date of appointment', 'hiredate'],
      transform: 'iso_date'
    },
    {
      canonicalField: 'separationDate',
      aliases: ['exit date', 'separation date', 'termination date', 'resignation date', 'retirement date', 'separationdate'],
      transform: 'iso_date'
    },
    {
      canonicalField: 'employmentStatus',
      aliases: ['status', 'employment status', 'staff status', 'employmentstatus'],
      transform: 'lifecycle_status_normalize'
    }
  ],
  historical_invoices: [
    {
      canonicalField: 'admissionNumber',
      aliases: ['admission no', 'student id', 'reg no', 'admissionnumber'],
      transform: 'uppercase'
    },
    {
      canonicalField: 'invoiceNumber',
      aliases: ['invoice no', 'invoice number', 'bill no', 'reference', 'invoicenumber'],
      transform: 'uppercase'
    },
    {
      canonicalField: 'academicSession',
      aliases: ['session', 'academic session', 'academicsession'],
      transform: 'academic_session_normalize'
    },
    {
      canonicalField: 'term',
      aliases: ['term', 'academic term'],
      transform: 'academic_term_normalize'
    },
    {
      canonicalField: 'amountMinor',
      aliases: ['amount', 'fee amount', 'invoice amount', 'total due', 'balance', 'amountminor'],
      transform: 'currency_minor_units'
    },
    {
      canonicalField: 'issueDate',
      aliases: ['date', 'issue date', 'invoice date', 'issuedate'],
      transform: 'iso_date'
    },
    {
      canonicalField: 'currency',
      aliases: ['currency', 'ccy'],
      transform: 'uppercase'
    }
  ],
  payments_receipts: [
    {
      canonicalField: 'admissionNumber',
      aliases: ['admission no', 'student id', 'reg no', 'admissionnumber'],
      transform: 'uppercase'
    },
    {
      canonicalField: 'receiptNumber',
      aliases: ['receipt no', 'receipt number', 'teller no', 'reference', 'receiptnumber'],
      transform: 'uppercase'
    },
    {
      canonicalField: 'amountMinor',
      aliases: ['amount', 'amount paid', 'paid', 'payment amount', 'amountminor'],
      transform: 'currency_minor_units'
    },
    {
      canonicalField: 'paymentDate',
      aliases: ['date', 'payment date', 'receipt date', 'paid on', 'paymentdate'],
      transform: 'iso_date'
    },
    {
      canonicalField: 'academicSession',
      aliases: ['session', 'academic session', 'academicsession'],
      transform: 'academic_session_normalize'
    },
    {
      canonicalField: 'term',
      aliases: ['term', 'academic term'],
      transform: 'academic_term_normalize'
    },
    {
      canonicalField: 'currency',
      aliases: ['currency', 'ccy'],
      transform: 'uppercase'
    }
  ]
});

function aliasSetForDomain(domain: LegacyMigrationDomain): readonly DomainCanonicalFieldDef[] {
  if (DOMAIN_FIELD_ALIASES[domain]) return DOMAIN_FIELD_ALIASES[domain];
  if (
    domain === 'examination_records' ||
    domain === 'continuous_assessment' ||
    domain === 'broadsheets_report_cards' ||
    domain === 'academic_transcripts'
  ) {
    return DOMAIN_FIELD_ALIASES.academic_results;
  }
  if (domain === 'teacher_attendance') return DOMAIN_FIELD_ALIASES.student_attendance;
  if (domain === 'staff_employment_history' || domain === 'departments_designations') {
    return DOMAIN_FIELD_ALIASES.staff_employee_records;
  }
  if (
    domain === 'historical_fee_schedules' ||
    domain === 'student_financial_accounts' ||
    domain === 'outstanding_balances'
  ) {
    return DOMAIN_FIELD_ALIASES.historical_invoices;
  }
  return DOMAIN_FIELD_ALIASES.student_records;
}

export function normalizeLegacyDate(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const parsed = new Date(`${s}T00:00:00Z`);
    if (!Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(s)) {
      return s;
    }
    return null;
  }
  const dmy = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (dmy) {
    const day = Number(dmy[1]);
    const month = Number(dmy[2]);
    const year = Number(dmy[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31 && year >= 1900 && year <= 2100) {
      const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const parsed = new Date(`${iso}T00:00:00Z`);
      if (!Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(iso)) {
        return iso;
      }
    }
    return null;
  }
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime()) && parsed.getUTCFullYear() >= 1900 && parsed.getUTCFullYear() <= 2100) {
    return parsed.toISOString().slice(0, 10);
  }
  return null;
}

export function normalizeLegacyGender(raw: unknown): 'male' | 'female' | 'other' | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim().toLowerCase();
  if (s === 'm' || s === 'male' || s === 'boy') return 'male';
  if (s === 'f' || s === 'female' || s === 'girl') return 'female';
  if (s === 'other' || s === 'non-binary') return 'other';
  return null;
}

export function normalizeAcademicSession(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim().replace(/\s+/g, '');
  const match = s.match(/^(\d{4})[/-](\d{2,4})$/);
  if (!match) return null;
  const startYear = Number(match[1]);
  const endPart = match[2].length === 2 ? Number(`${String(startYear).slice(0, 2)}${match[2]}`) : Number(match[2]);
  if (endPart !== startYear + 1 || startYear < 1950 || startYear > 2100) {
    return null;
  }
  return `${startYear}/${endPart}`;
}

export function normalizeAcademicTerm(raw: unknown): '1st_term' | '2nd_term' | '3rd_term' | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim().toLowerCase();
  if (['1', '1st', 'first', 'first term', '1st term', '1st_term', 'term 1'].includes(s)) return '1st_term';
  if (['2', '2nd', 'second', 'second term', '2nd term', '2nd_term', 'term 2'].includes(s)) return '2nd_term';
  if (['3', '3rd', 'third', 'third term', '3rd term', '3rd_term', 'term 3'].includes(s)) return '3rd_term';
  return null;
}

export function normalizeAttendanceStatus(raw: unknown): 'present' | 'absent' | 'late' | 'excused' | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim().toLowerCase();
  if (['p', 'present', '1', 'yes', 'tick'].includes(s)) return 'present';
  if (['a', 'absent', '0', 'no'].includes(s)) return 'absent';
  if (['l', 'late', 'tardy'].includes(s)) return 'late';
  if (['e', 'excused', 'sick', 'leave'].includes(s)) return 'excused';
  return null;
}

export function normalizeCurrencyMinorUnits(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.round(raw * 100);
  }
  const cleaned = String(raw)
    .replace(/[₦$£€, \sNGNngnUSDusd]/g, '')
    .trim();
  if (!cleaned || !/^-?\d+(?:\.\d{1,2})?$/.test(cleaned)) return null;
  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed)) return null;
  return Math.round(parsed * 100);
}

export function normalizeHistoricalLifecycleStatus(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim().toLowerCase();
  if (!s) return null;
  if (['graduated', 'alumni', 'old student', 'passed out', 'completed'].includes(s)) return 'graduated';
  if (['withdrawn', 'left', 'transferred out', 'transferred'].includes(s)) return 'withdrawn';
  if (['separated', 'resigned', 'retired', 'terminated', 'former', 'former staff', 'archived'].includes(s)) {
    return 'separated';
  }
  if (['active', 'current', 'enrolled'].includes(s)) return 'active';
  return s;
}

export function suggestFieldMappingRules(
  domain: LegacyMigrationDomain,
  sourceHeaders: readonly string[]
): LegacyFieldMappingRule[] {
  const defs = aliasSetForDomain(domain);
  const rules: LegacyFieldMappingRule[] = [];

  for (const header of sourceHeaders) {
    const normalizedHeader = header.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
    let matched: DomainCanonicalFieldDef | null = null;
    for (const def of defs) {
      if (
        def.canonicalField.toLowerCase() === normalizedHeader ||
        def.aliases.some(a => a === normalizedHeader)
      ) {
        matched = def;
        break;
      }
    }
    if (matched) {
      rules.push({
        sourceHeader: header,
        targetField: matched.canonicalField,
        transform: matched.transform,
        confidence: 0.96,
        confirmedByHuman: false,
        warning: null
      });
    } else {
      rules.push({
        sourceHeader: header,
        targetField: header.trim(),
        transform: 'trim',
        confidence: 0.55,
        confirmedByHuman: false,
        warning: 'UNMAPPED_LEGACY_HEADER_REVIEW_RECOMMENDED'
      });
    }
  }
  return rules;
}

export function applyFieldMappingRules(
  rawFields: Record<string, unknown>,
  rules: readonly LegacyFieldMappingRule[]
): Record<string, unknown> {
  const mapped: Record<string, unknown> = {};
  const ruleBySource = new Map<string, LegacyFieldMappingRule>();
  for (const rule of rules) {
    ruleBySource.set(rule.sourceHeader, rule);
  }

  for (const [sourceKey, rawValue] of Object.entries(rawFields)) {
    const rule = ruleBySource.get(sourceKey);
    const targetField = rule ? rule.targetField : sourceKey;
    const transform = rule ? rule.transform : 'trim';

    let transformed: unknown = rawValue;
    switch (transform) {
      case 'none':
        transformed = rawValue;
        break;
      case 'trim':
        transformed = typeof rawValue === 'string' ? rawValue.trim() : rawValue;
        break;
      case 'uppercase':
        transformed = typeof rawValue === 'string' ? rawValue.trim().toUpperCase() : rawValue;
        break;
      case 'iso_date':
        transformed = normalizeLegacyDate(rawValue);
        break;
      case 'gender_normalize':
        transformed = normalizeLegacyGender(rawValue);
        break;
      case 'academic_session_normalize':
        transformed = normalizeAcademicSession(rawValue);
        break;
      case 'academic_term_normalize':
        transformed = normalizeAcademicTerm(rawValue);
        break;
      case 'numeric_score': {
        const n = Number(String(rawValue ?? '').trim());
        transformed = rawValue === '' || rawValue === null || Number.isNaN(n) ? null : n;
        break;
      }
      case 'currency_minor_units':
        transformed = normalizeCurrencyMinorUnits(rawValue);
        break;
      case 'attendance_status_normalize':
        transformed = normalizeAttendanceStatus(rawValue);
        break;
      case 'lifecycle_status_normalize':
        transformed = normalizeHistoricalLifecycleStatus(rawValue);
        break;
    }

    mapped[targetField] = transformed;
  }

  // Split fullName into firstName/lastName if absent
  if (typeof mapped.fullName === 'string' && mapped.fullName.trim() && !mapped.firstName && !mapped.lastName) {
    const parts = mapped.fullName.trim().split(/\s+/);
    mapped.firstName = parts[0];
    mapped.lastName = parts.slice(1).join(' ') || parts[0];
  }

  return mapped;
}

export interface ValidationContext {
  readonly knownAdmissionNumbers: ReadonlySet<string>;
  readonly knownStaffNumbers: ReadonlySet<string>;
  readonly knownClasses?: ReadonlySet<string>;
  readonly knownSubjects?: ReadonlySet<string>;
  readonly existingResultCompositeKeys: ReadonlySet<string>;
  readonly seenBatchKeys: Set<string>;
}

export interface RecordValidationOutcome {
  readonly validationStatus: LegacyValidationClassification;
  readonly validationIssues: readonly LegacyValidationIssue[];
  readonly isHistoricalRecord: boolean;
  readonly historicalLifecycleStatus: string | null;
  readonly duplicateCandidateId: string | null;
}

export function validateStagedRecord(
  record: Pick<
    LegacyMigrationStagingRecord,
    'id' | 'domain' | 'rawExtractedFields' | 'mappedFields' | 'averageConfidence' | 'historicalPeriodLabel' | 'duplicateResolution'
  >,
  ctx: ValidationContext
): RecordValidationOutcome {
  const issues: LegacyValidationIssue[] = [];
  const f = record.mappedFields;
  let duplicateCandidateId: string | null = null;
  let unmatched = false;

  // Low AI extraction confidence ALWAYS requires human review
  if (record.averageConfidence < 0.75) {
    issues.push({
      code: 'LOW_EXTRACTION_CONFIDENCE',
      severity: 'review_required',
      field: '_extraction',
      message: `Extraction confidence (${Math.round(record.averageConfidence * 100)}%) is below 75%; human review is mandatory.`
    });
  }

  let isHistoricalRecord = Boolean(record.historicalPeriodLabel);
  let historicalLifecycleStatus: string | null =
    typeof f.lifecycleStatus === 'string'
      ? f.lifecycleStatus
      : typeof f.employmentStatus === 'string'
        ? f.employmentStatus
        : null;

  if (
    historicalLifecycleStatus &&
    ['graduated', 'alumni', 'withdrawn', 'separated', 'archived'].includes(historicalLifecycleStatus)
  ) {
    isHistoricalRecord = true;
  }

  switch (record.domain) {
    case 'student_records': {
      const adm = String(f.admissionNumber || '').trim().toUpperCase();
      const fullName = String(f.fullName || `${f.firstName || ''} ${f.lastName || ''}`).trim();
      if (!adm) {
        issues.push({
          code: 'MISSING_ADMISSION_NUMBER',
          severity: 'error',
          field: 'admissionNumber',
          message: 'Student admission number is required.'
        });
      }
      if (!fullName) {
        issues.push({
          code: 'MISSING_STUDENT_NAME',
          severity: 'error',
          field: 'fullName',
          message: 'Student full name is required.'
        });
      }
      if (record.rawExtractedFields['Date of Birth'] || record.rawExtractedFields['dob'] || record.rawExtractedFields['dateOfBirth']) {
        if (!f.dateOfBirth) {
          issues.push({
            code: 'INVALID_DATE_OF_BIRTH',
            severity: 'error',
            field: 'dateOfBirth',
            message: 'Date of birth could not be normalized to a valid calendar date.'
          });
        }
      }
      if (adm) {
        const key = `student:${adm}`;
        if (ctx.knownAdmissionNumbers.has(adm) || ctx.seenBatchKeys.has(key)) {
          duplicateCandidateId = key;
          issues.push({
            code: 'DUPLICATE_ADMISSION_NUMBER',
            severity: 'warning',
            field: 'admissionNumber',
            message: `Duplicate student admission number "${adm}" detected.`
          });
        } else {
          ctx.seenBatchKeys.add(key);
        }
      }
      if (ctx.knownClasses && f.className && !ctx.knownClasses.has(String(f.className).trim().toUpperCase())) {
        unmatched = true;
        issues.push({
          code: 'UNMATCHED_CLASS_REFERENCE',
          severity: 'error',
          field: 'className',
          message: `Class "${String(f.className)}" does not match any registered school class.`
        });
      }
      break;
    }

    case 'guardian_family_records': {
      const adm = String(f.studentAdmissionNumber || f.admissionNumber || '').trim().toUpperCase();
      if (!String(f.guardianName || '').trim()) {
        issues.push({
          code: 'MISSING_GUARDIAN_NAME',
          severity: 'error',
          field: 'guardianName',
          message: 'Guardian name is required.'
        });
      }
      if (adm && !ctx.knownAdmissionNumbers.has(adm) && !ctx.seenBatchKeys.has(`student:${adm}`)) {
        unmatched = true;
        issues.push({
          code: 'UNMATCHED_STUDENT_FOR_GUARDIAN',
          severity: 'error',
          field: 'studentAdmissionNumber',
          message: `Student admission number "${adm}" was not found for guardian linkage.`
        });
      }
      break;
    }

    case 'examination_records':
    case 'continuous_assessment':
    case 'academic_results':
    case 'broadsheets_report_cards':
    case 'academic_transcripts': {
      isHistoricalRecord = true;
      const adm = String(f.admissionNumber || '').trim().toUpperCase();
      const session = String(f.academicSession || '').trim();
      const term = String(f.term || '').trim();
      const subject = String(f.subjectName || '').trim();
      const totalScore = f.totalScore !== undefined && f.totalScore !== null ? Number(f.totalScore) : null;
      const caScore = f.caScore !== undefined && f.caScore !== null ? Number(f.caScore) : null;
      const examScore = f.examScore !== undefined && f.examScore !== null ? Number(f.examScore) : null;

      if (!adm) {
        issues.push({
          code: 'MISSING_ADMISSION_NUMBER',
          severity: 'error',
          field: 'admissionNumber',
          message: 'Student admission number is required for academic results.'
        });
      } else if (!ctx.knownAdmissionNumbers.has(adm) && !ctx.seenBatchKeys.has(`student:${adm}`)) {
        unmatched = true;
        issues.push({
          code: 'UNMATCHED_STUDENT_RECORD',
          severity: 'error',
          field: 'admissionNumber',
          message: `Student "${adm}" does not exist in school records or current staging batch.`
        });
      }
      if (!session) {
        issues.push({
          code: 'INVALID_OR_MISSING_ACADEMIC_SESSION',
          severity: 'error',
          field: 'academicSession',
          message: 'Valid historical academic session (e.g., 2022/2023) is required.'
        });
      }
      if (!term) {
        issues.push({
          code: 'INVALID_OR_MISSING_TERM',
          severity: 'error',
          field: 'term',
          message: 'Valid academic term (1st_term, 2nd_term, or 3rd_term) is required.'
        });
      }
      if (!subject) {
        issues.push({
          code: 'MISSING_SUBJECT',
          severity: 'error',
          field: 'subjectName',
          message: 'Subject name is required.'
        });
      } else if (ctx.knownSubjects && !ctx.knownSubjects.has(subject.toUpperCase())) {
        unmatched = true;
        issues.push({
          code: 'UNMATCHED_SUBJECT',
          severity: 'error',
          field: 'subjectName',
          message: `Subject "${subject}" does not match school curriculum subjects.`
        });
      }
      if (totalScore !== null && (totalScore < 0 || totalScore > 100)) {
        issues.push({
          code: 'SCORE_OUT_OF_RANGE',
          severity: 'error',
          field: 'totalScore',
          message: `Total score (${totalScore}) must be between 0 and 100.`
        });
      }
      if (caScore !== null && examScore !== null && totalScore !== null && Math.abs(caScore + examScore - totalScore) > 0.5) {
        issues.push({
          code: 'SCORE_SUM_MISMATCH',
          severity: 'warning',
          field: 'totalScore',
          message: `CA (${caScore}) + Exam (${examScore}) does not equal Total (${totalScore}).`
        });
      }
      if (adm && session && term && subject) {
        const resultKey = `result:${adm}:${session}:${term}:${subject.toUpperCase()}`;
        if (ctx.existingResultCompositeKeys.has(resultKey) || ctx.seenBatchKeys.has(resultKey)) {
          duplicateCandidateId = resultKey;
          issues.push({
            code: 'DUPLICATE_ACADEMIC_RESULT',
            severity: 'warning',
            field: 'subjectName',
            message: `Duplicate result for ${adm} in ${session} ${term} (${subject}).`
          });
        } else {
          ctx.seenBatchKeys.add(resultKey);
        }
      }
      break;
    }

    case 'student_attendance':
    case 'teacher_attendance': {
      isHistoricalRecord = true;
      const attDate = String(f.attendanceDate || '').trim();
      const status = String(f.status || '').trim();
      if (!attDate) {
        issues.push({
          code: 'INVALID_ATTENDANCE_DATE',
          severity: 'error',
          field: 'attendanceDate',
          message: 'Valid historical attendance date is required.'
        });
      }
      if (!status) {
        issues.push({
          code: 'INVALID_ATTENDANCE_STATUS',
          severity: 'error',
          field: 'status',
          message: 'Attendance status must normalize to present, absent, late, or excused.'
        });
      }
      break;
    }

    case 'staff_employee_records':
    case 'staff_employment_history':
    case 'departments_designations': {
      const staffNo = String(f.staffNumber || '').trim().toUpperCase();
      const fullName = String(f.fullName || '').trim();
      const hireDate = typeof f.hireDate === 'string' ? f.hireDate : null;
      const sepDate = typeof f.separationDate === 'string' ? f.separationDate : null;
      if (record.domain !== 'departments_designations') {
        if (!staffNo) {
          issues.push({
            code: 'MISSING_STAFF_NUMBER',
            severity: 'error',
            field: 'staffNumber',
            message: 'Staff identifier is required.'
          });
        }
        if (!fullName) {
          issues.push({
            code: 'MISSING_STAFF_NAME',
            severity: 'error',
            field: 'fullName',
            message: 'Staff full name is required.'
          });
        }
      }
      if (hireDate && sepDate && sepDate < hireDate) {
        issues.push({
          code: 'CONFLICTING_HR_CHRONOLOGY',
          severity: 'error',
          field: 'separationDate',
          message: `Separation date (${sepDate}) cannot precede hire date (${hireDate}).`
        });
      }
      if (sepDate && (!historicalLifecycleStatus || historicalLifecycleStatus === 'active')) {
        historicalLifecycleStatus = 'separated';
        isHistoricalRecord = true;
        issues.push({
          code: 'HISTORICAL_SEPARATED_STAFF_NORMALIZED',
          severity: 'warning',
          field: 'employmentStatus',
          message: 'Staff has a separation date; status preserved as historical "separated" rather than active.'
        });
      }
      if (staffNo && record.domain === 'staff_employee_records') {
        const key = `staff:${staffNo}`;
        if (ctx.knownStaffNumbers.has(staffNo) || ctx.seenBatchKeys.has(key)) {
          duplicateCandidateId = key;
          issues.push({
            code: 'DUPLICATE_STAFF_NUMBER',
            severity: 'warning',
            field: 'staffNumber',
            message: `Duplicate staff number "${staffNo}" detected.`
          });
        } else {
          ctx.seenBatchKeys.add(key);
        }
      }
      break;
    }

    case 'historical_fee_schedules':
    case 'student_financial_accounts':
    case 'outstanding_balances':
    case 'historical_invoices':
    case 'payments_receipts': {
      isHistoricalRecord = true;
      const amountMinor = typeof f.amountMinor === 'number' ? f.amountMinor : null;
      if (amountMinor === null || !Number.isFinite(amountMinor) || amountMinor < 0) {
        issues.push({
          code: 'INVALID_FINANCIAL_AMOUNT',
          severity: 'error',
          field: 'amountMinor',
          message: 'Financial amount must be a valid non-negative monetary amount.'
        });
      }
      if (
        (record.domain === 'historical_invoices' || record.domain === 'payments_receipts') &&
        !String(f.admissionNumber || '').trim()
      ) {
        issues.push({
          code: 'MISSING_STUDENT_ACCOUNT_REFERENCE',
          severity: 'error',
          field: 'admissionNumber',
          message: 'Student admission number is required for historical financial invoices/receipts.'
        });
      }
      break;
    }

    default: {
      if (Object.keys(f).length === 0) {
        issues.push({
          code: 'EMPTY_STAGING_PAYLOAD',
          severity: 'error',
          field: '_record',
          message: 'Staging record contains no mapped fields.'
        });
      }
      break;
    }
  }

  const hasError = issues.some(i => i.severity === 'error');
  const hasReviewRequired = issues.some(i => i.severity === 'review_required');
  const hasWarning = issues.some(i => i.severity === 'warning');

  let validationStatus: LegacyValidationClassification;
  if (duplicateCandidateId && record.duplicateResolution !== 'create_distinct' && record.duplicateResolution !== 'merge_existing') {
    validationStatus = 'duplicate';
  } else if (unmatched) {
    validationStatus = 'unmatched';
  } else if (hasError) {
    validationStatus = 'invalid';
  } else if (hasReviewRequired) {
    validationStatus = 'requires_human_review';
  } else if (hasWarning) {
    validationStatus = 'valid_with_warnings';
  } else {
    validationStatus = 'valid';
  }

  return {
    validationStatus,
    validationIssues: issues,
    isHistoricalRecord,
    historicalLifecycleStatus,
    duplicateCandidateId
  };
}

export function summarizeValidationReport(
  projectId: string,
  records: readonly LegacyMigrationStagingRecord[]
): LegacyValidationReportSummary {
  const byDomain: Record<string, { total: number; ready: number; issues: number }> = {};
  let validCount = 0;
  let validWithWarningsCount = 0;
  let requiresHumanReviewCount = 0;
  let invalidCount = 0;
  let duplicateCount = 0;
  let unmatchedCount = 0;
  let rejectedCount = 0;

  for (const r of records) {
    if (!byDomain[r.domain]) {
      byDomain[r.domain] = { total: 0, ready: 0, issues: 0 };
    }
    byDomain[r.domain].total += 1;

    switch (r.validationStatus) {
      case 'valid':
        validCount += 1;
        byDomain[r.domain].ready += 1;
        break;
      case 'valid_with_warnings':
        validWithWarningsCount += 1;
        byDomain[r.domain].ready += 1;
        break;
      case 'requires_human_review':
        requiresHumanReviewCount += 1;
        byDomain[r.domain].issues += 1;
        break;
      case 'invalid':
        invalidCount += 1;
        byDomain[r.domain].issues += 1;
        break;
      case 'duplicate':
        duplicateCount += 1;
        byDomain[r.domain].issues += 1;
        break;
      case 'unmatched':
        unmatchedCount += 1;
        byDomain[r.domain].issues += 1;
        break;
      case 'rejected':
        rejectedCount += 1;
        byDomain[r.domain].issues += 1;
        break;
    }
  }

  return {
    projectId,
    totalRecords: records.length,
    validCount,
    validWithWarningsCount,
    requiresHumanReviewCount,
    invalidCount,
    duplicateCount,
    unmatchedCount,
    rejectedCount,
    byDomain,
    generatedAt: new Date().toISOString()
  };
}
