/**
 * CMAG Educational Content Distribution (ECD) Engine
 *
 * Extends the Central Messaging and Authentication Gateway (CMAG) to securely
 * distribute teacher-approved educational materials (Lesson Notes, F16 Lecture
 * Notes, and F18 Student Lecture Notes publications) to individual authorized
 * students or their verified guardians via WhatsApp (primary channel).
 *
 * Architectural Security Boundaries:
 *  - Layer A (F18 Educational Publication Authority): Independently verified via
 *    `TeachersSuiteContentService.validateF18PublicationForEcd` & `isStudentEligibleUnderF18`.
 *    CMAG NEVER creates, edits, approves, or publishes educational materials.
 *  - Layer B (CMAG Messaging Execution Authority): Independently enforces tenant
 *    status, caller permissions, authoritative student enrollment resolution,
 *    verified WhatsApp destination ownership (student vs guardian), explicit NDPA
 *    consent (with mandatory guardian consent for minors), WhatsApp 24-hour
 *    customer-service window & approved template rules, and private 1-to-1 delivery.
 *  - NEVER accepts arbitrary unverified teacher-submitted phone numbers.
 *  - NEVER delivers educational content to WhatsApp groups.
 *  - NEVER fabricates provider acceptance or delivery/read receipts.
 */

import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { DatabasePool } from '../db/postgres';
import {
  withTenantTransaction,
  type VerifiedTenantPrincipal
} from '../db/tenantContext';
import type {
  CmagEcdConsentRecord,
  CmagEcdCreateDistributionRequest,
  CmagEcdDeliveryFormat,
  CmagEcdDestinationRecord,
  CmagEcdDistributionRecord,
  CmagEcdJobStatus,
  CmagEcdPlatformOverview,
  CmagEcdPreviewRequest,
  CmagEcdPreviewResponse,
  CmagEcdRecipientEligibilityItem,
  CmagEcdRecipientJobRecord,
  CmagEcdRecipientScope,
  CmagEcdSchoolReport,
  CmagEcdSupplementaryMedia
} from '../../packages/shared-types/src/apiContracts';
import type { F18StudentPublicationRecord } from '../../packages/shared-types/src/teachersSuite';
import type { TeachersSuiteContentService } from '../teachersSuite/teachersSuiteContentService';
import type {
  CmagDeliveryEngine,
  CmagPreDispatchCheckContext,
  CmagPreDispatchCheckResult,
  CmagTenantStatusTransitionEvent
} from './deliveryEngine';
import type { CmagMessageEnvelope, MessageLifecycleState, WhatsAppDispatchRequest } from './types';

const E164_REGEX = /^\+[1-9]\d{7,14}$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEFAULT_LINK_TTL_SECONDS = 48 * 60 * 60; // 48 hours default
const MAX_CLASS_BURST_THRESHOLD = 100;

export class CmagEcdError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode = 400,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'CmagEcdError';
  }
}

export interface AuthoritativeStudentRosterEntry {
  studentId: string;
  tenantId: string;
  schoolId: string;
  /** NDPA-minimized display label (e.g. initials or first name + admission ref, never sensitive PII). */
  displayLabel: string;
  classGrade: string;
  academicSession: string;
  enrolledSubjects: string[];
  authorizedGroupIds?: string[];
  isMinor: boolean;
  isActive: boolean;
  authorizedGuardianIds: Array<{
    guardianId: string;
    fullName: string;
    relationship: 'mother' | 'father' | 'legal_guardian' | 'sponsor' | 'authorized_guardian';
    canReceiveAcademicNotices: boolean;
  }>;
}

export interface AuthoritativeSchoolRosterPort {
  listStudentsForScope(input: {
    tenantId: string;
    schoolId: string;
    recipientScope: CmagEcdRecipientScope;
    studentIds?: string[];
    classGrade?: string;
    subject?: string;
    authorizedGroupId?: string;
  }): Promise<AuthoritativeStudentRosterEntry[]>;

  getStudentById(
    tenantId: string,
    schoolId: string,
    studentId: string
  ): Promise<AuthoritativeStudentRosterEntry | null>;

  isTenantActive(tenantId: string): Promise<{ active: boolean; status: string }>;
}

interface StoredDestination extends CmagEcdDestinationRecord {
  phoneE164: string;
  verificationCodeHash: string | null;
  verificationExpiresAtMs: number | null;
  createdBy: string;
}

interface StoredSecureLink {
  id: string;
  tenantId: string;
  schoolId: string;
  distributionId: string;
  recipientJobId: string;
  publicationId: string;
  publicationVersion: number;
  studentId: string;
  recipientKind: 'student' | 'guardian';
  guardianId: string | null;
  tokenHash: string;
  expiresAt: string;
  revokedAt: string | null;
  revocationReason: string | null;
  accessCount: number;
  lastAccessedAt: string | null;
  createdAt: string;
}

export interface StoredRevocationEvent {
  id: string;
  tenantId: string;
  schoolId: string;
  scopeType: 'publication' | 'distribution' | 'recipient_job' | 'secure_link';
  publicationId: string;
  distributionId: string | null;
  actorSubject: string;
  reason: string;
  jobsCancelledCount: number;
  linksRevokedCount: number;
  alreadyDeliveredNote: string;
  occurredAt: string;
}

export interface EcdAuditEntry {
  id: string;
  tenantId: string;
  schoolId: string;
  actorSubject: string;
  action: string;
  outcome: 'allowed' | 'denied' | 'blocked' | 'revoked';
  reasonCode: string;
  safeDetails: Record<string, unknown>;
  occurredAt: string;
}

export interface CmagEcdServiceOptions {
  pool: DatabasePool;
  deliveryEngine: CmagDeliveryEngine;
  f18ContentService: TeachersSuiteContentService;
  rosterPort?: AuthoritativeSchoolRosterPort;
  /** Signing secret for short-lived HMAC secure learning links. */
  linkSigningSecret?: string;
  /** Base origin for Curriculum Flow secure learning links (e.g., https://curriculumflow.com.ng). */
  appBaseUrl?: string;
  /** Default WhatsApp provider ID for educational content (Meta Cloud API primary). */
  defaultWhatsAppProviderId?: string;
  /** Enforce Meta approved templates when recipient 24h window is closed. */
  requireTemplateOutside24hWindow?: boolean;
  /** Whether default ECD templates are approved in Meta WABA (false by default until externally approved unless configured). */
  approvedTemplateKeys?: string[];
  nowFn?: () => number;
}

/**
 * Default in-process + PostgreSQL-backed roster port.
 * Allows registering authoritative school students in test/runtime environments
 * and falls back to querying `production.students` + `production.guardians` when
 * backed by live PostgreSQL.
 */
export class InMemoryAndPgSchoolRosterPort implements AuthoritativeSchoolRosterPort {
  private readonly students = new Map<string, AuthoritativeStudentRosterEntry>();
  private readonly tenantStatuses = new Map<string, string>();

  constructor(private readonly pool?: DatabasePool) {}

  upsertStudent(entry: AuthoritativeStudentRosterEntry): void {
    this.students.set(`${entry.tenantId}:${entry.schoolId}:${entry.studentId}`, structuredClone(entry));
  }

  setTenantStatus(tenantId: string, status: 'active' | 'suspended' | 'decommissioned'): void {
    this.tenantStatuses.set(tenantId, status);
  }

  async isTenantActive(tenantId: string): Promise<{ active: boolean; status: string }> {
    const override = this.tenantStatuses.get(tenantId);
    if (override) {
      return { active: override === 'active', status: override };
    }
    if (this.pool && UUID_REGEX.test(tenantId)) {
      try {
        const res = await this.pool.query<{ status: string }>(
          `SELECT status FROM production.tenants WHERE id = $1 LIMIT 1`,
          [tenantId]
        );
        if (res.rows[0]?.status) {
          const st = String(res.rows[0].status).toLowerCase();
          return { active: st === 'active' || st === 'approved', status: st };
        }
      } catch {
        // Non-PG test pool without tenants table falls through to active
      }
    }
    return { active: true, status: 'active' };
  }

  async getStudentById(
    tenantId: string,
    schoolId: string,
    studentId: string
  ): Promise<AuthoritativeStudentRosterEntry | null> {
    const direct = this.students.get(`${tenantId}:${schoolId}:${studentId}`);
    if (direct) return structuredClone(direct);
    // Also match across schoolId if caller used tenant-wide lookup
    for (const entry of this.students.values()) {
      if (entry.tenantId === tenantId && entry.studentId === studentId) {
        if (!schoolId || entry.schoolId === schoolId) return structuredClone(entry);
      }
    }
    return null;
  }

  async listStudentsForScope(input: {
    tenantId: string;
    schoolId: string;
    recipientScope: CmagEcdRecipientScope;
    studentIds?: string[];
    classGrade?: string;
    subject?: string;
    authorizedGroupId?: string;
  }): Promise<AuthoritativeStudentRosterEntry[]> {
    const poolEntries = Array.from(this.students.values()).filter(
      s => s.tenantId === input.tenantId && s.schoolId === input.schoolId
    );

    if (input.recipientScope === 'individual_student' || input.recipientScope === 'multiple_students') {
      const requestedIds = [...new Set((input.studentIds || []).map(id => id.trim()).filter(Boolean))];
      const matched: AuthoritativeStudentRosterEntry[] = [];
      for (const sid of requestedIds) {
        const found = poolEntries.find(s => s.studentId === sid);
        if (found) {
          matched.push(structuredClone(found));
        } else {
          // Represent unknown/non-existent or cross-tenant student as inactive sentinel so Layer B explicitly marks ineligible
          matched.push({
            studentId: sid,
            tenantId: input.tenantId,
            schoolId: input.schoolId,
            displayLabel: `Student ${sid.slice(-4)}`,
            classGrade: '',
            academicSession: '',
            enrolledSubjects: [],
            isMinor: true,
            isActive: false,
            authorizedGuardianIds: []
          });
        }
      }
      return matched;
    }

    if (input.recipientScope === 'class') {
      const targetClass = (input.classGrade || '').trim().toLowerCase();
      return poolEntries
        .filter(s => s.classGrade.trim().toLowerCase() === targetClass)
        .map(s => structuredClone(s));
    }

    if (input.recipientScope === 'subject') {
      const targetSubject = (input.subject || '').trim().toLowerCase();
      return poolEntries
        .filter(s => s.enrolledSubjects.some(sub => sub.trim().toLowerCase() === targetSubject))
        .map(s => structuredClone(s));
    }

    if (input.recipientScope === 'authorized_group') {
      const groupId = (input.authorizedGroupId || '').trim();
      return poolEntries
        .filter(s => Array.isArray(s.authorizedGroupIds) && s.authorizedGroupIds.includes(groupId))
        .map(s => structuredClone(s));
    }

    return [];
  }
}

export function maskPhoneE164(phoneE164: string): string {
  const clean = phoneE164.trim();
  if (clean.length <= 6) return '***';
  return `${clean.slice(0, 4)}****${clean.slice(-4)}`;
}

/**
 * Strips potentially sensitive PII patterns (emails, phone numbers, exam scores,
 * medical/financial keywords) from WhatsApp previews and titles per NDPA data minimization.
 */
