import { createHash, randomUUID } from 'node:crypto';
import type { DatabasePool } from '../db/postgres';
import { withTenantTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import type { AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import type { StudentTranscriptRequestRecord } from '../../packages/shared-types/src/fourUnitIntegration';

export class StudentTranscriptError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus = 400
  ) {
    super(message);
    this.name = 'StudentTranscriptError';
  }
}

function mapTranscriptRow(row: Record<string, unknown>): StudentTranscriptRequestRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    schoolId: String(row.school_id),
    applicationInstanceId: row.application_instance_id ? String(row.application_instance_id) : null,
    studentId: String(row.student_id),
    applicantUserId: String(row.applicant_user_id),
    applicantType: row.applicant_type as 'student' | 'parent_guardian',
    guardianId: row.guardian_id ? String(row.guardian_id) : null,
    guardianRelationshipVerified: Boolean(row.guardian_relationship_verified),
    studentIdentityVerified: Boolean(row.student_identity_verified),
    reason: String(row.reason),
    deliveryFormat: row.delivery_format as StudentTranscriptRequestRecord['deliveryFormat'],
    status: row.status as StudentTranscriptRequestRecord['status'],
    reviewedByUserId: row.reviewed_by_user_id ? String(row.reviewed_by_user_id) : null,
    reviewedAt: row.reviewed_at ? new Date(String(row.reviewed_at)).toISOString() : null,
    reviewNotes: row.review_notes ? String(row.review_notes) : null,
    principalDecidedByUserId: row.principal_decided_by_user_id ? String(row.principal_decided_by_user_id) : null,
    principalDecidedAt: row.principal_decided_at ? new Date(String(row.principal_decided_at)).toISOString() : null,
    principalDecisionNotes: row.principal_decision_notes ? String(row.principal_decision_notes) : null,
    transcriptDocumentNumber: row.transcript_document_number ? String(row.transcript_document_number) : null,
    transcriptPayload: (row.transcript_payload_json && typeof row.transcript_payload_json === 'object'
      ? row.transcript_payload_json
      : null) as Record<string, unknown> | null,
    transcriptSha256: row.transcript_sha256 ? String(row.transcript_sha256) : null,
    generatedAt: row.generated_at ? new Date(String(row.generated_at)).toISOString() : null,
    downloadCount: Number(row.download_count || 0),
    lastDownloadedAt: row.last_downloaded_at ? new Date(String(row.last_downloaded_at)).toISOString() : null,
    createdAt: new Date(row.created_at ? String(row.created_at) : Date.now()).toISOString(),
    updatedAt: new Date(row.updated_at ? String(row.updated_at) : Date.now()).toISOString()
  };
}

/**
 * Student Transcript Lifecycle Service — Route B (Unit 4.2).
 *
 * Non-negotiable product & security boundaries:
 *  - Curriculum Server does NOT handle interschool student transfers.
 *  - A student requiring a transcript before completing the entire school cycle applies
 *    through (1) their own authenticated student portal OR (2) their verified parent/guardian portal.
 *  - A parent, guardian, or student can NEVER approve a transcript; Principal approval is mandatory.
 *  - Downloadable official transcripts are generated ONLY after Principal approval.
 *  - Requesting a transcript NEVER automatically closes the student's school lifecycle.
 *  - Every step (application, review, Principal decision, generation, download) is durably audited.
 */
export class StudentTranscriptService {
  constructor(private readonly pool: DatabasePool) {}

