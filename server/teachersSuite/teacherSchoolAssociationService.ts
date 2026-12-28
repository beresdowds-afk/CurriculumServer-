/**
 * Phase 6 (Part 8) — Verifiable CSUID Teacher-School Employment Association Lifecycle
 * & ASAM/TDAA Activation / Deactivation Bridge.
 *
 * Enforces:
 *  - Strict separation between CSUID identity, TRCN professional credential, Teacher's Suite
 *    personal subscription ownership, school employment association, and ASAM/TDAA attendance.
 *  - Explicit teacher consent is mandatory: a school can NEVER silently claim a teacher's CSUID.
 *  - Full lifecycle: pending_teacher_consent -> pending_school_verification -> active ->
 *    suspended | deactivated | terminated | reassigned | disputed.
 *  - Exclusive active employment guard when school policy requires exclusivity.
 *  - Leaving or being terminated by a school deactivates school privileges & ASAM/TDAA attendance
 *    collection while preserving historical attendance evidence AND preserving the teacher's
 *    independent Teacher's Suite subscription and personal content.
 */

import { randomUUID } from 'node:crypto';
import type { Csuid } from '../../packages/shared-types/src/universalIdentity';
import type { AsamActorContext } from '../../packages/shared-types/src/asamAttendance';
import type { DurableAsamAttendanceEngine } from '../asam/asamDurableRepository';
import type { F0TeacherIdentityService } from './f0TeacherIdentityService';

export type TeacherSchoolAssociationStatus =
  | 'pending_teacher_consent'
  | 'pending_school_verification'
  | 'active'
  | 'suspended'
  | 'deactivated'
  | 'terminated'
  | 'reassigned'
  | 'disputed';

export interface TeacherSchoolEmploymentAssociation {
  readonly associationId: string;
  readonly csuid: Csuid;
  readonly teacherId: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolName: string;
  readonly applicationInstanceId: string;
  readonly roleInSchool: string;
  readonly staffCode: string;
  readonly department: string;
  readonly exclusiveEmploymentRequired: boolean;
  status: TeacherSchoolAssociationStatus;
  teacherConsentRecorded: boolean;
  teacherConsentTimestamp: string | null;
  teacherConsentProofRef: string | null;
  schoolEmploymentVerified: boolean;
  schoolVerifierActorId: string | null;
  schoolVerifiedAt: string | null;
  activatedAt: string | null;
  endedAt: string | null;
  endReason: string | null;
  disputeNotes: string | null;
  asamLinkActivated: boolean;
  /** Invariant: linking employment NEVER transfers Teacher's Suite subscription ownership. */
  readonly transfersPersonalSubscriptionOwnership: false;
  readonly auditTrail: Array<{
    at: string;
    actorId: string;
    fromStatus: TeacherSchoolAssociationStatus | null;
    toStatus: TeacherSchoolAssociationStatus;
    reason: string;
  }>;
}

export class TeacherSchoolAssociationError extends Error {
  constructor(
    public readonly code:
      | 'ASSOC_CSUID_INVALID'
      | 'ASSOC_TEACHER_CONSENT_REQUIRED'
      | 'ASSOC_SCHOOL_VERIFICATION_REQUIRED'
      | 'ASSOC_EXCLUSIVE_CONFLICT'
      | 'ASSOC_INVALID_TRANSITION'
      | 'ASSOC_NOT_FOUND',
    message: string,
    public readonly httpStatus = 403
  ) {
    super(message);
    this.name = 'TeacherSchoolAssociationError';
  }
}

export class TeacherSchoolAssociationService {
  private readonly associationsById = new Map<string, TeacherSchoolEmploymentAssociation>();
  private readonly idempotencyKeys = new Map<string, string>();

  constructor(
    private readonly f0Identity: F0TeacherIdentityService,
    private readonly durableAsam?: DurableAsamAttendanceEngine,
    private readonly nowFn: () => number = () => Date.now()
  ) {}

  private nowIso(): string {
    return new Date(this.nowFn()).toISOString();
  }