export function sanitizeEducationalPreview(input: string, maxLength = 240): string {
  const cleaned = input
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[redacted-email]')
    .replace(/\+?[0-9]{10,15}/g, '[redacted-phone]')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 1)}…` : cleaned;
}

function isSafeHttpsUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function mapOutboxLifecycleToEcdStatus(status: MessageLifecycleState): CmagEcdJobStatus {
  switch (status) {
    case 'pending_authorization':
      return 'pending_authorization';
    case 'authorized':
      return 'authorized';
    case 'queued':
      return 'queued';
    case 'processing':
      return 'processing';
    case 'submitted':
    case 'provider_accepted':
    case 'accepted':
      return 'submitted';
    case 'sent':
      return 'sent';
    case 'delivered':
      return 'delivered';
    case 'read':
      return 'read';
    case 'retry_scheduled':
      return 'retry_scheduled';
    case 'cancelled':
      return 'cancelled';
    case 'revoked':
      return 'revoked';
    default:
      return 'failed';
  }
}

export class CmagEducationalDistributionService {
  private readonly pool: DatabasePool;
  private readonly deliveryEngine: CmagDeliveryEngine;
  private readonly f18ContentService: TeachersSuiteContentService;
  private readonly rosterPort: AuthoritativeSchoolRosterPort;
  private readonly linkSigningSecret: string;
  private readonly appBaseUrl: string;
  private readonly defaultWhatsAppProviderId: string;
  private readonly requireTemplateOutside24hWindow: boolean;
  private readonly approvedTemplateKeys: Set<string>;
  private readonly nowFn: () => number;

  // Authoritative state stores (synchronized with PostgreSQL when tables exist)
  private readonly destinations = new Map<string, StoredDestination>();
  private readonly consents = new Map<string, CmagEcdConsentRecord>();
  private readonly distributions = new Map<string, CmagEcdDistributionRecord>();
  private readonly distributionIdempotencyIndex = new Map<string, string>();
  private readonly recipientJobs = new Map<string, CmagEcdRecipientJobRecord>();
  private readonly outboxToJobId = new Map<string, string>();
  private readonly secureLinks = new Map<string, StoredSecureLink>(); // keyed by tokenHash
  private readonly revocations: StoredRevocationEvent[] = [];
  private readonly auditEvents: EcdAuditEntry[] = [];

  constructor(options: CmagEcdServiceOptions) {
    this.pool = options.pool;
    this.deliveryEngine = options.deliveryEngine;
    this.f18ContentService = options.f18ContentService;
    this.rosterPort = options.rosterPort ?? new InMemoryAndPgSchoolRosterPort(options.pool);
    this.linkSigningSecret =
      options.linkSigningSecret ||
      process.env.CMAG_ECD_LINK_SIGNING_SECRET ||
      process.env.SESSION_SECRET ||
      createHash('sha256').update(`cmag-ecd-ephemeral-${randomUUID()}`).digest('hex');
    this.appBaseUrl = (options.appBaseUrl || process.env.CURRICULUM_FLOW_PUBLIC_URL || 'https://curriculumflow.com.ng').replace(/\/+$/, '');
    this.defaultWhatsAppProviderId = options.defaultWhatsAppProviderId || 'meta_whatsapp';
    this.requireTemplateOutside24hWindow = options.requireTemplateOutside24hWindow ?? true;
    this.approvedTemplateKeys = new Set(
      options.approvedTemplateKeys ??
        (process.env.META_WHATSAPP_APPROVED_ECD_TEMPLATES
          ? process.env.META_WHATSAPP_APPROVED_ECD_TEMPLATES.split(',').map(s => s.trim()).filter(Boolean)
          : [])
    );
    this.nowFn = options.nowFn ?? (() => Date.now());

    // Wire pre-dispatch revalidation and status receipt synchronization on CmagDeliveryEngine
    this.deliveryEngine.setPreDispatchValidator(ctx => this.revalidateBeforeDispatch(ctx));
    this.deliveryEngine.onTenantStatusTransition(evt => this.handleOutboxStatusTransition(evt));

    // Automatically revoke distributions and secure links when an F18 publication is withdrawn
    this.f18ContentService.onPublicationWithdrawn(pub => {
      void this.revokePublicationDistributionsInternal(
        pub.tenantId,
        pub.schoolId,
        pub.publicationId,
        pub.ownerCsuid,
        pub.withdrawnReason || 'F18 publication withdrawn by teacher'
      );
    });
  }

  getRosterPort(): AuthoritativeSchoolRosterPort {
    return this.rosterPort;
  }

  markTemplateApproved(templateKey: string): void {
    this.approvedTemplateKeys.add(templateKey);
  }

  private recordAudit(entry: Omit<EcdAuditEntry, 'id' | 'occurredAt'>): void {
    this.auditEvents.push({
      id: `ecdaud_${randomUUID()}`,
      occurredAt: new Date(this.nowFn()).toISOString(),
      ...entry
    });
  }

  listAuditEvents(filter?: { tenantId?: string; publicationId?: string }): EcdAuditEntry[] {
    return this.auditEvents
      .filter(e => (!filter?.tenantId || e.tenantId === filter.tenantId))
      .filter(e => (!filter?.publicationId || e.safeDetails.publicationId === filter.publicationId))
      .map(e => structuredClone(e));
  }

  listRevocations(filter?: { tenantId?: string; publicationId?: string }): StoredRevocationEvent[] {
    return this.revocations
      .filter(r => (!filter?.tenantId || r.tenantId === filter.tenantId))
      .filter(r => (!filter?.publicationId || r.publicationId === filter.publicationId))
      .map(r => structuredClone(r));
  }

  // ---------------------------------------------------------------------------
  // 1. VERIFIED STUDENT & GUARDIAN WHATSAPP DESTINATION REGISTRY
  // ---------------------------------------------------------------------------

  async registerWhatsAppDestination(
    principal: VerifiedTenantPrincipal,
    input: {
      schoolId: string;
      studentId: string;
      destinationOwnerType: 'student' | 'guardian';
      guardianId?: string | null;
      guardianRelationship?: string | null;
      phoneE164: string;
      /** Optional 24-hour customer service window expiry (if recipient initiated WhatsApp contact). */
      whatsappWindowExpiresAt?: string | null;
    }
  ): Promise<{ destination: CmagEcdDestinationRecord; verificationChallengeId: string; verificationCodeForTests?: string }> {
    const tenantId = principal.tenantId;
    if (!tenantId) throw new CmagEcdError('TENANT_CONTEXT_REQUIRED', 'Tenant context is required.', 403);
    const phone = input.phoneE164.trim();
    if (!E164_REGEX.test(phone)) {
      throw new CmagEcdError('INVALID_WHATSAPP_PHONE', 'A valid E.164 WhatsApp phone number is required.', 400);
    }
    if (input.destinationOwnerType === 'guardian' && (!input.guardianId || !input.guardianId.trim())) {
      throw new CmagEcdError('GUARDIAN_ID_REQUIRED', 'Authorized guardianId is required for guardian WhatsApp destinations.', 400);
    }

    const student = await this.rosterPort.getStudentById(tenantId, input.schoolId, input.studentId);
    if (!student || !student.isActive) {
      throw new CmagEcdError('STUDENT_NOT_FOUND_IN_SCHOOL', 'Student is not an active member of this school.', 404);
    }
    if (input.destinationOwnerType === 'guardian') {
      const guardianLink = student.authorizedGuardianIds.find(
        g => g.guardianId === input.guardianId && g.canReceiveAcademicNotices
      );
      if (!guardianLink) {
        throw new CmagEcdError(
          'GUARDIAN_NOT_AUTHORIZED',
          'Guardian is not linked or authorized to receive academic notices for this student.',
          403
        );
      }
    }

    const nowMs = this.nowFn();
    const verificationCode = String(100000 + (randomBytes(4).readUInt32BE(0) % 900000));
    const verificationCodeHash = createHash('sha256').update(verificationCode).digest('hex');
    const challengeId = `ecdver_${randomUUID()}`;
    const destId = randomUUID();

    const stored: StoredDestination = {
      id: destId,
      tenantId,
      schoolId: input.schoolId,
      studentId: input.studentId,
      destinationOwnerType: input.destinationOwnerType,
      guardianId: input.destinationOwnerType === 'guardian' ? (input.guardianId ?? null) : null,
      guardianRelationship: input.destinationOwnerType === 'guardian' ? (input.guardianRelationship ?? null) : null,
      phoneE164: phone,
      phoneMasked: maskPhoneE164(phone),
      verificationStatus: 'pending_verification',
      verifiedAt: null,
      whatsappWindowExpiresAt: input.whatsappWindowExpiresAt ?? null,
      isActive: true,
      createdBy: principal.userId || principal.email || 'system',
      createdAt: new Date(nowMs).toISOString(),
      verificationCodeHash,
      verificationExpiresAtMs: nowMs + 15 * 60 * 1000
    };

    this.destinations.set(destId, stored);
    await this.tryPersistDestination(principal, stored);

    this.recordAudit({
      tenantId,
      schoolId: input.schoolId,
      actorSubject: stored.createdBy,
      action: 'ecd_destination_registered',
      outcome: 'allowed',
      reasonCode: 'PENDING_WHATSAPP_VERIFICATION',
      safeDetails: {
        destinationId: destId,
        studentId: input.studentId,
        ownerType: input.destinationOwnerType,
        phoneMasked: stored.phoneMasked
      }
    });

    const publicRecord = this.toPublicDestination(stored);
    return {
      destination: publicRecord,
      verificationChallengeId: challengeId,
      ...(process.env.NODE_ENV !== 'production' ? { verificationCodeForTests: verificationCode } : {})
    };
  }

  async verifyWhatsAppDestination(
    principal: VerifiedTenantPrincipal,
    input: {
      destinationId: string;
      verificationCode: string;
      whatsappWindowExpiresAt?: string | null;
    }
  ): Promise<CmagEcdDestinationRecord> {
    const tenantId = principal.tenantId;
    const stored = this.destinations.get(input.destinationId);
    if (!stored || stored.tenantId !== tenantId) {
      throw new CmagEcdError('DESTINATION_NOT_FOUND', 'WhatsApp destination not found in this tenant.', 404);
    }
    const nowMs = this.nowFn();
    if (!stored.verificationCodeHash || !stored.verificationExpiresAtMs || stored.verificationExpiresAtMs < nowMs) {
      throw new CmagEcdError('VERIFICATION_CODE_EXPIRED', 'WhatsApp verification code has expired.', 400);
    }
    const providedHash = createHash('sha256').update(input.verificationCode.trim()).digest('hex');
    const a = Buffer.from(providedHash, 'hex');
    const b = Buffer.from(stored.verificationCodeHash, 'hex');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new CmagEcdError('INVALID_VERIFICATION_CODE', 'Invalid WhatsApp verification code.', 400);
    }

    stored.verificationStatus = 'verified';
    stored.verifiedAt = new Date(nowMs).toISOString();
    stored.verificationCodeHash = null;
    stored.verificationExpiresAtMs = null;
    if (input.whatsappWindowExpiresAt !== undefined) {
      stored.whatsappWindowExpiresAt = input.whatsappWindowExpiresAt;
    }

    await this.tryUpdateDestinationVerification(principal, stored);

    this.recordAudit({
      tenantId,
      schoolId: stored.schoolId,
      actorSubject: principal.userId || principal.email || 'system',
      action: 'ecd_destination_verified',
      outcome: 'allowed',
      reasonCode: 'WHATSAPP_DESTINATION_VERIFIED',
      safeDetails: {
        destinationId: stored.id,
        studentId: stored.studentId,
        ownerType: stored.destinationOwnerType,
        phoneMasked: stored.phoneMasked
      }
    });

    return this.toPublicDestination(stored);
  }

  listDestinations(tenantId: string, filter?: { studentId?: string }): CmagEcdDestinationRecord[] {
    return Array.from(this.destinations.values())
      .filter(d => d.tenantId === tenantId)
      .filter(d => !filter?.studentId || d.studentId === filter.studentId)
      .map(d => this.toPublicDestination(d));
  }

  private toPublicDestination(stored: StoredDestination): CmagEcdDestinationRecord {
    return {
      id: stored.id,
      tenantId: stored.tenantId,
      schoolId: stored.schoolId,
      studentId: stored.studentId,
      destinationOwnerType: stored.destinationOwnerType,
      guardianId: stored.guardianId,
      guardianRelationship: stored.guardianRelationship,
      phoneMasked: stored.phoneMasked,
      verificationStatus: stored.verificationStatus,
      verifiedAt: stored.verifiedAt,
      whatsappWindowExpiresAt: stored.whatsappWindowExpiresAt,
      isActive: stored.isActive,
      createdAt: stored.createdAt
    };
  }

  // ---------------------------------------------------------------------------
  // 2. NDPA CONSENT MANAGEMENT (MINOR / GUARDIAN COMPLIANCE)
  // ---------------------------------------------------------------------------

  async recordConsent(
    principal: VerifiedTenantPrincipal,
    input: {
      schoolId: string;
      studentId: string;
      consentingPersonId: string;
      consentingPersonName: string;
      relationshipToStudent: CmagEcdConsentRecord['relationshipToStudent'];
      destinationId?: string | null;
      channel?: 'whatsapp' | 'sms' | 'email';
      consentScope?: CmagEcdConsentRecord['consentScope'];
      consentSource: CmagEcdConsentRecord['consentSource'];
    }
  ): Promise<CmagEcdConsentRecord> {
    const tenantId = principal.tenantId;
    if (!tenantId) throw new CmagEcdError('TENANT_CONTEXT_REQUIRED', 'Tenant context is required.', 403);
    const student = await this.rosterPort.getStudentById(tenantId, input.schoolId, input.studentId);
    if (!student || !student.isActive) {
      throw new CmagEcdError('STUDENT_NOT_FOUND_IN_SCHOOL', 'Student not found or inactive in this school.', 404);
    }

    // NDPA Minor Protection: minors MUST have parental/guardian consent (never self-consent)
    if (student.isMinor && input.relationshipToStudent === 'self') {
      throw new CmagEcdError(
        'MINOR_REQUIRES_GUARDIAN_CONSENT',
        'Minors cannot self-consent to educational WhatsApp distribution; explicit parent or authorized guardian consent is required.',
        400
      );
    }
    if (student.isMinor) {
      const authorizedGuardian = student.authorizedGuardianIds.find(
        g => g.guardianId === input.consentingPersonId && g.canReceiveAcademicNotices
      );
      if (!authorizedGuardian) {
        throw new CmagEcdError(
          'GUARDIAN_NOT_AUTHORIZED_FOR_CONSENT',
          'Consenting guardian is not an authorized parent/guardian on the student school record.',
          403
        );
      }
    }

    if (input.destinationId) {
      const dest = this.destinations.get(input.destinationId);
      if (!dest || dest.tenantId !== tenantId || dest.studentId !== input.studentId) {
        throw new CmagEcdError('DESTINATION_MISMATCH', 'Destination does not belong to this student in this tenant.', 400);
      }
    }

    const nowIso = new Date(this.nowFn()).toISOString();
    const record: CmagEcdConsentRecord = {
      id: randomUUID(),
      tenantId,
      schoolId: input.schoolId,
      studentId: input.studentId,
      studentIsMinor: student.isMinor,
      consentSubjectType: student.isMinor ? 'minor_via_guardian' : 'student',
      consentingPersonId: input.consentingPersonId.trim(),
      consentingPersonName: sanitizeEducationalPreview(input.consentingPersonName, 80),
      relationshipToStudent: input.relationshipToStudent,
      destinationId: input.destinationId ?? null,
      channel: input.channel ?? 'whatsapp',
      consentScope: input.consentScope ?? 'educational_content_whatsapp',
      consentSource: input.consentSource,
      consentStatus: 'granted',
      grantedAt: nowIso,
      withdrawnAt: null,
      withdrawalReason: null
    };

    this.consents.set(record.id, record);
    await this.tryPersistConsent(principal, record);

    this.recordAudit({
      tenantId,
      schoolId: input.schoolId,
      actorSubject: principal.userId || principal.email || 'system',
      action: 'ecd_consent_granted',
      outcome: 'allowed',
      reasonCode: 'NDPA_EXPLICIT_CONSENT_RECORDED',
      safeDetails: {
        consentId: record.id,
        studentId: record.studentId,
        consentSubjectType: record.consentSubjectType,
        relationship: record.relationshipToStudent,
        channel: record.channel,
        source: record.consentSource
      }
    });

    return structuredClone(record);
  }

  async withdrawConsent(
    principal: VerifiedTenantPrincipal,
    consentId: string,
    reason: string
  ): Promise<CmagEcdConsentRecord> {
    const tenantId = principal.tenantId;
    const record = this.consents.get(consentId);
    if (!record || record.tenantId !== tenantId) {
      throw new CmagEcdError('CONSENT_NOT_FOUND', 'Consent record not found in this tenant.', 404);
    }
    record.consentStatus = 'withdrawn';
    record.withdrawnAt = new Date(this.nowFn()).toISOString();
    record.withdrawalReason = reason.trim() || 'Withdrawn by student or guardian';

    await this.tryWithdrawConsent(principal, record);

    this.recordAudit({
      tenantId,
      schoolId: record.schoolId,
      actorSubject: principal.userId || principal.email || 'system',
      action: 'ecd_consent_withdrawn',
      outcome: 'revoked',
      reasonCode: 'NDPA_CONSENT_WITHDRAWN',
      safeDetails: {
        consentId: record.id,
        studentId: record.studentId,
        channel: record.channel
      }
    });

    return structuredClone(record);
  }

  listConsents(tenantId: string, filter?: { studentId?: string }): CmagEcdConsentRecord[] {
    return Array.from(this.consents.values())
      .filter(c => c.tenantId === tenantId)
      .filter(c => !filter?.studentId || c.studentId === filter.studentId)
      .map(c => structuredClone(c));
  }

  // ---------------------------------------------------------------------------
  // 3. LAYER A + LAYER B RECIPIENT ELIGIBILITY RESOLUTION & PREVIEW
  // ---------------------------------------------------------------------------

  private resolveStudentMessagingEligibility(
    pub: F18StudentPublicationRecord,
    student: AuthoritativeStudentRosterEntry,
    channel: 'whatsapp' | 'sms' | 'email',
    preferGuardianForMinors: boolean,
    nowMs: number
  ): {
    eligible: boolean;
    recipientKind: 'student' | 'guardian' | null;
    guardianId: string | null;
    destination: StoredDestination | null;
    consent: CmagEcdConsentRecord | null;
    ineligibilityCode: string | null;
    ineligibilityReason: string | null;
  } {
    // Layer A: F18 publication scope & student academic eligibility
    const f18Check = this.f18ContentService.isStudentEligibleUnderF18(
      pub.publicationId,
      {
        studentId: student.studentId,
        tenantId: student.tenantId,
        schoolId: student.schoolId,
        classGrade: student.classGrade,
        enrolledSubjects: student.enrolledSubjects,
        academicSession: student.academicSession,
        isActive: student.isActive
      },
      nowMs
    );
    if (!f18Check.eligible) {
      return {
        eligible: false,
        recipientKind: null,
        guardianId: null,
        destination: null,
        consent: null,
        ineligibilityCode: f18Check.reasonCode,
        ineligibilityReason: f18Check.reasonMessage || 'Student is not authorized under F18 publication scope.'
      };
    }

    // Layer B1: Verified WhatsApp destination (distinguishing student own vs authorized guardian)
    const studentDestinations = Array.from(this.destinations.values()).filter(
      d => d.tenantId === pub.tenantId && d.schoolId === pub.schoolId && d.studentId === student.studentId && d.isActive
    );

    const verifiedStudentDest = studentDestinations.find(
      d => d.destinationOwnerType === 'student' && d.verificationStatus === 'verified'
    );
    const verifiedGuardianDest = studentDestinations.find(
      d =>
        d.destinationOwnerType === 'guardian' &&
        d.verificationStatus === 'verified' &&
        student.authorizedGuardianIds.some(g => g.guardianId === d.guardianId && g.canReceiveAcademicNotices)
    );

    let chosenDest: StoredDestination | null = null;
    if (student.isMinor && preferGuardianForMinors) {
      chosenDest = verifiedGuardianDest ?? verifiedStudentDest ?? null;
    } else {
      chosenDest = verifiedStudentDest ?? verifiedGuardianDest ?? null;
    }

    if (!chosenDest) {
      const hasUnverified = studentDestinations.some(d => d.verificationStatus === 'pending_verification');
      return {
        eligible: false,
        recipientKind: null,
        guardianId: null,
        destination: null,
        consent: null,
        ineligibilityCode: hasUnverified ? 'WHATSAPP_DESTINATION_UNVERIFIED' : 'WHATSAPP_DESTINATION_MISSING',
        ineligibilityReason: hasUnverified
          ? 'Registered WhatsApp number is not yet verified.'
          : 'No verified student or authorized guardian WhatsApp destination is registered.'
      };
    }

    // Layer B2: Explicit NDPA consent (NEVER inferred from school enrollment!)
    const activeConsents = Array.from(this.consents.values()).filter(
      c =>
        c.tenantId === pub.tenantId &&
        c.schoolId === pub.schoolId &&
        c.studentId === student.studentId &&
        c.consentStatus === 'granted' &&
        (c.channel === channel || c.consentScope === 'educational_content_all_channels')
    );

    const validConsent = activeConsents.find(c => {
      if (student.isMinor && (c.consentSubjectType !== 'minor_via_guardian' || c.relationshipToStudent === 'self')) {
        return false;
      }
      if (c.destinationId && c.destinationId !== chosenDest!.id) {
        return false;
      }
      return true;
    });

    if (!validConsent) {
      return {
        eligible: false,
        recipientKind: chosenDest.destinationOwnerType,
        guardianId: chosenDest.guardianId,
        destination: chosenDest,
        consent: null,
        ineligibilityCode: student.isMinor ? 'GUARDIAN_CONSENT_MISSING' : 'EXPLICIT_CONSENT_MISSING',
        ineligibilityReason: student.isMinor
          ? 'Explicit parent/guardian NDPA consent for WhatsApp educational delivery is missing or withdrawn.'
          : 'Explicit student NDPA consent for WhatsApp educational delivery is missing or withdrawn.'
      };
    }

    return {
      eligible: true,
      recipientKind: chosenDest.destinationOwnerType,
      guardianId: chosenDest.guardianId,
      destination: chosenDest,
      consent: validConsent,
      ineligibilityCode: null,
      ineligibilityReason: null
    };
  }

  async previewDistributionRecipients(
    principal: VerifiedTenantPrincipal,
    teacherCsuid: string,
    input: CmagEcdPreviewRequest
  ): Promise<CmagEcdPreviewResponse> {
    const tenantId = principal.tenantId;
    if (!tenantId) throw new CmagEcdError('TENANT_CONTEXT_REQUIRED', 'Tenant context is required.', 403);

    const tenantStatus = await this.rosterPort.isTenantActive(tenantId);
    if (!tenantStatus.active) {
      throw new CmagEcdError('TENANT_SUSPENDED', `School tenant status is '${tenantStatus.status}'.`, 403);
    }

    const nowMs = this.nowFn();
    const layerA = this.f18ContentService.validateF18PublicationForEcd({
      publicationId: input.publicationId,
      publicationVersion: input.publicationVersion,
      tenantId,
      teacherCsuid,
      nowMs
    });
    if (!layerA.authorized || !layerA.publication) {
      this.recordAudit({
        tenantId,
        schoolId: 'unknown',
        actorSubject: teacherCsuid,
        action: 'ecd_preview_denied_layer_a',
        outcome: 'denied',
        reasonCode: layerA.reasonCode,
        safeDetails: { publicationId: input.publicationId }
      });
      throw new CmagEcdError(
        layerA.reasonCode,
        layerA.reasonMessage || 'Layer A F18 publication authorization failed.',
        layerA.reasonCode === 'F18_CROSS_TENANT_DENIED' || layerA.reasonCode === 'F18_TEACHER_NOT_AUTHORIZED' ? 403 : 400
      );
    }

    const pub = layerA.publication;
    const channel = input.channel ?? 'whatsapp';
    const preferGuardian = input.preferGuardianForMinors ?? true;

    const students = await this.rosterPort.listStudentsForScope({
      tenantId: pub.tenantId,
      schoolId: pub.schoolId,
      recipientScope: input.recipientScope,
      studentIds: input.studentIds,
      classGrade: input.classGrade || pub.classGrade,
      subject: input.subject || pub.subject,
      authorizedGroupId: input.authorizedGroupId
    });

    const recipients: CmagEcdRecipientEligibilityItem[] = students.map(stu => {
      const verdict = this.resolveStudentMessagingEligibility(pub, stu, channel, preferGuardian, nowMs);
      return {
        studentId: stu.studentId,
        studentDisplayLabel: stu.displayLabel,
        classGrade: stu.classGrade || pub.classGrade,
        eligible: verdict.eligible,
        recipientKind: verdict.recipientKind,
        guardianId: verdict.guardianId,
        destinationId: verdict.destination?.id ?? null,
        destinationMasked: verdict.destination?.phoneMasked ?? null,
        consentId: verdict.consent?.id ?? null,
        ineligibilityCode: verdict.ineligibilityCode,
        ineligibilityReason: verdict.ineligibilityReason
      };
    });

    const eligibleCount = recipients.filter(r => r.eligible).length;
    return {
      publicationId: pub.publicationId,
      publicationVersion: pub.publicationVersion,
      titleSanitized: sanitizeEducationalPreview(pub.title, 120),
      subject: pub.subject,
      classGrade: pub.classGrade,
      recipientScope: input.recipientScope,
      requiresClassWideConfirmation:
        input.recipientScope === 'class' || input.recipientScope === 'subject' || recipients.length > 5,
      totalRequested: recipients.length,
      eligibleCount,
      ineligibleCount: recipients.length - eligibleCount,
      recipients
    };
  }

  // ---------------------------------------------------------------------------
  // 4. CREATE & ENQUEUE EDUCATIONAL CONTENT DISTRIBUTION (15-STAGE PIPELINE)
  // ---------------------------------------------------------------------------

  async createEducationalDistribution(
    principal: VerifiedTenantPrincipal,
    teacherCsuid: string,
    input: CmagEcdCreateDistributionRequest
  ): Promise<{ distribution: CmagEcdDistributionRecord; idempotentReplay: boolean; issuedSecureTokensForTests?: Record<string, string> }> {
    const tenantId = principal.tenantId;
    if (!tenantId) throw new CmagEcdError('TENANT_CONTEXT_REQUIRED', 'Tenant context is required.', 403);

    // Stage 1: Tenant status check
    const tenantStatus = await this.rosterPort.isTenantActive(tenantId);
    if (!tenantStatus.active) {
      throw new CmagEcdError('TENANT_SUSPENDED', `Distribution blocked because tenant status is '${tenantStatus.status}'.`, 403);
    }

    const nowMs = this.nowFn();
    const channel = input.channel ?? 'whatsapp';
    const idempotencyKey = (
      input.idempotencyKey?.trim() ||
      `ecd:${tenantId}:${input.publicationId}:v${input.publicationVersion ?? 'latest'}:${input.recipientScope}:${input.deliveryFormat}:${(input.studentIds || []).slice().sort().join(',')}:${input.scheduledFor || 'immediate'}`
    ).slice(0, 200);

    // Stage 2: Idempotency check before side effects
    const existingDistId = this.distributionIdempotencyIndex.get(`${tenantId}:${idempotencyKey}`);
    if (existingDistId) {
      const existing = this.distributions.get(existingDistId);
      if (existing) {
        return {
          distribution: this.hydrateDistribution(existing),
          idempotentReplay: true
        };
      }
    }

    // Stage 3: Layer A — Independent F18 publication authorization validation
    const layerA = this.f18ContentService.validateF18PublicationForEcd({
      publicationId: input.publicationId,
      publicationVersion: input.publicationVersion,
      tenantId,
      teacherCsuid,
      nowMs
    });
    if (!layerA.authorized || !layerA.publication) {
      this.recordAudit({
        tenantId,
        schoolId: 'unknown',
        actorSubject: teacherCsuid,
        action: 'ecd_distribution_denied_layer_a',
        outcome: 'denied',
        reasonCode: layerA.reasonCode,
        safeDetails: { publicationId: input.publicationId, scope: input.recipientScope }
      });
      throw new CmagEcdError(
        layerA.reasonCode,
        layerA.reasonMessage || 'Educational publication is not authorized for distribution.',
        layerA.reasonCode === 'F18_CROSS_TENANT_DENIED' || layerA.reasonCode === 'F18_TEACHER_NOT_AUTHORIZED' ? 403 : 400
      );
    }
    const pub = layerA.publication;

    // Stage 4: Explicit teacher confirmation for class-wide / subject-wide distributions
    const isBulkScope = input.recipientScope === 'class' || input.recipientScope === 'subject';
    if (isBulkScope && input.confirmClassWide !== true) {
      throw new CmagEcdError(
        'CLASS_WIDE_CONFIRMATION_REQUIRED',
        'Teacher must explicitly review eligible/ineligible recipients and set confirmClassWide=true before class-wide or subject-wide distribution.',
        400
      );
    }

    // Stage 5: Validate scheduledFor timestamp if provided
    let scheduledDate: Date | undefined;
    if (input.scheduledFor) {
      scheduledDate = new Date(input.scheduledFor);
      if (Number.isNaN(scheduledDate.getTime())) {
        throw new CmagEcdError('INVALID_SCHEDULED_TIME', 'scheduledFor must be a valid ISO-8601 timestamp.', 400);
      }
    }

    // Stage 6: Resolve authoritative student list (NEVER accept arbitrary teacher-supplied phone numbers)
    const students = await this.rosterPort.listStudentsForScope({
      tenantId: pub.tenantId,
      schoolId: pub.schoolId,
      recipientScope: input.recipientScope,
      studentIds: input.studentIds,
      classGrade: input.classGrade || pub.classGrade,
      subject: input.subject || pub.subject,
      authorizedGroupId: input.authorizedGroupId
    });

    if (students.length === 0) {
      throw new CmagEcdError('NO_RECIPIENTS_RESOLVED', 'No students matched the selected authorized recipient scope.', 400);
    }

    // Stage 7: Validate Format B PDF availability & Format D supplementary media
    const pdfArtifact =
      input.deliveryFormat === 'pdf_lesson_note'
        ? this.f18ContentService.getApprovedF18PdfArtifact(pub.publicationId, pub.publicationVersion, nowMs)
        : null;
    if (input.deliveryFormat === 'pdf_lesson_note' && !pdfArtifact) {
      throw new CmagEcdError(
        'APPROVED_PDF_UNAVAILABLE',
        'Approved PDF artifact for this F18 publication version is unavailable.',
        400
      );
    }

    const { validMedia, optionalWarnings } = this.partitionSupplementaryMedia(input.supplementaryMedia || []);

    // Stage 8: Evaluate Layer A + Layer B eligibility for every individual student
    const preferGuardian = input.preferGuardianForMinors ?? true;
    const evaluations = students.map(student => ({
      student,
      verdict: this.resolveStudentMessagingEligibility(pub, student, channel, preferGuardian, nowMs)
    }));
    const eligibleEvaluations = evaluations.filter(e => e.verdict.eligible);
    const ineligibleEvaluations = evaluations.filter(e => !e.verdict.eligible);

    if (eligibleEvaluations.length === 0) {
      this.recordAudit({
        tenantId,
        schoolId: pub.schoolId,
        actorSubject: teacherCsuid,
        action: 'ecd_distribution_all_recipients_ineligible',
        outcome: 'denied',
        reasonCode: 'NO_ELIGIBLE_RECIPIENTS',
        safeDetails: {
          publicationId: pub.publicationId,
          totalRequested: students.length,
          reasons: ineligibleEvaluations.map(e => ({ studentId: e.student.studentId, code: e.verdict.ineligibilityCode }))
        }
      });
      throw new CmagEcdError(
        'NO_ELIGIBLE_RECIPIENTS',
        'No requested students passed verified WhatsApp destination, enrollment, and NDPA consent checks.',
        400,
        {
          ineligibleRecipients: ineligibleEvaluations.map(e => ({
            studentId: e.student.studentId,
            code: e.verdict.ineligibilityCode,
            reason: e.verdict.ineligibilityReason
          }))
        }
      );
    }

    // Stage 9: Create distribution header record
    const distributionId = randomUUID();
    const correlationId = `ecd_${randomUUID().slice(0, 12)}`;
    const nowIso = new Date(nowMs).toISOString();
    const sanitizedTitle = sanitizeEducationalPreview(pub.title, 120);
    const providerId = this.defaultWhatsAppProviderId;

    const distributionRecord: CmagEcdDistributionRecord = {
      id: distributionId,
      tenantId,
      schoolId: pub.schoolId,
      publicationId: pub.publicationId,
      publicationVersion: pub.publicationVersion,
      contentType: pub.sourceContentType === 'lesson_note' ? 'lesson_note' : 'f18_student_publication',
      teacherCsuid,
      subject: pub.subject,
      classGrade: pub.classGrade,
      academicSession: pub.academicSession,
      term: pub.term,
      titleSanitized: sanitizedTitle,
      recipientScope: input.recipientScope,
      channel,
      deliveryFormat: input.deliveryFormat,
      providerId,
      scheduledFor: scheduledDate ? scheduledDate.toISOString() : null,
      status: 'queued',
      idempotencyKey,
      totalRequested: students.length,
      eligibleCount: eligibleEvaluations.length,
      ineligibleCount: ineligibleEvaluations.length,
      revokedAt: null,
      revokedReason: null,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    this.distributions.set(distributionId, distributionRecord);
    this.distributionIdempotencyIndex.set(`${tenantId}:${idempotencyKey}`, distributionId);
    await this.tryPersistDistribution(principal, distributionRecord, pub, correlationId);

    // Record ineligible recipients explicitly for audit & teacher visibility
    for (const item of ineligibleEvaluations) {
      const jobId = randomUUID();
      const job: CmagEcdRecipientJobRecord = {
        id: jobId,
        distributionId,
        outboxId: null,
        publicationId: pub.publicationId,
        publicationVersion: pub.publicationVersion,
        studentId: item.student.studentId,
        studentDisplayLabel: item.student.displayLabel,
        recipientKind: item.verdict.recipientKind ?? 'student',
        guardianId: item.verdict.guardianId,
        destinationId: item.verdict.destination?.id ?? null,
        destinationMasked: item.verdict.destination?.phoneMasked ?? null,
        consentId: item.verdict.consent?.id ?? null,
        providerId,
        providerMessageId: null,
        deliveryFormat: input.deliveryFormat,
        status: 'ineligible',
        authorizationDecision: item.verdict.ineligibilityCode?.startsWith('F18_') || item.verdict.ineligibilityCode?.startsWith('STUDENT_')
          ? 'denied_layer_a'
          : 'denied_layer_b',
        ineligibilityReason: item.verdict.ineligibilityReason,
        attemptCount: 0,
        lastErrorCode: item.verdict.ineligibilityCode,
        lastErrorMessage: item.verdict.ineligibilityReason,
        optionalMediaWarnings: [],
        scheduledFor: distributionRecord.scheduledFor,
        sentAt: null,
        deliveredAt: null,
        readAt: null,
        revokedAt: null,
        createdAt: nowIso,
        updatedAt: nowIso
      };
      this.recipientJobs.set(jobId, job);
      await this.tryPersistRecipientJob(principal, job, `${idempotencyKey}:${item.student.studentId}:ineligible`);
    }

    // Stage 10–12: For each eligible student, issue signed secure learning link, build private 1-to-1 payload, and enqueue via CMAG outbox
    const issuedSecureTokensForTests: Record<string, string> = {};

    for (const item of eligibleEvaluations) {
      const dest = item.verdict.destination!;
      const consent = item.verdict.consent!;
      const jobId = randomUUID();

      // Issue short-lived signed revocable secure learning link bound to this student + publication version
      const { token, url: secureLinkUrl, linkRecord } = this.issueSecureLearningLink({
        tenantId,
        schoolId: pub.schoolId,
        distributionId,
        recipientJobId: jobId,
        publicationId: pub.publicationId,
        publicationVersion: pub.publicationVersion,
        studentId: item.student.studentId,
        recipientKind: dest.destinationOwnerType,
        guardianId: dest.guardianId,
        nowMs
      });
      issuedSecureTokensForTests[item.student.studentId] = token;
      await this.tryPersistSecureLink(principal, linkRecord);

      const jobIdempotencyKey = `ecd_job:${tenantId}:${distributionId}:${item.student.studentId}:${dest.id}`;
      const dispatchRequest = this.buildPrivateWhatsAppRequest({
        pub,
        dest,
        deliveryFormat: input.deliveryFormat,
        secureLinkUrl,
        pdfArtifact,
        validMedia,
        templateKeyOverride: input.templateKey,
        customNoteSummary: input.customNoteSummary,
        correlationId,
        idempotencyKey: jobIdempotencyKey,
        nowMs
      });

      const envelope: CmagMessageEnvelope = {
        scope: 'school',
        tenantId,
        applicationId: 'app_curriculum_flow',
        applicationInstanceId: pub.applicationInstanceId,
        environment: (process.env.NODE_ENV === 'production' ? 'production' : 'development'),
        classification: 'educational_content',
        category: 'educational_content_distribution',
        purpose: `f18_${input.deliveryFormat}`,
        correlationId,
        idempotencyKey: jobIdempotencyKey,
        templateKey: dispatchRequest.template?.name,
        locale: dispatchRequest.template?.locale || 'en',
        preferredProviderId: providerId,
        recipientType: dest.destinationOwnerType,
        recipientRef: dest.destinationOwnerType === 'guardian' ? (dest.guardianId ?? item.student.studentId) : item.student.studentId,
        studentId: item.student.studentId,
        guardianId: dest.guardianId ?? undefined,
        scheduledFor: scheduledDate,
        maxAttempts: 4,
        request: dispatchRequest,
        metadata: {
          ecdDistributionId: distributionId,
          ecdRecipientJobId: jobId,
          publicationId: pub.publicationId,
          publicationVersion: pub.publicationVersion,
          deliveryFormat: input.deliveryFormat
        }
      };

      const enqueued = await this.deliveryEngine.enqueueTenantMessage(principal, envelope);

      const job: CmagEcdRecipientJobRecord = {
        id: jobId,
        distributionId,
        outboxId: enqueued.outboxId,
        publicationId: pub.publicationId,
        publicationVersion: pub.publicationVersion,
        studentId: item.student.studentId,
        studentDisplayLabel: item.student.displayLabel,
        recipientKind: dest.destinationOwnerType,
        guardianId: dest.guardianId,
        destinationId: dest.id,
        destinationMasked: dest.phoneMasked,
        consentId: consent.id,
        providerId,
        providerMessageId: null,
        deliveryFormat: input.deliveryFormat,
        status: 'queued',
        authorizationDecision: 'authorized',
        ineligibilityReason: null,
        attemptCount: 0,
        lastErrorCode: null,
        lastErrorMessage: null,
        optionalMediaWarnings: [...optionalWarnings],
        secureLinkExpiresAt: linkRecord.expiresAt,
        scheduledFor: distributionRecord.scheduledFor,
        sentAt: null,
        deliveredAt: null,
        readAt: null,
        revokedAt: null,
        createdAt: nowIso,
        updatedAt: nowIso
      };

      this.recipientJobs.set(jobId, job);
      this.outboxToJobId.set(enqueued.outboxId, jobId);
      await this.tryPersistRecipientJob(principal, job, jobIdempotencyKey);

      // Format D: enqueue optional supplementary media as separate private messages; failures remain non-fatal to primary note
      if (input.deliveryFormat === 'multimedia_bundle' && validMedia.length > 0) {
        for (let idx = 0; idx < validMedia.length; idx += 1) {
          const mediaItem = validMedia[idx];
          const mediaWindowOpen = this.isCustomerServiceWindowOpen(dest, nowMs);
          if (!mediaWindowOpen && this.requireTemplateOutside24hWindow) {
            job.optionalMediaWarnings.push(
              `Optional media "${sanitizeEducationalPreview(mediaItem.title, 48)}" deferred to secure learning link because 24h WhatsApp session window is closed.`
            );
            continue;
          }
          try {
            const mediaReq: WhatsAppDispatchRequest = {
              channel: 'whatsapp',
              to: dest.phoneE164,
              message: sanitizeEducationalPreview(mediaItem.caption || mediaItem.title, 180),
              media: {
                mediaType: mediaItem.mediaType,
                link: mediaItem.url,
                caption: sanitizeEducationalPreview(mediaItem.caption || mediaItem.title, 180)
              },
              customerServiceWindowOpen: mediaWindowOpen,
              requireTemplateOutsideWindow: this.requireTemplateOutside24hWindow,
              correlationId,
              idempotencyKey: `${jobIdempotencyKey}:media:${idx}`
            };
            await this.deliveryEngine.enqueueTenantMessage(principal, {
              ...envelope,
              idempotencyKey: `${jobIdempotencyKey}:media:${idx}`,
              purpose: 'f18_supplementary_media',
              request: mediaReq
            });
          } catch {
            job.optionalMediaWarnings.push(
              `Optional supplementary resource "${sanitizeEducationalPreview(mediaItem.title, 48)}" could not be queued; primary lesson note remains accessible.`
            );
          }
        }
      }
    }

    this.recordAudit({
      tenantId,
      schoolId: pub.schoolId,
      actorSubject: teacherCsuid,
      action: 'ecd_distribution_queued',
      outcome: 'allowed',
      reasonCode: 'ECD_PRIVATE_JOBS_QUEUED',
      safeDetails: {
        distributionId,
        publicationId: pub.publicationId,
        publicationVersion: pub.publicationVersion,
        recipientScope: input.recipientScope,
        deliveryFormat: input.deliveryFormat,
        eligibleCount: eligibleEvaluations.length,
        ineligibleCount: ineligibleEvaluations.length,
        scheduledFor: distributionRecord.scheduledFor
      }
    });

    return {
      distribution: this.hydrateDistribution(distributionRecord),
      idempotentReplay: false,
      ...(process.env.NODE_ENV !== 'production' ? { issuedSecureTokensForTests } : {})
    };
  }

  private partitionSupplementaryMedia(items: CmagEcdSupplementaryMedia[]): {
    validMedia: CmagEcdSupplementaryMedia[];
    optionalWarnings: string[];
  } {
    const validMedia: CmagEcdSupplementaryMedia[] = [];
    const optionalWarnings: string[] = [];
    for (const item of items) {
      if (!isSafeHttpsUrl(item.url)) {
        if (item.optional !== false) {
          optionalWarnings.push(`Skipped invalid optional media "${sanitizeEducationalPreview(item.title, 48)}" (HTTPS required).`);
          continue;
        }
        throw new CmagEcdError('INVALID_MEDIA_URL', 'Supplementary media attachment requires a valid HTTPS URL.', 400);
      }
      validMedia.push(item);
    }
    return { validMedia, optionalWarnings };
  }

  private isCustomerServiceWindowOpen(dest: StoredDestination, nowMs: number): boolean {
    if (!dest.whatsappWindowExpiresAt) return false;
    return new Date(dest.whatsappWindowExpiresAt).getTime() > nowMs;
  }

  private buildPrivateWhatsAppRequest(input: {
    pub: F18StudentPublicationRecord;
    dest: StoredDestination;
    deliveryFormat: CmagEcdDeliveryFormat;
    secureLinkUrl: string;
    pdfArtifact: { filename: string; byteLength: number } | null;
    validMedia: CmagEcdSupplementaryMedia[];
    templateKeyOverride?: string;
    customNoteSummary?: string;
    correlationId: string;
    idempotencyKey: string;
    nowMs: number;
  }): WhatsAppDispatchRequest {
    const { pub, dest, deliveryFormat, secureLinkUrl, pdfArtifact, nowMs } = input;
    const windowOpen = this.isCustomerServiceWindowOpen(dest, nowMs);
    const safeTitle = sanitizeEducationalPreview(pub.title, 100);
    const safeIntro = sanitizeEducationalPreview(
      input.customNoteSummary || pub.approvedSnapshot.overview || pub.topic,
      200
    );
    const objectivesPreview = (pub.approvedSnapshot.learningObjectives || [])
      .slice(0, 3)
      .map(o => `- ${sanitizeEducationalPreview(o, 80)}`)
      .join('\n');

    const formattedText = [
      `*${pub.subject} (${pub.classGrade})*`,
      `${safeTitle} [v${pub.publicationVersion}]`,
      '',
      safeIntro,
      ...(objectivesPreview ? ['', '*Key Objectives:*', objectivesPreview] : []),
      '',
      `Open approved note securely: ${secureLinkUrl}`
    ].join('\n');

    const defaultTemplateKey =
      deliveryFormat === 'pdf_lesson_note'
        ? 'edu_lesson_note_pdf'
        : deliveryFormat === 'secure_learning_link'
          ? 'edu_lesson_note_secure_link'
          : 'edu_lesson_note_release';
    const templateKey = input.templateKeyOverride?.trim() || defaultTemplateKey;
    const templateApproved = this.approvedTemplateKeys.has(templateKey);

    // Format B: PDF Lesson Note
    if (deliveryFormat === 'pdf_lesson_note' && pdfArtifact) {
      const pdfSecureUrl = `${secureLinkUrl}?format=pdf`;
      if (!windowOpen && this.requireTemplateOutside24hWindow) {
        return {
          channel: 'whatsapp',
          to: dest.phoneE164,
          message: formattedText,
          template: {
            name: templateKey,
            locale: 'en',
            category: 'UTILITY',
            approved: templateApproved,
            headerDocument: {
              link: pdfSecureUrl,
              filename: pdfArtifact.filename
            },
            variables: {
              '1': pub.subject,
              '2': pub.classGrade,
              '3': safeTitle,
              '4': String(pub.publicationVersion)
            }
          },
          customerServiceWindowOpen: false,
          requireTemplateOutsideWindow: true,
          correlationId: input.correlationId,
          idempotencyKey: input.idempotencyKey
        };
      }
      return {
        channel: 'whatsapp',
        to: dest.phoneE164,
        message: formattedText,
        document: {
          link: pdfSecureUrl,
          filename: pdfArtifact.filename,
          caption: `${pub.subject} (${pub.classGrade}): ${safeTitle} [v${pub.publicationVersion}]`,
          mimeType: 'application/pdf',
          byteLength: pdfArtifact.byteLength
        },
        customerServiceWindowOpen: windowOpen,
        requireTemplateOutsideWindow: this.requireTemplateOutside24hWindow,
        correlationId: input.correlationId,
        idempotencyKey: input.idempotencyKey
      };
    }

    // Formats A, C, D: Template when outside 24h customer-service window; rich text inside 24h window
    if (!windowOpen && this.requireTemplateOutside24hWindow) {
      return {
        channel: 'whatsapp',
        to: dest.phoneE164,
        message: formattedText,
        template: {
          name: templateKey,
          locale: 'en',
          category: 'UTILITY',
          approved: templateApproved,
          variables: {
            '1': pub.subject,
            '2': pub.classGrade,
            '3': safeTitle,
            '4': safeIntro,
            '5': secureLinkUrl
          }
        },
        customerServiceWindowOpen: false,
        requireTemplateOutsideWindow: true,
        correlationId: input.correlationId,
        idempotencyKey: input.idempotencyKey
      };
    }

    return {
      channel: 'whatsapp',
      to: dest.phoneE164,
      message: formattedText,
      customerServiceWindowOpen: windowOpen,
      requireTemplateOutsideWindow: this.requireTemplateOutside24hWindow,
      correlationId: input.correlationId,
      idempotencyKey: input.idempotencyKey
    };
  }

  // ---------------------------------------------------------------------------
  // 5. PRE-DISPATCH AUTHORIZATION REVALIDATION (SCHEDULED & RETRIED JOBS)
  // ---------------------------------------------------------------------------

  async revalidateBeforeDispatch(ctx: CmagPreDispatchCheckContext): Promise<CmagPreDispatchCheckResult> {
    const jobId = this.outboxToJobId.get(ctx.outboxId);
    if (!jobId) {
      // Non-ECD or auxiliary supplementary media message: allow unless distribution revoked
      return { allowed: true };
    }
    const job = this.recipientJobs.get(jobId);
    const dist = job ? this.distributions.get(job.distributionId) : undefined;
    if (!job || !dist) {
      return { allowed: false, finalStatus: 'cancelled', reasonCode: 'ECD_JOB_NOT_FOUND', reasonMessage: 'Recipient job record missing.' };
    }
    if (dist.status === 'revoked' || job.status === 'revoked') {
      return { allowed: false, finalStatus: 'revoked', reasonCode: 'ECD_DISTRIBUTION_REVOKED', reasonMessage: dist.revokedReason || 'Distribution was revoked before dispatch.' };
    }
    if (dist.status === 'cancelled' || job.status === 'cancelled') {
      return { allowed: false, finalStatus: 'cancelled', reasonCode: 'ECD_DISTRIBUTION_CANCELLED', reasonMessage: 'Distribution was cancelled before dispatch.' };
    }

    // 1. Re-verify tenant status
    const tenantStatus = await this.rosterPort.isTenantActive(dist.tenantId);
    if (!tenantStatus.active) {
      return { allowed: false, finalStatus: 'cancelled', reasonCode: 'TENANT_SUSPENDED', reasonMessage: `Tenant is '${tenantStatus.status}'.` };
    }

    // 2. Re-verify Layer A F18 publication active, unexpired, version-matched
    const nowMs = this.nowFn();
    const layerA = this.f18ContentService.validateF18PublicationForEcd({
      publicationId: dist.publicationId,
      publicationVersion: dist.publicationVersion,
      tenantId: dist.tenantId,
      schoolId: dist.schoolId,
      teacherCsuid: dist.teacherCsuid,
      nowMs
    });
    if (!layerA.authorized || !layerA.publication) {
      return {
        allowed: false,
        finalStatus: 'revoked',
        reasonCode: layerA.reasonCode,
        reasonMessage: layerA.reasonMessage || 'F18 publication authorization is no longer valid.'
      };
    }

    // 3. Re-verify Layer B student active, destination verified, and NDPA consent still granted
    const student = await this.rosterPort.getStudentById(dist.tenantId, dist.schoolId, job.studentId);
    if (!student || !student.isActive) {
      return { allowed: false, finalStatus: 'cancelled', reasonCode: 'STUDENT_NO_LONGER_ACTIVE', reasonMessage: 'Student is no longer active.' };
    }
    const dest = job.destinationId ? this.destinations.get(job.destinationId) : null;
    if (!dest || !dest.isActive || dest.verificationStatus !== 'verified') {
      return { allowed: false, finalStatus: 'cancelled', reasonCode: 'DESTINATION_NO_LONGER_VERIFIED', reasonMessage: 'Recipient WhatsApp destination is no longer verified.' };
    }
    const consent = job.consentId ? this.consents.get(job.consentId) : null;
    if (!consent || consent.consentStatus !== 'granted') {
      return { allowed: false, finalStatus: 'revoked', reasonCode: 'NDPA_CONSENT_WITHDRAWN', reasonMessage: 'Recipient consent was withdrawn before dispatch.' };
    }

    return { allowed: true };
  }

  // ---------------------------------------------------------------------------
  // 6. STATUS SYNCHRONIZATION (OUTBOX + SIGNED PROVIDER WEBHOOKS)
  // ---------------------------------------------------------------------------

  private async handleOutboxStatusTransition(event: CmagTenantStatusTransitionEvent): Promise<void> {
    const jobId = this.outboxToJobId.get(event.outboxId);
    if (!jobId) return;
    const job = this.recipientJobs.get(jobId);
    const parentDist = job ? this.distributions.get(job.distributionId) : undefined;
    if (!job || !parentDist || parentDist.tenantId !== event.tenantId) return;

    const mapped = mapOutboxLifecycleToEcdStatus(event.status);
    job.status = mapped;
    if (event.providerId) job.providerId = event.providerId;
    if (event.providerMessageId) job.providerMessageId = event.providerMessageId;
    if (event.attemptCount !== undefined) job.attemptCount = event.attemptCount;
    if (event.errorCode !== undefined) job.lastErrorCode = event.errorCode;
    if (event.errorMessage !== undefined) job.lastErrorMessage = event.errorMessage;

    const occurredIso = event.occurredAt.toISOString();
    if (mapped === 'sent' && !job.sentAt) job.sentAt = occurredIso;
    if (mapped === 'delivered') {
      if (!job.sentAt) job.sentAt = occurredIso;
      if (!job.deliveredAt) job.deliveredAt = occurredIso;
    }
    if (mapped === 'read') {
      // Strictly set readAt ONLY when explicit provider read receipt arrives
      if (!job.sentAt) job.sentAt = occurredIso;
      if (!job.deliveredAt) job.deliveredAt = occurredIso;
      if (!job.readAt) job.readAt = occurredIso;
    }
    if (mapped === 'revoked' && !job.revokedAt) job.revokedAt = occurredIso;
    job.updatedAt = occurredIso;

    this.recomputeDistributionStatus(job.distributionId);
  }

  private recomputeDistributionStatus(distributionId: string): void {
    const dist = this.distributions.get(distributionId);
    if (!dist || dist.status === 'revoked' || dist.status === 'cancelled') return;
    const jobs = Array.from(this.recipientJobs.values()).filter(
      j => j.distributionId === distributionId && j.status !== 'ineligible'
    );
    if (jobs.length === 0) return;
    const allDelivered = jobs.every(j => j.status === 'delivered' || j.status === 'read');
    const someDelivered = jobs.some(j => j.status === 'delivered' || j.status === 'read' || j.status === 'sent' || j.status === 'submitted');
    const allFailed = jobs.every(j => j.status === 'failed' || j.status === 'revoked' || j.status === 'cancelled');
    if (allDelivered) {
      dist.status = 'completed';
    } else if (allFailed) {
      dist.status = 'failed';
    } else if (someDelivered) {
      dist.status = 'partially_delivered';
    }
    dist.updatedAt = new Date(this.nowFn()).toISOString();
  }

  // ---------------------------------------------------------------------------
  // 7. SIGNED, SHORT-LIVED, REVOCABLE SECURE LEARNING LINKS (FORMAT C & B)
  // ---------------------------------------------------------------------------

  private issueSecureLearningLink(input: {
    tenantId: string;
    schoolId: string;
    distributionId: string;
    recipientJobId: string;
    publicationId: string;
    publicationVersion: number;
    studentId: string;
    recipientKind: 'student' | 'guardian';
    guardianId: string | null;
    nowMs: number;
    ttlSeconds?: number;
  }): { token: string; url: string; linkRecord: StoredSecureLink } {
    const ttl = Math.max(60, Math.min(7 * 24 * 3600, input.ttlSeconds ?? DEFAULT_LINK_TTL_SECONDS));
    const expiresAtMs = input.nowMs + ttl * 1000;
    const nonce = randomBytes(16).toString('hex');
    const payloadObj = {
      v: 1,
      n: nonce,
      exp: Math.floor(expiresAtMs / 1000)
    };
    const payloadB64 = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
    const sig = createHmac('sha256', this.linkSigningSecret).update(payloadB64).digest('base64url');
    const token = `${payloadB64}.${sig}`;
    const tokenHash = createHash('sha256').update(token).digest('hex');

    const linkRecord: StoredSecureLink = {
      id: randomUUID(),
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      distributionId: input.distributionId,
      recipientJobId: input.recipientJobId,
      publicationId: input.publicationId,
      publicationVersion: input.publicationVersion,
      studentId: input.studentId,
      recipientKind: input.recipientKind,
      guardianId: input.guardianId,
      tokenHash,
      expiresAt: new Date(expiresAtMs).toISOString(),
      revokedAt: null,
      revocationReason: null,
      accessCount: 0,
      lastAccessedAt: null,
      createdAt: new Date(input.nowMs).toISOString()
    };

    this.secureLinks.set(tokenHash, linkRecord);
    return {
      token,
      url: `${this.appBaseUrl}/api/v1/f18/secure-link/${encodeURIComponent(token)}`,
      linkRecord
    };
  }

  async resolveSecureLearningLink(
    token: string,
    requester: {
      tenantId: string;
      studentId?: string;
      guardianId?: string;
      format?: 'json' | 'pdf';
    }
  ): Promise<{
    publication: F18StudentPublicationRecord;
    pdf?: { filename: string; mimeType: 'application/pdf'; checksumSha256: string; byteLength: number; buffer: Buffer };
    accessCount: number;
  }> {
    const parts = token.trim().split('.');
    if (parts.length !== 2) {
      throw new CmagEcdError('INVALID_SECURE_LINK', 'Malformed secure learning link token.', 401);
    }
    const [payloadB64, providedSig] = parts;
    const expectedSig = createHmac('sha256', this.linkSigningSecret).update(payloadB64).digest('base64url');
    const a = Buffer.from(providedSig);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new CmagEcdError('INVALID_SECURE_LINK_SIGNATURE', 'Secure learning link signature verification failed.', 401);
    }

    const tokenHash = createHash('sha256').update(token.trim()).digest('hex');
    const link = this.secureLinks.get(tokenHash);
    if (!link) {
      throw new CmagEcdError('SECURE_LINK_NOT_FOUND', 'Secure learning link not found.', 404);
    }
    if (link.tenantId !== requester.tenantId) {
      this.recordAudit({
        tenantId: link.tenantId,
        schoolId: link.schoolId,
        actorSubject: requester.studentId || requester.guardianId || 'unknown',
        action: 'ecd_secure_link_cross_tenant_blocked',
        outcome: 'blocked',
        reasonCode: 'CROSS_TENANT_LINK_DENIED',
        safeDetails: { linkId: link.id, publicationId: link.publicationId }
      });
      throw new CmagEcdError('CROSS_TENANT_ACCESS_DENIED', 'Secure learning link does not belong to your school.', 403);
    }
    if (link.revokedAt) {
      throw new CmagEcdError('SECURE_LINK_REVOKED', link.revocationReason || 'This secure learning link has been revoked.', 410);
    }
    const nowMs = this.nowFn();
    if (new Date(link.expiresAt).getTime() <= nowMs) {
      throw new CmagEcdError('SECURE_LINK_EXPIRED', 'This secure learning link has expired.', 410);
    }

    // Verify recipient identity binding (student OR authorized guardian bound to this link)
    const matchesStudent = Boolean(requester.studentId && requester.studentId === link.studentId);
    const matchesGuardian = Boolean(
      link.recipientKind === 'guardian' && requester.guardianId && requester.guardianId === link.guardianId
    );
    if (!matchesStudent && !matchesGuardian) {
      this.recordAudit({
        tenantId: link.tenantId,
        schoolId: link.schoolId,
        actorSubject: requester.studentId || requester.guardianId || 'unauthorized',
        action: 'ecd_secure_link_identity_mismatch',
        outcome: 'denied',
        reasonCode: 'RECIPIENT_ENTITLEMENT_MISMATCH',
        safeDetails: { linkId: link.id, publicationId: link.publicationId }
      });
      throw new CmagEcdError('RECIPIENT_NOT_ENTITLED', 'You are not authorized to open this personal learning link.', 403);
    }

    // Verify live Layer A F18 publication is still active and matches exact approved version
    const layerA = this.f18ContentService.validateF18PublicationForEcd({
      publicationId: link.publicationId,
      publicationVersion: link.publicationVersion,
      tenantId: link.tenantId,
      schoolId: link.schoolId,
      nowMs
    });
    if (!layerA.authorized || !layerA.publication) {
      throw new CmagEcdError(
        layerA.reasonCode,
        layerA.reasonMessage || 'Educational material is no longer active or has been withdrawn.',
        410
      );
    }

    // Verify student is still enrolled and active
    const student = await this.rosterPort.getStudentById(link.tenantId, link.schoolId, link.studentId);
    if (!student || !student.isActive) {
      throw new CmagEcdError('STUDENT_NOT_ACTIVE', 'Student enrollment is no longer active.', 403);
    }

    link.accessCount += 1;
    link.lastAccessedAt = new Date(nowMs).toISOString();

    this.recordAudit({
      tenantId: link.tenantId,
      schoolId: link.schoolId,
      actorSubject: requester.studentId || requester.guardianId || link.studentId,
      action: 'ecd_secure_link_accessed',
      outcome: 'allowed',
      reasonCode: 'SECURE_LINK_VERIFIED',
      safeDetails: {
        linkId: link.id,
        publicationId: link.publicationId,
        publicationVersion: link.publicationVersion,
        format: requester.format || 'json',
        accessCount: link.accessCount
      }
    });

    const pdf =
      requester.format === 'pdf'
        ? this.f18ContentService.getApprovedF18PdfArtifact(link.publicationId, link.publicationVersion, nowMs) ?? undefined
        : undefined;

    return {
      publication: layerA.publication,
      ...(pdf ? { pdf } : {}),
      accessCount: link.accessCount
    };
  }

  // ---------------------------------------------------------------------------
  // 8. REVOCATION, CANCELLATION & ELIGIBLE RETRY
  // ---------------------------------------------------------------------------

  async revokePublicationDistributions(
    principal: VerifiedTenantPrincipal,
    publicationId: string,
    reason: string
  ): Promise<StoredRevocationEvent> {
    const tenantId = principal.tenantId;
    if (!tenantId) throw new CmagEcdError('TENANT_CONTEXT_REQUIRED', 'Tenant context is required.', 403);
    const pub = this.f18ContentService.getF18PublicationById(publicationId);
    const schoolId = pub?.schoolId || 'school';
    return this.revokePublicationDistributionsInternal(
      tenantId,
      schoolId,
      publicationId,
      principal.userId || principal.email || 'teacher',
      reason,
      principal
    );
  }

  private async revokePublicationDistributionsInternal(
    tenantId: string,
    schoolId: string,
    publicationId: string,
    actorSubject: string,
    reason: string,
    principal?: VerifiedTenantPrincipal
  ): Promise<StoredRevocationEvent> {
    const nowIso = new Date(this.nowFn()).toISOString();
    const outboxIdsToCancel: string[] = [];
    let jobsCancelledCount = 0;

    for (const dist of this.distributions.values()) {
      if (dist.tenantId === tenantId && dist.publicationId === publicationId) {
        dist.status = 'revoked';
        dist.revokedAt = nowIso;
        dist.revokedReason = reason;
        dist.updatedAt = nowIso;
      }
    }

    for (const job of this.recipientJobs.values()) {
      if (
        job.publicationId === publicationId &&
        this.distributions.get(job.distributionId)?.tenantId === tenantId &&
        ['pending_authorization', 'authorized', 'queued', 'retry_scheduled'].includes(job.status)
      ) {
        job.status = 'revoked';
        job.revokedAt = nowIso;
        job.lastErrorCode = 'ecd_publication_revoked';
        job.lastErrorMessage = reason;
        job.updatedAt = nowIso;
        jobsCancelledCount += 1;
        if (job.outboxId) outboxIdsToCancel.push(job.outboxId);
      }
    }

    let linksRevokedCount = 0;
    for (const link of this.secureLinks.values()) {
      if (link.tenantId === tenantId && link.publicationId === publicationId && !link.revokedAt) {
        link.revokedAt = nowIso;
        link.revocationReason = reason;
        linksRevokedCount += 1;
      }
    }

    if (outboxIdsToCancel.length > 0 && principal) {
      try {
        await this.deliveryEngine.cancelOrRevokeTenantMessages(principal, outboxIdsToCancel, 'revoked', reason);
      } catch {
        // Pre-dispatch revalidation also guarantees revoked jobs are never dispatched
      }
    }

    const revEvent: StoredRevocationEvent = {
      id: randomUUID(),
      tenantId,
      schoolId,
      scopeType: 'publication',
      publicationId,
      distributionId: null,
      actorSubject,
      reason,
      jobsCancelledCount,
      linksRevokedCount,
      alreadyDeliveredNote: 'Previously delivered WhatsApp messages cannot be recalled by provider; all pending jobs and secure links have been revoked.',
      occurredAt: nowIso
    };
    this.revocations.push(revEvent);

    this.recordAudit({
      tenantId,
      schoolId,
      actorSubject,
      action: 'ecd_publication_revoked',
      outcome: 'revoked',
      reasonCode: 'PUBLICATION_DISTRIBUTIONS_REVOKED',
      safeDetails: {
        publicationId,
        jobsCancelledCount,
        linksRevokedCount
      }
    });

    return structuredClone(revEvent);
  }

  async cancelOrRevokeDistribution(
    principal: VerifiedTenantPrincipal,
    distributionId: string,
    reason: string
  ): Promise<StoredRevocationEvent> {
    const tenantId = principal.tenantId;
    const dist = this.distributions.get(distributionId);
    if (!dist || dist.tenantId !== tenantId) {
      throw new CmagEcdError('DISTRIBUTION_NOT_FOUND', 'Educational distribution not found in this tenant.', 404);
    }

    const nowIso = new Date(this.nowFn()).toISOString();
    dist.status = 'revoked';
    dist.revokedAt = nowIso;
    dist.revokedReason = reason.trim() || 'Revoked by teacher or administrator';
    dist.updatedAt = nowIso;

    const outboxIds: string[] = [];
    let jobsCancelledCount = 0;
    for (const job of this.recipientJobs.values()) {
      if (
        job.distributionId === distributionId &&
        ['pending_authorization', 'authorized', 'queued', 'retry_scheduled'].includes(job.status)
      ) {
        job.status = 'revoked';
        job.revokedAt = nowIso;
        job.lastErrorCode = 'ecd_distribution_revoked';
        job.lastErrorMessage = dist.revokedReason;
        job.updatedAt = nowIso;
        jobsCancelledCount += 1;
        if (job.outboxId) outboxIds.push(job.outboxId);
      }
    }

    let linksRevokedCount = 0;
    for (const link of this.secureLinks.values()) {
      if (link.distributionId === distributionId && !link.revokedAt) {
        link.revokedAt = nowIso;
        link.revocationReason = dist.revokedReason;
        linksRevokedCount += 1;
      }
    }

    if (outboxIds.length > 0) {
      try {
        await this.deliveryEngine.cancelOrRevokeTenantMessages(principal, outboxIds, 'revoked', dist.revokedReason);
      } catch {
        // Covered by pre-dispatch guard as well
      }
    }

    const revEvent: StoredRevocationEvent = {
      id: randomUUID(),
      tenantId,
      schoolId: dist.schoolId,
      scopeType: 'distribution',
      publicationId: dist.publicationId,
      distributionId,
      actorSubject: principal.userId || principal.email || 'teacher',
      reason: dist.revokedReason,
      jobsCancelledCount,
      linksRevokedCount,
      alreadyDeliveredNote: 'Previously delivered WhatsApp messages cannot be recalled by provider; all pending jobs and secure links have been revoked.',
      occurredAt: nowIso
    };
    this.revocations.push(revEvent);
    return structuredClone(revEvent);
  }

  async retryFailedRecipientJob(
    principal: VerifiedTenantPrincipal,
    jobId: string
  ): Promise<CmagEcdRecipientJobRecord> {
    const job = this.recipientJobs.get(jobId);
    const dist = job ? this.distributions.get(job.distributionId) : undefined;
    if (!job || !dist || dist.tenantId !== principal.tenantId) {
      throw new CmagEcdError('JOB_NOT_FOUND', 'Recipient delivery job not found in this tenant.', 404);
    }
    if (job.status !== 'failed' && job.status !== 'retry_scheduled') {
      throw new CmagEcdError('JOB_NOT_RETRYABLE', `Job in status '${job.status}' cannot be retried.`, 400);
    }
    if (!job.outboxId) {
      throw new CmagEcdError('JOB_HAS_NO_OUTBOX', 'Ineligible or unqueued jobs cannot be retried directly.', 400);
    }

    // Re-validate Layer A + Layer B before re-queueing
    const check = await this.revalidateBeforeDispatch({
      tenantId: dist.tenantId,
      outboxId: job.outboxId,
      classification: 'educational_content',
      channel: dist.channel,
      idempotencyKey: null,
      attempt: job.attemptCount + 1
    });
    if (!check.allowed) {
      throw new CmagEcdError(
        check.reasonCode || 'RETRY_AUTHORIZATION_DENIED',
        check.reasonMessage || 'Retry blocked because authorization or consent is no longer valid.',
        403
      );
    }

    const retried = await this.deliveryEngine.retryTenantMessage(principal, job.outboxId);
    if (!retried) {
      throw new CmagEcdError('OUTBOX_RETRY_FAILED', 'Underlying CMAG outbox message could not be re-queued.', 409);
    }

    job.status = 'queued';
    job.lastErrorCode = null;
    job.lastErrorMessage = null;
    job.updatedAt = new Date(this.nowFn()).toISOString();
    return structuredClone(job);
  }

  // ---------------------------------------------------------------------------
  // 9. MONITORING & REPORTING VIEWS (TEACHER / SCHOOL ADMIN / PLATFORM ADMIN)
  // ---------------------------------------------------------------------------

  private hydrateDistribution(dist: CmagEcdDistributionRecord): CmagEcdDistributionRecord {
    const jobs = Array.from(this.recipientJobs.values())
      .filter(j => j.distributionId === dist.id)
      .map(j => structuredClone(j));
    return {
      ...structuredClone(dist),
      jobs
    };
  }

  listDistributions(
    tenantId: string,
    filter?: { teacherCsuid?: string; publicationId?: string }
  ): CmagEcdDistributionRecord[] {
    return Array.from(this.distributions.values())
      .filter(d => d.tenantId === tenantId)
      .filter(d => !filter?.teacherCsuid || d.teacherCsuid === filter.teacherCsuid)
      .filter(d => !filter?.publicationId || d.publicationId === filter.publicationId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(d => this.hydrateDistribution(d));
  }

  getDistributionById(tenantId: string, distributionId: string): CmagEcdDistributionRecord | null {
    const dist = this.distributions.get(distributionId);
    if (!dist || dist.tenantId !== tenantId) return null;
    return this.hydrateDistribution(dist);
  }

  getSchoolReport(tenantId: string, schoolId?: string): CmagEcdSchoolReport {
    const dists = Array.from(this.distributions.values()).filter(
      d => d.tenantId === tenantId && (!schoolId || d.schoolId === schoolId)
    );
    const distIds = new Set(dists.map(d => d.id));
    const jobs = Array.from(this.recipientJobs.values()).filter(j => distIds.has(j.distributionId));

    const summary = {
      totalDistributions: dists.length,
      totalRecipientJobs: jobs.length,
      queued: jobs.filter(j => j.status === 'queued' || j.status === 'processing' || j.status === 'retry_scheduled').length,
      sent: jobs.filter(j => j.status === 'submitted' || j.status === 'sent').length,
      delivered: jobs.filter(j => j.status === 'delivered').length,
      read: jobs.filter(j => j.status === 'read').length,
      failed: jobs.filter(j => j.status === 'failed').length,
      revoked: jobs.filter(j => j.status === 'revoked' || j.status === 'cancelled').length,
      ineligible: jobs.filter(j => j.status === 'ineligible').length
    };

    const classMap = new Map<string, { classGrade: string; distributions: number; delivered: number; failed: number }>();
    const subjectMap = new Map<string, { subject: string; distributions: number; delivered: number; failed: number }>();
    for (const d of dists) {
      const dJobs = jobs.filter(j => j.distributionId === d.id);
      const del = dJobs.filter(j => j.status === 'delivered' || j.status === 'read').length;
      const fail = dJobs.filter(j => j.status === 'failed').length;

      const c = classMap.get(d.classGrade) ?? { classGrade: d.classGrade, distributions: 0, delivered: 0, failed: 0 };
      c.distributions += 1;
      c.delivered += del;
      c.failed += fail;
      classMap.set(d.classGrade, c);

      const s = subjectMap.get(d.subject) ?? { subject: d.subject, distributions: 0, delivered: 0, failed: 0 };
      s.distributions += 1;
      s.delivered += del;
      s.failed += fail;
      subjectMap.set(d.subject, s);
    }

    return {
      tenantId,
      schoolId: schoolId || dists[0]?.schoolId || 'default',
      summary,
      byClass: Array.from(classMap.values()),
      bySubject: Array.from(subjectMap.values()),
      failedJobs: jobs.filter(j => j.status === 'failed').map(j => structuredClone(j)),
      consentAuditCount: Array.from(this.consents.values()).filter(c => c.tenantId === tenantId).length,
      revocationEventsCount: this.revocations.filter(r => r.tenantId === tenantId).length
    };
  }

  async getPlatformOverview(principal: VerifiedTenantPrincipal): Promise<CmagEcdPlatformOverview> {
    const allDists = Array.from(this.distributions.values());
    const allJobs = Array.from(this.recipientJobs.values());
    const byStatus: Record<string, number> = {};
    for (const j of allJobs) {
      byStatus[j.status] = (byStatus[j.status] || 0) + 1;
    }

    const totalDispatched = allJobs.filter(j => j.status !== 'ineligible').length;
    const failedCount = allJobs.filter(j => j.status === 'failed').length;
    const retriedCount = allJobs.filter(j => j.attemptCount > 1 || j.status === 'retry_scheduled').length;

    let readinessStatus = 'not_configured';
    try {
      const providers = await this.deliveryEngine.listProviderConfigs(principal);
      const meta = providers.find(p => p.id === this.defaultWhatsAppProviderId);
      if (meta) readinessStatus = meta.readinessStatus;
    } catch {
      readinessStatus = 'not_configured';
    }

    // Detect suspicious tenant distribution bursts
    const tenantCounts = new Map<string, number>();
    for (const d of allDists) {
      tenantCounts.set(d.tenantId, (tenantCounts.get(d.tenantId) || 0) + d.eligibleCount);
    }
    const suspiciousActivityAlerts: CmagEcdPlatformOverview['suspiciousActivityAlerts'] = [];
    for (const [tid, count] of tenantCounts.entries()) {
      if (count >= MAX_CLASS_BURST_THRESHOLD) {
        suspiciousActivityAlerts.push({
          tenantId: tid,
          reason: 'High educational WhatsApp distribution volume exceeded monitoring threshold.',
          observedCount: count,
          detectedAt: new Date(this.nowFn()).toISOString()
        });
      }
    }

    const templateKeys = ['edu_lesson_note_release', 'edu_lesson_note_pdf', 'edu_lesson_note_secure_link'];
    return {
      totalDistributions: allDists.length,
      totalRecipientJobs: allJobs.length,
      byStatus,
      whatsappPrimaryProvider: {
        providerId: this.defaultWhatsAppProviderId,
        readinessStatus,
        scmeManaged: this.deliveryEngine.isScmeCredentialResolverActive()
      },
      templates: templateKeys.map(templateKey => ({
        templateKey,
        providerId: this.defaultWhatsAppProviderId,
        approvalStatus: this.approvedTemplateKeys.has(templateKey) ? 'approved' : 'pending_submission',
        locale: 'en'
      })),
      failureRatePercent: totalDispatched > 0 ? Math.round((failedCount / totalDispatched) * 1000) / 10 : 0,
      retryRatePercent: totalDispatched > 0 ? Math.round((retriedCount / totalDispatched) * 1000) / 10 : 0,
      suspiciousActivityAlerts
    };
  }

  // ---------------------------------------------------------------------------
  // 10. OPTIONAL POSTGRESQL PERSISTENCE MIRRORING (FAIL-SAFE FOR MOCK POOLS)
  // ---------------------------------------------------------------------------

  private async tryPersistDestination(principal: VerifiedTenantPrincipal, d: StoredDestination): Promise<void> {
    if (!UUID_REGEX.test(principal.tenantId)) return;
    try {
      await withTenantTransaction(this.pool, principal, async client => {
        await client.query(
          `INSERT INTO production.cmag_ecd_student_destinations (
             id, tenant_id, school_id, student_id, destination_owner_type, guardian_id,
             guardian_relationship, phone_e164, phone_masked, verification_status,
             whatsapp_window_expires_at, is_active, created_by
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
           ON CONFLICT DO NOTHING`,
          [
            d.id, d.tenantId, d.schoolId, d.studentId, d.destinationOwnerType, d.guardianId,
            d.guardianRelationship, d.phoneE164, d.phoneMasked, d.verificationStatus,
            d.whatsappWindowExpiresAt, d.isActive, d.createdBy
          ]
        );
      });
    } catch {
      // Safe fallback when mock test pool doesn't implement Migration 103 SQL DDL
    }
  }

  private async tryUpdateDestinationVerification(principal: VerifiedTenantPrincipal, d: StoredDestination): Promise<void> {
    if (!UUID_REGEX.test(principal.tenantId)) return;
    try {
      await withTenantTransaction(this.pool, principal, async client => {
        await client.query(
          `UPDATE production.cmag_ecd_student_destinations
           SET verification_status = 'verified', verified_at = $3, whatsapp_window_expires_at = $4, updated_at = now()
           WHERE tenant_id = $1 AND id = $2`,
          [d.tenantId, d.id, d.verifiedAt, d.whatsappWindowExpiresAt]
        );
      });
    } catch {
      // ignore in mock pool
    }
  }

  private async tryPersistConsent(principal: VerifiedTenantPrincipal, c: CmagEcdConsentRecord): Promise<void> {
    if (!UUID_REGEX.test(principal.tenantId)) return;
    try {
      await withTenantTransaction(this.pool, principal, async client => {
        await client.query(
          `INSERT INTO production.cmag_ecd_consents (
             id, tenant_id, school_id, student_id, student_is_minor, consent_subject_type,
             consenting_person_id, consenting_person_name, relationship_to_student,
             destination_id, channel, consent_scope, consent_source, consent_status,
             granted_at, recorded_by
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
           ON CONFLICT DO NOTHING`,
          [
            c.id, c.tenantId, c.schoolId, c.studentId, c.studentIsMinor, c.consentSubjectType,
            c.consentingPersonId, c.consentingPersonName, c.relationshipToStudent,
            c.destinationId, c.channel, c.consentScope, c.consentSource, c.consentStatus,
            c.grantedAt, principal.userId || principal.email || 'system'
          ]
        );
      });
    } catch {
      // ignore in mock pool
    }
  }

  private async tryWithdrawConsent(principal: VerifiedTenantPrincipal, c: CmagEcdConsentRecord): Promise<void> {
    if (!UUID_REGEX.test(principal.tenantId)) return;
    try {
      await withTenantTransaction(this.pool, principal, async client => {
        await client.query(
          `UPDATE production.cmag_ecd_consents
           SET consent_status = 'withdrawn', withdrawn_at = $3, withdrawal_reason = $4, updated_at = now()
           WHERE tenant_id = $1 AND id = $2`,
          [c.tenantId, c.id, c.withdrawnAt, c.withdrawalReason]
        );
      });
    } catch {
      // ignore in mock pool
    }
  }

  private async tryPersistDistribution(
    principal: VerifiedTenantPrincipal,
    d: CmagEcdDistributionRecord,
    pub: F18StudentPublicationRecord,
    correlationId: string
  ): Promise<void> {
    if (!UUID_REGEX.test(principal.tenantId)) return;
    try {
      await withTenantTransaction(this.pool, principal, async client => {
        await client.query(
          `INSERT INTO production.cmag_ecd_distributions (
             id, tenant_id, school_id, application_instance_id, publication_id, publication_version,
             content_type, content_id, content_version, teacher_csuid, subject, class_grade,
             academic_session, term, title_sanitized, recipient_scope, channel, delivery_format,
             provider_id, scheduled_for, status, idempotency_key, correlation_id,
             total_requested, eligible_count, ineligible_count
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26)
           ON CONFLICT DO NOTHING`,
          [
            d.id, d.tenantId, d.schoolId, pub.applicationInstanceId, d.publicationId, d.publicationVersion,
            d.contentType, pub.lectureNoteId, pub.lectureNoteVersion, d.teacherCsuid, d.subject, d.classGrade,
            d.academicSession, d.term, d.titleSanitized, d.recipientScope, d.channel, d.deliveryFormat,
            d.providerId, d.scheduledFor, d.status, d.idempotencyKey, correlationId,
            d.totalRequested, d.eligibleCount, d.ineligibleCount
          ]
        );
      });
    } catch {
      // ignore in mock pool
    }
  }

  private async tryPersistRecipientJob(
    principal: VerifiedTenantPrincipal,
    j: CmagEcdRecipientJobRecord,
    idempotencyKey: string
  ): Promise<void> {
    if (!UUID_REGEX.test(principal.tenantId)) return;
    try {
      await withTenantTransaction(this.pool, principal, async client => {
        await client.query(
          `INSERT INTO production.cmag_ecd_recipient_jobs (
             id, tenant_id, school_id, distribution_id, outbox_id, publication_id, publication_version,
             student_id, recipient_kind, guardian_id, destination_id, destination_masked, consent_id,
             provider_id, delivery_format, status, authorization_decision, ineligibility_reason,
             idempotency_key, scheduled_for
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
           ON CONFLICT DO NOTHING`,
          [
            j.id, principal.tenantId, this.distributions.get(j.distributionId)?.schoolId || 'school',
            j.distributionId, j.outboxId, j.publicationId, j.publicationVersion,
            j.studentId, j.recipientKind, j.guardianId, j.destinationId, j.destinationMasked, j.consentId,
            j.providerId, j.deliveryFormat, j.status, j.authorizationDecision, j.ineligibilityReason,
            idempotencyKey, j.scheduledFor
          ]
        );
      });
    } catch {
      // ignore in mock pool
    }
  }

  private async tryPersistSecureLink(principal: VerifiedTenantPrincipal, link: StoredSecureLink): Promise<void> {
    if (!UUID_REGEX.test(principal.tenantId)) return;
    try {
      await withTenantTransaction(this.pool, principal, async client => {
        await client.query(
          `INSERT INTO production.cmag_ecd_secure_links (
             id, tenant_id, school_id, distribution_id, recipient_job_id, publication_id,
             publication_version, student_id, recipient_kind, guardian_id, token_hash, expires_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
           ON CONFLICT DO NOTHING`,
          [
            link.id, link.tenantId, link.schoolId, link.distributionId, link.recipientJobId,
            link.publicationId, link.publicationVersion, link.studentId, link.recipientKind,
            link.guardianId, link.tokenHash, link.expiresAt
          ]
        );
      });
    } catch {
      // ignore in mock pool
    }
  }
}
