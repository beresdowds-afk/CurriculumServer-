import type {
  ComplianceRestrictionStatus,
  IndividualKycStatus,
  InstitutionalCompliancePolicy,
  InstitutionalRepresentativeComplianceRecord,
  RepresentativeKycReminderRecord,
  SensitiveAdminOperationCode,
  SensitiveOperationPolicyDecision
} from '../../packages/shared-types/src/institutionalVerification';

/**
 * Default central compliance policy (matches Migration 082 seed).
 * Every module reads the grace period from InstitutionalCompliancePolicyService
 * rather than hardcoding 6 months or fixed day counts.
 */
export const DEFAULT_INSTITUTIONAL_COMPLIANCE_POLICY: InstitutionalCompliancePolicy = {
  policyId: '00000000-0000-4000-8000-000000000082',
  policyVersion: 1,
  policyName: 'Default Institutional Onboarding & Deferred Individual KYC Policy',
  gracePeriodMonths: 6,
  reminderDaysBeforeDeadline: [30, 14, 7, 0],
  overdueReminderIntervalDays: 14,
  maxExtensionMonths: 6,
  restrictedOperationsWhenUnverifiedOrOverdue: [
    'legal_ownership_transfer',
    'change_primary_legal_representative',
    'high_risk_governance_change',
    'sensitive_contractual_financial_authority_change',
    'grant_privileged_central_admin',
    'institution_authorization_revocation'
  ],
  restrictOrdinarySchoolOperations: false,
  autoShutdownSchoolOnOverdueKyc: false,
  isActive: true,
  updatedBy: 'system_migration_082',
  updatedAt: '2026-01-01T00:00:00.000Z'
};

/**
 * Exact UTC calendar-month arithmetic (NEVER fixed 180-day approximation).
 * Clamps end-of-month dates cleanly (e.g., Aug 31 + 6 months -> Feb 28/29 of next year;
 * Jan 15 + 6 months -> Jul 15 of same year) while preserving the UTC time-of-day.
 */
export function addCalendarMonths(startDate: Date | string, calendarMonths: number): Date {
  const base = typeof startDate === 'string' ? new Date(startDate) : new Date(startDate.getTime());
  if (Number.isNaN(base.getTime())) {
    throw new Error('Invalid startDate supplied to addCalendarMonths.');
  }
  if (!Number.isInteger(calendarMonths) || calendarMonths < 0) {
    throw new Error('calendarMonths must be a non-negative integer.');
  }

  const startYear = base.getUTCFullYear();
  const startMonth = base.getUTCMonth();
  const startDay = base.getUTCDate();

  const totalMonths = startYear * 12 + startMonth + calendarMonths;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = totalMonths % 12;

  // Last day of targetMonth in targetYear (day 0 of next month)
  const lastDayOfTargetMonth = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const clampedDay = Math.min(startDay, lastDayOfTargetMonth);

  return new Date(
    Date.UTC(
      targetYear,
      targetMonth,
      clampedDay,
      base.getUTCHours(),
      base.getUTCMinutes(),
      base.getUTCSeconds(),
      base.getUTCMilliseconds()
    )
  );
}

/**
 * Computes effective deadline taking any approved compliance extension into account.
 */
export function getEffectiveKycDeadline(
  representative: Pick<InstitutionalRepresentativeComplianceRecord, 'identityVerificationDueAt' | 'extensionUntil'>
): Date | null {
  const base = representative.identityVerificationDueAt ? new Date(representative.identityVerificationDueAt) : null;
  const ext = representative.extensionUntil ? new Date(representative.extensionUntil) : null;
  if (base && ext) {
    return ext.getTime() > base.getTime() ? ext : base;
  }
  return ext || base;
}

/**
 * Returns whole calendar days remaining until deadline (negative if overdue).
 */
