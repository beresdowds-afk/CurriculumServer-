/**
 * F21 — Staff Salaries, Allowances & Payments Management Domain Service
 *
 * Enforces every business, financial, governance, security, and integration rule:
 *   - Governance Modes A (bursar_proprietor), B (bursar_principal), C (principal_only)
 *   - Server-side RBAC + finalizing authority enforcement (Bursar NEVER finalizes/authorizes)
 *   - HR master integration via HrEmployeeDirectoryPort (never duplicates HR master)
 *   - Configurable Nigerian PAYE & Pension engine (employee vs employer separated)
 *   - Strict workflow state machine + immutability once finalized
 *   - Existing School PSP discovery & execution via PayrollPspDisbursementService
 *     (no duplicate PSP registry, no silent fallback, no secrets in F21, verify-before-retry)
 *   - Idempotent F20 School Finance double-entry accounting bridge with outage outbox
 *   - Strictly self-scoped employee payslip access
 *   - Safe notification dispatch (never exposes salary amounts on insecure channels)
 */

import crypto from 'node:crypto';
import type {
  EligibleSchoolPspProvider,
  PayeRuleConfig,
  PayrollAllowanceCategoryKind,
  PayrollAllowanceRecord,
  PayrollApprovalRecord,
  PayrollAuditEventRecord,
  PayrollBatchRecord,
  PayrollBatchStatus,
  PayrollBreakdownItem,
  PayrollCompensationType,
  PayrollDeductionKind,
  PayrollDeductionRecord,
  PayrollEmployeeProfileRecord,
  PayrollEmploymentStatus,
  PayrollF20AccountingEventRecord,
  PayrollFinalizingAuthorityRole,
  PayrollGovernanceConfigRecord,
  PayrollGovernanceMode,
  PayrollLineItemRecord,
  PayrollPayFrequency,
  PayrollPaymentInstructionRecord,
  PayrollPaymentReconciliationRecord,
  PayrollPayslipRecord,
  PayrollPspProviderCode,
  PayrollReadinessStatus,
  PayrollSalaryGradeRecord,
  PayrollSalaryHistoryRecord,
  PayrollStaffCategory,
  PayrollValidationWarning
} from '../../packages/shared-types/src/staffPayroll';
import {
  F21_CANONICAL_FEATURE_ID,
  F21_FEATURE_CODE
} from '../../packages/shared-types/src/staffPayroll';
import type { AuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import { PERMISSIONS } from '../authorization/permissions';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import {
  buildPayrollAccrualJournalLines,
  buildPayrollReversalJournalLines,
  buildSalaryDisbursementJournalLines,
  dispatchToF20Accounting,
  type F20AccountingPort
} from './payrollF20Bridge';
import {
  FailClosedSchoolPspDiscoveryPort,
  PayrollPspDisbursementService,
  type DisbursementTransferRequest
} from './payrollPspDisbursementService';
import {
  FINALIZED_OR_LATER_STATUSES,
  newPayrollUuid,
  type PayrollRepository
} from './payrollRepository';
import { calculateStatutoryDeductions, DEFAULT_NIGERIA_PAYE_RULES } from './payrollTaxEngine';

export class StaffPayrollError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode: number = 400
  ) {
    super(message);
    this.name = 'StaffPayrollError';
  }
}

export interface HrEmployeeMasterSnapshot {
  readonly hrEmployeeId: string;
  readonly userId: string | null;
  readonly csuid: string | null;
  readonly staffNumber: string;
  readonly fullName: string;
  readonly staffCategory: PayrollStaffCategory;
  readonly employmentStatus: PayrollEmploymentStatus;
}

export interface HrEmployeeDirectoryPort {
  isAvailableForSchool(tenantId: string, schoolId: string): Promise<boolean>;
  listAuthoritativeEmployees(
    principal: VerifiedTenantPrincipal,
    schoolId: string
  ): Promise<readonly HrEmployeeMasterSnapshot[]>;
}

export interface PayrollNotificationEvent {
  readonly tenantId: string;
  readonly schoolId: string;
  readonly eventType:
    | 'payroll.submitted'
    | 'payroll.approved'
    | 'payroll.rejected'
    | 'payroll.finalized'
    | 'payroll.payment.authorized'
    | 'payroll.payment.completed'
    | 'payroll.payment.failed'
    | 'payroll.payslip.available';
  readonly recipientUserIds?: readonly string[];
  readonly recipientRole?: string;
  readonly title: string;
  readonly message: string; // MUST NOT include raw salary numbers or bank account numbers
  readonly batchId?: string;
  readonly periodCode?: string;
}

export interface PayrollNotificationPort {
  dispatch(event: PayrollNotificationEvent): Promise<void>;
}

export interface StaffPayrollServiceDependencies {
  readonly repository: PayrollRepository;
  readonly pspService?: PayrollPspDisbursementService;
  readonly hrPort?: HrEmployeeDirectoryPort | null;
  readonly f20Port?: F20AccountingPort | null;
  readonly notificationPort?: PayrollNotificationPort | null;
}

function normalizeRole(role: string): string {
  return role.trim().toLowerCase();
}

function hasAnyRole(actor: AuthorizedPrincipal, allowed: readonly string[]): boolean {
  const actorRoles = new Set(actor.roles.map(normalizeRole));
  return allowed.some(r => actorRoles.has(r));
}

function resolvePrimaryRole(actor: AuthorizedPrincipal): string {
  const roles = actor.roles.map(normalizeRole);
  if (roles.includes('proprietor')) return 'proprietor';
  if (roles.includes('principal') || roles.includes('principal_administrator')) return 'principal';
  if (roles.includes('school_bursar') || roles.includes('bursar')) return 'school_bursar';
  if (roles.includes('school_admin') || roles.includes('tenant_admin')) return 'school_admin';
  return roles[0] || 'unknown';
}

function assertPerm(actor: AuthorizedPrincipal, permission: string, message?: string): void {
  if (!actor.hasPermission(permission as Parameters<AuthorizedPrincipal['hasPermission']>[0])) {
    throw new StaffPayrollError(
      'FORBIDDEN',
      message || `Missing required payroll permission '${permission}'.`,
      403
    );
  }
}

function maskAccountNumber(accountNumber: string | null | undefined): string | null {
  if (!accountNumber) return null;
  const digits = accountNumber.replace(/\s+/g, '');
  if (digits.length < 4) return '****';
  return `${'*'.repeat(Math.max(4, digits.length - 4))}${digits.slice(-4)}`;
}

function resolveGovernanceDefaults(mode: PayrollGovernanceMode): {
  finalizingAuthorityRole: PayrollFinalizingAuthorityRole;
  bursarRequired: boolean;
} {
  switch (mode) {
    case 'bursar_proprietor':
      return { finalizingAuthorityRole: 'proprietor', bursarRequired: true };
    case 'bursar_principal':
      return { finalizingAuthorityRole: 'principal', bursarRequired: true };
    case 'principal_only':
      return { finalizingAuthorityRole: 'principal', bursarRequired: false };
    default:
      throw new StaffPayrollError(
        'INVALID_GOVERNANCE_MODE',
        `Unsupported payroll governance mode '${String(mode)}'.`,
        400
      );
  }
}

export class StaffPayrollService {
  private readonly repository: PayrollRepository;
  private readonly pspService: PayrollPspDisbursementService;
  private readonly hrPort: HrEmployeeDirectoryPort | null;
  private readonly f20Port: F20AccountingPort | null;
  private readonly notificationPort: PayrollNotificationPort | null;

  constructor(deps: StaffPayrollServiceDependencies) {
    this.repository = deps.repository;
    this.pspService =
      deps.pspService ?? new PayrollPspDisbursementService(new FailClosedSchoolPspDiscoveryPort());
    this.hrPort = deps.hrPort ?? null;
    this.f20Port = deps.f20Port ?? null;
    this.notificationPort = deps.notificationPort ?? null;
  }

  private async audit(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    actor: Pick<AuthorizedPrincipal, 'userId' | 'roles'> | null,
    action: string,
    targetType: string,
    targetId: string,
    details: Record<string, unknown> = {}
  ): Promise<void> {
    await this.repository.appendAuditEvent(principal, {
      id: newPayrollUuid(),
      tenantId: principal.tenantId,
      schoolId,
      actorUserId: actor?.userId ?? null,
      actorRole: actor ? resolvePrimaryRole(actor as AuthorizedPrincipal) : null,
      action,
      targetType,
      targetId,
      details,
      createdAt: new Date().toISOString()
    });
  }

  private async notify(event: PayrollNotificationEvent): Promise<void> {
    if (!this.notificationPort) return;
    try {
      await this.notificationPort.dispatch(event);
    } catch {
      // Notifications must never fail financial persistence
    }
  }

  private assertSchoolScope(principal: VerifiedTenantPrincipal, schoolId: string): void {
    if (!principal.tenantId || typeof principal.tenantId !== 'string') {
      throw new StaffPayrollError('UNAUTHENTICATED', 'Verified tenantId is required.', 401);
    }
    if (!schoolId || typeof schoolId !== 'string') {
      throw new StaffPayrollError('INVALID_SCHOOL_ID', 'schoolId is required.', 400);
    }
  }

  // =========================================================================
  // 1. LIFECYCLE, PROVISIONING, GOVERNANCE & READINESS
  // =========================================================================

  async provisionFeature(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    input: {
      readonly schoolId: string;
      readonly applicationInstanceId: string;
      readonly governanceMode?: PayrollGovernanceMode;
      readonly currencyCode?: string;
      readonly defaultPayFrequency?: PayrollPayFrequency;
      readonly taxJurisdiction?: string;
      readonly payeEnabled?: boolean;
      readonly pensionEnabled?: boolean;
      readonly pensionEmployeeRateBps?: number;
      readonly pensionEmployerRateBps?: number;
    }
  ): Promise<PayrollGovernanceConfigRecord> {
    assertPerm(actor, PERMISSIONS.payrollConfigurationManage);
    this.assertSchoolScope(principal, input.schoolId);

    const existing = await this.repository.getGovernanceConfig(principal, input.schoolId);
    const mode: PayrollGovernanceMode =
      input.governanceMode ?? existing?.governanceMode ?? 'bursar_proprietor';
    const { finalizingAuthorityRole, bursarRequired } = resolveGovernanceDefaults(mode);
    const now = new Date().toISOString();

    const config: PayrollGovernanceConfigRecord = {
      id: existing?.id ?? newPayrollUuid(),
      tenantId: principal.tenantId,
      schoolId: input.schoolId,
      applicationInstanceId: input.applicationInstanceId,
      featureStatus: 'active',
      governanceMode: mode,
      finalizingAuthorityRole,
      bursarRequired,
      defaultPspProvider: existing?.defaultPspProvider ?? null,
      currencyCode: (input.currencyCode ?? existing?.currencyCode ?? 'NGN').toUpperCase(),
      defaultPayFrequency: input.defaultPayFrequency ?? existing?.defaultPayFrequency ?? 'monthly',
      taxJurisdiction: input.taxJurisdiction ?? existing?.taxJurisdiction ?? 'NG_PITA',
      payeEnabled: input.payeEnabled ?? existing?.payeEnabled ?? true,
      payeRules: existing?.payeRules ?? DEFAULT_NIGERIA_PAYE_RULES,
      pensionEnabled: input.pensionEnabled ?? existing?.pensionEnabled ?? true,
      pensionEmployeeRateBps: input.pensionEmployeeRateBps ?? existing?.pensionEmployeeRateBps ?? 800,
      pensionEmployerRateBps: input.pensionEmployerRateBps ?? existing?.pensionEmployerRateBps ?? 1000,
      f20AutoPostEnabled: existing?.f20AutoPostEnabled ?? true,
      retentionPolicyYears: existing?.retentionPolicyYears ?? 7,
      updatedBy: actor.userId,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now
    };

    const saved = await this.repository.upsertGovernanceConfig(principal, config);
    await this.audit(
      principal,
      input.schoolId,
      actor,
      existing ? 'payroll.feature.upgraded_or_reconfigured' : 'payroll.feature.provisioned',
      'governance_config',
      saved.id,
      { governanceMode: saved.governanceMode, finalizingAuthorityRole: saved.finalizingAuthorityRole }
    );
    return saved;
  }

  async deactivateFeature(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string,
    reason: string
  ): Promise<PayrollGovernanceConfigRecord> {
    assertPerm(actor, PERMISSIONS.payrollConfigurationManage);
    this.assertSchoolScope(principal, schoolId);
    const config = await this.requireGovernanceConfig(principal, schoolId);
    const updated: PayrollGovernanceConfigRecord = {
      ...config,
      featureStatus: 'deactivated',
      updatedBy: actor.userId,
      updatedAt: new Date().toISOString()
    };
    const saved = await this.repository.upsertGovernanceConfig(principal, updated);
    await this.audit(principal, schoolId, actor, 'payroll.feature.deactivated', 'governance_config', saved.id, {
      reason
    });
    return saved;
  }