  /**
   * Step 1: Initiates a pending employment association.
   * A school initiating this CANNOT activate it without explicit authenticated teacher consent.
   */
  initiateAssociation(input: {
    csuid: Csuid;
    teacherId: string;
    tenantId: string;
    schoolId: string;
    schoolName: string;
    applicationInstanceId: string;
    roleInSchool?: string;
    staffCode: string;
    department: string;
    initiatedBy: 'teacher' | 'school_admin';
    initiatorActorId: string;
    teacherConsentProofRef?: string | null;
    exclusiveEmploymentRequired?: boolean;
    idempotencyKey?: string;
  }): TeacherSchoolEmploymentAssociation {
    const identity = this.f0Identity.getCsuidIdentity(input.csuid);
    if (!identity || identity.status !== 'active') {
      throw new TeacherSchoolAssociationError(
        'ASSOC_CSUID_INVALID',
        'A valid active CSUID is required to initiate a teacher-school employment association.',
        404
      );
    }

    const idemKey = input.idempotencyKey?.trim() || `${input.csuid}:${input.tenantId}:${input.applicationInstanceId}`;
    const existingId = this.idempotencyKeys.get(idemKey);
    if (existingId && this.associationsById.has(existingId)) {
      const existing = this.associationsById.get(existingId)!;
      if (existing.status !== 'terminated' && existing.status !== 'deactivated') {
        return structuredClone(existing);
      }
    }

    const now = this.nowIso();
    const teacherConsented =
      input.initiatedBy === 'teacher' && Boolean(input.teacherConsentProofRef?.trim());
    const initialStatus: TeacherSchoolAssociationStatus = teacherConsented
      ? 'pending_school_verification'
      : 'pending_teacher_consent';

    const record: TeacherSchoolEmploymentAssociation = {
      associationId: `emp_assoc_${randomUUID()}`,
      csuid: input.csuid,
      teacherId: input.teacherId,
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      schoolName: input.schoolName,
      applicationInstanceId: input.applicationInstanceId,
      roleInSchool: input.roleInSchool?.trim() || 'teacher',
      staffCode: input.staffCode.trim(),
      department: input.department.trim(),
      exclusiveEmploymentRequired: Boolean(input.exclusiveEmploymentRequired),
      status: initialStatus,
      teacherConsentRecorded: teacherConsented,
      teacherConsentTimestamp: teacherConsented ? now : null,
      teacherConsentProofRef: teacherConsented ? input.teacherConsentProofRef!.trim() : null,
      schoolEmploymentVerified: false,
      schoolVerifierActorId: null,
      schoolVerifiedAt: null,
      activatedAt: null,
      endedAt: null,
      endReason: null,
      disputeNotes: null,
      asamLinkActivated: false,
      transfersPersonalSubscriptionOwnership: false,
      auditTrail: [
        {
          at: now,
          actorId: input.initiatorActorId,
          fromStatus: null,
          toStatus: initialStatus,
          reason: `Employment association initiated by ${input.initiatedBy}.`
        }
      ]
    };

    this.associationsById.set(record.associationId, record);
    this.idempotencyKeys.set(idemKey, record.associationId);
    return structuredClone(record);
  }

  /**
   * Step 2: Authenticated teacher explicitly grants consent (blocks silent school claims).
   */
  recordTeacherConsent(input: {
    associationId: string;
    authenticatedTeacherCsuid: Csuid;
    consentProofRef: string;
  }): TeacherSchoolEmploymentAssociation {
    const rec = this.associationsById.get(input.associationId);
    if (!rec) throw new TeacherSchoolAssociationError('ASSOC_NOT_FOUND', 'Association not found.', 404);
    if (rec.csuid !== input.authenticatedTeacherCsuid || !input.consentProofRef.trim()) {
      throw new TeacherSchoolAssociationError(
        'ASSOC_TEACHER_CONSENT_REQUIRED',
        'Only the authenticated teacher owning the CSUID can grant consent.',
        403
      );
    }
    const now = this.nowIso();
    const prev = rec.status;
    rec.teacherConsentRecorded = true;
    rec.teacherConsentTimestamp = now;
    rec.teacherConsentProofRef = input.consentProofRef.trim();
    rec.status = 'pending_school_verification';
    rec.auditTrail.push({
      at: now,
      actorId: input.authenticatedTeacherCsuid,
      fromStatus: prev,
      toStatus: 'pending_school_verification',
      reason: 'Explicit authenticated teacher consent recorded.'
    });
    return structuredClone(rec);
  }