  async submitTranscriptApplication(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string,
    input: {
      studentId: string;
      applicantType: 'student' | 'parent_guardian';
      reason: string;
      deliveryFormat?: 'official_pdf_json' | 'official_certified_extract';
    }
  ): Promise<StudentTranscriptRequestRecord> {
    if (!input.studentId?.trim() || !input.reason?.trim() || input.reason.trim().length < 5) {
      throw new StudentTranscriptError(
        'VALIDATION_FAILED',
        'studentId and a clear transcript application reason are required.',
        400
      );
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const studentRes = await client.query<{
        id: string;
        user_id: string | null;
        admission_number: string;
        first_name: string;
        last_name: string;
        lifecycle_status: string;
      }>(
        `SELECT id, user_id, admission_number, first_name, last_name, lifecycle_status
         FROM production.students
         WHERE tenant_id = $1 AND school_id = $2 AND id = $3`,
        [principal.tenantId, schoolId, input.studentId]
      );
      const student = studentRes.rows[0];
      if (!student) {
        throw new StudentTranscriptError('STUDENT_NOT_FOUND', 'Student record not found in this school.', 404);
      }

      let guardianId: string | null = null;
      let guardianVerified = false;
      let studentIdentityVerified = false;

      if (input.applicantType === 'student') {
        // Verify caller is the authenticated student for this exact student record
        const isStudentOwner =
          student.user_id && String(student.user_id) === actor.userId;
        if (!isStudentOwner) {
          throw new StudentTranscriptError(
            'STUDENT_IDENTITY_MISMATCH',
            'Students may only apply for transcripts for their own authenticated student record.',
            403
          );
        }
        studentIdentityVerified = true;
      } else {
        // Verify caller is an active, verified guardian linked to this student with active consent
        const gRes = await client.query<{ guardian_id: string }>(
          `SELECT g.id AS guardian_id
           FROM production.guardians g
           JOIN production.student_guardians sg
             ON sg.tenant_id = g.tenant_id
            AND sg.school_id = g.school_id
            AND sg.guardian_id = g.id
           WHERE g.tenant_id = $1
             AND g.school_id = $2
             AND g.user_id = $3
             AND sg.student_id = $4
             AND g.status = 'active'
             AND g.verification_status = 'verified'
             AND sg.consent_granted = true
             AND sg.consent_revoked_at IS NULL
           LIMIT 1`,
          [principal.tenantId, schoolId, actor.userId, input.studentId]
        );
        const link = gRes.rows[0];
        if (!link) {
          throw new StudentTranscriptError(
            'GUARDIAN_AUTHORITY_UNVERIFIED',
            'Only a verified parent or guardian with active ward authorization may apply for this student transcript.',
            403
          );
        }
        guardianId = String(link.guardian_id);
        guardianVerified = true;
        studentIdentityVerified = true;
      }

      const id = randomUUID();
      const inserted = await client.query<Record<string, unknown>>(
        `INSERT INTO production.student_transcript_requests (
           id, tenant_id, school_id, application_instance_id, student_id,
           applicant_user_id, applicant_type, guardian_id,
           guardian_relationship_verified, student_identity_verified,
           reason, delivery_format, status
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'submitted')
         RETURNING *`,
        [
          id,
          principal.tenantId,
          schoolId,
          principal.applicationInstanceId ?? null,
          input.studentId,
          actor.userId,
          input.applicantType,
          guardianId,
          guardianVerified,
          studentIdentityVerified,
          input.reason.trim(),
          input.deliveryFormat ?? 'official_pdf_json'
        ]
      );

      await client.query(
        `INSERT INTO production.audit_events (tenant_id, actor_subject, action, details)
         VALUES ($1, $2, 'student_transcript_application_submitted', $3::jsonb)`,
        [
          principal.tenantId,
          actor.userId,
          JSON.stringify({
            requestId: id,
            schoolId,
            studentId: input.studentId,
            applicantType: input.applicantType,
            guardianId,
            studentLifecyclePreserved: student.lifecycle_status
          })
        ]
      );

      return mapTranscriptRow(inserted.rows[0]);
    });
  }

  async reviewTranscriptApplication(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string,
    requestId: string,
    reviewNotes: string
  ): Promise<StudentTranscriptRequestRecord> {
    const canReview = actor.roles.some(r =>
      ['principal', 'vice_principal', 'registrar', 'tenant_admin', 'school_admin'].includes(r)
    );
    if (!canReview) {
      throw new StudentTranscriptError(
        'REVIEW_AUTHORITY_REQUIRED',
        'Only authorized school academic administration may review transcript applications.',
        403
      );
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const updated = await client.query<Record<string, unknown>>(
        `UPDATE production.student_transcript_requests
         SET status = 'under_review',
             reviewed_by_user_id = $4,
             reviewed_at = now(),
             review_notes = $5,
             updated_at = now()
         WHERE tenant_id = $1 AND school_id = $2 AND id = $3 AND status = 'submitted'
         RETURNING *`,
        [principal.tenantId, schoolId, requestId, actor.userId, reviewNotes.trim()]
      );
      if (!updated.rows[0]) {
        throw new StudentTranscriptError(
          'TRANSCRIPT_REQUEST_NOT_FOUND',
          'Transcript application not found or not awaiting school review.',
          404
        );
      }

      await client.query(
        `INSERT INTO production.audit_events (tenant_id, actor_subject, action, details)
         VALUES ($1, $2, 'student_transcript_application_reviewed', $3::jsonb)`,
        [principal.tenantId, actor.userId, JSON.stringify({ requestId, schoolId })]
      );

      return mapTranscriptRow(updated.rows[0]);
    });
  }

  /**
   * Mandatory Principal final decision.
   * Parents, guardians, students, and non-principal staff are strictly blocked (403).
   * Downloadable official transcript artifact is generated ONLY upon Principal approval.
   */
  async decideTranscriptByPrincipal(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string,
    requestId: string,
    input: { decision: 'approved' | 'rejected'; notes?: string }
  ): Promise<StudentTranscriptRequestRecord> {
    if (!actor.roles.includes('principal')) {
      throw new StudentTranscriptError(
        'PRINCIPAL_APPROVAL_REQUIRED',
        'Only the school Principal may approve or reject student transcript requests. Parents, guardians, and non-principal staff cannot approve transcripts.',
        403
      );
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const found = await client.query<Record<string, unknown>>(
        `SELECT r.*, s.admission_number, s.first_name, s.last_name, s.lifecycle_status,
                s.academic_history_summary, sch.name AS school_name
         FROM production.student_transcript_requests r
         JOIN production.students s ON s.id = r.student_id AND s.tenant_id = r.tenant_id
         JOIN production.schools sch ON sch.id = r.school_id AND sch.tenant_id = r.tenant_id
         WHERE r.tenant_id = $1 AND r.school_id = $2 AND r.id = $3
         FOR UPDATE OF r`,
        [principal.tenantId, schoolId, requestId]
      );
      const row = found.rows[0];
      if (!row) {
        throw new StudentTranscriptError('TRANSCRIPT_REQUEST_NOT_FOUND', 'Transcript application not found.', 404);
      }
      if (!['submitted', 'under_review'].includes(String(row.status))) {
        throw new StudentTranscriptError(
          'INVALID_TRANSCRIPT_STATE',
          `Transcript application is already finalized in state '${row.status}'.`,
          409
        );
      }

      if (input.decision === 'rejected') {
        const rejected = await client.query<Record<string, unknown>>(
          `UPDATE production.student_transcript_requests
           SET status = 'principal_rejected',
               principal_decided_by_user_id = $4,
               principal_decided_at = now(),
               principal_decision_notes = $5,
               updated_at = now()
           WHERE tenant_id = $1 AND school_id = $2 AND id = $3
           RETURNING *`,
          [principal.tenantId, schoolId, requestId, actor.userId, (input.notes || '').trim()]
        );
        await client.query(
          `INSERT INTO production.audit_events (tenant_id, actor_subject, action, details)
           VALUES ($1, $2, 'student_transcript_principal_rejected', $3::jsonb)`,
          [principal.tenantId, actor.userId, JSON.stringify({ requestId, schoolId, studentId: row.student_id })]
        );
        return mapTranscriptRow(rejected.rows[0]);
      }

      // Generate official certified transcript ONLY after Principal approval
      const docNumber = `TRN-${new Date().getUTCFullYear()}-${randomUUID().slice(0, 8).toUpperCase()}`;
      const issuedAt = new Date().toISOString();
      const transcriptPayload = {
        documentType: 'OFFICIAL_SCHOOL_TRANSCRIPT',
        documentNumber: docNumber,
        interschoolTransferStatement: 'Official academic transcript issued by school Principal; not an interschool transfer order.',
        school: {
          schoolId,
          schoolName: String(row.school_name || 'School')
        },
        student: {
          studentId: String(row.student_id),
          admissionNumber: String(row.admission_number || ''),
          fullName: `${String(row.first_name || '')} ${String(row.last_name || '')}`.trim(),
          currentLifecycleStatus: String(row.lifecycle_status || 'active')
        },
        academicSummary: row.academic_history_summary ?? {},
        approvedByPrincipalUserId: actor.userId,
        approvedAt: issuedAt,
        decisionNotes: (input.notes || 'Approved by Principal').trim()
      };
      const transcriptSha256 = createHash('sha256')
        .update(JSON.stringify(transcriptPayload), 'utf8')
        .digest('hex');

      const approved = await client.query<Record<string, unknown>>(
        `UPDATE production.student_transcript_requests
         SET status = 'transcript_generated',
             principal_decided_by_user_id = $4,
             principal_decided_at = now(),
             principal_decision_notes = $5,
             transcript_document_number = $6,
             transcript_payload_json = $7::jsonb,
             transcript_sha256 = $8,
             generated_at = now(),
             updated_at = now()
         WHERE tenant_id = $1 AND school_id = $2 AND id = $3
         RETURNING *`,
        [
          principal.tenantId,
          schoolId,
          requestId,
          actor.userId,
          (input.notes || 'Approved by Principal').trim(),
          docNumber,
          JSON.stringify(transcriptPayload),
          transcriptSha256
        ]
      );

      await client.query(
        `INSERT INTO production.audit_events (tenant_id, actor_subject, action, details)
         VALUES ($1, $2, 'student_transcript_principal_approved_and_generated', $3::jsonb)`,
        [
          principal.tenantId,
          actor.userId,
          JSON.stringify({
            requestId,
            schoolId,
            studentId: row.student_id,
            documentNumber: docNumber,
            transcriptSha256
          })
        ]
      );

      return mapTranscriptRow(approved.rows[0]);
    });
  }

  /**
   * Secure download of a Principal-approved official transcript.
   * Rejects unapproved requests (409) and unauthorized callers (403).
   */
  async downloadApprovedTranscript(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string,
    requestId: string
  ): Promise<{
    request: StudentTranscriptRequestRecord;
    downloadFilename: string;
    contentType: 'application/json';
    transcriptDocument: Record<string, unknown>;
    sha256: string;
  }> {
    return withTenantTransaction(this.pool, principal, async client => {
      const found = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.student_transcript_requests
         WHERE tenant_id = $1 AND school_id = $2 AND id = $3
         FOR UPDATE`,
        [principal.tenantId, schoolId, requestId]
      );
      const row = found.rows[0];
      if (!row) {
        throw new StudentTranscriptError('TRANSCRIPT_REQUEST_NOT_FOUND', 'Transcript request not found.', 404);
      }

      const isAuthorizedCaller =
        String(row.applicant_user_id) === actor.userId ||
        actor.roles.includes('principal') ||
        actor.roles.includes('tenant_admin');
      if (!isAuthorizedCaller) {
        throw new StudentTranscriptError(
          'TRANSCRIPT_DOWNLOAD_FORBIDDEN',
          'You are not authorized to download this student transcript.',
          403
        );
      }

      if (String(row.status) !== 'transcript_generated' || !row.transcript_payload_json || !row.transcript_sha256) {
        throw new StudentTranscriptError(
          'TRANSCRIPT_NOT_APPROVED',
          'Transcript download is strictly unavailable until the school Principal approves and generates the transcript.',
          409
        );
      }

      const updated = await client.query<Record<string, unknown>>(
        `UPDATE production.student_transcript_requests
         SET download_count = download_count + 1,
             last_downloaded_at = now(),
             last_downloaded_by_user_id = $4,
             updated_at = now()
         WHERE tenant_id = $1 AND school_id = $2 AND id = $3
         RETURNING *`,
        [principal.tenantId, schoolId, requestId, actor.userId]
      );

      await client.query(
        `INSERT INTO production.audit_events (tenant_id, actor_subject, action, details)
         VALUES ($1, $2, 'student_transcript_downloaded', $3::jsonb)`,
        [
          principal.tenantId,
          actor.userId,
          JSON.stringify({
            requestId,
            schoolId,
            studentId: row.student_id,
            documentNumber: row.transcript_document_number,
            downloadCount: Number(updated.rows[0].download_count)
          })
        ]
      );

      const mapped = mapTranscriptRow(updated.rows[0]);
      return {
        request: mapped,
        downloadFilename: `${mapped.transcriptDocumentNumber || requestId}.transcript.json`,
        contentType: 'application/json',
        transcriptDocument: mapped.transcriptPayload!,
        sha256: mapped.transcriptSha256!
      };
    });
  }

  async listTranscriptRequests(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string
  ): Promise<StudentTranscriptRequestRecord[]> {
    const isLeadership = actor.roles.some(r =>
      ['principal', 'vice_principal', 'registrar', 'tenant_admin', 'school_admin'].includes(r)
    );
    return withTenantTransaction(this.pool, principal, async client => {
      const res = isLeadership
        ? await client.query<Record<string, unknown>>(
            `SELECT * FROM production.student_transcript_requests
             WHERE tenant_id = $1 AND school_id = $2
             ORDER BY created_at DESC LIMIT 100`,
            [principal.tenantId, schoolId]
          )
        : await client.query<Record<string, unknown>>(
            `SELECT * FROM production.student_transcript_requests
             WHERE tenant_id = $1 AND school_id = $2 AND applicant_user_id = $3
             ORDER BY created_at DESC LIMIT 100`,
            [principal.tenantId, schoolId, actor.userId]
          );
      return res.rows.map(mapTranscriptRow);
    });
  }
}