  async deprovisionFeatureWithRetentionGuard(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string,
    reason: string
  ): Promise<{
    readonly config: PayrollGovernanceConfigRecord;
    readonly retainedBatchesCount: number;
    readonly historicalRecordsPreserved: true;
  }> {
    assertPerm(actor, PERMISSIONS.payrollConfigurationManage);
    this.assertSchoolScope(principal, schoolId);
    const config = await this.requireGovernanceConfig(principal, schoolId);
    const batches = await this.repository.listBatches(principal, schoolId);
    const updated: PayrollGovernanceConfigRecord = {
      ...config,
      featureStatus: 'deprovisioned_retained',
      updatedBy: actor.userId,
      updatedAt: new Date().toISOString()
    };
    const saved = await this.repository.upsertGovernanceConfig(principal, updated);
    await this.audit(
      principal,
      schoolId,
      actor,
      'payroll.feature.deprovisioned_with_retention',
      'governance_config',
      saved.id,
      { reason, retainedBatchesCount: batches.length, retentionPolicyYears: saved.retentionPolicyYears }
    );
    return {
      config: saved,
      retainedBatchesCount: batches.length,
      historicalRecordsPreserved: true
    };
  }

  async updateGovernanceConfig(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string,
    patch: {
      readonly governanceMode?: PayrollGovernanceMode;
      readonly defaultPspProvider?: PayrollPspProviderCode | null;
      readonly defaultPayFrequency?: PayrollPayFrequency;
      readonly payeEnabled?: boolean;
      readonly payeRules?: PayeRuleConfig;
      readonly pensionEnabled?: boolean;
      readonly pensionEmployeeRateBps?: number;
      readonly pensionEmployerRateBps?: number;
      readonly f20AutoPostEnabled?: boolean;
    }
  ): Promise<PayrollGovernanceConfigRecord> {
    assertPerm(actor, PERMISSIONS.payrollConfigurationManage);
    this.assertSchoolScope(principal, schoolId);
    const existing = await this.requireActiveConfig(principal, schoolId);

    const nextMode = patch.governanceMode ?? existing.governanceMode;
    const { finalizingAuthorityRole, bursarRequired } = resolveGovernanceDefaults(nextMode);

    let defaultPsp = existing.defaultPspProvider;
    if (patch.defaultPspProvider !== undefined) {
      if (patch.defaultPspProvider === null) {
        defaultPsp = null;
      } else {
        const eligible = await this.pspService.discoverEligibleSchoolPsps(principal.tenantId, schoolId);
        const target = eligible.find(p => p.providerCode === patch.defaultPspProvider);
        if (!target || !target.eligibleForPayrollDisbursement) {
          throw new StaffPayrollError(
            'PSP_NOT_ELIGIBLE',
            target?.ineligibilityReason ||
              `Provider '${patch.defaultPspProvider}' is not configured and eligible for payroll disbursement in this school.`,
            422
          );
        }
        defaultPsp = patch.defaultPspProvider;
      }
    }

    const updated: PayrollGovernanceConfigRecord = {
      ...existing,
      governanceMode: nextMode,
      finalizingAuthorityRole,
      bursarRequired,
      defaultPspProvider: defaultPsp,
      defaultPayFrequency: patch.defaultPayFrequency ?? existing.defaultPayFrequency,
      payeEnabled: patch.payeEnabled ?? existing.payeEnabled,
      payeRules: patch.payeRules ?? existing.payeRules,
      pensionEnabled: patch.pensionEnabled ?? existing.pensionEnabled,
      pensionEmployeeRateBps: patch.pensionEmployeeRateBps ?? existing.pensionEmployeeRateBps,
      pensionEmployerRateBps: patch.pensionEmployerRateBps ?? existing.pensionEmployerRateBps,
      f20AutoPostEnabled: patch.f20AutoPostEnabled ?? existing.f20AutoPostEnabled,
      updatedBy: actor.userId,
      updatedAt: new Date().toISOString()
    };

    const saved = await this.repository.upsertGovernanceConfig(principal, updated);
    await this.audit(principal, schoolId, actor, 'payroll.governance.updated', 'governance_config', saved.id, {
      previousMode: existing.governanceMode,
      governanceMode: saved.governanceMode,
      finalizingAuthorityRole: saved.finalizingAuthorityRole,
      defaultPspProvider: saved.defaultPspProvider
    });
    return saved;
  }

  async getGovernanceConfig(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string
  ): Promise<PayrollGovernanceConfigRecord> {
    assertPerm(actor, PERMISSIONS.payrollView);
    this.assertSchoolScope(principal, schoolId);
    return this.requireGovernanceConfig(principal, schoolId);
  }

  async getReadinessStatus(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string
  ): Promise<PayrollReadinessStatus> {
    assertPerm(actor, PERMISSIONS.payrollView);
    this.assertSchoolScope(principal, schoolId);
    const config = await this.requireGovernanceConfig(principal, schoolId);

    const hrAvailable = this.hrPort
      ? await this.hrPort.isAvailableForSchool(principal.tenantId, schoolId)
      : false;
    const f20Available = this.f20Port
      ? await this.f20Port.isAvailableForSchool(principal.tenantId, schoolId)
      : false;
    const f20Events = await this.repository.listF20AccountingEvents(principal, schoolId);
    const pendingF20Count = f20Events.filter(e => e.status !== 'posted').length;

    const eligiblePsps = await this.pspService.discoverEligibleSchoolPsps(principal.tenantId, schoolId);
    const readyPsps = eligiblePsps.filter(p => p.eligibleForPayrollDisbursement);

    return {
      featureCode: F21_FEATURE_CODE,
      canonicalFeatureId: F21_CANONICAL_FEATURE_ID,
      featureStatus: config.featureStatus,
      governanceMode: config.governanceMode,
      finalizingAuthorityRole: config.finalizingAuthorityRole,
      hrIntegration: {
        available: hrAvailable,
        status: hrAvailable ? 'connected' : 'unavailable_manual_fallback_limited',
        message: hrAvailable
          ? 'Connected to authoritative F3 HR employee directory.'
          : 'F3 HR is not provisioned for this school; staff payroll profiles require verified HR employee identifiers.'
      },
      f20FinanceIntegration: {
        available: f20Available,
        status: f20Available ? 'connected' : 'unavailable_outbox_preserved',
        pendingEventsCount: pendingF20Count,
        message: f20Available
          ? 'Connected to canonical F20 School Finance General Ledger.'
          : 'F20 School Finance is not provisioned or currently unavailable; finalized payroll accounting events are preserved for later posting.'
      },
      pspDisbursement: {
        eligibleProviders: eligiblePsps,
        defaultPspProvider: config.defaultPspProvider,
        canExecuteDisbursements: readyPsps.length > 0,
        message:
          readyPsps.length > 0
            ? `${readyPsps.length} active school PSP(s) eligible for payroll disbursement (${readyPsps.map(p => p.displayName).join(', ')}).`
            : 'No eligible active school PSP is configured for payroll disbursement. Configure and verify a school PSP in Payment Providers (SCME) before initiating salary payments.'
      }
    };
  }

  async listEligiblePsps(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string
  ): Promise<readonly EligibleSchoolPspProvider[]> {
    assertPerm(actor, PERMISSIONS.payrollView);
    this.assertSchoolScope(principal, schoolId);
    return this.pspService.discoverEligibleSchoolPsps(principal.tenantId, schoolId);
  }

  private async requireGovernanceConfig(
    principal: VerifiedTenantPrincipal,
    schoolId: string
  ): Promise<PayrollGovernanceConfigRecord> {
    const config = await this.repository.getGovernanceConfig(principal, schoolId);
    if (!config) {
      throw new StaffPayrollError(
        'F21_NOT_PROVISIONED',
        'F21 Staff Payroll Management is not provisioned for this school instance.',
        404
      );
    }
    return config;
  }

  private async requireActiveConfig(
    principal: VerifiedTenantPrincipal,
    schoolId: string
  ): Promise<PayrollGovernanceConfigRecord> {
    const config = await this.requireGovernanceConfig(principal, schoolId);
    if (config.featureStatus !== 'active') {
      throw new StaffPayrollError(
        'F21_FEATURE_INACTIVE',
        `F21 Staff Payroll is currently '${config.featureStatus}'; operational writes are suspended while historical records remain preserved.`,
        409
      );
    }
    return config;
  }

  // =========================================================================
  // 2. STAFF PAYROLL REGISTRY (F21.1) & COMPENSATION (F21.2–F21.4)
  // =========================================================================

  async syncEmployeesFromHr(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string
  ): Promise<{ readonly syncedCount: number; readonly profiles: readonly PayrollEmployeeProfileRecord[] }> {
    assertPerm(actor, PERMISSIONS.payrollStaffManage);
    this.assertSchoolScope(principal, schoolId);
    const config = await this.requireActiveConfig(principal, schoolId);

    if (!this.hrPort || !(await this.hrPort.isAvailableForSchool(principal.tenantId, schoolId))) {
      throw new StaffPayrollError(
        'HR_DIRECTORY_UNAVAILABLE',
        'F3 HR employee directory is not provisioned or unavailable for this school instance.',
        503
      );
    }

    const hrEmployees = await this.hrPort.listAuthoritativeEmployees(principal, schoolId);
    const now = new Date().toISOString();
    const today = now.slice(0, 10);
    const synced: PayrollEmployeeProfileRecord[] = [];

    for (const emp of hrEmployees) {
      const existing = await this.repository.findEmployeeProfileByHrId(
        principal,
        schoolId,
        emp.hrEmployeeId
      );
      const payrollEligible =
        emp.employmentStatus === 'active' || emp.employmentStatus === 'newly_appointed';

      const profile: PayrollEmployeeProfileRecord = {
        id: existing?.id ?? newPayrollUuid(),
        tenantId: principal.tenantId,
        schoolId,
        hrEmployeeId: emp.hrEmployeeId,
        userId: emp.userId,
        csuid: emp.csuid,
        staffNumber: emp.staffNumber,
        displayName: emp.fullName,
        staffCategory: emp.staffCategory,
        employmentStatus: emp.employmentStatus,
        payrollEligible: existing ? payrollEligible && existing.payrollEligible : payrollEligible,
        salaryGradeId: existing?.salaryGradeId ?? null,
        compensationType: existing?.compensationType ?? 'salaried',
        basicSalaryMinor: existing?.basicSalaryMinor ?? 0,
        payFrequency: existing?.payFrequency ?? config.defaultPayFrequency,
        effectiveFrom: existing?.effectiveFrom ?? today,
        payeExempt: existing?.payeExempt ?? false,
        pensionEnrolled: existing?.pensionEnrolled ?? true,
        pensionPin: existing?.pensionPin ?? null,
        taxIdNumber: existing?.taxIdNumber ?? null,
        bankCode: existing?.bankCode ?? null,
        bankName: existing?.bankName ?? null,
        accountName: existing?.accountName ?? null,
        accountNumberMasked: existing?.accountNumberMasked ?? null,
        pspRecipientRefs: existing?.pspRecipientRefs ?? {},
        createdAt: existing?.createdAt ?? now,
        updatedAt: now
      };
      synced.push(await this.repository.saveEmployeeProfile(principal, profile));
    }

    await this.audit(principal, schoolId, actor, 'payroll.hr.synced', 'employee_profiles', schoolId, {
      syncedCount: synced.length
    });
    return { syncedCount: synced.length, profiles: synced };
  }

  async createSalaryGrade(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string,
    input: {
      readonly code: string;
      readonly name: string;
      readonly staffCategory: PayrollStaffCategory;
      readonly minBasicMinor: number;
      readonly maxBasicMinor: number;
      readonly defaultBasicMinor: number;
    }
  ): Promise<PayrollSalaryGradeRecord> {
    assertPerm(actor, PERMISSIONS.payrollCompensationManage);
    this.assertSchoolScope(principal, schoolId);
    const config = await this.requireActiveConfig(principal, schoolId);

    if (
      input.minBasicMinor < 0 ||
      input.maxBasicMinor < input.minBasicMinor ||
      input.defaultBasicMinor < input.minBasicMinor ||
      input.defaultBasicMinor > input.maxBasicMinor
    ) {
      throw new StaffPayrollError('INVALID_SALARY_GRADE', 'Salary grade min/default/max bounds are invalid.', 400);
    }

    const now = new Date().toISOString();
    const grade = await this.repository.saveSalaryGrade(principal, {
      id: newPayrollUuid(),
      tenantId: principal.tenantId,
      schoolId,
      code: input.code.trim().toUpperCase(),
      name: input.name.trim(),
      staffCategory: input.staffCategory,
      minBasicMinor: Math.round(input.minBasicMinor),
      maxBasicMinor: Math.round(input.maxBasicMinor),
      defaultBasicMinor: Math.round(input.defaultBasicMinor),
      currencyCode: config.currencyCode,
      active: true,
      createdAt: now,
      updatedAt: now
    });
    await this.audit(principal, schoolId, actor, 'payroll.salary_grade.saved', 'salary_grade', grade.id, {
      code: grade.code
    });
    return grade;
  }