export function computeDaysUntilDeadline(deadline: Date | string | null, now: Date = new Date()): number | null {
  if (!deadline) return null;
  const d = typeof deadline === 'string' ? new Date(deadline) : deadline;
  if (Number.isNaN(d.getTime())) return null;
  const msPerDay = 86_400_000;
  return Math.ceil((d.getTime() - now.getTime()) / msPerDay);
}

export interface KycReminderEvaluation {
  shouldDispatch: boolean;
  reminderKind: RepresentativeKycReminderRecord['reminderKind'] | null;
  daysUntilDeadline: number | null;
  isOverdue: boolean;
  messageSummary: string;
}

export class InstitutionalCompliancePolicyService {
  private activePolicy: InstitutionalCompliancePolicy;

  constructor(initialPolicy?: Partial<InstitutionalCompliancePolicy>) {
    this.activePolicy = {
      ...DEFAULT_INSTITUTIONAL_COMPLIANCE_POLICY,
      ...(initialPolicy || {}),
      // Hard architectural invariants — NEVER allow policy override to break school continuity
      restrictOrdinarySchoolOperations: false,
      autoShutdownSchoolOnOverdueKyc: false
    };
  }

  getActivePolicy(): InstitutionalCompliancePolicy {
    return {
      ...this.activePolicy,
      reminderDaysBeforeDeadline: [...this.activePolicy.reminderDaysBeforeDeadline],
      restrictedOperationsWhenUnverifiedOrOverdue: [
        ...this.activePolicy.restrictedOperationsWhenUnverifiedOrOverdue
      ]
    };
  }

  updateActivePolicy(
    patch: Partial<
      Pick<
        InstitutionalCompliancePolicy,
        | 'policyName'
        | 'gracePeriodMonths'
        | 'reminderDaysBeforeDeadline'
        | 'overdueReminderIntervalDays'
        | 'maxExtensionMonths'
        | 'restrictedOperationsWhenUnverifiedOrOverdue'
      >
    >,
    updatedBy: string
  ): InstitutionalCompliancePolicy {
    const gracePeriodMonths = patch.gracePeriodMonths ?? this.activePolicy.gracePeriodMonths;
    if (!Number.isInteger(gracePeriodMonths) || gracePeriodMonths < 1 || gracePeriodMonths > 24) {
      throw new Error('gracePeriodMonths must be an integer between 1 and 24.');
    }
    const maxExtensionMonths = patch.maxExtensionMonths ?? this.activePolicy.maxExtensionMonths;
    if (!Number.isInteger(maxExtensionMonths) || maxExtensionMonths < 1 || maxExtensionMonths > 12) {
      throw new Error('maxExtensionMonths must be an integer between 1 and 12.');
    }

    this.activePolicy = {
      ...this.activePolicy,
      ...patch,
      gracePeriodMonths,
      maxExtensionMonths,
      policyVersion: this.activePolicy.policyVersion + 1,
      restrictOrdinarySchoolOperations: false,
      autoShutdownSchoolOnOverdueKyc: false,
      updatedBy,
      updatedAt: new Date().toISOString()
    };
    return this.getActivePolicy();
  }

  /**
   * Calculates the individual KYC deadline starting from institutional onboarding approval date.
   * NEVER starts from Firebase signup or draft registration creation.
   */
  calculateKycDeadlineFromOnboardingApproval(onboardingApprovedAt: Date | string): string {
    return addCalendarMonths(onboardingApprovedAt, this.activePolicy.gracePeriodMonths).toISOString();
  }

  /**
   * Computes an approved compliance extension deadline bounded by policy.maxExtensionMonths.
   */
  calculateExtensionDeadline(
    currentDeadline: Date | string,
    extensionMonths: number
  ): string {
    if (!Number.isInteger(extensionMonths) || extensionMonths < 1 || extensionMonths > this.activePolicy.maxExtensionMonths) {
      throw new Error(
        `Extension must be between 1 and ${this.activePolicy.maxExtensionMonths} calendar months.`
      );
    }
    return addCalendarMonths(currentDeadline, extensionMonths).toISOString();
  }

