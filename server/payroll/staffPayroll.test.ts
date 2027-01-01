/**
 * F21 — Staff Salaries, Allowances & Payments Management
 * Comprehensive Acceptance & Security Test Suite (All 12 Mandatory Scenarios)
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  CANONICAL_FEATURE_CODES,
  CANONICAL_SCHOOL_FEATURE_IDS
} from '../../packages/shared-types/src/canonicalSchoolFeatureArchitecture';
import {
  getCanonicalMigrationEntry,
  getCanonicalMigrationsForFeature
} from '../../packages/shared-types/src/canonicalMigrationRegistry';
import { composeSchoolApplicationProvisioning } from '../../src/data/provisioningCompositionEngine';
import {
  CANONICAL_F21_PAYROLL_ROLE_MATRIX,
  PERMISSIONS,
  SCHOOL_BURSAR_ROLE
} from '../authorization/permissions';
import {
  createAuthorizedPrincipal,
  type AuthorizedPrincipal
} from '../authorization/authorizedPrincipal';
import { createVerifiedTenantPrincipal, type VerifiedTenantPrincipal } from '../db/tenantContext';
import type { F20AccountingPort, F20JournalPostRequest } from './payrollF20Bridge';
import {
  FailClosedSchoolPspDiscoveryPort,
  PayrollPspDisbursementService,
  type DisbursementExecutionOutcome,
  type DisbursementTransferRequest,
  type LeasedPspCredentials,
  type PayrollDisbursementAdapter,
  type SchoolProvisionedPspSnapshot,
  type SchoolPspDiscoveryPort,
  type TransferVerificationOutcome
} from './payrollPspDisbursementService';
import { InMemoryPayrollRepository } from './payrollRepository';
import {
  StaffPayrollError,
  StaffPayrollService,
  type HrEmployeeDirectoryPort,
  type HrEmployeeMasterSnapshot,
  type PayrollNotificationEvent
} from './payrollService';
import { createStaffPayrollRouter } from './routes';
import {
  createTeachersSuiteRouter,
  createTeachersSuiteRuntime
} from '../teachersSuite/teachersSuiteRoutes';
import { PayrollManagementWorkspace } from '../../src/components/PayrollManagementWorkspace';
import { TeacherPayslipsPanel } from '../../src/components/TeacherPayslipsPanel';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const SCHOOL_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const INSTANCE_A = 'aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaaa';

const TENANT_B = '22222222-2222-4222-8222-222222222222';
const SCHOOL_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const PROPRIETOR_ID = '00000000-0000-4000-8000-000000000001';
const PRINCIPAL_ID = '00000000-0000-4000-8000-000000000002';
const BURSAR_ID = '00000000-0000-4000-8000-000000000003';
const TEACHER_1_USER_ID = '00000000-0000-4000-8000-000000000011';
const TEACHER_2_USER_ID = '00000000-0000-4000-8000-000000000012';
const HR_EMP_1 = '10000000-0000-4000-8000-000000000001';
const HR_EMP_2 = '10000000-0000-4000-8000-000000000002';
const HR_EMP_SUSPENDED = '10000000-0000-4000-8000-000000000003';

function makePrincipal(tenantId: string, schoolId: string, userId: string, roles: string[]): VerifiedTenantPrincipal {
  const nowSec = Math.floor(Date.now() / 1000);
  return createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId,
      appId: 'app_curriculum_flow',
      schoolName: 'Test School Instance',
      subscriptionTier: 'standard',
      status: 'ACTIVE',
      databaseName: 'school_tenant_db',
      storageNamespace: `tenants/${tenantId}`,
      issuer: 'test-suite-verified',
      audience: 'school_payroll',
      role: roles[0] || 'teacher',
      issuedAt: nowSec,
      expiresAt: nowSec + 300,
      tokenSignature: 'test-verified-signature',
      permissions: [],
      userId,
      applicationInstanceId: schoolId
    }
  });
}

function makeActor(
  tenantId: string,
  userId: string,
  role: keyof typeof CANONICAL_F21_PAYROLL_ROLE_MATRIX
): AuthorizedPrincipal {
  const tenant = makePrincipal(tenantId, tenantId, userId, [role]);
  return createAuthorizedPrincipal({
    tenant,
    userId,
    sessionId: `test-session-${userId}-${role}`,
    grants: [
      {
        roleCode: role,
        permissions: [...CANONICAL_F21_PAYROLL_ROLE_MATRIX[role]],
        scopes: []
      }
    ]
  });
}

class MockHrPort implements HrEmployeeDirectoryPort {
  constructor(
    private readonly employees: readonly HrEmployeeMasterSnapshot[],
    public available = true
  ) {}
  async isAvailableForSchool(): Promise<boolean> {
    return this.available;
  }
  async listAuthoritativeEmployees(): Promise<readonly HrEmployeeMasterSnapshot[]> {
    return this.employees;
  }
}

class MockF20Port implements F20AccountingPort {
  public available = true;
  public readonly postedJournals = new Map<string, { id: string; request: F20JournalPostRequest }>();
  public postCalls = 0;

  async isAvailableForSchool(): Promise<boolean> {
    return this.available;
  }

  async postIdempotentJournalEntry(
    request: F20JournalPostRequest
  ): Promise<{ readonly journalEntryId: string }> {
    this.postCalls += 1;
    if (!this.available) {
      throw new Error('F20 accounting service temporarily unavailable.');
    }
    const existing = this.postedJournals.get(request.idempotencyKey);
    if (existing) {
      return { journalEntryId: existing.id };
    }
    const totalDebits = request.lines.reduce((s, l) => s + l.debitMinor, 0);
    const totalCredits = request.lines.reduce((s, l) => s + l.creditMinor, 0);
    assert.equal(totalDebits, totalCredits, 'F20 journal must always be balanced');
    const id = `f20-jrn-${this.postedJournals.size + 1}`;
    this.postedJournals.set(request.idempotencyKey, { id, request });
    return { journalEntryId: id };
  }
}

class MockSchoolPspDiscoveryPort implements SchoolPspDiscoveryPort {
  constructor(private readonly snapshots: readonly SchoolProvisionedPspSnapshot[]) {}

  async listSchoolProvisionedPsps(): Promise<readonly SchoolProvisionedPspSnapshot[]> {
    return this.snapshots;
  }

  async leaseServerSideCredentials(
    _tenantId: string,
    _schoolId: string,
    providerCode: SchoolProvisionedPspSnapshot['providerCode']
  ): Promise<LeasedPspCredentials | null> {
    const match = this.snapshots.find(
      s => s.providerCode === providerCode && s.credentialStatus === 'active' && s.runtimeProvisioned
    );
    if (!match) return null;
    return {
      providerCode,
      secretKey: `ephemeral-test-lease-${providerCode}`,
      environment: match.environment === 'production' ? 'production' : 'sandbox'
    };
  }
}

class ScriptedDisbursementAdapter implements PayrollDisbursementAdapter {
  public readonly executedRequests: DisbursementTransferRequest[] = [];
  public readonly verifyCalls: string[] = [];

  constructor(
    private readonly onTransfer: (req: DisbursementTransferRequest) => DisbursementExecutionOutcome,
    private readonly onVerify?: (ref: string) => TransferVerificationOutcome
  ) {}

  async executeSingleTransfer(
    _credentials: LeasedPspCredentials,
    request: DisbursementTransferRequest
  ): Promise<DisbursementExecutionOutcome> {
    this.executedRequests.push(request);
    return this.onTransfer(request);
  }

  async verifyTransferStatus(
    _credentials: LeasedPspCredentials,
    input: {
      readonly idempotencyKey: string;
      readonly providerReference: string | null;
      readonly providerTransferCode: string | null;
      readonly correlationId: string;
    }
  ): Promise<TransferVerificationOutcome> {
    this.verifyCalls.push(input.providerReference || input.idempotencyKey);
    if (this.onVerify) {
      return this.onVerify(input.providerReference || input.idempotencyKey);
    }
    return {
      outcome: 'paid',
      providerReference: input.providerReference || input.idempotencyKey,
      providerStatusRaw: 'success',
      verifiedAmountMinor: null,
      providerVerified: true,
      failureReason: null
    };
  }
}

async function seedTwoEmployees(
  service: StaffPayrollService,
  principal: VerifiedTenantPrincipal,
  actor: AuthorizedPrincipal,
  schoolId: string
) {
  const emp1 = await service.upsertEmployeePayrollProfile(principal, actor, schoolId, {
    hrEmployeeId: HR_EMP_1,
    userId: TEACHER_1_USER_ID,
    csuid: 'CSUID-TCH-0001',
    staffNumber: 'STF-001',
    displayName: 'Adaeze Okonkwo',
    staffCategory: 'teaching',
    employmentStatus: 'active',
    basicSalaryMinor: 25_000_000, // NGN 250,000
    bankCode: '058',
    bankName: 'GTBank',
    accountName: 'Adaeze Okonkwo',
    accountNumber: '0123456789',
    pspRecipientRefs: { paystack: 'RCP_ADAEZE_01' }
  });
  await service.addAllowance(principal, actor, schoolId, {
    employeeProfileId: emp1.id,
    categoryCode: 'HOUSING',
    categoryKind: 'housing',
    label: 'Housing Allowance',
    recurrence: 'recurring',
    calculationMode: 'fixed',
    amountMinor: 5_000_000, // NGN 50,000
    taxable: true,
    pensionable: true
  });
  await service.addDeduction(principal, actor, schoolId, {
    employeeProfileId: emp1.id,
    categoryCode: 'COOP',
    label: 'Staff Cooperative Savings',
    deductionKind: 'voluntary',
    borneBy: 'employee',
    recurrence: 'recurring',
    calculationMode: 'fixed',
    amountMinor: 1_000_000 // NGN 10,000
  });

  const emp2 = await service.upsertEmployeePayrollProfile(principal, actor, schoolId, {
    hrEmployeeId: HR_EMP_2,
    userId: TEACHER_2_USER_ID,
    csuid: 'CSUID-TCH-0002',
    staffNumber: 'STF-002',
    displayName: 'Ibrahim Musa',
    staffCategory: 'teaching',
    employmentStatus: 'active',
    basicSalaryMinor: 18_000_000, // NGN 180,000
    bankCode: '011',
    bankName: 'First Bank',
    accountName: 'Ibrahim Musa',
    accountNumber: '3098765432',
    pspRecipientRefs: { paystack: 'RCP_IBRAHIM_02' }
  });

  // Suspended staff member should be automatically excluded during calculation
  await service.upsertEmployeePayrollProfile(principal, actor, schoolId, {
    hrEmployeeId: HR_EMP_SUSPENDED,
    staffNumber: 'STF-003',
    displayName: 'Suspended Staff',
    staffCategory: 'non_teaching',
    employmentStatus: 'suspended',
    basicSalaryMinor: 10_000_000
  });

  return { emp1, emp2 };
}

test('Scenario 1: Governance Mode A (Bursar prepares/submits -> Proprietor finalizes/authorizes -> Bursar initiates -> Paid + F20)', async () => {
  const repo = new InMemoryPayrollRepository();
  const f20 = new MockF20Port();
  const notifications: PayrollNotificationEvent[] = [];
  const paystackAdapter = new ScriptedDisbursementAdapter(req => ({
    outcome: 'paid',
    providerReference: `PSK-REF-${req.idempotencyKey}`,
    providerTransferCode: `TRF-${req.idempotencyKey.slice(-6)}`,
    providerStatusRaw: 'success',
    providerVerified: true,
    failureCode: null,
    failureReason: null
  }));
  const pspService = new PayrollPspDisbursementService(
    new MockSchoolPspDiscoveryPort([
      {
        providerCode: 'paystack',
        displayName: 'Paystack',
        credentialStatus: 'active',
        runtimeProvisioned: true,
        environment: 'sandbox'
      }
    ]),
    { paystack: paystackAdapter }
  );

  const service = new StaffPayrollService({
    repository: repo,
    pspService,
    f20Port: f20,
    notificationPort: { dispatch: async ev => { notifications.push(ev); } }
  });

  const propPrincipal = makePrincipal(TENANT_A, SCHOOL_A, PROPRIETOR_ID, ['proprietor']);
  const propActor = makeActor(TENANT_A, PROPRIETOR_ID, 'proprietor');
  const prinPrincipal = makePrincipal(TENANT_A, SCHOOL_A, PRINCIPAL_ID, ['principal']);
  const prinActor = makeActor(TENANT_A, PRINCIPAL_ID, 'principal');
  const bursarPrincipal = makePrincipal(TENANT_A, SCHOOL_A, BURSAR_ID, ['school_bursar']);
  const bursarActor = makeActor(TENANT_A, BURSAR_ID, 'school_bursar');

  const cfg = await service.provisionFeature(propPrincipal, propActor, {
    schoolId: SCHOOL_A,
    applicationInstanceId: INSTANCE_A,
    governanceMode: 'bursar_proprietor'
  });
  assert.equal(cfg.finalizingAuthorityRole, 'proprietor');
  assert.equal(cfg.bursarRequired, true);

  await seedTwoEmployees(service, bursarPrincipal, bursarActor, SCHOOL_A);

  const batch = await service.createPayrollBatch(bursarPrincipal, bursarActor, SCHOOL_A, {
    periodCode: '2026-09'
  });
  const calc = await service.calculatePayrollBatch(bursarPrincipal, bursarActor, SCHOOL_A, batch.id);
  assert.equal(calc.lineItems.length, 2, 'Suspended staff excluded; 2 eligible staff calculated');
  assert.ok(calc.batch.totalGrossMinor > calc.batch.totalNetMinor);
  assert.ok(calc.batch.totalEmployerContributionsMinor > 0, 'Employer pension tracked separately');
  for (const line of calc.lineItems) {
    assert.equal(
      line.grossPayMinor,
      line.basicSalaryMinor + line.allowancesTotalMinor + line.additionalEarningsMinor
    );
    assert.equal(line.netPayMinor, line.grossPayMinor - line.totalEmployeeDeductionsMinor);
  }

  await service.submitPayrollBatch(bursarPrincipal, bursarActor, SCHOOL_A, batch.id);

  // Bursar CANNOT finalize in Mode A
  await assert.rejects(
    () => service.approveAndFinalizePayrollBatch(bursarPrincipal, bursarActor, SCHOOL_A, batch.id),
    (err: unknown) => err instanceof StaffPayrollError && err.statusCode === 403
  );

  // Principal CANNOT finalize in Mode A (Proprietor is finalizing authority)
  await assert.rejects(
    () => service.approveAndFinalizePayrollBatch(prinPrincipal, prinActor, SCHOOL_A, batch.id),
    (err: unknown) => err instanceof StaffPayrollError && err.code === 'FINALIZING_AUTHORITY_REQUIRED'
  );

  // Proprietor finalizes & authorizes payment
  const finalized = await service.approveAndFinalizePayrollBatch(
    propPrincipal,
    propActor,
    SCHOOL_A,
    batch.id
  );
  assert.equal(finalized.batch.status, 'FINALIZED');
  assert.equal(finalized.batch.sameActorFinalized, false);
  assert.equal(finalized.payslipsIssued, 2);
  assert.equal(finalized.f20Event?.status, 'posted');

  const authorized = await service.authorizePayrollPayment(
    propPrincipal,
    propActor,
    SCHOOL_A,
    batch.id,
    { selectedPspProvider: 'paystack' }
  );
  assert.equal(authorized.status, 'PAYMENT_AUTHORIZED');

  // Bursar initiates authorized disbursement
  const disbursed = await service.initiatePayrollPayment(bursarPrincipal, bursarActor, SCHOOL_A, batch.id);
  assert.equal(disbursed.batch.status, 'PAID');
  assert.equal(disbursed.instructions.length, 2);
  assert.ok(disbursed.instructions.every(i => i.status === 'paid' && i.providerVerified));
  assert.equal(f20.postedJournals.size, 3, '1 accrual + 2 verified disbursement journals in F20');

  // Notifications never leak raw salary numbers
  assert.ok(notifications.length >= 3);
  for (const n of notifications) {
    assert.ok(!n.message.includes('250000') && !n.message.includes('250,000'));
  }
});

test('Scenario 2: Governance Mode B (Bursar prepares/submits -> Principal finalizes/authorizes -> Proprietor blocked)', async () => {
  const repo = new InMemoryPayrollRepository();
  const paystackAdapter = new ScriptedDisbursementAdapter(req => ({
    outcome: 'paid',
    providerReference: `PSK-${req.idempotencyKey}`,
    providerTransferCode: 'TRF-B',
    providerStatusRaw: 'success',
    providerVerified: true,
    failureCode: null,
    failureReason: null
  }));
  const service = new StaffPayrollService({
    repository: repo,
    pspService: new PayrollPspDisbursementService(
      new MockSchoolPspDiscoveryPort([
        {
          providerCode: 'paystack',
          displayName: 'Paystack',
          credentialStatus: 'active',
          runtimeProvisioned: true,
          environment: 'sandbox'
        }
      ]),
      { paystack: paystackAdapter }
    )
  });

  const propPrincipal = makePrincipal(TENANT_A, SCHOOL_A, PROPRIETOR_ID, ['proprietor']);
  const propActor = makeActor(TENANT_A, PROPRIETOR_ID, 'proprietor');
  const prinPrincipal = makePrincipal(TENANT_A, SCHOOL_A, PRINCIPAL_ID, ['principal']);
  const prinActor = makeActor(TENANT_A, PRINCIPAL_ID, 'principal');
  const bursarPrincipal = makePrincipal(TENANT_A, SCHOOL_A, BURSAR_ID, ['school_bursar']);
  const bursarActor = makeActor(TENANT_A, BURSAR_ID, 'school_bursar');

  const cfg = await service.provisionFeature(prinPrincipal, prinActor, {
    schoolId: SCHOOL_A,
    applicationInstanceId: INSTANCE_A,
    governanceMode: 'bursar_principal'
  });
  assert.equal(cfg.finalizingAuthorityRole, 'principal');

  await seedTwoEmployees(service, bursarPrincipal, bursarActor, SCHOOL_A);
  const batch = await service.createPayrollBatch(bursarPrincipal, bursarActor, SCHOOL_A, {
    periodCode: '2026-10'
  });
  await service.calculatePayrollBatch(bursarPrincipal, bursarActor, SCHOOL_A, batch.id);
  await service.submitPayrollBatch(bursarPrincipal, bursarActor, SCHOOL_A, batch.id);

  // Proprietor cannot finalize in Mode B (Principal is designated finalizing authority)
  await assert.rejects(
    () => service.approveAndFinalizePayrollBatch(propPrincipal, propActor, SCHOOL_A, batch.id),
    (err: unknown) => err instanceof StaffPayrollError && err.code === 'FINALIZING_AUTHORITY_REQUIRED'
  );

  // Principal finalizes and authorizes
  const finalized = await service.approveAndFinalizePayrollBatch(prinPrincipal, prinActor, SCHOOL_A, batch.id);
  assert.equal(finalized.batch.status, 'FINALIZED');
  assert.equal(finalized.batch.finalizedByRole, 'principal');
  assert.equal(finalized.batch.sameActorFinalized, false);

  await service.authorizePayrollPayment(prinPrincipal, prinActor, SCHOOL_A, batch.id, {
    selectedPspProvider: 'paystack'
  });
  const paid = await service.initiatePayrollPayment(bursarPrincipal, bursarActor, SCHOOL_A, batch.id);
  assert.equal(paid.batch.status, 'PAID');
});

test('Scenario 3: Governance Mode C (Small School Principal-Only without Bursar or Proprietor; explicit sameActorFinalized audit)', async () => {
  const repo = new InMemoryPayrollRepository();
  const flwAdapter = new ScriptedDisbursementAdapter(req => ({
    outcome: 'paid',
    providerReference: `FLW-${req.idempotencyKey}`,
    providerTransferCode: 'FLW-101',
    providerStatusRaw: 'SUCCESSFUL',
    providerVerified: true,
    failureCode: null,
    failureReason: null
  }));
  const service = new StaffPayrollService({
    repository: repo,
    pspService: new PayrollPspDisbursementService(
      new MockSchoolPspDiscoveryPort([
        {
          providerCode: 'flutterwave',
          displayName: 'Flutterwave',
          credentialStatus: 'active',
          runtimeProvisioned: true,
          environment: 'sandbox'
        }
      ]),
      { flutterwave: flwAdapter }
    )
  });

  const prinPrincipal = makePrincipal(TENANT_A, SCHOOL_A, PRINCIPAL_ID, ['principal']);
  const prinActor = makeActor(TENANT_A, PRINCIPAL_ID, 'principal');

  const cfg = await service.provisionFeature(prinPrincipal, prinActor, {
    schoolId: SCHOOL_A,
    applicationInstanceId: INSTANCE_A,
    governanceMode: 'principal_only'
  });
  assert.equal(cfg.bursarRequired, false);
  assert.equal(cfg.finalizingAuthorityRole, 'principal');

  await seedTwoEmployees(service, prinPrincipal, prinActor, SCHOOL_A);
  const batch = await service.createPayrollBatch(prinPrincipal, prinActor, SCHOOL_A, {
    periodCode: '2026-11'
  });
  await service.calculatePayrollBatch(prinPrincipal, prinActor, SCHOOL_A, batch.id);

  // Principal directly finalizes in Mode C without needing a fictitious bursar account
  const finalized = await service.approveAndFinalizePayrollBatch(prinPrincipal, prinActor, SCHOOL_A, batch.id);
  assert.equal(finalized.batch.status, 'FINALIZED');
  assert.equal(finalized.batch.sameActorFinalized, true, 'Same-actor finalization explicitly recorded');

  await service.authorizePayrollPayment(prinPrincipal, prinActor, SCHOOL_A, batch.id, {
    selectedPspProvider: 'flutterwave'
  });
  const paid = await service.initiatePayrollPayment(prinPrincipal, prinActor, SCHOOL_A, batch.id);
  assert.equal(paid.batch.status, 'PAID');

  const detail = await service.getBatchDetail(prinPrincipal, prinActor, SCHOOL_A, batch.id);
  assert.ok(detail.approvals.some(a => a.action === 'finalized' && a.sameActorFinalized === true));
});

test('Scenario 4 & 5: Multi-PSP Discovery/Selection, Ineligible Provider Rejection, and Zero-PSP Fail-Closed Behavior', async () => {
  const repo = new InMemoryPayrollRepository();
  const discovery = new MockSchoolPspDiscoveryPort([
    {
      providerCode: 'paystack',
      displayName: 'Paystack',
      credentialStatus: 'active',
      runtimeProvisioned: true,
      environment: 'sandbox'
    },
    {
      providerCode: 'flutterwave',
      displayName: 'Flutterwave',
      credentialStatus: 'active',
      runtimeProvisioned: true,
      environment: 'sandbox'
    },
    {
      providerCode: 'opay',
      displayName: 'OPay',
      credentialStatus: 'active',
      runtimeProvisioned: true,
      environment: 'sandbox'
    }
  ]);

  const serviceMulti = new StaffPayrollService({
    repository: repo,
    pspService: new PayrollPspDisbursementService(discovery)
  });

  const prinPrincipal = makePrincipal(TENANT_A, SCHOOL_A, PRINCIPAL_ID, ['principal']);
  const prinActor = makeActor(TENANT_A, PRINCIPAL_ID, 'principal');
  await serviceMulti.provisionFeature(prinPrincipal, prinActor, {
    schoolId: SCHOOL_A,
    applicationInstanceId: INSTANCE_A,
    governanceMode: 'principal_only'
  });

  const providers = await serviceMulti.listEligiblePsps(prinPrincipal, prinActor, SCHOOL_A);
  const eligibleCodes = providers.filter(p => p.eligibleForPayrollDisbursement).map(p => p.providerCode);
  assert.deepEqual(eligibleCodes, ['paystack', 'flutterwave']);
  const opay = providers.find(p => p.providerCode === 'opay');
  assert.equal(opay?.eligibleForPayrollDisbursement, false, 'OPay payout honestly reported ineligible');

  // Cannot select ineligible provider as default
  await assert.rejects(
    () =>
      serviceMulti.updateGovernanceConfig(prinPrincipal, prinActor, SCHOOL_A, {
        defaultPspProvider: 'opay'
      }),
    (err: unknown) => err instanceof StaffPayrollError && err.code === 'PSP_NOT_ELIGIBLE'
  );

  // Scenario 5: Zero eligible school PSPs -> preparation/finalization/payslips work, disbursement blocked
  const repoZero = new InMemoryPayrollRepository();
  const serviceZeroPsp = new StaffPayrollService({
    repository: repoZero,
    pspService: new PayrollPspDisbursementService(new FailClosedSchoolPspDiscoveryPort())
  });
  await serviceZeroPsp.provisionFeature(prinPrincipal, prinActor, {
    schoolId: SCHOOL_A,
    applicationInstanceId: INSTANCE_A,
    governanceMode: 'principal_only'
  });
  const readiness = await serviceZeroPsp.getReadinessStatus(prinPrincipal, prinActor, SCHOOL_A);
  assert.equal(readiness.pspDisbursement.canExecuteDisbursements, false);

  await seedTwoEmployees(serviceZeroPsp, prinPrincipal, prinActor, SCHOOL_A);
  const batch = await serviceZeroPsp.createPayrollBatch(prinPrincipal, prinActor, SCHOOL_A, {
    periodCode: '2026-12'
  });
  await serviceZeroPsp.calculatePayrollBatch(prinPrincipal, prinActor, SCHOOL_A, batch.id);
  const finalized = await serviceZeroPsp.approveAndFinalizePayrollBatch(
    prinPrincipal,
    prinActor,
    SCHOOL_A,
    batch.id
  );
  assert.equal(finalized.batch.status, 'FINALIZED');
  assert.equal(finalized.payslipsIssued, 2);

  await assert.rejects(
    () =>
      serviceZeroPsp.authorizePayrollPayment(prinPrincipal, prinActor, SCHOOL_A, batch.id, {
        selectedPspProvider: 'paystack'
      }),
    (err: unknown) => err instanceof StaffPayrollError && err.code === 'NO_ELIGIBLE_SCHOOL_PSP'
  );
});

test('Scenario 6, 7 & 8: Partial Failure + Controlled Retry, Ambiguous Timeout Verify-Before-Retry, and Duplicate Payment & Immutability Guards', async () => {
  const repo = new InMemoryPayrollRepository();
  let callIndex = 0;
  let verifyMode: 'failed' | 'paid' = 'failed';

  const scriptedAdapter = new ScriptedDisbursementAdapter(
    req => {
      callIndex += 1;
      // 1st employee succeeds immediately
      if (callIndex === 1) {
        return {
          outcome: 'paid',
          providerReference: `PSK-OK-${req.idempotencyKey}`,
          providerTransferCode: 'TRF-OK-1',
          providerStatusRaw: 'success',
          providerVerified: true,
          failureCode: null,
          failureReason: null
        };
      }
      // 2nd employee hits ambiguous provider timeout on first attempt
      if (callIndex === 2) {
        return {
          outcome: 'ambiguous_timeout',
          providerReference: req.idempotencyKey,
          providerTransferCode: null,
          providerStatusRaw: 'network_timeout',
          providerVerified: false,
          failureCode: 'AMBIGUOUS_PROVIDER_TIMEOUT',
          failureReason: 'Provider response timed out.'
        };
      }
      // Controlled retry after verification succeeds
      return {
        outcome: 'paid',
        providerReference: `PSK-RETRY-OK-${req.idempotencyKey}`,
        providerTransferCode: 'TRF-RETRY-2',
        providerStatusRaw: 'success',
        providerVerified: true,
        failureCode: null,
        failureReason: null
      };
    },
    ref =>
      verifyMode === 'failed'
        ? {
            outcome: 'failed',
            providerReference: ref,
            providerStatusRaw: 'not_found_at_provider',
            verifiedAmountMinor: null,
            providerVerified: true,
            failureReason: 'Not found at provider; confirmed safe to retry.'
          }
        : {
            outcome: 'paid',
            providerReference: ref,
            providerStatusRaw: 'success',
            verifiedAmountMinor: null,
            providerVerified: true,
            failureReason: null
          }
  );

  const service = new StaffPayrollService({
    repository: repo,
    pspService: new PayrollPspDisbursementService(
      new MockSchoolPspDiscoveryPort([
        {
          providerCode: 'paystack',
          displayName: 'Paystack',
          credentialStatus: 'active',
          runtimeProvisioned: true,
          environment: 'sandbox'
        }
      ]),
      { paystack: scriptedAdapter }
    )
  });

  const prinPrincipal = makePrincipal(TENANT_A, SCHOOL_A, PRINCIPAL_ID, ['principal']);
  const prinActor = makeActor(TENANT_A, PRINCIPAL_ID, 'principal');
  await service.provisionFeature(prinPrincipal, prinActor, {
    schoolId: SCHOOL_A,
    applicationInstanceId: INSTANCE_A,
    governanceMode: 'principal_only'
  });
  await seedTwoEmployees(service, prinPrincipal, prinActor, SCHOOL_A);
  const batch = await service.createPayrollBatch(prinPrincipal, prinActor, SCHOOL_A, {
    periodCode: '2027-01'
  });
  await service.calculatePayrollBatch(prinPrincipal, prinActor, SCHOOL_A, batch.id);
  await service.approveAndFinalizePayrollBatch(prinPrincipal, prinActor, SCHOOL_A, batch.id);

  // Scenario 8: Immutability — cannot recalculate finalized batch
  await assert.rejects(
    () => service.calculatePayrollBatch(prinPrincipal, prinActor, SCHOOL_A, batch.id),
    (err: unknown) => err instanceof StaffPayrollError && err.code === 'BATCH_IMMUTABLE'
  );

  await service.authorizePayrollPayment(prinPrincipal, prinActor, SCHOOL_A, batch.id, {
    selectedPspProvider: 'paystack'
  });
  const init = await service.initiatePayrollPayment(prinPrincipal, prinActor, SCHOOL_A, batch.id);
  assert.equal(init.batch.status, 'RECONCILIATION_REQUIRED');

  const paidInstr = init.instructions.find(i => i.status === 'paid')!;
  const timeoutInstr = init.instructions.find(i => i.status === 'pending_verification')!;
  assert.ok(paidInstr && timeoutInstr);

  // Scenario 8: Duplicate batch initiation returns idempotent replay with zero extra PSP calls
  const countBeforeReplay = scriptedAdapter.executedRequests.length;
  const replay = await service.initiatePayrollPayment(prinPrincipal, prinActor, SCHOOL_A, batch.id);
  assert.equal(replay.idempotentReplay, true);
  assert.equal(scriptedAdapter.executedRequests.length, countBeforeReplay);

  // Scenario 8: Cannot retry an already-paid instruction
  await assert.rejects(
    () => service.retryFailedInstruction(prinPrincipal, prinActor, SCHOOL_A, paidInstr.id),
    (err: unknown) => err instanceof StaffPayrollError && err.code === 'DUPLICATE_PAYMENT_PREVENTED'
  );

  // Scenario 7: Blind retry on ambiguous timeout MUST be blocked before provider verification!
  await assert.rejects(
    () => service.retryFailedInstruction(prinPrincipal, prinActor, SCHOOL_A, timeoutInstr.id),
    (err: unknown) => err instanceof StaffPayrollError && err.code === 'VERIFICATION_REQUIRED_BEFORE_RETRY'
  );

  // Verify status with PSP -> confirms not found / failed -> batch becomes PARTIALLY_PAID
  verifyMode = 'failed';
  const verified = await service.verifyAndReconcileInstruction(
    prinPrincipal,
    prinActor,
    SCHOOL_A,
    timeoutInstr.id
  );
  assert.equal(verified.instruction.status, 'failed');
  assert.equal(verified.reconciliation.reconciliationStatus, 'confirmed_failed');
  assert.equal(verified.batch.status, 'PARTIALLY_PAID');

  // Scenario 6: Controlled retry now permitted and settles cleanly -> batch becomes PAID
  const retried = await service.retryFailedInstruction(
    prinPrincipal,
    prinActor,
    SCHOOL_A,
    timeoutInstr.id
  );
  assert.equal(retried.retryInstruction.status, 'paid');
  assert.equal(retried.retryInstruction.attemptCount, 2);
  assert.equal(retried.batch.status, 'PAID');
});

test('Scenario 9 & 10: RBAC Matrix, Express HTTP Authorization, Cross-Tenant Isolation & Teacher Suite Self-Only Payslips', async () => {
  // Verify SCHOOL_BURSAR never has finalize/authorize rights
  assert.equal(SCHOOL_BURSAR_ROLE, 'school_bursar');
  assert.ok(!CANONICAL_F21_PAYROLL_ROLE_MATRIX.school_bursar.includes(PERMISSIONS.payrollFinalize));
  assert.ok(!CANONICAL_F21_PAYROLL_ROLE_MATRIX.school_bursar.includes(PERMISSIONS.payrollPaymentAuthorize));
  assert.deepEqual(CANONICAL_F21_PAYROLL_ROLE_MATRIX.teacher, [PERMISSIONS.payrollSelfRead]);

  const repo = new InMemoryPayrollRepository();
  const service = new StaffPayrollService({ repository: repo });

  const prinA = makePrincipal(TENANT_A, SCHOOL_A, PRINCIPAL_ID, ['principal']);
  const actorPrinA = makeActor(TENANT_A, PRINCIPAL_ID, 'principal');
  await service.provisionFeature(prinA, actorPrinA, {
    schoolId: SCHOOL_A,
    applicationInstanceId: INSTANCE_A,
    governanceMode: 'principal_only'
  });
  const { emp1, emp2 } = await seedTwoEmployees(service, prinA, actorPrinA, SCHOOL_A);
  const batchA = await service.createPayrollBatch(prinA, actorPrinA, SCHOOL_A, { periodCode: '2026-09' });
  await service.calculatePayrollBatch(prinA, actorPrinA, SCHOOL_A, batchA.id);
  await service.approveAndFinalizePayrollBatch(prinA, actorPrinA, SCHOOL_A, batchA.id);

  // Cross-tenant isolation: Tenant B Principal cannot see Tenant A's batch or employees
  const prinB = makePrincipal(TENANT_B, SCHOOL_B, PRINCIPAL_ID, ['principal']);
  const actorPrinB = makeActor(TENANT_B, PRINCIPAL_ID, 'principal');
  assert.equal((await service.listBatches(prinB, actorPrinB, SCHOOL_B)).length, 0);
  await assert.rejects(
    () => service.getBatchDetail(prinB, actorPrinB, SCHOOL_A, batchA.id),
    (err: unknown) =>
      err instanceof StaffPayrollError &&
      (err.statusCode === 404 || err.statusCode === 403)
  );

  // Teacher 1 can read ONLY Teacher 1's payslip, never Teacher 2's
  const teacher1Principal = makePrincipal(TENANT_A, SCHOOL_A, TEACHER_1_USER_ID, ['teacher']);
  const teacher1Actor = makeActor(TENANT_A, TEACHER_1_USER_ID, 'teacher');
  const myData = await service.getMyPayslipsAndCompensation(teacher1Principal, teacher1Actor, {
    schoolId: SCHOOL_A,
    csuid: 'CSUID-TCH-0001',
    userId: TEACHER_1_USER_ID
  });
  assert.equal(myData.payslips.length, 1);
  assert.equal(myData.payslips[0].employeeProfileId, emp1.id);

  await assert.rejects(
    () =>
      service.getMyPayslipsAndCompensation(teacher1Principal, teacher1Actor, {
        schoolId: SCHOOL_A,
        csuid: 'CSUID-TCH-0001',
        userId: TEACHER_1_USER_ID,
        requestedTargetEmployeeId: emp2.id
      }),
    (err: unknown) => err instanceof StaffPayrollError && err.code === 'CROSS_EMPLOYEE_ACCESS_DENIED'
  );

  // Express HTTP route test with real permission enforcement
  let activePrincipal = teacher1Principal;
  let activeActor = teacher1Actor;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { trustedTenantContext: VerifiedTenantPrincipal }).trustedTenantContext = activePrincipal;
    (req as unknown as { authorizedPrincipal: AuthorizedPrincipal }).authorizedPrincipal = activeActor;
    next();
  });
  app.use(
    '/api/v1',
    createStaffPayrollRouter({
      service,
      authorizationMiddleware: {
        requirePermission: perm => (req, res, next) => {
          const actor = (req as unknown as { authorizedPrincipal?: AuthorizedPrincipal }).authorizedPrincipal;
          if (!actor || !actor.hasPermission(perm)) {
            res.status(403).json({ success: false, code: 'FORBIDDEN' });
            return;
          }
          next();
        }
      }
    })
  );

  const server = app.listen(0);
  try {
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}/api/v1`;

    // Teacher blocked from school payroll admin endpoint (403)
    const adminResp = await fetch(`${base}/school-payroll/batches?schoolId=${SCHOOL_A}`);
    assert.equal(adminResp.status, 403);

    // Teacher can fetch own payslips via /school-payroll/me/payslips
    const selfResp = await fetch(`${base}/school-payroll/me/payslips?schoolId=${SCHOOL_A}`);
    assert.equal(selfResp.status, 200);
    const selfJson = (await selfResp.json()) as { payslips: Array<{ employeeProfileId: string }> };
    assert.equal(selfJson.payslips.length, 1);
    assert.equal(selfJson.payslips[0].employeeProfileId, emp1.id);

    // Teacher blocked from targeting another employee via query param (403)
    const idorResp = await fetch(
      `${base}/school-payroll/me/payslips?schoolId=${SCHOOL_A}&employeeId=${emp2.id}`
    );
    assert.equal(idorResp.status, 403);

    // Bursar blocked from finalizing via HTTP route (403)
    activePrincipal = makePrincipal(TENANT_A, SCHOOL_A, BURSAR_ID, ['school_bursar']);
    activeActor = makeActor(TENANT_A, BURSAR_ID, 'school_bursar');
    const bursarFinResp = await fetch(`${base}/school-payroll/batches/${batchA.id}/finalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ schoolId: SCHOOL_A })
    });
    assert.equal(bursarFinResp.status, 403);
  } finally {
    server.close();
  }

  // Teacher's Suite route test: authenticated teacher sees ONLY own payslips across verified affiliation
  const tsRuntime = createTeachersSuiteRuntime({
    signingSecret: 'test-signing-secret-f21-teachers-suite-32bytes'
  });
  tsRuntime.staffPayrollService = service;
  const identity = tsRuntime.f0Identity.registerCsuid({
    email: 'adaeze.payroll@school.test',
    password: 'StrongPassword123!',
    fullName: 'Adaeze Okonkwo',
    verifiedIdpProof: {
      provider: 'verified_idp',
      subject: 'idp-sub-adaeze-001',
      email: 'adaeze.payroll@school.test',
      emailVerified: true,
      proofReference: 'proof-ref-adaeze-001'
    }
  });
  const teacherCsuid = identity.csuid;
  tsRuntime.f0Identity.registerTeacherSuiteWorkspace({
    csuid: teacherCsuid,
    displayName: 'Adaeze Personal Teacher Workspace'
  });
  const authResult = tsRuntime.f0Identity.authenticateIndividual({
    email: 'adaeze.payroll@school.test',
    password: 'StrongPassword123!'
  });

  // Re-bind employee 1 to Teacher Suite CSUID & link active school affiliation
  await service.upsertEmployeePayrollProfile(prinA, actorPrinA, SCHOOL_A, {
    hrEmployeeId: HR_EMP_1,
    userId: TEACHER_1_USER_ID,
    csuid: teacherCsuid,
    staffNumber: 'STF-001',
    displayName: 'Adaeze Okonkwo',
    staffCategory: 'teaching',
    employmentStatus: 'active',
    basicSalaryMinor: 25_000_000
  });
  const batchTs = await service.createPayrollBatch(prinA, actorPrinA, SCHOOL_A, { periodCode: '2026-10' });
  await service.calculatePayrollBatch(prinA, actorPrinA, SCHOOL_A, batchTs.id);
  await service.approveAndFinalizePayrollBatch(prinA, actorPrinA, SCHOOL_A, batchTs.id);

  tsRuntime.f0Identity.linkSchoolAffiliation({
    csuid: teacherCsuid,
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    applicationInstanceId: INSTANCE_A,
    schoolName: 'Unity Model College',
    roleInSchool: 'teacher'
  });

  const tsApp = express();
  tsApp.use(express.json());
  tsApp.use('/api/v1', createTeachersSuiteRouter(tsRuntime));
  const tsServer = tsApp.listen(0);
  try {
    const addr = tsServer.address() as { port: number };
    const tsResp = await fetch(`http://127.0.0.1:${addr.port}/api/v1/teachers-suite/payroll/me/payslips`, {
      headers: { Authorization: `Bearer ${authResult.sessionToken}` }
    });
    assert.equal(tsResp.status, 200);
    const tsJson = (await tsResp.json()) as {
      ownerCsuid: string;
      payslips: Array<{ csuid: string; schoolName?: string }>;
    };
    assert.equal(tsJson.ownerCsuid, teacherCsuid);
    assert.equal(tsJson.payslips.length, 2, 'Teacher receives both of her own finalized payslips (2026-09 & 2026-10)');
    assert.ok(tsJson.payslips.every(p => p.schoolName === 'Unity Model College'));
    assert.ok(tsJson.payslips.some(p => p.csuid === teacherCsuid));

    // Unaffiliated school request rejected (403)
    const badSchoolResp = await fetch(
      `http://127.0.0.1:${addr.port}/api/v1/teachers-suite/payroll/me/payslips?schoolId=${SCHOOL_B}`,
      { headers: { Authorization: `Bearer ${authResult.sessionToken}` } }
    );
    assert.equal(badSchoolResp.status, 403);
  } finally {
    tsServer.close();
  }
});

test('Scenario 11: F20 School Finance Idempotent Accounting Integration & Outage Recovery', async () => {
  const repo = new InMemoryPayrollRepository();
  const f20 = new MockF20Port();
  f20.available = false; // Simulate F20 unavailable at finalization time

  const service = new StaffPayrollService({ repository: repo, f20Port: f20 });
  const prinPrincipal = makePrincipal(TENANT_A, SCHOOL_A, PRINCIPAL_ID, ['principal']);
  const prinActor = makeActor(TENANT_A, PRINCIPAL_ID, 'principal');

  await service.provisionFeature(prinPrincipal, prinActor, {
    schoolId: SCHOOL_A,
    applicationInstanceId: INSTANCE_A,
    governanceMode: 'principal_only'
  });
  await seedTwoEmployees(service, prinPrincipal, prinActor, SCHOOL_A);
  const batch = await service.createPayrollBatch(prinPrincipal, prinActor, SCHOOL_A, {
    periodCode: '2027-02'
  });
  await service.calculatePayrollBatch(prinPrincipal, prinActor, SCHOOL_A, batch.id);

  // Finalization MUST succeed even when F20 is unavailable, preserving retryable outbox event
  const fin = await service.approveAndFinalizePayrollBatch(prinPrincipal, prinActor, SCHOOL_A, batch.id);
  assert.equal(fin.batch.status, 'FINALIZED');
  assert.equal(fin.f20Event?.status, 'f20_unavailable');
  assert.equal(f20.postedJournals.size, 0);

  // F20 recovers -> retry posts balanced accrual once
  f20.available = true;
  const retried1 = await service.retryPendingF20Events(prinPrincipal, prinActor, SCHOOL_A);
  assert.equal(retried1.length, 1);
  assert.equal(retried1[0].status, 'posted');
  assert.ok(retried1[0].f20JournalEntryId);
  assert.equal(f20.postedJournals.size, 1);

  // Second retry MUST be idempotent (zero duplicate journals)
  const callsBefore = f20.postCalls;
  const retried2 = await service.retryPendingF20Events(prinPrincipal, prinActor, SCHOOL_A);
  assert.equal(retried2[0].f20JournalEntryId, retried1[0].f20JournalEntryId);
  assert.equal(f20.postCalls, callsBefore, 'Already-posted F20 event never double-posts');
});

test('Scenario 12: Independent Provisioning, Standalone Migration 117, Retention-Safe Deprovisioning & UI Rendering', async () => {
  // 1. Canonical Registration & Migration 117 Registry
  assert.ok((CANONICAL_SCHOOL_FEATURE_IDS as readonly string[]).includes('staff_payroll_management'));
  assert.ok((CANONICAL_FEATURE_CODES as readonly string[]).includes('F21'));
  const m117Entry = getCanonicalMigrationEntry(117);
  assert.ok(m117Entry);
  assert.equal(m117Entry.filename, '117_f21_staff_payroll_management.sql');
  assert.equal(m117Entry.standaloneSchoolSafe, true);
  assert.deepEqual(getCanonicalMigrationsForFeature('staff_payroll_management'), [117]);

  // Verify Migration 117 SQL has Forced RLS, REVOKE ALL FROM PUBLIC, immutability triggers, and zero raw PSP secrets
  const sqlPath = path.join(process.cwd(), 'src', 'db', 'migrations', '117_f21_staff_payroll_management.sql');
  const sql117 = fs.readFileSync(sqlPath, 'utf8');
  assert.match(sql117, /FORCE ROW LEVEL SECURITY/i);
  assert.match(sql117, /REVOKE ALL ON TABLE/i);
  assert.match(sql117, /prevent_finalized_payroll_batch_mutation/i);
  assert.match(sql117, /prevent_finalized_line_item_mutation/i);
  assert.match(sql117, /prevent_append_only_mutation/i);
  assert.doesNotMatch(sql117, /psp_secret_key|api_secret_plaintext/i);

  // 2. Independent Provisioning via Composition Engine: selecting F21 MUST NOT auto-provision F20 or F3
  const composition = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_features',
    templateId: 'school-standard',
    templateVersion: '1',
    deploymentArchitecture: 'dedicated_database',
    selectedSuites: [],
    selectedFeatures: ['staff_payroll_management']
  });
  assert.equal(composition.valid, true, `Composition errors: ${composition.errors.join('; ')}`);
  assert.ok(composition.resolvedInstallOrder.includes('staff_payroll_management'));
  assert.ok(composition.databaseArchitecture.requiredMigrations.includes(117), 'Migration 117 must be included in required migrations');
  assert.ok(!composition.resolvedInstallOrder.includes('school_finance'), 'F21 must NOT silently provision F20');
  assert.ok(!composition.resolvedInstallOrder.includes('cf_hr'), 'F21 must NOT silently provision F3 HR');

  // 3. HR Sync + Deactivation + Retention-Safe Deprovisioning preserving historical payroll records
  const repo = new InMemoryPayrollRepository();
  const hrPort = new MockHrPort([
    {
      hrEmployeeId: HR_EMP_1,
      userId: TEACHER_1_USER_ID,
      csuid: 'CSUID-TCH-0001',
      staffNumber: 'STF-001',
      fullName: 'Adaeze Okonkwo',
      staffCategory: 'teaching',
      employmentStatus: 'active'
    }
  ]);
  const service = new StaffPayrollService({ repository: repo, hrPort });
  const prinPrincipal = makePrincipal(TENANT_A, SCHOOL_A, PRINCIPAL_ID, ['principal']);
  const prinActor = makeActor(TENANT_A, PRINCIPAL_ID, 'principal');

  await service.provisionFeature(prinPrincipal, prinActor, {
    schoolId: SCHOOL_A,
    applicationInstanceId: INSTANCE_A,
    governanceMode: 'principal_only'
  });
  const synced = await service.syncEmployeesFromHr(prinPrincipal, prinActor, SCHOOL_A);
  assert.equal(synced.syncedCount, 1);

  await service.upsertEmployeePayrollProfile(prinPrincipal, prinActor, SCHOOL_A, {
    hrEmployeeId: HR_EMP_1,
    staffNumber: 'STF-001',
    displayName: 'Adaeze Okonkwo',
    staffCategory: 'teaching',
    employmentStatus: 'active',
    basicSalaryMinor: 20_000_000
  });
  const batch = await service.createPayrollBatch(prinPrincipal, prinActor, SCHOOL_A, {
    periodCode: '2027-03'
  });
  await service.calculatePayrollBatch(prinPrincipal, prinActor, SCHOOL_A, batch.id);
  await service.approveAndFinalizePayrollBatch(prinPrincipal, prinActor, SCHOOL_A, batch.id);

  // Deactivate blocks new batches while retaining records
  await service.deactivateFeature(prinPrincipal, prinActor, SCHOOL_A, 'Seasonal pause');
  await assert.rejects(
    () => service.createPayrollBatch(prinPrincipal, prinActor, SCHOOL_A, { periodCode: '2027-04' }),
    (err: unknown) => err instanceof StaffPayrollError && err.code === 'F21_FEATURE_INACTIVE'
  );

  const deprov = await service.deprovisionFeatureWithRetentionGuard(
    prinPrincipal,
    prinActor,
    SCHOOL_A,
    'End of contract'
  );
  assert.equal(deprov.historicalRecordsPreserved, true);
  assert.equal(deprov.retainedBatchesCount, 1);
  assert.equal((await service.listBatches(prinPrincipal, prinActor, SCHOOL_A)).length, 1);

  // 4. React UI rendering sanity checks (no runtime errors, clean financial display)
  const adminHtml = renderToStaticMarkup(
    React.createElement(PayrollManagementWorkspace, {
      schoolId: SCHOOL_A,
      schoolName: 'Unity Model College',
      currentUserRole: 'proprietor',
      initialConfig: deprov.config,
      initialBatches: [batch]
    })
  );
  assert.match(adminHtml, /Unity Model College Payroll Operations/);
  assert.match(adminHtml, /F21 — Staff Salaries, Allowances &amp; Payments Management/);

  const teacherHtml = renderToStaticMarkup(
    React.createElement(TeacherPayslipsPanel, {
      sessionToken: null,
      initialPayslips: [
        {
          id: 'ps-1',
          tenantId: TENANT_A,
          schoolId: SCHOOL_A,
          schoolName: 'Unity Model College',
          payrollBatchId: batch.id,
          payrollLineItemId: 'line-1',
          employeeProfileId: 'emp-1',
          hrEmployeeId: HR_EMP_1,
          csuid: 'CSUID-TCH-0001',
          userId: TEACHER_1_USER_ID,
          periodCode: '2027-03',
          payslipNumber: 'PS-2027-03-STF-001',
          currencyCode: 'NGN',
          basicSalaryMinor: 20_000_000,
          allowancesTotalMinor: 5_000_000,
          additionalEarningsMinor: 0,
          grossPayMinor: 25_000_000,
          totalEmployeeDeductionsMinor: 3_500_000,
          totalEmployerContributionsMinor: 2_000_000,
          netPayMinor: 21_500_000,
          allowancesBreakdown: [],
          deductionsBreakdown: [],
          paymentStatus: 'paid',
          verifiedPaymentReference: 'PSK-VERIFIED-999',
          paidAt: new Date().toISOString(),
          issuedAt: new Date().toISOString()
        }
      ]
    })
  );
  assert.match(teacherHtml, /PS-2027-03-STF-001/);
  assert.match(teacherHtml, /PSK-VERIFIED-999/);
});