  async upsertEmployeePayrollProfile(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string,
    input: {
      readonly hrEmployeeId: string;
      readonly userId?: string | null;
      readonly csuid?: string | null;
      readonly staffNumber: string;
      readonly displayName: string;
      readonly staffCategory: PayrollStaffCategory;
      readonly employmentStatus: PayrollEmploymentStatus;
      readonly payrollEligible?: boolean;
      readonly salaryGradeId?: string | null;
      readonly compensationType?: PayrollCompensationType;
      readonly basicSalaryMinor: number;
      readonly payFrequency?: PayrollPayFrequency;
      readonly effectiveFrom?: string;
      readonly payeExempt?: boolean;
      readonly pensionEnrolled?: boolean;
      readonly bankCode?: string | null;
      readonly bankName?: string | null;
      readonly accountName?: string | null;
      readonly accountNumber?: string | null;
      readonly pspRecipientRefs?: Record<string, string>;
      readonly changeReason?: string;
      readonly changeType?: PayrollSalaryHistoryRecord['changeType'];
      readonly retroactiveAdjustmentMinor?: number;
    }
  ): Promise<PayrollEmployeeProfileRecord> {
    assertPerm(actor, PERMISSIONS.payrollStaffManage);
    assertPerm(actor, PERMISSIONS.payrollCompensationManage);
    this.assertSchoolScope(principal, schoolId);
    const config = await this.requireActiveConfig(principal, schoolId);

    if (input.basicSalaryMinor < 0) {
      throw new StaffPayrollError('INVALID_SALARY', 'Basic salary cannot be negative.', 400);
    }

    const existing = await this.repository.findEmployeeProfileByHrId(
      principal,
      schoolId,
      input.hrEmployeeId
    );
    const now = new Date().toISOString();
    const effectiveFrom = input.effectiveFrom ?? now.slice(0, 10);
    const statusAllowsPayroll =
      input.employmentStatus === 'active' || input.employmentStatus === 'newly_appointed';

    const profile: PayrollEmployeeProfileRecord = {
      id: existing?.id ?? newPayrollUuid(),
      tenantId: principal.tenantId,
      schoolId,
      hrEmployeeId: input.hrEmployeeId,
      userId: input.userId !== undefined ? input.userId : (existing?.userId ?? null),
      csuid: input.csuid !== undefined ? input.csuid : (existing?.csuid ?? null),
      staffNumber: input.staffNumber.trim(),
      displayName: input.displayName.trim(),
      staffCategory: input.staffCategory,
      employmentStatus: input.employmentStatus,
      payrollEligible:
        input.payrollEligible !== undefined ? input.payrollEligible && statusAllowsPayroll : statusAllowsPayroll,
      salaryGradeId: input.salaryGradeId !== undefined ? input.salaryGradeId : (existing?.salaryGradeId ?? null),
      compensationType: input.compensationType ?? existing?.compensationType ?? 'salaried',
      basicSalaryMinor: Math.round(input.basicSalaryMinor),
      payFrequency: input.payFrequency ?? existing?.payFrequency ?? config.defaultPayFrequency,
      effectiveFrom,
      payeExempt: input.payeExempt ?? existing?.payeExempt ?? false,
      pensionEnrolled: input.pensionEnrolled ?? existing?.pensionEnrolled ?? true,
      pensionPin: existing?.pensionPin ?? null,
      taxIdNumber: existing?.taxIdNumber ?? null,
      bankCode: input.bankCode !== undefined ? input.bankCode : (existing?.bankCode ?? null),
      bankName: input.bankName !== undefined ? input.bankName : (existing?.bankName ?? null),
      accountName: input.accountName !== undefined ? input.accountName : (existing?.accountName ?? null),
      accountNumberMasked: input.accountNumber
        ? maskAccountNumber(input.accountNumber)
        : (existing?.accountNumberMasked ?? null),
      pspRecipientRefs: input.pspRecipientRefs ?? existing?.pspRecipientRefs ?? {},
      createdAt: existing?.createdAt ?? now,
      updatedAt: now
    };

    const saved = await this.repository.saveEmployeeProfile(
      principal,
      profile,
      input.accountNumber ?? undefined
    );

    if (!existing || existing.basicSalaryMinor !== saved.basicSalaryMinor || (input.retroactiveAdjustmentMinor ?? 0) !== 0) {
      await this.repository.appendSalaryHistory(principal, {
        id: newPayrollUuid(),
        tenantId: principal.tenantId,
        schoolId,
        employeeProfileId: saved.id,
        previousBasicMinor: existing?.basicSalaryMinor ?? 0,
        newBasicMinor: saved.basicSalaryMinor,
        changeType: input.changeType ?? (existing ? 'adjustment' : 'initial'),
        effectiveDate: effectiveFrom,
        retroactiveAdjustmentMinor: Math.round(input.retroactiveAdjustmentMinor ?? 0),
        reason: input.changeReason?.trim() || (existing ? 'Compensation updated' : 'Initial payroll enrollment'),
        changedBy: actor.userId,
        changedAt: now
      });
    }

    await this.audit(principal, schoolId, actor, 'payroll.employee_profile.saved', 'employee_profile', saved.id, {
      hrEmployeeId: saved.hrEmployeeId,
      employmentStatus: saved.employmentStatus,
      payrollEligible: saved.payrollEligible
    });
    return saved;
  }

  async addAllowance(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string,
    input: {
      readonly employeeProfileId: string;
      readonly categoryCode: string;
      readonly categoryKind: PayrollAllowanceCategoryKind;
      readonly label: string;
      readonly recurrence: 'recurring' | 'one_time';
      readonly calculationMode: 'fixed' | 'percentage_of_basic';
      readonly amountMinor?: number;
      readonly percentageBps?: number;
      readonly taxable?: boolean;
      readonly pensionable?: boolean;
      readonly effectiveFrom?: string;
      readonly effectiveTo?: string | null;
      readonly appliesToPeriod?: string | null;
    }
  ): Promise<PayrollAllowanceRecord> {
    assertPerm(actor, PERMISSIONS.payrollAllowancesManage);
    this.assertSchoolScope(principal, schoolId);
    await this.requireActiveConfig(principal, schoolId);

    const profile = await this.repository.getEmployeeProfile(principal, schoolId, input.employeeProfileId);
    if (!profile) {
      throw new StaffPayrollError('EMPLOYEE_PROFILE_NOT_FOUND', 'Staff payroll profile not found.', 404);
    }

    const now = new Date().toISOString();
    const allowance = await this.repository.saveAllowance(principal, {
      id: newPayrollUuid(),
      tenantId: principal.tenantId,
      schoolId,
      employeeProfileId: profile.id,
      categoryCode: input.categoryCode.trim().toUpperCase(),
      categoryKind: input.categoryKind,
      label: input.label.trim(),
      recurrence: input.recurrence,
      calculationMode: input.calculationMode,
      amountMinor: Math.max(0, Math.round(input.amountMinor ?? 0)),
      percentageBps: Math.max(0, Math.min(10000, Math.round(input.percentageBps ?? 0))),
      taxable: input.taxable ?? true,
      pensionable: input.pensionable ?? false,
      effectiveFrom: input.effectiveFrom ?? now.slice(0, 10),
      effectiveTo: input.effectiveTo ?? null,
      appliesToPeriod: input.appliesToPeriod ?? null,
      active: true,
      authorizedBy: actor.userId,
      createdAt: now
    });
    await this.audit(principal, schoolId, actor, 'payroll.allowance.added', 'employee_allowance', allowance.id, {
      employeeProfileId: profile.id,
      categoryCode: allowance.categoryCode
    });
    return allowance;
  }

  async addDeduction(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string,
    input: {
      readonly employeeProfileId: string;
      readonly categoryCode: string;
      readonly label: string;
      readonly deductionKind: PayrollDeductionKind;
      readonly borneBy: 'employee' | 'employer';
      readonly recurrence: 'recurring' | 'one_time';
      readonly calculationMode: 'fixed' | 'percentage_of_basic' | 'percentage_of_gross';
      readonly amountMinor?: number;
      readonly percentageBps?: number;
      readonly remainingBalanceMinor?: number | null;
      readonly effectiveFrom?: string;
      readonly effectiveTo?: string | null;
      readonly appliesToPeriod?: string | null;
    }
  ): Promise<PayrollDeductionRecord> {
    assertPerm(actor, PERMISSIONS.payrollDeductionsManage);
    this.assertSchoolScope(principal, schoolId);
    await this.requireActiveConfig(principal, schoolId);

    const profile = await this.repository.getEmployeeProfile(principal, schoolId, input.employeeProfileId);
    if (!profile) {
      throw new StaffPayrollError('EMPLOYEE_PROFILE_NOT_FOUND', 'Staff payroll profile not found.', 404);
    }

    const now = new Date().toISOString();
    const deduction = await this.repository.saveDeduction(principal, {
      id: newPayrollUuid(),
      tenantId: principal.tenantId,
      schoolId,
      employeeProfileId: profile.id,
      categoryCode: input.categoryCode.trim().toUpperCase(),
      label: input.label.trim(),
      deductionKind: input.deductionKind,
      borneBy: input.borneBy,
      recurrence: input.recurrence,
      calculationMode: input.calculationMode,
      amountMinor: Math.max(0, Math.round(input.amountMinor ?? 0)),
      percentageBps: Math.max(0, Math.min(10000, Math.round(input.percentageBps ?? 0))),
      remainingBalanceMinor:
        input.remainingBalanceMinor !== undefined ? input.remainingBalanceMinor : null,
      effectiveFrom: input.effectiveFrom ?? now.slice(0, 10),
      effectiveTo: input.effectiveTo ?? null,
      appliesToPeriod: input.appliesToPeriod ?? null,
      active: true,
      approvedBy: actor.userId,
      createdAt: now
    });
    await this.audit(principal, schoolId, actor, 'payroll.deduction.added', 'employee_deduction', deduction.id, {
      employeeProfileId: profile.id,
      deductionKind: deduction.deductionKind,
      borneBy: deduction.borneBy
    });
    return deduction;
  }

  // =========================================================================
  // 3. PAYROLL BATCH PREPARATION, CALCULATION & WORKFLOW (F21.5)
  // =========================================================================

  async createPayrollBatch(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string,
    input: {
      readonly periodCode: string; // e.g., '2026-09'
      readonly title?: string;
      readonly isSupplementary?: boolean;
      readonly adjustsBatchId?: string | null;
      readonly selectedPspProvider?: PayrollPspProviderCode | null;
    }
  ): Promise<PayrollBatchRecord> {
    assertPerm(actor, PERMISSIONS.payrollPrepare);
    this.assertSchoolScope(principal, schoolId);
    const config = await this.requireActiveConfig(principal, schoolId);

    // Enforce Mode C / A / B preparer eligibility
    const actorRole = resolvePrimaryRole(actor);
    if (
      config.governanceMode === 'principal_only' &&
      !hasAnyRole(actor, ['principal', 'principal_administrator'])
    ) {
      throw new StaffPayrollError(
        'GOVERNANCE_PREPARER_DENIED',
        'In Principal-Only governance mode (Mode C), the Principal prepares and manages payroll batches.',
        403
      );
    }

    const periodCode = input.periodCode.trim();
    if (!/^[0-9]{4}-[0-9]{2}(?:-[A-Za-z0-9]+)?$/.test(periodCode)) {
      throw new StaffPayrollError(
        'INVALID_PERIOD_CODE',
        'periodCode must follow YYYY-MM (or YYYY-MM-SUFFIX) format.',
        400
      );
    }

    const now = new Date().toISOString();
    const shortRand = crypto.randomBytes(3).toString('hex').toUpperCase();
    const batchNumber = `PAY-${periodCode}-${shortRand}`;

    const batch: PayrollBatchRecord = {
      id: newPayrollUuid(),
      tenantId: principal.tenantId,
      schoolId,
      applicationInstanceId: config.applicationInstanceId,
      periodCode,
      batchNumber,
      title: input.title?.trim() || `${periodCode} Staff Payroll${input.isSupplementary ? ' (Supplementary)' : ''}`,
      currencyCode: config.currencyCode,
      governanceModeSnapshot: config.governanceMode,
      finalizingAuthorityRoleSnapshot: config.finalizingAuthorityRole,
      status: 'DRAFT',
      isSupplementary: Boolean(input.isSupplementary),
      adjustsBatchId: input.adjustsBatchId ?? null,
      selectedPspProvider: input.selectedPspProvider ?? config.defaultPspProvider ?? null,
      employeeCount: 0,
      totalBasicMinor: 0,
      totalAllowancesMinor: 0,
      totalGrossMinor: 0,
      totalEmployeeDeductionsMinor: 0,
      totalEmployerContributionsMinor: 0,
      totalNetMinor: 0,
      validationWarnings: [],
      preparedBy: actor.userId,
      preparedByRole: actorRole,
      reviewedBy: null,
      reviewedAt: null,
      submittedBy: null,
      submittedAt: null,
      approvedBy: null,
      approvedAt: null,
      finalizedBy: null,
      finalizedByRole: null,
      finalizedAt: null,
      sameActorFinalized: false,
      paymentAuthorizedBy: null,
      paymentAuthorizedByRole: null,
      paymentAuthorizedAt: null,
      paymentInitiatedBy: null,
      paymentInitiatedAt: null,
      rejectionReason: null,
      version: 1,
      createdAt: now,
      updatedAt: now
    };

    const saved = await this.repository.saveBatch(principal, batch);
    await this.audit(principal, schoolId, actor, 'payroll.batch.created', 'payroll_batch', saved.id, {
      periodCode: saved.periodCode,
      batchNumber: saved.batchNumber,
      governanceMode: saved.governanceModeSnapshot
    });
    return saved;
  }