  /**
   * Evaluates whether a representative's KYC is now overdue at `now`.
   */
  isRepresentativeKycOverdue(
    rep: Pick<
      InstitutionalRepresentativeComplianceRecord,
      'identityVerificationStatus' | 'identityVerificationDueAt' | 'extensionUntil'
    >,
    now: Date = new Date()
  ): boolean {
    if (
      rep.identityVerificationStatus === 'verified' ||
      rep.identityVerificationStatus === 'waived_by_authorized_policy'
    ) {
      return false;
    }
    const effectiveDeadline = getEffectiveKycDeadline(rep);
    if (!effectiveDeadline) return false;
    return now.getTime() > effectiveDeadline.getTime();
  }

  /**
   * Evaluates whether a compliance reminder (30d, 14d, 7d, on-deadline, or periodic overdue)
   * should be dispatched for a representative at `now`.
   */
  evaluateReminderTrigger(
    rep: Pick<
      InstitutionalRepresentativeComplianceRecord,
      | 'identityVerificationStatus'
      | 'identityVerificationDueAt'
      | 'extensionUntil'
      | 'lastReminderAt'
      | 'fullName'
    >,
    sentReminderKinds: Set<string>,
    now: Date = new Date()
  ): KycReminderEvaluation {
    if (
      rep.identityVerificationStatus === 'verified' ||
      rep.identityVerificationStatus === 'waived_by_authorized_policy'
    ) {
      return {
        shouldDispatch: false,
        reminderKind: null,
        daysUntilDeadline: null,
        isOverdue: false,
        messageSummary: 'Individual KYC is already satisfied; no reminder required.'
      };
    }

    const effectiveDeadline = getEffectiveKycDeadline(rep);
    if (!effectiveDeadline) {
      return {
        shouldDispatch: false,
        reminderKind: null,
        daysUntilDeadline: null,
        isOverdue: false,
        messageSummary: 'Grace period has not started yet (awaiting institutional onboarding approval).'
      };
    }

    const diffMs = effectiveDeadline.getTime() - now.getTime();
    const daysRemaining = Math.ceil(diffMs / 86_400_000);

    if (diffMs < 0) {
      const daysSinceLast = rep.lastReminderAt
        ? Math.floor((now.getTime() - new Date(rep.lastReminderAt).getTime()) / 86_400_000)
        : Number.POSITIVE_INFINITY;
      const shouldSend =
        !sentReminderKinds.has('overdue_periodic') ||
        daysSinceLast >= this.activePolicy.overdueReminderIntervalDays;
      return {
        shouldDispatch: shouldSend,
        reminderKind: shouldSend ? 'overdue_periodic' : null,
        daysUntilDeadline: daysRemaining,
        isOverdue: true,
        messageSummary: `Individual identity verification for ${rep.fullName} is overdue (deadline was ${effectiveDeadline.toISOString().slice(0, 10)}). High-risk administrative actions remain restricted; ordinary school operations continue uninterrupted.`
      };
    }

    const thresholdMap: Array<{
      days: number;
      kind: RepresentativeKycReminderRecord['reminderKind'];
    }> = [
      { days: 0, kind: 'on_deadline' },
      { days: 7, kind: '7_days_before' },
      { days: 14, kind: '14_days_before' },
      { days: 30, kind: '30_days_before' }
    ];

    // Check most urgent window first
    for (const item of thresholdMap) {
      if (!this.activePolicy.reminderDaysBeforeDeadline.includes(item.days)) continue;
      if (daysRemaining <= item.days) {
        if (!sentReminderKinds.has(item.kind)) {
          return {
            shouldDispatch: true,
            reminderKind: item.kind,
            daysUntilDeadline: daysRemaining,
            isOverdue: false,
            messageSummary:
              item.days === 0
                ? `Individual identity verification for ${rep.fullName} is due today (${effectiveDeadline.toISOString().slice(0, 10)}).`
                : `Individual identity verification for ${rep.fullName} is due in ${daysRemaining} day(s) (${effectiveDeadline.toISOString().slice(0, 10)}).`
          };
        }
        return {
          shouldDispatch: false,
          reminderKind: null,
          daysUntilDeadline: daysRemaining,
          isOverdue: false,
          messageSummary: `Reminder ${item.kind} already dispatched.`
        };
      }
    }

    return {
      shouldDispatch: false,
      reminderKind: null,
      daysUntilDeadline: daysRemaining,
      isOverdue: false,
      messageSummary: 'Within grace period outside active reminder windows.'
    };
  }