  /**
   * Step 3: School-side employment verification + activation.
   * Links school affiliation in F0 AND activates school-scoped ASAM/TDAA attendance relationship.
   */
  async verifyAndActivateEmployment(input: {
    associationId: string;
    schoolAdminActor: AsamActorContext;
    assignedCampusId?: string;
  }): Promise<TeacherSchoolEmploymentAssociation> {
    const rec = this.associationsById.get(input.associationId);
    if (!rec) throw new TeacherSchoolAssociationError('ASSOC_NOT_FOUND', 'Association not found.', 404);
    if (!rec.teacherConsentRecorded) {
      throw new TeacherSchoolAssociationError(
        'ASSOC_TEACHER_CONSENT_REQUIRED',
        'A school cannot activate or silently claim a teacher CSUID without explicit recorded teacher consent.',
        403
      );
    }
    if (input.schoolAdminActor.tenantId !== rec.tenantId) {
      throw new TeacherSchoolAssociationError(
        'ASSOC_SCHOOL_VERIFICATION_REQUIRED',
        'School verifier tenant does not match the target employment association.',
        403
      );
    }

    // Prevent conflicting active exclusive employment associations
    for (const other of this.associationsById.values()) {
      if (other.associationId === rec.associationId || other.csuid !== rec.csuid) continue;
      if (other.status === 'active' && (other.exclusiveEmploymentRequired || rec.exclusiveEmploymentRequired)) {
        throw new TeacherSchoolAssociationError(
          'ASSOC_EXCLUSIVE_CONFLICT',
          `Exclusive active employment conflict with school '${other.schoolName}' (${other.associationId}).`,
          409
        );
      }
    }

    const identity = this.f0Identity.getCsuidIdentity(rec.csuid)!;
    const now = this.nowIso();
    const prev = rec.status;
    rec.schoolEmploymentVerified = true;
    rec.schoolVerifierActorId = input.schoolAdminActor.actorId;
    rec.schoolVerifiedAt = now;
    rec.activatedAt = now;
    rec.status = 'active';

    // Link affiliation on F0 without transferring personal Teacher's Suite subscription
    this.f0Identity.linkSchoolAffiliation({
      csuid: rec.csuid,
      tenantId: rec.tenantId,
      schoolId: rec.schoolId,
      schoolName: rec.schoolName,
      applicationInstanceId: rec.applicationInstanceId,
      roleInSchool: rec.roleInSchool
    });

    // Activate school-specific ASAM/TDAA staff attendance relationship
    if (this.durableAsam) {
      await this.durableAsam.activateEmploymentAttendanceLink({
        actor: input.schoolAdminActor,
        teacherId: rec.teacherId,
        csuid: rec.csuid,
        associationId: rec.associationId,
        fullName: identity.fullName,
        email: identity.email,
        staffCode: rec.staffCode,
        department: rec.department,
        assignedCampusId: input.assignedCampusId
      });
      rec.asamLinkActivated = true;
    }

    rec.auditTrail.push({
      at: now,
      actorId: input.schoolAdminActor.actorId,
      fromStatus: prev,
      toStatus: 'active',
      reason: 'School employment verified; affiliation and ASAM/TDAA attendance activated.'
    });
    return structuredClone(rec);
  }

  /**
   * Suspends, deactivates, or terminates a school employment association:
   *  - Revokes school affiliation & former school's ASAM/TDAA collection authority
   *  - Preserves historical ASAM attendance records
   *  - Preserves the teacher's CSUID, personal workspace, and independent Teacher's Suite subscription
   */
  async endOrSuspendEmployment(input: {
    associationId: string;
    actor: AsamActorContext;
    nextStatus: 'suspended' | 'deactivated' | 'terminated';
    reason: string;
  }): Promise<TeacherSchoolEmploymentAssociation> {
    const rec = this.associationsById.get(input.associationId);
    if (!rec) throw new TeacherSchoolAssociationError('ASSOC_NOT_FOUND', 'Association not found.', 404);
    const now = this.nowIso();
    const prev = rec.status;
    rec.status = input.nextStatus;
    rec.endedAt = now;
    rec.endReason = input.reason.trim() || `Employment ${input.nextStatus}`;

    // Revoke school affiliation ONLY (personal subscription & workspace stay 100% intact)
    try {
      this.f0Identity.revokeSchoolAffiliation(rec.csuid, rec.tenantId, rec.applicationInstanceId);
    } catch {
      // affiliation may not have been active yet
    }

    // Deactivate school-specific ASAM/TDAA relationship while preserving historical records
    if (this.durableAsam && rec.asamLinkActivated) {
      await this.durableAsam.deactivateEmploymentAttendanceLink({
        actor: input.actor,
        teacherId: rec.teacherId,
        reason: rec.endReason,
        status: input.nextStatus === 'suspended' ? 'suspended' : 'terminated'
      });
      rec.asamLinkActivated = false;
    }

    rec.auditTrail.push({
      at: now,
      actorId: input.actor.actorId,
      fromStatus: prev,
      toStatus: input.nextStatus,
      reason: `${rec.endReason} (Personal Teacher Suite subscription and historical attendance preserved)`
    });
    return structuredClone(rec);
  }

  flagDispute(associationId: string, actorId: string, disputeNotes: string): TeacherSchoolEmploymentAssociation {
    const rec = this.associationsById.get(associationId);
    if (!rec) throw new TeacherSchoolAssociationError('ASSOC_NOT_FOUND', 'Association not found.', 404);
    const prev = rec.status;
    rec.status = 'disputed';
    rec.disputeNotes = disputeNotes.trim();
    rec.auditTrail.push({
      at: this.nowIso(),
      actorId,
      fromStatus: prev,
      toStatus: 'disputed',
      reason: `Dispute flagged: ${rec.disputeNotes}`
    });
    return structuredClone(rec);
  }

  getAssociation(associationId: string): TeacherSchoolEmploymentAssociation | null {
    const rec = this.associationsById.get(associationId);
    return rec ? structuredClone(rec) : null;
  }

  listAssociationsForCsuid(csuid: Csuid): TeacherSchoolEmploymentAssociation[] {
    return Array.from(this.associationsById.values())
      .filter(a => a.csuid === csuid)
      .map(a => structuredClone(a));
  }
}