  async calculatePayrollBatch(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string,
    batchId: string,
    options?: { readonly employeeProfileIds?: readonly string[] }
  ): Promise<{ readonly batch: PayrollBatchRecord; readonly lineItems: readonly PayrollLineItemRecord[] }> {
    assertPerm(actor, PERMISSIONS.payrollPrepare);
    this.assertSchoolScope(principal, schoolId);
    const config = await this.requireActiveConfig(principal, schoolId);
    const batch = await this.requireBatch(principal, schoolId, batchId);

    if (FINALIZED_OR_LATER_STATUSES.has(batch.status)) {
      throw new StaffPayrollError(
        'BATCH_IMMUTABLE',
        'Finalized payroll batches cannot be recalculated; create a supplementary or adjustment batch instead.',
        409
      );
    }
    if (!['DRAFT', 'CALCULATED', 'REVIEWED', 'REJECTED'].includes(batch.status)) {
      throw new StaffPayrollError(
        'INVALID_BATCH_STATE',
        `Cannot recalculate payroll batch while in status '${batch.status}'.`,
        409
      );
    }

    const allProfiles = await this.repository.listEmployeeProfiles(principal, schoolId);
    const targetProfiles = options?.employeeProfileIds?.length
      ? allProfiles.filter(p => options.employeeProfileIds!.includes(p.id))
      : allProfiles;

    const batchWarnings: PayrollValidationWarning[] = [];
    const seenHrIds = new Set<string>();
    const lineItems: PayrollLineItemRecord[] = [];

    for (const profile of targetProfiles) {
      if (!profile.payrollEligible || !['active', 'newly_appointed'].includes(profile.employmentStatus)) {
        batchWarnings.push({
          code: 'EXCLUDED_INELIGIBLE_STAFF',
          severity: 'warning',
          employeeProfileId: profile.id,
          message: `${profile.displayName} (${profile.employmentStatus}) excluded from payroll run.`
        });
        continue;
      }

      if (seenHrIds.has(profile.hrEmployeeId)) {
        batchWarnings.push({
          code: 'DUPLICATE_EMPLOYEE_SKIPPED',
          severity: 'blocking',
          employeeProfileId: profile.id,
          message: `Duplicate employee HR reference detected for ${profile.displayName}.`
        });
        continue;
      }
      seenHrIds.add(profile.hrEmployeeId);

      const lineWarnings: PayrollValidationWarning[] = [];
      if (profile.basicSalaryMinor <= 0) {
        lineWarnings.push({
          code: 'ZERO_BASIC_SALARY',
          severity: 'warning',
          employeeProfileId: profile.id,
          message: `${profile.displayName} has zero basic salary configured.`
        });
      }
      if (!profile.bankCode || !profile.accountNumberMasked) {
        lineWarnings.push({
          code: 'MISSING_BANK_ACCOUNT',
          severity: 'warning',
          employeeProfileId: profile.id,
          message: `${profile.displayName} is missing payout bank account details.`
        });
      }

      const empAllowances = (await this.repository.listAllowances(principal, schoolId, profile.id)).filter(
        a =>
          a.active &&
          (a.recurrence === 'recurring' || a.appliesToPeriod === batch.periodCode)
      );

      let allowancesTotalMinor = 0;
      let additionalEarningsMinor = 0;
      let taxableAllowancesMinor = 0;
      let pensionableAllowancesMinor = 0;
      const allowancesBreakdown: PayrollBreakdownItem[] = [];

      for (const a of empAllowances) {
        const computed =
          a.calculationMode === 'percentage_of_basic'
            ? Math.round((profile.basicSalaryMinor * a.percentageBps) / 10_000)
            : a.amountMinor;
        if (computed <= 0) continue;

        if (a.recurrence === 'one_time' || a.categoryKind === 'bonus' || a.categoryKind === 'overtime') {
          additionalEarningsMinor += computed;
        } else {
          allowancesTotalMinor += computed;
        }
        if (a.taxable) taxableAllowancesMinor += computed;
        if (a.pensionable) pensionableAllowancesMinor += computed;

        allowancesBreakdown.push({
          code: a.categoryCode,
          label: a.label,
          kind: a.categoryKind,
          amountMinor: computed,
          taxable: a.taxable
        });
      }

      const grossPayMinor =
        profile.basicSalaryMinor + allowancesTotalMinor + additionalEarningsMinor;

      const statutory = calculateStatutoryDeductions({
        payFrequency: profile.payFrequency,
        basicSalaryMinor: profile.basicSalaryMinor,
        taxableAllowancesMinor,
        pensionableAllowancesMinor,
        additionalTaxableEarningsMinor: 0,
        payeEnabled: config.payeEnabled,
        payeExempt: profile.payeExempt,
        payeRules: config.payeRules,
        pensionEnabled: config.pensionEnabled,
        pensionEnrolled: profile.pensionEnrolled,
        pensionEmployeeRateBps: config.pensionEmployeeRateBps,
        pensionEmployerRateBps: config.pensionEmployerRateBps
      });

      const empDeductions = (await this.repository.listDeductions(principal, schoolId, profile.id)).filter(
        d =>
          d.active &&
          (d.recurrence === 'recurring' || d.appliesToPeriod === batch.periodCode)
      );

      let otherEmployeeDeductionsMinor = 0;
      let otherEmployerContributionsMinor = 0;
      const deductionsBreakdown: PayrollBreakdownItem[] = [];

      if (statutory.payeTaxMinor > 0) {
        deductionsBreakdown.push({
          code: 'PAYE',
          label: `PAYE Income Tax (${config.taxJurisdiction})`,
          kind: 'statutory_tax',
          amountMinor: statutory.payeTaxMinor,
          borneBy: 'employee'
        });
      }
      if (statutory.pensionEmployeeMinor > 0) {
        deductionsBreakdown.push({
          code: 'PENSION_EMP',
          label: `Employee Pension (${(config.pensionEmployeeRateBps / 100).toFixed(1)}%)`,
          kind: 'statutory_pension_employee',
          amountMinor: statutory.pensionEmployeeMinor,
          borneBy: 'employee'
        });
      }
      if (statutory.pensionEmployerMinor > 0) {
        deductionsBreakdown.push({
          code: 'PENSION_EMPR',
          label: `Employer Pension (${(config.pensionEmployerRateBps / 100).toFixed(1)}%)`,
          kind: 'statutory_pension_employer',
          amountMinor: statutory.pensionEmployerMinor,
          borneBy: 'employer'
        });
      }

      for (const d of empDeductions) {
        let computed =
          d.calculationMode === 'percentage_of_basic'
            ? Math.round((profile.basicSalaryMinor * d.percentageBps) / 10_000)
            : d.calculationMode === 'percentage_of_gross'
              ? Math.round((grossPayMinor * d.percentageBps) / 10_000)
              : d.amountMinor;
        if (d.remainingBalanceMinor !== null) {
          computed = Math.min(computed, d.remainingBalanceMinor);
        }
        if (computed <= 0) continue;

        if (d.borneBy === 'employer') {
          otherEmployerContributionsMinor += computed;
        } else {
          otherEmployeeDeductionsMinor += computed;
        }
        deductionsBreakdown.push({
          code: d.categoryCode,
          label: d.label,
          kind: d.deductionKind,
          amountMinor: computed,
          borneBy: d.borneBy
        });
      }

      const totalEmployeeDeductionsMinor =
        statutory.payeTaxMinor + statutory.pensionEmployeeMinor + otherEmployeeDeductionsMinor;
      const totalEmployerContributionsMinor =
        statutory.pensionEmployerMinor + otherEmployerContributionsMinor;

      if (totalEmployeeDeductionsMinor > grossPayMinor) {
        throw new StaffPayrollError(
          'DEDUCTIONS_EXCEED_GROSS',
          `Employee deductions (${totalEmployeeDeductionsMinor}) exceed gross pay (${grossPayMinor}) for ${profile.displayName}.`,
          422
        );
      }

      const netPayMinor = grossPayMinor - totalEmployeeDeductionsMinor;

      lineItems.push({
        id: newPayrollUuid(),
        tenantId: principal.tenantId,
        schoolId,
        payrollBatchId: batch.id,
        employeeProfileId: profile.id,
        hrEmployeeId: profile.hrEmployeeId,
        csuid: profile.csuid,
        staffNumber: profile.staffNumber,
        employeeName: profile.displayName,
        staffCategory: profile.staffCategory,
        employmentStatusSnapshot: profile.employmentStatus,
        basicSalaryMinor: profile.basicSalaryMinor,
        allowancesTotalMinor,
        additionalEarningsMinor,
        grossPayMinor,
        payeTaxMinor: statutory.payeTaxMinor,
        pensionEmployeeMinor: statutory.pensionEmployeeMinor,
        pensionEmployerMinor: statutory.pensionEmployerMinor,
        otherEmployeeDeductionsMinor,
        totalEmployeeDeductionsMinor,
        totalEmployerContributionsMinor,
        netPayMinor,
        allowancesBreakdown,
        deductionsBreakdown,
        validationWarnings: lineWarnings,
        bankCodeSnapshot: profile.bankCode,
        bankNameSnapshot: profile.bankName,
        accountNameSnapshot: profile.accountName,
        accountNumberMaskedSnapshot: profile.accountNumberMasked
      });

      batchWarnings.push(...lineWarnings);
    }

    if (lineItems.length === 0) {
      throw new StaffPayrollError(
        'NO_ELIGIBLE_EMPLOYEES',
        'No payroll-eligible active staff found to calculate this payroll batch.',
        422
      );
    }

    await this.repository.replaceDraftBatchLineItems(principal, schoolId, batch.id, lineItems);

    const now = new Date().toISOString();
    const updatedBatch: PayrollBatchRecord = {
      ...batch,
      status: 'CALCULATED',
      employeeCount: lineItems.length,
      totalBasicMinor: lineItems.reduce((s, l) => s + l.basicSalaryMinor, 0),
      totalAllowancesMinor: lineItems.reduce(
        (s, l) => s + l.allowancesTotalMinor + l.additionalEarningsMinor,
        0
      ),
      totalGrossMinor: lineItems.reduce((s, l) => s + l.grossPayMinor, 0),
      totalEmployeeDeductionsMinor: lineItems.reduce((s, l) => s + l.totalEmployeeDeductionsMinor, 0),
      totalEmployerContributionsMinor: lineItems.reduce(
        (s, l) => s + l.totalEmployerContributionsMinor,
        0
      ),
      totalNetMinor: lineItems.reduce((s, l) => s + l.netPayMinor, 0),
      validationWarnings: batchWarnings,
      rejectionReason: null,
      version: batch.version + 1,
      updatedAt: now
    };

    const saved = await this.repository.saveBatch(principal, updatedBatch);
    await this.repository.appendApproval(principal, {
      id: newPayrollUuid(),
      tenantId: principal.tenantId,
      schoolId,
      payrollBatchId: saved.id,
      action: 'calculated',
      actorUserId: actor.userId,
      actorRole: resolvePrimaryRole(actor),
      governanceMode: saved.governanceModeSnapshot,
      sameActorFinalized: false,
      reason: null,
      createdAt: now
    });
    await this.audit(principal, schoolId, actor, 'payroll.batch.calculated', 'payroll_batch', saved.id, {
      employeeCount: saved.employeeCount,
      warningsCount: saved.validationWarnings.length
    });
    return { batch: saved, lineItems };
  }

  async reviewPayrollBatch(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string,
    batchId: string
  ): Promise<PayrollBatchRecord> {
    assertPerm(actor, PERMISSIONS.payrollReview);
    this.assertSchoolScope(principal, schoolId);
    await this.requireActiveConfig(principal, schoolId);
    const batch = await this.requireBatch(principal, schoolId, batchId);

    if (batch.status !== 'CALCULATED') {
      throw new StaffPayrollError(
        'INVALID_STATE_TRANSITION',
        `Payroll batch must be CALCULATED before review (current: ${batch.status}).`,
        409
      );
    }

    const now = new Date().toISOString();
    const saved = await this.repository.saveBatch(principal, {
      ...batch,
      status: 'REVIEWED',
      reviewedBy: actor.userId,
      reviewedAt: now,
      version: batch.version + 1,
      updatedAt: now
    });
    await this.repository.appendApproval(principal, {
      id: newPayrollUuid(),
      tenantId: principal.tenantId,
      schoolId,
      payrollBatchId: saved.id,
      action: 'reviewed',
      actorUserId: actor.userId,
      actorRole: resolvePrimaryRole(actor),
      governanceMode: saved.governanceModeSnapshot,
      sameActorFinalized: false,
      reason: null,
      createdAt: now
    });
    return saved;
  }

