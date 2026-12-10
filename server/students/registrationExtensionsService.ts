import type { DatabasePool } from '../db/postgres';
import { withTenantTransaction } from '../db/tenantContext';
import type { AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import { assertAuthorized } from '../authorization/authorizedPrincipal';
import { PERMISSIONS } from '../authorization/permissions';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface BulkStudentImportRow {
  admissionNumber?: string;
  firstName: string;
  lastName: string;
  dateOfBirth?: string;
  gender?: 'male' | 'female' | 'other' | 'prefer_not_to_say';
  classId?: string;
}

export interface BulkStudentImportResult {
  batchId: string;
  totalRows: number;
  importedRows: number;
  rejectedRows: number;
  importedStudents: Array<{ id: string; admissionNumber: string; firstName: string; lastName: string }>;
  errors: Array<{ rowIndex: number; message: string }>;
}

export interface GuardianConsentUpdateResult {
  guardianId: string;
  studentId: string;
  consentGranted: boolean;
  consentGrantedAt: string | null;
  consentRevokedAt: string | null;
  consentNotes: string | null;
}

export class StudentRegistrationExtensionError extends Error {
  constructor(
    public readonly code: 'VALIDATION_ERROR' | 'NOT_FOUND' | 'FORBIDDEN',
    message: string,
    public readonly httpStatus = 400
  ) {
    super(message);
    this.name = 'StudentRegistrationExtensionError';
  }
}

/**
 * Provisioning-readiness extensions for Feature 2 (Student & Guardian Registration):
 * - Atomic school-scoped admission number generation
 * - Validated bulk student import with immutable batch audit trail
 * - Explicit revocable guardian consent & authorization governance
 */
export class StudentRegistrationExtensionsService {
  constructor(private readonly pool: DatabasePool) {}

  async generateSchoolAdmissionNumber(
    actor: AuthorizedPrincipal,
    schoolId: string,
    academicYear: string,
    prefix = 'ADM'
  ): Promise<{ admissionNumber: string; sequence: number }> {
    assertAuthorized(actor, PERMISSIONS.studentsCreate);
    if (!UUID_RE.test(schoolId)) {
      throw new StudentRegistrationExtensionError('VALIDATION_ERROR', 'Valid schoolId UUID is required.', 400);
    }
    const cleanYear = (academicYear || new Date().getFullYear().toString()).trim().replace(/[^A-Za-z0-9-]/g, '').slice(0, 16);
    const cleanPrefix = (prefix || 'ADM').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10) || 'ADM';

    return withTenantTransaction(this.pool, actor.tenant, async client => {
      const res = await client.query<{ last_sequence: number }>(
        `INSERT INTO production.school_admission_sequences (tenant_id, school_id, academic_year, prefix, last_sequence)
         VALUES ($1, $2, $3, $4, 1)
         ON CONFLICT (tenant_id, school_id, academic_year) DO UPDATE SET
           last_sequence = production.school_admission_sequences.last_sequence + 1,
           prefix = EXCLUDED.prefix,
           updated_at = now()
         RETURNING last_sequence`,
        [actor.tenantId, schoolId, cleanYear, cleanPrefix]
      );
      const sequence = Number(res.rows[0]?.last_sequence || 1);
      const admissionNumber = `${cleanPrefix}-${cleanYear}-${String(sequence).padStart(4, '0')}`;
      return { admissionNumber, sequence };
    });
  }

  async bulkImportStudents(
    actor: AuthorizedPrincipal,
    schoolId: string,
    rows: BulkStudentImportRow[],
    academicYear = `${new Date().getFullYear()}`
  ): Promise<BulkStudentImportResult> {
    assertAuthorized(actor, PERMISSIONS.studentsCreate);
    if (!UUID_RE.test(schoolId)) {
      throw new StudentRegistrationExtensionError('VALIDATION_ERROR', 'Valid schoolId UUID is required.', 400);
    }
    if (!Array.isArray(rows) || rows.length === 0 || rows.length > 500) {
      throw new StudentRegistrationExtensionError('VALIDATION_ERROR', 'Bulk import requires between 1 and 500 student rows.', 400);
    }

    const seenAdmissionNumbers = new Set<string>();
    const errors: Array<{ rowIndex: number; message: string }> = [];
    const importedStudents: BulkStudentImportResult['importedStudents'] = [];

    return withTenantTransaction(this.pool, actor.tenant, async client => {
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i];
        const firstName = typeof row?.firstName === 'string' ? row.firstName.trim() : '';
        const lastName = typeof row?.lastName === 'string' ? row.lastName.trim() : '';
        if (!firstName || !lastName) {
          errors.push({ rowIndex: i, message: 'firstName and lastName are required.' });
          continue;
        }
        if (row.gender && !['male', 'female', 'other', 'prefer_not_to_say'].includes(row.gender)) {
          errors.push({ rowIndex: i, message: `Invalid gender '${String(row.gender)}'.` });
          continue;
        }
        if (row.classId && !UUID_RE.test(row.classId)) {
          errors.push({ rowIndex: i, message: 'classId must be a valid UUID when provided.' });
          continue;
        }

        let admissionNumber = typeof row.admissionNumber === 'string' ? row.admissionNumber.trim() : '';
        if (!admissionNumber) {
          const seqRes = await client.query<{ last_sequence: number }>(
            `INSERT INTO production.school_admission_sequences (tenant_id, school_id, academic_year, prefix, last_sequence)
             VALUES ($1, $2, $3, 'ADM', 1)
             ON CONFLICT (tenant_id, school_id, academic_year) DO UPDATE SET
               last_sequence = production.school_admission_sequences.last_sequence + 1,
               updated_at = now()
             RETURNING last_sequence`,
            [actor.tenantId, schoolId, academicYear]
          );
          const seq = Number(seqRes.rows[0]?.last_sequence || i + 1);
          admissionNumber = `ADM-${academicYear}-${String(seq).padStart(4, '0')}`;
        }

        const normalizedAdm = admissionNumber.toUpperCase();
        if (seenAdmissionNumbers.has(normalizedAdm)) {
          errors.push({ rowIndex: i, message: `Duplicate admission number '${admissionNumber}' within batch.` });
          continue;
        }
        seenAdmissionNumbers.add(normalizedAdm);

        const inserted = await client.query<{ id: string; admission_number: string; first_name: string; last_name: string }>(
          `INSERT INTO production.students (
             tenant_id, school_id, class_id, admission_number, first_name, last_name,
             date_of_birth, gender, lifecycle_status
           ) VALUES ($1, $2, $3, $4, $5, $6, $7::date, $8, 'applicant')
           RETURNING id, admission_number, first_name, last_name`,
          [
            actor.tenantId,
            schoolId,
            row.classId ?? null,
            admissionNumber,
            firstName,
            lastName,
            row.dateOfBirth ?? null,
            row.gender ?? null
          ]
        );
        const rec = inserted.rows[0];
        importedStudents.push({
          id: String(rec.id),
          admissionNumber: String(rec.admission_number),
          firstName: String(rec.first_name),
          lastName: String(rec.last_name)
        });
      }

      const status = errors.length === 0 ? 'completed' : importedStudents.length > 0 ? 'partial' : 'failed';
      const batchRes = await client.query<{ id: string }>(
        `INSERT INTO production.student_import_batches (
           tenant_id, school_id, uploaded_by, total_rows, imported_rows, rejected_rows, status, validation_errors
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
         RETURNING id`,
        [
          actor.tenantId,
          schoolId,
          actor.userId,
          rows.length,
          importedStudents.length,
          errors.length,
          status,
          JSON.stringify(errors)
        ]
      );

      await client.query(
        `INSERT INTO production.audit_events (tenant_id, actor_subject, action, details)
         VALUES ($1, $2, 'students_bulk_imported', $3::jsonb)`,
        [
          actor.tenantId,
          actor.userId,
          JSON.stringify({
            schoolId,
            batchId: batchRes.rows[0]?.id,
            totalRows: rows.length,
            importedRows: importedStudents.length,
            rejectedRows: errors.length
          })
        ]
      );

      return {
        batchId: String(batchRes.rows[0]?.id || ''),
        totalRows: rows.length,
        importedRows: importedStudents.length,
        rejectedRows: errors.length,
        importedStudents,
        errors
      };
    });
  }

  async updateGuardianConsent(
    actor: AuthorizedPrincipal,
    schoolId: string,
    guardianId: string,
    studentId: string,
    input: { consentGranted: boolean; consentNotes?: string }
  ): Promise<GuardianConsentUpdateResult> {
    assertAuthorized(actor, PERMISSIONS.guardiansManage);
    if (!UUID_RE.test(schoolId) || !UUID_RE.test(guardianId) || !UUID_RE.test(studentId)) {
      throw new StudentRegistrationExtensionError('VALIDATION_ERROR', 'Valid schoolId, guardianId, and studentId UUIDs are required.', 400);
    }
    const consentGranted = Boolean(input.consentGranted);
    const notes = typeof input.consentNotes === 'string' ? input.consentNotes.trim().slice(0, 500) : null;

    return withTenantTransaction(this.pool, actor.tenant, async client => {
      const updated = await client.query<{
        guardian_id: string;
        student_id: string;
        consent_granted: boolean;
        consent_granted_at: Date | null;
        consent_revoked_at: Date | null;
        consent_notes: string | null;
      }>(
        `UPDATE production.student_guardians
         SET consent_granted = $5,
             consent_granted_at = CASE WHEN $5 THEN now() ELSE consent_granted_at END,
             consent_revoked_at = CASE WHEN NOT $5 THEN now() ELSE NULL END,
             consent_notes = COALESCE($6, consent_notes),
             can_view_academic_records = CASE WHEN NOT $5 THEN false ELSE can_view_academic_records END,
             can_view_medical_summary = CASE WHEN NOT $5 THEN false ELSE can_view_medical_summary END,
             updated_at = now()
         WHERE tenant_id = $1 AND school_id = $2 AND guardian_id = $3 AND student_id = $4 AND status = 'active'
         RETURNING guardian_id, student_id, consent_granted, consent_granted_at, consent_revoked_at, consent_notes`,
        [actor.tenantId, schoolId, guardianId, studentId, consentGranted, notes]
      );
      if (!updated.rows[0]) {
        throw new StudentRegistrationExtensionError('NOT_FOUND', 'Active student-guardian link not found.', 404);
      }

      await client.query(
        `INSERT INTO production.audit_events (tenant_id, actor_subject, action, details)
         VALUES ($1, $2, $3, $4::jsonb)`,
        [
          actor.tenantId,
          actor.userId,
          consentGranted ? 'guardian_consent_granted' : 'guardian_consent_revoked',
          JSON.stringify({ schoolId, guardianId, studentId, consentGranted })
        ]
      );

      const row = updated.rows[0];
      return {
        guardianId: String(row.guardian_id),
        studentId: String(row.student_id),
        consentGranted: Boolean(row.consent_granted),
        consentGrantedAt: row.consent_granted_at ? new Date(row.consent_granted_at).toISOString() : null,
        consentRevokedAt: row.consent_revoked_at ? new Date(row.consent_revoked_at).toISOString() : null,
        consentNotes: row.consent_notes ? String(row.consent_notes) : null
      };
    });
  }
}