  /**
   * Server-side enforcement policy for sensitive high-risk administrative operations.
   * - Ordinary school operations are NEVER passed here and remain permitted while KYC is pending or overdue.
   * - High-risk operations require representative KYC === 'verified' or 'waived_by_authorized_policy'.
   */
  evaluateSensitiveOperation(input: {
    representativeId: string;
    identityVerificationStatus: IndividualKycStatus;
    identityVerificationDueAt: string | null;
    extensionUntil: string | null;
    operation: SensitiveAdminOperationCode;
    now?: Date;
  }): SensitiveOperationPolicyDecision {
    const now = input.now ?? new Date();

    if (input.identityVerificationStatus === 'verified') {
      return {
        allowed: true,
        operation: input.operation,
        representativeId: input.representativeId,
        identityVerificationStatus: input.identityVerificationStatus,
        reasonCode: 'ALLOWED_VERIFIED',
        reason: 'Representative individual identity verification is complete.',
        graceDeadlineAt: input.identityVerificationDueAt,
        extensionUntil: input.extensionUntil
      };
    }

    if (input.identityVerificationStatus === 'waived_by_authorized_policy') {
      return {
        allowed: true,
        operation: input.operation,
        representativeId: input.representativeId,
        identityVerificationStatus: input.identityVerificationStatus,
        reasonCode: 'ALLOWED_POLICY_WAIVED',
        reason: 'Representative individual KYC requirement has been explicitly waived under authorized compliance policy.',
        graceDeadlineAt: input.identityVerificationDueAt,
        extensionUntil: input.extensionUntil
      };
    }

    const overdue = this.isRepresentativeKycOverdue(
      {
        identityVerificationStatus: input.identityVerificationStatus,
        identityVerificationDueAt: input.identityVerificationDueAt,
        extensionUntil: input.extensionUntil
      },
      now
    );

    if (overdue || input.identityVerificationStatus === 'overdue') {
      return {
        allowed: false,
        operation: input.operation,
        representativeId: input.representativeId,
        identityVerificationStatus: 'overdue',
        reasonCode: 'DENIED_INDIVIDUAL_KYC_OVERDUE',
        reason: `Operation '${input.operation}' is restricted because representative individual identity verification is overdue. Complete Prembly individual KYC or obtain an authorized compliance extension. Ordinary school operations remain unaffected.`,
        graceDeadlineAt: input.identityVerificationDueAt,
        extensionUntil: input.extensionUntil
      };
    }

    return {
      allowed: false,
      operation: input.operation,
      representativeId: input.representativeId,
      identityVerificationStatus: input.identityVerificationStatus,
      reasonCode: 'DENIED_INDIVIDUAL_KYC_REQUIRED',
      reason: `Operation '${input.operation}' requires completed individual identity verification for the authorized representative. Complete Prembly KYC before executing high-risk governance or ownership changes.`,
      graceDeadlineAt: input.identityVerificationDueAt,
      extensionUntil: input.extensionUntil
    };
  }

  deriveRestrictionStatus(
    status: IndividualKycStatus,
    extensionUntil: string | null,
    now: Date = new Date()
  ): ComplianceRestrictionStatus {
    if (status === 'verified') return 'none';
    if (status === 'waived_by_authorized_policy') return 'waived_by_policy';
    if (extensionUntil && new Date(extensionUntil).getTime() > now.getTime()) {
      return 'extended_grace_active';
    }
    return 'sensitive_operations_restricted';
  }
}