  async submitPayrollBatch(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string,
    batchId: string
  ): Promise<PayrollBatchRecord> {
    assertPerm(actor, PERMISSIONS.payrollSubmit);
    this.assertSchoolScope(principal, schoolId);
    await this.requireActiveConfig(principal, schoolId);
    const batch = await this.requireBatch(principal, schoolId, batchId);

    if (!['CALCULATED', 'REVIEWED'].includes(batch.status)) {
      throw new StaffPayrollError(
        'INVALID_STATE_TRANSITION',
        `Payroll batch must be CALCULATED or REVIEWED before submission (current: ${batch.status}).`,
        409
      );
    }

    const now = new Date().toISOString();
    const saved = await this.repository.saveBatch(principal, {
      ...batch,
      status: 'AWAITING_FINAL_AUTHORIZATION',
      submittedBy: actor.userId,
      submittedAt: now,
      version: batch.version + 1,
      updatedAt: now
    });
    await this.repository.appendApproval(principal, {
      id: newPayrollUuid(),
      tenantId: principal.tenantId,
      schoolId,
      payrollBatchId: saved.id,
      action: 'submitted',
      actorUserId: actor.userId,
      actorRole: resolvePrimaryRole(actor),
      governanceMode: saved.governanceModeSnapshot,
      sameActorFinalized: false,
      reason: null,
      createdAt: now
    });
    await this.audit(principal, schoolId, actor, 'payroll.batch.submitted', 'payroll_batch', saved.id, {
      awaitingRole: saved.finalizingAuthorityRoleSnapshot
    });
    await this.notify({
      tenantId: principal.tenantId,
      schoolId,
      eventType: 'payroll.submitted',
      recipientRole: saved.finalizingAuthorityRoleSnapshot,
      title: `Payroll Batch ${saved.batchNumber} Awaiting Authorization`,
      message: `Payroll batch ${saved.batchNumber} for period ${saved.periodCode} (${saved.employeeCount} staff) has been submitted for your review and finalization.`,
      batchId: saved.id,
      periodCode: saved.periodCode
    });
    return saved;
  }

  private assertFinalizingAuthority(
    actor: AuthorizedPrincipal,
    batch: PayrollBatchRecord,
    actionLabel: string
  ): { readonly actorRole: string; readonly sameActorFinalized: boolean } {
    // HARD INVARIANT: School Bursar NEVER acquires finalization or payment authorization rights.
    if (
      hasAnyRole(actor, ['school_bursar', 'bursar']) &&
      !hasAnyRole(actor, ['proprietor', 'principal', 'principal_administrator'])
    ) {
      throw new StaffPayrollError(
        'BURSAR_FINALIZATION_PROHIBITED',
        `School Bursar cannot ${actionLabel}. Finalizing authority is '${batch.finalizingAuthorityRoleSnapshot}' under governance mode '${batch.governanceModeSnapshot}'.`,
        403
      );
    }

    if (batch.governanceModeSnapshot === 'bursar_proprietor') {
      if (!hasAnyRole(actor, ['proprietor'])) {
        throw new StaffPayrollError(
          'FINALIZING_AUTHORITY_REQUIRED',
          `Governance Mode A (Bursar -> Proprietor) requires the Proprietor to ${actionLabel}.`,
          403
        );
      }
      if (batch.preparedBy === actor.userId || batch.submittedBy === actor.userId) {
        throw new StaffPayrollError(
          'SEPARATION_OF_DUTIES_VIOLATION',
          `Governance Mode A requires separation between preparer/submitter and finalizing Proprietor.`,
          403
        );
      }
      return { actorRole: 'proprietor', sameActorFinalized: false };
    }

    if (batch.governanceModeSnapshot === 'bursar_principal') {
      if (!hasAnyRole(actor, ['principal', 'principal_administrator'])) {
        throw new StaffPayrollError(
          'FINALIZING_AUTHORITY_REQUIRED',
          `Governance Mode B (Bursar -> Principal) requires the Principal to ${actionLabel}.`,
          403
        );
      }
      if (batch.preparedBy === actor.userId || batch.submittedBy === actor.userId) {
        throw new StaffPayrollError(
          'SEPARATION_OF_DUTIES_VIOLATION',
          `Governance Mode B requires separation between Bursar preparer/submitter and finalizing Principal.`,
          403
        );
      }
      return { actorRole: 'principal', sameActorFinalized: false };
    }

    // MODE C: principal_only (small schools without separate bursar or proprietor)
    if (!hasAnyRole(actor, ['principal', 'principal_administrator'])) {
      throw new StaffPayrollError(
        'FINALIZING_AUTHORITY_REQUIRED',
        `Governance Mode C (Principal-Only) requires the Principal to ${actionLabel}.`,
        403
      );
    }
    return {
      actorRole: 'principal',
      sameActorFinalized: batch.preparedBy === actor.userId
    };
  }

  async rejectPayrollBatch(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string,
    batchId: string,
    reason: string
  ): Promise<PayrollBatchRecord> {
    assertPerm(actor, PERMISSIONS.payrollReview);
    this.assertSchoolScope(principal, schoolId);
    await this.requireActiveConfig(principal, schoolId);
    const batch = await this.requireBatch(principal, schoolId, batchId);

    if (!['SUBMITTED', 'AWAITING_FINAL_AUTHORIZATION', 'REVIEWED', 'APPROVED'].includes(batch.status)) {
      throw new StaffPayrollError(
        'INVALID_STATE_TRANSITION',
        `Cannot reject payroll batch in status '${batch.status}'.`,
        409
      );
    }
    if (!reason || !reason.trim()) {
      throw new StaffPayrollError('REJECTION_REASON_REQUIRED', 'A rejection reason is required.', 400);
    }

    const { actorRole } = this.assertFinalizingAuthority(actor, batch, 'reject this payroll batch');
    const now = new Date().toISOString();
    const saved = await this.repository.saveBatch(principal, {
      ...batch,
      status: 'REJECTED',
      rejectionReason: reason.trim(),
      version: batch.version + 1,
      updatedAt: now
    });
    await this.repository.appendApproval(principal, {
      id: newPayrollUuid(),
      tenantId: principal.tenantId,
      schoolId,
      payrollBatchId: saved.id,
      action: 'rejected',
      actorUserId: actor.userId,
      actorRole,
      governanceMode: saved.governanceModeSnapshot,
      sameActorFinalized: false,
      reason: reason.trim(),
      createdAt: now
    });
    await this.audit(principal, schoolId, actor, 'payroll.batch.rejected', 'payroll_batch', saved.id, {
      reason: reason.trim()
    });
    await this.notify({
      tenantId: principal.tenantId,
      schoolId,
      eventType: 'payroll.rejected',
      recipientUserIds: [saved.preparedBy],
      title: `Payroll Batch ${saved.batchNumber} Returned for Revision`,
      message: `Payroll batch ${saved.batchNumber} (${saved.periodCode}) was returned for correction.`,
      batchId: saved.id,
      periodCode: saved.periodCode
    });
    return saved;
  }

  async approveAndFinalizePayrollBatch(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string,
    batchId: string
  ): Promise<{
    readonly batch: PayrollBatchRecord;
    readonly payslipsIssued: number;
    readonly f20Event: PayrollF20AccountingEventRecord | null;
  }> {
    assertPerm(actor, PERMISSIONS.payrollFinalize);
    this.assertSchoolScope(principal, schoolId);
    const config = await this.requireActiveConfig(principal, schoolId);
    const batch = await this.requireBatch(principal, schoolId, batchId);

    const allowedSourceStatuses: readonly PayrollBatchStatus[] =
      batch.governanceModeSnapshot === 'principal_only'
        ? ['CALCULATED', 'REVIEWED', 'SUBMITTED', 'AWAITING_FINAL_AUTHORIZATION', 'APPROVED']
        : ['SUBMITTED', 'AWAITING_FINAL_AUTHORIZATION', 'APPROVED'];

    if (!allowedSourceStatuses.includes(batch.status)) {
      throw new StaffPayrollError(
        'INVALID_STATE_TRANSITION',
        `Payroll batch in status '${batch.status}' cannot be finalized.`,
        409
      );
    }

    const { actorRole, sameActorFinalized } = this.assertFinalizingAuthority(
      actor,
      batch,
      'approve and finalize this payroll batch'
    );

    const lineItems = await this.repository.listBatchLineItems(principal, schoolId, batch.id);
    if (lineItems.length === 0) {
      throw new StaffPayrollError('EMPTY_PAYROLL_BATCH', 'Cannot finalize a payroll batch with zero line items.', 422);
    }

    const now = new Date().toISOString();
    const saved = await this.repository.saveBatch(principal, {
      ...batch,
      status: 'FINALIZED',
      approvedBy: batch.approvedBy ?? actor.userId,
      approvedAt: batch.approvedAt ?? now,
      finalizedBy: actor.userId,
      finalizedByRole: actorRole,
      finalizedAt: now,
      sameActorFinalized,
      version: batch.version + 1,
      updatedAt: now
    });

    await this.repository.appendApproval(principal, {
      id: newPayrollUuid(),
      tenantId: principal.tenantId,
      schoolId,
      payrollBatchId: saved.id,
      action: 'finalized',
      actorUserId: actor.userId,
      actorRole,
      governanceMode: saved.governanceModeSnapshot,
      sameActorFinalized,
      reason: sameActorFinalized ? 'Mode C Principal-Only explicit self-finalization' : null,
      createdAt: now
    });

    // Issue immutable employee-scoped payslips (status starts at 'pending' — NOT 'paid')
    const profiles = await this.repository.listEmployeeProfiles(principal, schoolId);
    const profileById = new Map(profiles.map(p => [p.id, p]));
    let payslipsIssued = 0;

    for (const line of lineItems) {
      const profile = profileById.get(line.employeeProfileId);
      const payslip: PayrollPayslipRecord = {
        id: newPayrollUuid(),
        tenantId: principal.tenantId,
        schoolId,
        payrollBatchId: saved.id,
        payrollLineItemId: line.id,
        employeeProfileId: line.employeeProfileId,
        hrEmployeeId: line.hrEmployeeId,
        csuid: line.csuid ?? profile?.csuid ?? null,
        userId: profile?.userId ?? null,
        periodCode: saved.periodCode,
        payslipNumber: `PS-${saved.periodCode}-${line.staffNumber}-${saved.batchNumber.slice(-6)}`,
        currencyCode: saved.currencyCode,
        basicSalaryMinor: line.basicSalaryMinor,
        allowancesTotalMinor: line.allowancesTotalMinor,
        additionalEarningsMinor: line.additionalEarningsMinor,
        grossPayMinor: line.grossPayMinor,
        totalEmployeeDeductionsMinor: line.totalEmployeeDeductionsMinor,
        totalEmployerContributionsMinor: line.totalEmployerContributionsMinor,
        netPayMinor: line.netPayMinor,
        allowancesBreakdown: line.allowancesBreakdown,
        deductionsBreakdown: line.deductionsBreakdown,
        paymentStatus: 'pending',
        verifiedPaymentReference: null,
        paidAt: null,
        issuedAt: now
      };
      await this.repository.upsertPayslip(principal, payslip);
      payslipsIssued += 1;
    }

    // Post idempotent payroll accrual into F20 School Finance (or preserve retryable outbox if F20 unavailable)
    let f20Event: PayrollF20AccountingEventRecord | null = null;
    if (config.f20AutoPostEnabled) {
      f20Event = await this.postBatchAccrualToF20(principal, actor, saved);
    }

    await this.audit(principal, schoolId, actor, 'payroll.batch.finalized', 'payroll_batch', saved.id, {
      governanceMode: saved.governanceModeSnapshot,
      finalizedByRole: actorRole,
      sameActorFinalized,
      payslipsIssued,
      f20Status: f20Event?.status ?? 'skipped'
    });

    await this.notify({
      tenantId: principal.tenantId,
      schoolId,
      eventType: 'payroll.finalized',
      recipientUserIds: [saved.preparedBy],
      title: `Payroll Batch ${saved.batchNumber} Finalized`,
      message: `Payroll batch ${saved.batchNumber} for ${saved.periodCode} has been finalized and locked.`,
      batchId: saved.id,
      periodCode: saved.periodCode
    });

    return { batch: saved, payslipsIssued, f20Event };
  }

  private async postBatchAccrualToF20(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    batch: PayrollBatchRecord
  ): Promise<PayrollF20AccountingEventRecord> {
    const idempotencyKey = `f21:accrual:${batch.id}`;
    const existing = (
      await this.repository.listF20AccountingEvents(principal, batch.schoolId, batch.id)
    ).find(e => e.idempotencyKey === idempotencyKey);

    if (existing?.status === 'posted' && existing.f20JournalEntryId) {
      return existing;
    }

    const lines = buildPayrollAccrualJournalLines(batch);
    const totalEmployerCostMinor =
      batch.totalGrossMinor + batch.totalEmployerContributionsMinor;

    const dispatch = await dispatchToF20Accounting(this.f20Port, {
      tenantId: principal.tenantId,
      schoolId: batch.schoolId,
      idempotencyKey,
      sourceType: 'payroll',
      sourceReferenceId: batch.id,
      entryDate: new Date().toISOString().slice(0, 10),
      description: `F21 Payroll Accrual — ${batch.batchNumber} (${batch.periodCode})`,
      currencyCode: batch.currencyCode,
      postedBy: actor.userId,
      lines
    });

    const now = new Date().toISOString();
    return this.repository.upsertF20AccountingEvent(principal, {
      id: existing?.id ?? newPayrollUuid(),
      tenantId: principal.tenantId,
      schoolId: batch.schoolId,
      payrollBatchId: batch.id,
      eventType: 'payroll_accrual',
      idempotencyKey,
      amountMinor: totalEmployerCostMinor,
      currencyCode: batch.currencyCode,
      status: dispatch.status,
      f20JournalEntryId: dispatch.f20JournalEntryId,
      retryCount: (existing?.retryCount ?? 0) + (dispatch.status === 'posted' ? 0 : 1),
      lastError: dispatch.lastError,
      postedAt: dispatch.postedAt,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now
    });
  }

  async postPayrollReversalToF20(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string,
    batchId: string,
    reason: string
  ): Promise<PayrollF20AccountingEventRecord> {
    assertPerm(actor, PERMISSIONS.payrollFinalize);
    this.assertSchoolScope(principal, schoolId);
    const batch = await this.requireBatch(principal, schoolId, batchId);
    if (!FINALIZED_OR_LATER_STATUSES.has(batch.status)) {
      throw new StaffPayrollError('BATCH_NOT_FINALIZED', 'Only finalized payroll batches require accounting reversal.', 409);
    }

    const idempotencyKey = `f21:reversal:${batch.id}`;
    const existing = (
      await this.repository.listF20AccountingEvents(principal, schoolId, batch.id)
    ).find(e => e.idempotencyKey === idempotencyKey);
    if (existing?.status === 'posted') return existing;

    const lines = buildPayrollReversalJournalLines(batch, reason);
    const dispatch = await dispatchToF20Accounting(this.f20Port, {
      tenantId: principal.tenantId,
      schoolId,
      idempotencyKey,
      sourceType: 'payroll',
      sourceReferenceId: `${batch.id}:reversal`,
      entryDate: new Date().toISOString().slice(0, 10),
      description: `F21 Payroll Reversal — ${batch.batchNumber} (${reason})`,
      currencyCode: batch.currencyCode,
      postedBy: actor.userId,
      lines
    });

    const now = new Date().toISOString();
    const saved = await this.repository.upsertF20AccountingEvent(principal, {
      id: existing?.id ?? newPayrollUuid(),
      tenantId: principal.tenantId,
      schoolId,
      payrollBatchId: batch.id,
      eventType: 'payroll_reversal',
      idempotencyKey,
      amountMinor: batch.totalGrossMinor + batch.totalEmployerContributionsMinor,
      currencyCode: batch.currencyCode,
      status: dispatch.status,
      f20JournalEntryId: dispatch.f20JournalEntryId,
      retryCount: (existing?.retryCount ?? 0) + (dispatch.status === 'posted' ? 0 : 1),
      lastError: dispatch.lastError,
      postedAt: dispatch.postedAt,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now
    });
    await this.audit(principal, schoolId, actor, 'payroll.f20.reversal_recorded', 'payroll_batch', batch.id, {
      reason,
      f20Status: saved.status
    });
    return saved;
  }

  async retryPendingF20Events(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string
  ): Promise<readonly PayrollF20AccountingEventRecord[]> {
    assertPerm(actor, PERMISSIONS.payrollReconcile);
    this.assertSchoolScope(principal, schoolId);

    const events = await this.repository.listF20AccountingEvents(principal, schoolId);
    const results: PayrollF20AccountingEventRecord[] = [];

    for (const evt of events) {
      if (evt.status === 'posted') {
        results.push(evt);
        continue;
      }
      const batch = await this.repository.getBatch(principal, schoolId, evt.payrollBatchId);
      if (!batch) continue;

      if (evt.eventType === 'payroll_accrual') {
        results.push(await this.postBatchAccrualToF20(principal, actor, batch));
      } else if (evt.eventType === 'salary_disbursement') {
        const instructions = await this.repository.listBatchPaymentInstructions(
          principal,
          schoolId,
          batch.id
        );
        const instructionId = evt.idempotencyKey.split(':').pop();
        const instr = instructions.find(i => i.id === instructionId);
        if (instr) {
          results.push(await this.postDisbursementToF20(principal, actor, batch, instr));
        }
      }
    }
    return results;
  }

  // =========================================================================
  // 4. PAYMENT AUTHORIZATION, PSP EXECUTION, VERIFY-BEFORE-RETRY & RECONCILIATION
  // =========================================================================

  async authorizePayrollPayment(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string,
    batchId: string,
    input?: { readonly selectedPspProvider?: PayrollPspProviderCode }
  ): Promise<PayrollBatchRecord> {
    assertPerm(actor, PERMISSIONS.payrollPaymentAuthorize);
    this.assertSchoolScope(principal, schoolId);
    const config = await this.requireActiveConfig(principal, schoolId);
    const batch = await this.requireBatch(principal, schoolId, batchId);

    if (batch.status !== 'FINALIZED') {
      throw new StaffPayrollError(
        'BATCH_NOT_FINALIZED',
        `Payroll batch must be FINALIZED before payment can be authorized (current: ${batch.status}).`,
        409
      );
    }

    const { actorRole } = this.assertFinalizingAuthority(
      actor,
      batch,
      'authorize salary payment disbursement'
    );

    const eligiblePsps = await this.pspService.discoverEligibleSchoolPsps(principal.tenantId, schoolId);
    const readyPsps = eligiblePsps.filter(p => p.eligibleForPayrollDisbursement);
    if (readyPsps.length === 0) {
      throw new StaffPayrollError(
        'NO_ELIGIBLE_SCHOOL_PSP',
        'Cannot authorize salary payment: no active eligible PSP is configured for this school instance. Configure and verify a school PSP first.',
        422
      );
    }

    const chosenProvider =
      input?.selectedPspProvider ?? batch.selectedPspProvider ?? config.defaultPspProvider ?? null;
    if (!chosenProvider) {
      throw new StaffPayrollError(
        'PSP_SELECTION_REQUIRED',
        'Select an eligible school PSP provider before authorizing salary payment.',
        400
      );
    }

    const chosen = readyPsps.find(p => p.providerCode === chosenProvider);
    if (!chosen) {
      const ineligible = eligiblePsps.find(p => p.providerCode === chosenProvider);
      throw new StaffPayrollError(
        'PSP_NOT_ELIGIBLE',
        ineligible?.ineligibilityReason ||
          `Selected PSP '${chosenProvider}' is not configured and eligible for payroll disbursement in this school.`,
        422
      );
    }

    const now = new Date().toISOString();
    const saved = await this.repository.saveBatch(principal, {
      ...batch,
      status: 'PAYMENT_AUTHORIZED',
      selectedPspProvider: chosen.providerCode,
      paymentAuthorizedBy: actor.userId,
      paymentAuthorizedByRole: actorRole,
      paymentAuthorizedAt: now,
      version: batch.version + 1,
      updatedAt: now
    });

    await this.repository.appendApproval(principal, {
      id: newPayrollUuid(),
      tenantId: principal.tenantId,
      schoolId,
      payrollBatchId: saved.id,
      action: 'payment_authorized',
      actorUserId: actor.userId,
      actorRole,
      governanceMode: saved.governanceModeSnapshot,
      sameActorFinalized: saved.sameActorFinalized,
      reason: `Authorized for disbursement via ${chosen.displayName}`,
      createdAt: now
    });

    // Update employee payslip status to 'authorized' (still NOT 'paid')
    const payslips = await this.repository.listBatchPayslips(principal, schoolId, saved.id);
    for (const ps of payslips) {
      await this.repository.upsertPayslip(principal, { ...ps, paymentStatus: 'authorized' });
    }

    await this.audit(principal, schoolId, actor, 'payroll.payment.authorized', 'payroll_batch', saved.id, {
      pspProvider: chosen.providerCode,
      authorizedByRole: actorRole
    });
    await this.notify({
      tenantId: principal.tenantId,
      schoolId,
      eventType: 'payroll.payment.authorized',
      recipientUserIds: [saved.preparedBy],
      title: `Payroll Batch ${saved.batchNumber} Payment Authorized`,
      message: `Disbursement via ${chosen.displayName} has been authorized for payroll batch ${saved.batchNumber}.`,
      batchId: saved.id,
      periodCode: saved.periodCode
    });

    return saved;
  }

  async initiatePayrollPayment(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string,
    batchId: string,
    correlationId = newPayrollUuid()
  ): Promise<{
    readonly batch: PayrollBatchRecord;
    readonly instructions: readonly PayrollPaymentInstructionRecord[];
    readonly idempotentReplay: boolean;
  }> {
    assertPerm(actor, PERMISSIONS.payrollPaymentInitiate);
    this.assertSchoolScope(principal, schoolId);
    await this.requireActiveConfig(principal, schoolId);
    const batch = await this.requireBatch(principal, schoolId, batchId);

    if (batch.status !== 'PAYMENT_AUTHORIZED') {
      // Idempotent protection against double initiation
      const existingInstructions = await this.repository.listBatchPaymentInstructions(
        principal,
        schoolId,
        batch.id
      );
      if (
        ['PAYMENT_INITIATED', 'PROCESSING', 'PAID', 'PARTIALLY_PAID', 'RECONCILIATION_REQUIRED'].includes(
          batch.status
        ) &&
        existingInstructions.length > 0
      ) {
        return {
          batch,
          instructions: existingInstructions,
          idempotentReplay: true
        };
      }
      throw new StaffPayrollError(
        'PAYMENT_NOT_AUTHORIZED',
        `Payroll batch must be PAYMENT_AUTHORIZED before initiating disbursement (current: ${batch.status}).`,
        409
      );
    }

    if (!batch.selectedPspProvider) {
      throw new StaffPayrollError('PSP_SELECTION_REQUIRED', 'No authorized PSP selected on batch.', 422);
    }

    const lineItems = await this.repository.listBatchLineItems(principal, schoolId, batch.id);
    const eligiblePsps = await this.pspService.discoverEligibleSchoolPsps(principal.tenantId, schoolId);
    const provider = eligiblePsps.find(
      p => p.providerCode === batch.selectedPspProvider && p.eligibleForPayrollDisbursement
    );
    if (!provider) {
      // NEVER silently substitute another PSP!
      throw new StaffPayrollError(
        'AUTHORIZED_PSP_UNAVAILABLE',
        `Authorized PSP '${batch.selectedPspProvider}' is no longer active/eligible. Silent substitution to another PSP is prohibited.`,
        422
      );
    }

    const now = new Date().toISOString();
    const disbursementMode = this.pspService.resolveDisbursementMode(provider, lineItems.length);
    const createdInstructions: PayrollPaymentInstructionRecord[] = [];
    const transferRequests: DisbursementTransferRequest[] = [];

    for (const line of lineItems) {
      if (line.netPayMinor <= 0) continue;
      const idempotencyKey = `F21-${batch.id.slice(0, 8)}-${line.id.slice(0, 8)}-A1`;
      const existingByKey = await this.repository.findPaymentInstructionByIdempotencyKey(
        principal,
        idempotencyKey
      );
      if (existingByKey) {
        createdInstructions.push(existingByKey);
        continue;
      }

      const instruction = await this.repository.createPaymentInstruction(principal, {
        id: newPayrollUuid(),
        tenantId: principal.tenantId,
        schoolId,
        payrollBatchId: batch.id,
        payrollLineItemId: line.id,
        employeeProfileId: line.employeeProfileId,
        employeeName: line.employeeName,
        idempotencyKey,
        pspProvider: provider.providerCode,
        disbursementMode,
        amountMinor: line.netPayMinor,
        currencyCode: batch.currencyCode,
        status: 'authorized',
        providerReference: null,
        providerTransferCode: null,
        providerStatusRaw: null,
        providerVerified: false,
        verificationCheckedAt: null,
        attemptCount: 1,
        parentInstructionId: null,
        authorizedBy: batch.paymentAuthorizedBy,
        initiatedBy: actor.userId,
        initiatedAt: now,
        settledAt: null,
        failureCode: null,
        failureReason: null,
        createdAt: now,
        updatedAt: now
      });
      createdInstructions.push(instruction);

      const profile = await this.repository.getEmployeeProfile(
        principal,
        schoolId,
        line.employeeProfileId
      );
      const accountNumber = await this.repository.getEmployeeDecryptedBankAccount(
        principal,
        schoolId,
        line.employeeProfileId
      );
      transferRequests.push({
        tenantId: principal.tenantId,
        schoolId,
        providerCode: provider.providerCode,
        idempotencyKey,
        amountMinor: line.netPayMinor,
        currencyCode: batch.currencyCode,
        recipientCode: profile?.pspRecipientRefs?.[provider.providerCode] ?? null,
        bankCode: profile?.bankCode ?? null,
        accountNumber,
        accountName: profile?.accountName ?? line.employeeName,
        narration: `Salary ${batch.periodCode} ${batch.batchNumber}`,
        correlationId
      });
    }

    // Mark batch PAYMENT_INITIATED before contacting external PSP
    let workingBatch = await this.repository.saveBatch(principal, {
      ...batch,
      status: 'PAYMENT_INITIATED',
      paymentInitiatedBy: actor.userId,
      paymentInitiatedAt: now,
      version: batch.version + 1,
      updatedAt: now
    });

    const { outcomes } = await this.pspService.executeDisbursements(
      principal.tenantId,
      schoolId,
      provider.providerCode,
      transferRequests,
      correlationId
    );

    const updatedInstructions: PayrollPaymentInstructionRecord[] = [];
    for (const instr of createdInstructions) {
      const outcome = outcomes.get(instr.idempotencyKey);
      if (!outcome) {
        updatedInstructions.push(instr);
        continue;
      }
      const nextStatus: PayrollPaymentInstructionRecord['status'] =
        outcome.outcome === 'paid' && outcome.providerVerified
          ? 'paid'
          : outcome.outcome === 'failed'
            ? 'failed'
            : outcome.outcome === 'ambiguous_timeout'
              ? 'pending_verification'
              : 'processing';

      const updatedInstr = await this.repository.updatePaymentInstruction(principal, {
        ...instr,
        status: nextStatus,
        providerReference: outcome.providerReference,
        providerTransferCode: outcome.providerTransferCode,
        providerStatusRaw: outcome.providerStatusRaw,
        providerVerified: outcome.providerVerified,
        verificationCheckedAt: outcome.providerVerified ? new Date().toISOString() : null,
        settledAt: nextStatus === 'paid' ? new Date().toISOString() : null,
        failureCode: outcome.failureCode,
        failureReason: outcome.failureReason,
        updatedAt: new Date().toISOString()
      });
      updatedInstructions.push(updatedInstr);

      await this.syncPayslipPaymentStatus(principal, schoolId, workingBatch, updatedInstr);
      if (updatedInstr.status === 'paid' && updatedInstr.providerVerified) {
        await this.postDisbursementToF20(principal, actor, workingBatch, updatedInstr);
      }
    }

    workingBatch = await this.recomputeBatchPaymentStatus(principal, schoolId, workingBatch);
    await this.audit(principal, schoolId, actor, 'payroll.payment.initiated', 'payroll_batch', workingBatch.id, {
      pspProvider: provider.providerCode,
      disbursementMode,
      instructionCount: updatedInstructions.length,
      resultingStatus: workingBatch.status
    });

    if (workingBatch.status === 'PAID') {
      await this.notify({
        tenantId: principal.tenantId,
        schoolId,
        eventType: 'payroll.payment.completed',
        recipientUserIds: [workingBatch.preparedBy],
        title: `Payroll Batch ${workingBatch.batchNumber} Paid`,
        message: `All verified disbursements for payroll batch ${workingBatch.batchNumber} (${workingBatch.periodCode}) have completed.`,
        batchId: workingBatch.id,
        periodCode: workingBatch.periodCode
      });
    } else if (workingBatch.status === 'FAILED' || workingBatch.status === 'PARTIALLY_PAID' || workingBatch.status === 'RECONCILIATION_REQUIRED') {
      await this.notify({
        tenantId: principal.tenantId,
        schoolId,
        eventType: 'payroll.payment.failed',
        recipientUserIds: [workingBatch.preparedBy],
        title: `Payroll Batch ${workingBatch.batchNumber} Requires Attention`,
        message: `Payroll batch ${workingBatch.batchNumber} is in status ${workingBatch.status}. Review payment statuses and reconcile with the provider.`,
        batchId: workingBatch.id,
        periodCode: workingBatch.periodCode
      });
    }

    return {
      batch: workingBatch,
      instructions: updatedInstructions,
      idempotentReplay: false
    };
  }

  /**
   * Verifies transfer status with the actual PSP before allowing any retry or
   * marking an instruction as PAID. Required for `pending_verification`,
   * `reconciliation_required`, and `processing` instructions.
   */
  async verifyAndReconcileInstruction(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string,
    instructionId: string,
    correlationId = newPayrollUuid()
  ): Promise<{
    readonly instruction: PayrollPaymentInstructionRecord;
    readonly reconciliation: PayrollPaymentReconciliationRecord;
    readonly batch: PayrollBatchRecord;
  }> {
    assertPerm(actor, PERMISSIONS.payrollReconcile);
    this.assertSchoolScope(principal, schoolId);
    const instr = await this.repository.getPaymentInstruction(principal, schoolId, instructionId);
    if (!instr) {
      throw new StaffPayrollError('PAYMENT_INSTRUCTION_NOT_FOUND', 'Payment instruction not found.', 404);
    }
    const batch = await this.requireBatch(principal, schoolId, instr.payrollBatchId);

    const verification = await this.pspService.verifyInstructionStatus(
      principal.tenantId,
      schoolId,
      instr.pspProvider,
      {
        idempotencyKey: instr.idempotencyKey,
        providerReference: instr.providerReference,
        providerTransferCode: instr.providerTransferCode,
        correlationId
      }
    );

    const now = new Date().toISOString();
    let nextStatus = instr.status;
    let reconciliationStatus: PayrollPaymentReconciliationRecord['reconciliationStatus'] = 'still_processing';
    let failureReason = instr.failureReason;

    if (verification.outcome === 'paid' && verification.providerVerified) {
      if (
        verification.verifiedAmountMinor !== null &&
        verification.verifiedAmountMinor !== instr.amountMinor
      ) {
        nextStatus = 'reconciliation_required';
        reconciliationStatus = 'amount_mismatch';
        failureReason = `Provider amount (${verification.verifiedAmountMinor}) does not match expected (${instr.amountMinor}).`;
      } else {
        nextStatus = 'paid';
        reconciliationStatus = 'matched_paid';
        failureReason = null;
      }
    } else if (verification.outcome === 'failed' && verification.providerVerified) {
      nextStatus = 'failed';
      reconciliationStatus = 'confirmed_failed';
      failureReason = verification.failureReason ?? 'Confirmed failed at provider.';
    } else if (verification.outcome === 'processing') {
      nextStatus = 'processing';
      reconciliationStatus = 'still_processing';
    } else {
      nextStatus = 'reconciliation_required';
      reconciliationStatus = 'discrepancy_manual_review';
      failureReason = verification.failureReason ?? 'Provider verification inconclusive.';
    }

    const updatedInstr = await this.repository.updatePaymentInstruction(principal, {
      ...instr,
      status: nextStatus,
      providerReference: verification.providerReference ?? instr.providerReference,
      providerStatusRaw: verification.providerStatusRaw,
      providerVerified: verification.providerVerified,
      verificationCheckedAt: now,
      settledAt: nextStatus === 'paid' ? now : instr.settledAt,
      failureReason,
      updatedAt: now
    });

    const reconciliation = await this.repository.appendReconciliation(principal, {
      id: newPayrollUuid(),
      tenantId: principal.tenantId,
      schoolId,
      payrollBatchId: batch.id,
      paymentInstructionId: updatedInstr.id,
      pspProvider: updatedInstr.pspProvider,
      expectedAmountMinor: updatedInstr.amountMinor,
      verifiedProviderAmountMinor: verification.verifiedAmountMinor,
      providerReference: updatedInstr.providerReference,
      providerStatus: verification.providerStatusRaw,
      reconciliationStatus,
      notes: failureReason,
      reconciledBy: actor.userId,
      reconciledAt: now
    });

    await this.syncPayslipPaymentStatus(principal, schoolId, batch, updatedInstr);
    if (updatedInstr.status === 'paid' && updatedInstr.providerVerified) {
      await this.postDisbursementToF20(principal, actor, batch, updatedInstr);
    }

    const updatedBatch = await this.recomputeBatchPaymentStatus(principal, schoolId, batch);
    await this.audit(
      principal,
      schoolId,
      actor,
      'payroll.payment.reconciled',
      'payment_instruction',
      updatedInstr.id,
      { reconciliationStatus, resultingInstructionStatus: updatedInstr.status }
    );

    return { instruction: updatedInstr, reconciliation, batch: updatedBatch };
  }

  /**
   * Controlled retry of a VERIFIED FAILED payment instruction ONLY.
   * Strictly rejects retrying `paid`, `processing`, or unverified `pending_verification` /
   * `reconciliation_required` instructions to guarantee zero blind-retry double payments!
   */
  async retryFailedInstruction(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string,
    failedInstructionId: string,
    correlationId = newPayrollUuid()
  ): Promise<{
    readonly retryInstruction: PayrollPaymentInstructionRecord;
    readonly batch: PayrollBatchRecord;
  }> {
    assertPerm(actor, PERMISSIONS.payrollReconcile);
    this.assertSchoolScope(principal, schoolId);
    await this.requireActiveConfig(principal, schoolId);

    const prior = await this.repository.getPaymentInstruction(principal, schoolId, failedInstructionId);
    if (!prior) {
      throw new StaffPayrollError('PAYMENT_INSTRUCTION_NOT_FOUND', 'Payment instruction not found.', 404);
    }

    if (prior.status === 'pending_verification' || prior.status === 'reconciliation_required') {
      throw new StaffPayrollError(
        'VERIFICATION_REQUIRED_BEFORE_RETRY',
        'Cannot retry an ambiguous or timed-out payment before verifying its status with the PSP.',
        409
      );
    }
    if (prior.status === 'paid') {
      throw new StaffPayrollError(
        'DUPLICATE_PAYMENT_PREVENTED',
        'Payment instruction is already verified as PAID; retrying is prohibited.',
        409
      );
    }
    if (prior.status !== 'failed') {
      throw new StaffPayrollError(
        'RETRY_NOT_ALLOWED_IN_STATE',
        `Only verified FAILED instructions can be retried (current status: '${prior.status}').`,
        409
      );
    }

    const batch = await this.requireBatch(principal, schoolId, prior.payrollBatchId);
    // Ensure no other active/paid instruction already exists for this employee line item
    const batchInstructions = await this.repository.listBatchPaymentInstructions(
      principal,
      schoolId,
      batch.id
    );
    const activeForLine = batchInstructions.find(
      i =>
        i.payrollLineItemId === prior.payrollLineItemId &&
        ['prepared', 'authorized', 'submitted', 'processing', 'paid', 'pending_verification'].includes(
          i.status
        )
    );
    if (activeForLine) {
      throw new StaffPayrollError(
        'DUPLICATE_PAYMENT_PREVENTED',
        `Employee line item already has an active or paid instruction (${activeForLine.id}, status=${activeForLine.status}).`,
        409
      );
    }

    const nextAttempt = prior.attemptCount + 1;
    const retryKey = `F21-${batch.id.slice(0, 8)}-${prior.payrollLineItemId.slice(0, 8)}-A${nextAttempt}`;
    const now = new Date().toISOString();

    const retryInstruction = await this.repository.createPaymentInstruction(principal, {
      id: newPayrollUuid(),
      tenantId: principal.tenantId,
      schoolId,
      payrollBatchId: batch.id,
      payrollLineItemId: prior.payrollLineItemId,
      employeeProfileId: prior.employeeProfileId,
      employeeName: prior.employeeName,
      idempotencyKey: retryKey,
      pspProvider: prior.pspProvider, // NEVER silently substitute PSP!
      disbursementMode: 'individual',
      amountMinor: prior.amountMinor,
      currencyCode: prior.currencyCode,
      status: 'authorized',
      providerReference: null,
      providerTransferCode: null,
      providerStatusRaw: null,
      providerVerified: false,
      verificationCheckedAt: null,
      attemptCount: nextAttempt,
      parentInstructionId: prior.id,
      authorizedBy: batch.paymentAuthorizedBy,
      initiatedBy: actor.userId,
      initiatedAt: now,
      settledAt: null,
      failureCode: null,
      failureReason: null,
      createdAt: now,
      updatedAt: now
    });

    const profile = await this.repository.getEmployeeProfile(
      principal,
      schoolId,
      prior.employeeProfileId
    );
    const accountNumber = await this.repository.getEmployeeDecryptedBankAccount(
      principal,
      schoolId,
      prior.employeeProfileId
    );

    const { outcomes } = await this.pspService.executeDisbursements(
      principal.tenantId,
      schoolId,
      prior.pspProvider,
      [
        {
          tenantId: principal.tenantId,
          schoolId,
          providerCode: prior.pspProvider,
          idempotencyKey: retryKey,
          amountMinor: prior.amountMinor,
          currencyCode: prior.currencyCode,
          recipientCode: profile?.pspRecipientRefs?.[prior.pspProvider] ?? null,
          bankCode: profile?.bankCode ?? null,
          accountNumber,
          accountName: profile?.accountName ?? prior.employeeName ?? null,
          narration: `Salary Retry #${nextAttempt} ${batch.periodCode} ${batch.batchNumber}`,
          correlationId
        }
      ],
      correlationId
    );

    const outcome = outcomes.get(retryKey);
    const nextStatus: PayrollPaymentInstructionRecord['status'] =
      outcome?.outcome === 'paid' && outcome.providerVerified
        ? 'paid'
        : outcome?.outcome === 'failed'
          ? 'failed'
          : outcome?.outcome === 'ambiguous_timeout'
            ? 'pending_verification'
            : 'processing';

    const finalizedRetry = await this.repository.updatePaymentInstruction(principal, {
      ...retryInstruction,
      status: nextStatus,
      providerReference: outcome?.providerReference ?? null,
      providerTransferCode: outcome?.providerTransferCode ?? null,
      providerStatusRaw: outcome?.providerStatusRaw ?? null,
      providerVerified: Boolean(outcome?.providerVerified),
      verificationCheckedAt: outcome?.providerVerified ? new Date().toISOString() : null,
      settledAt: nextStatus === 'paid' ? new Date().toISOString() : null,
      failureCode: outcome?.failureCode ?? null,
      failureReason: outcome?.failureReason ?? null,
      updatedAt: new Date().toISOString()
    });

    await this.syncPayslipPaymentStatus(principal, schoolId, batch, finalizedRetry);
    if (finalizedRetry.status === 'paid' && finalizedRetry.providerVerified) {
      await this.postDisbursementToF20(principal, actor, batch, finalizedRetry);
    }

    const updatedBatch = await this.recomputeBatchPaymentStatus(principal, schoolId, batch);
    await this.audit(
      principal,
      schoolId,
      actor,
      'payroll.payment.retried',
      'payment_instruction',
      finalizedRetry.id,
      { parentInstructionId: prior.id, attemptCount: nextAttempt, resultingStatus: finalizedRetry.status }
    );
    return { retryInstruction: finalizedRetry, batch: updatedBatch };
  }

  private async postDisbursementToF20(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    batch: PayrollBatchRecord,
    instruction: PayrollPaymentInstructionRecord
  ): Promise<PayrollF20AccountingEventRecord> {
    const idempotencyKey = `f21:disbursement:${batch.id}:${instruction.id}`;
    const existing = (
      await this.repository.listF20AccountingEvents(principal, batch.schoolId, batch.id)
    ).find(e => e.idempotencyKey === idempotencyKey);
    if (existing?.status === 'posted') return existing;

    const lines = buildSalaryDisbursementJournalLines(batch, instruction);
    const dispatch = await dispatchToF20Accounting(this.f20Port, {
      tenantId: principal.tenantId,
      schoolId: batch.schoolId,
      idempotencyKey,
      sourceType: 'payroll',
      sourceReferenceId: instruction.id,
      entryDate: new Date().toISOString().slice(0, 10),
      description: `F21 Verified Salary Disbursement — ${batch.batchNumber} (${instruction.pspProvider})`,
      currencyCode: instruction.currencyCode,
      postedBy: actor.userId,
      lines
    });

    const now = new Date().toISOString();
    return this.repository.upsertF20AccountingEvent(principal, {
      id: existing?.id ?? newPayrollUuid(),
      tenantId: principal.tenantId,
      schoolId: batch.schoolId,
      payrollBatchId: batch.id,
      eventType: 'salary_disbursement',
      idempotencyKey,
      amountMinor: instruction.amountMinor,
      currencyCode: instruction.currencyCode,
      status: dispatch.status,
      f20JournalEntryId: dispatch.f20JournalEntryId,
      retryCount: (existing?.retryCount ?? 0) + (dispatch.status === 'posted' ? 0 : 1),
      lastError: dispatch.lastError,
      postedAt: dispatch.postedAt,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now
    });
  }

  private async syncPayslipPaymentStatus(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    batch: PayrollBatchRecord,
    instruction: PayrollPaymentInstructionRecord
  ): Promise<void> {
    const payslips = await this.repository.listBatchPayslips(principal, schoolId, batch.id);
    const target = payslips.find(ps => ps.payrollLineItemId === instruction.payrollLineItemId);
    if (!target) return;

    const mappedStatus: PayrollPayslipRecord['paymentStatus'] =
      instruction.status === 'paid' && instruction.providerVerified
        ? 'paid'
        : instruction.status === 'failed' || instruction.status === 'reversed'
          ? 'failed'
          : instruction.status === 'pending_verification'
            ? 'pending_verification'
            : instruction.status === 'reconciliation_required'
              ? 'reconciliation_required'
              : 'processing';

    await this.repository.upsertPayslip(principal, {
      ...target,
      paymentStatus: mappedStatus,
      verifiedPaymentReference:
        mappedStatus === 'paid' ? instruction.providerReference : target.verifiedPaymentReference,
      paidAt: mappedStatus === 'paid' ? instruction.settledAt : target.paidAt
    });
  }

  private async recomputeBatchPaymentStatus(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    batch: PayrollBatchRecord
  ): Promise<PayrollBatchRecord> {
    const lineItems = await this.repository.listBatchLineItems(principal, schoolId, batch.id);
    const payableLines = lineItems.filter(l => l.netPayMinor > 0);
    const instructions = await this.repository.listBatchPaymentInstructions(
      principal,
      schoolId,
      batch.id
    );

    // Evaluate latest instruction per line item
    const latestByLine = new Map<string, PayrollPaymentInstructionRecord>();
    for (const instr of instructions) {
      const prev = latestByLine.get(instr.payrollLineItemId);
      if (!prev || instr.attemptCount >= prev.attemptCount) {
        latestByLine.set(instr.payrollLineItemId, instr);
      }
    }

    let paidCount = 0;
    let failedCount = 0;
    let reconCount = 0;
    let processingCount = 0;

    for (const line of payableLines) {
      const latest = latestByLine.get(line.id);
      if (!latest) continue;
      if (latest.status === 'paid' && latest.providerVerified) paidCount += 1;
      else if (latest.status === 'failed' || latest.status === 'reversed') failedCount += 1;
      else if (
        latest.status === 'pending_verification' ||
        latest.status === 'reconciliation_required'
      ) {
        reconCount += 1;
      } else {
        processingCount += 1;
      }
    }

    let nextStatus: PayrollBatchStatus = batch.status;
    if (payableLines.length > 0 && paidCount === payableLines.length) {
      nextStatus = 'PAID';
    } else if (reconCount > 0) {
      nextStatus = 'RECONCILIATION_REQUIRED';
    } else if (paidCount > 0 && (failedCount > 0 || processingCount > 0)) {
      nextStatus = 'PARTIALLY_PAID';
    } else if (failedCount === payableLines.length && payableLines.length > 0) {
      nextStatus = 'FAILED';
    } else if (processingCount > 0) {
      nextStatus = 'PROCESSING';
    }

    if (nextStatus === batch.status) return batch;
    return this.repository.saveBatch(principal, {
      ...batch,
      status: nextStatus,
      version: batch.version + 1,
      updatedAt: new Date().toISOString()
    });
  }

  // =========================================================================
  // 5. READ QUERIES, REPORTS & STRICT EMPLOYEE SELF-SERVICE PAYSLIPS
  // =========================================================================

  async listEmployeeProfiles(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string
  ): Promise<readonly PayrollEmployeeProfileRecord[]> {
    assertPerm(actor, PERMISSIONS.payrollView);
    this.assertSchoolScope(principal, schoolId);
    return this.repository.listEmployeeProfiles(principal, schoolId);
  }

  async listSalaryGrades(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string
  ): Promise<readonly PayrollSalaryGradeRecord[]> {
    assertPerm(actor, PERMISSIONS.payrollView);
    this.assertSchoolScope(principal, schoolId);
    return this.repository.listSalaryGrades(principal, schoolId);
  }

  async listBatches(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string
  ): Promise<readonly PayrollBatchRecord[]> {
    assertPerm(actor, PERMISSIONS.payrollView);
    this.assertSchoolScope(principal, schoolId);
    return this.repository.listBatches(principal, schoolId);
  }

  async getBatchDetail(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string,
    batchId: string
  ): Promise<{
    readonly batch: PayrollBatchRecord;
    readonly lineItems: readonly PayrollLineItemRecord[];
    readonly approvals: readonly PayrollApprovalRecord[];
    readonly paymentInstructions: readonly PayrollPaymentInstructionRecord[];
    readonly reconciliations: readonly PayrollPaymentReconciliationRecord[];
    readonly f20Events: readonly PayrollF20AccountingEventRecord[];
  }> {
    assertPerm(actor, PERMISSIONS.payrollView);
    this.assertSchoolScope(principal, schoolId);
    const batch = await this.requireBatch(principal, schoolId, batchId);
    const [lineItems, approvals, paymentInstructions, reconciliations, f20Events] = await Promise.all([
      this.repository.listBatchLineItems(principal, schoolId, batchId),
      this.repository.listBatchApprovals(principal, schoolId, batchId),
      this.repository.listBatchPaymentInstructions(principal, schoolId, batchId),
      this.repository.listBatchReconciliations(principal, schoolId, batchId),
      this.repository.listF20AccountingEvents(principal, schoolId, batchId)
    ]);
    return { batch, lineItems, approvals, paymentInstructions, reconciliations, f20Events };
  }

  async listAuditEvents(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string,
    limit = 100
  ): Promise<readonly PayrollAuditEventRecord[]> {
    assertPerm(actor, PERMISSIONS.payrollReportsView);
    this.assertSchoolScope(principal, schoolId);
    return this.repository.listAuditEvents(principal, schoolId, limit);
  }

  async listF20Events(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    schoolId: string,
    batchId?: string
  ): Promise<readonly PayrollF20AccountingEventRecord[]> {
    assertPerm(actor, PERMISSIONS.payrollReportsView);
    this.assertSchoolScope(principal, schoolId);
    return this.repository.listF20AccountingEvents(principal, schoolId, batchId);
  }

  /**
   * STRICT EMPLOYEE SELF-SERVICE PAYSLIPS & COMPENSATION SUMMARY
   * Enforces:
   *   - Caller can ONLY retrieve payslips/history matching their own authenticated
   *     identity (`csuid` / `userId` / `hrEmployeeId`).
   *   - Zero cross-employee access is permitted even if another employee ID is
   *     passed in query params (caller-supplied employee IDs are ignored/rejected).
   */
  async getMyPayslipsAndCompensation(
    principal: VerifiedTenantPrincipal,
    actor: AuthorizedPrincipal,
    selfIdentity: {
      readonly schoolId: string;
      readonly csuid?: string | null;
      readonly userId?: string | null;
      readonly hrEmployeeId?: string | null;
      readonly requestedTargetEmployeeId?: string | null;
    }
  ): Promise<{
    readonly profile: PayrollEmployeeProfileRecord | null;
    readonly payslips: readonly PayrollPayslipRecord[];
    readonly salaryHistory: readonly PayrollSalaryHistoryRecord[];
    readonly allowances: readonly PayrollAllowanceRecord[];
  }> {
    assertPerm(actor, PERMISSIONS.payrollSelfRead);
    this.assertSchoolScope(principal, selfIdentity.schoolId);

    const profiles = await this.repository.listEmployeeProfiles(principal, selfIdentity.schoolId);
    const matchedProfile =
      profiles.find(
        p =>
          (selfIdentity.csuid && p.csuid === selfIdentity.csuid) ||
          (selfIdentity.userId && p.userId === selfIdentity.userId) ||
          (selfIdentity.hrEmployeeId && p.hrEmployeeId === selfIdentity.hrEmployeeId)
      ) ?? null;

    if (
      selfIdentity.requestedTargetEmployeeId &&
      (!matchedProfile ||
        (selfIdentity.requestedTargetEmployeeId !== matchedProfile.id &&
          selfIdentity.requestedTargetEmployeeId !== matchedProfile.hrEmployeeId))
    ) {
      throw new StaffPayrollError(
        'CROSS_EMPLOYEE_ACCESS_DENIED',
        'Employees may only access their own payslips and compensation records.',
        403
      );
    }

    const payslips = await this.repository.listEmployeePayslips(principal, {
      schoolId: selfIdentity.schoolId,
      csuid: selfIdentity.csuid ?? null,
      userId: selfIdentity.userId ?? actor.userId,
      hrEmployeeId: matchedProfile?.hrEmployeeId ?? selfIdentity.hrEmployeeId ?? null
    });

    const salaryHistory = matchedProfile
      ? await this.repository.listSalaryHistory(principal, selfIdentity.schoolId, matchedProfile.id)
      : [];
    const allowances = matchedProfile
      ? await this.repository.listAllowances(principal, selfIdentity.schoolId, matchedProfile.id)
      : [];

    return {
      profile: matchedProfile,
      payslips,
      salaryHistory,
      allowances
    };
  }

  private async requireBatch(
    principal: VerifiedTenantPrincipal,
    schoolId: string,
    batchId: string
  ): Promise<PayrollBatchRecord> {
    const batch = await this.repository.getBatch(principal, schoolId, batchId);
    if (!batch) {
      throw new StaffPayrollError('PAYROLL_BATCH_NOT_FOUND', 'Payroll batch not found in this school.', 404);
    }
    return batch;
  }
}
