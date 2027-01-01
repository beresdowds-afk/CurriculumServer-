/**
 * Client API adapter for F21 — Staff Salaries, Allowances & Payments Management
 * Zero PSP credentials are ever handled or stored in client code.
 */

import type {
  EligibleSchoolPspProvider,
  PayrollAllowanceRecord,
  PayrollApprovalRecord,
  PayrollAuditEventRecord,
  PayrollBatchRecord,
  PayrollEmployeeProfileRecord,
  PayrollF20AccountingEventRecord,
  PayrollGovernanceConfigRecord,
  PayrollGovernanceMode,
  PayrollLineItemRecord,
  PayrollPaymentInstructionRecord,
  PayrollPaymentReconciliationRecord,
  PayrollPayslipRecord,
  PayrollPspProviderCode,
  PayrollReadinessStatus,
  PayrollSalaryGradeRecord,
  PayrollSalaryHistoryRecord
} from '../../packages/shared-types/src/staffPayroll';

async function requestJson<T>(
  url: string,
  options: RequestInit = {},
  bearerToken?: string | null
): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string> | undefined)
  };
  if (bearerToken) {
    headers.Authorization = `Bearer ${bearerToken}`;
  }

  const res = await fetch(url, {
    credentials: 'include',
    ...options,
    headers
  });

  const body = (await res.json().catch(() => ({}))) as {
    success?: boolean;
    error?: string;
    code?: string;
  } & T;

  if (!res.ok || body.success === false) {
    throw new Error(body.error || `Payroll API request failed (HTTP ${res.status}).`);
  }
  return body;
}

function schoolQuery(schoolId: string): string {
  return `schoolId=${encodeURIComponent(schoolId)}`;
}

export const payrollClient = {
  async getReadiness(schoolId: string): Promise<PayrollReadinessStatus> {
    const res = await requestJson<{ readiness: PayrollReadinessStatus }>(
      `/api/v1/school-payroll/readiness?${schoolQuery(schoolId)}`
    );
    return res.readiness;
  },

  async provisionFeature(input: {
    schoolId: string;
    applicationInstanceId: string;
    governanceMode: PayrollGovernanceMode;
    currencyCode?: string;
  }): Promise<PayrollGovernanceConfigRecord> {
    const res = await requestJson<{ config: PayrollGovernanceConfigRecord }>(
      `/api/v1/school-payroll/provision`,
      { method: 'POST', body: JSON.stringify(input) }
    );
    return res.config;
  },

  async getGovernance(schoolId: string): Promise<PayrollGovernanceConfigRecord> {
    const res = await requestJson<{ config: PayrollGovernanceConfigRecord }>(
      `/api/v1/school-payroll/governance?${schoolQuery(schoolId)}`
    );
    return res.config;
  },

  async updateGovernance(
    schoolId: string,
    patch: {
      governanceMode?: PayrollGovernanceMode;
      defaultPspProvider?: PayrollPspProviderCode | null;
      payeEnabled?: boolean;
      pensionEnabled?: boolean;
      pensionEmployeeRateBps?: number;
      pensionEmployerRateBps?: number;
      f20AutoPostEnabled?: boolean;
    }
  ): Promise<PayrollGovernanceConfigRecord> {
    const res = await requestJson<{ config: PayrollGovernanceConfigRecord }>(
      `/api/v1/school-payroll/governance`,
      { method: 'PUT', body: JSON.stringify({ schoolId, ...patch }) }
    );
    return res.config;
  },

  async listEligiblePsps(schoolId: string): Promise<readonly EligibleSchoolPspProvider[]> {
    const res = await requestJson<{ providers: readonly EligibleSchoolPspProvider[] }>(
      `/api/v1/school-payroll/psps/eligible?${schoolQuery(schoolId)}`
    );
    return res.providers;
  },

  async syncEmployeesFromHr(schoolId: string): Promise<{
    syncedCount: number;
    profiles: readonly PayrollEmployeeProfileRecord[];
  }> {
    return requestJson(`/api/v1/school-payroll/employees/sync-hr`, {
      method: 'POST',
      body: JSON.stringify({ schoolId })
    });
  },

  async listEmployees(schoolId: string): Promise<readonly PayrollEmployeeProfileRecord[]> {
    const res = await requestJson<{ employees: readonly PayrollEmployeeProfileRecord[] }>(
      `/api/v1/school-payroll/employees?${schoolQuery(schoolId)}`
    );
    return res.employees;
  },

  async upsertEmployeeProfile(
    schoolId: string,
    payload: Record<string, unknown>
  ): Promise<PayrollEmployeeProfileRecord> {
    const res = await requestJson<{ profile: PayrollEmployeeProfileRecord }>(
      `/api/v1/school-payroll/employees`,
      { method: 'POST', body: JSON.stringify({ schoolId, ...payload }) }
    );
    return res.profile;
  },

  async listSalaryGrades(schoolId: string): Promise<readonly PayrollSalaryGradeRecord[]> {
    const res = await requestJson<{ grades: readonly PayrollSalaryGradeRecord[] }>(
      `/api/v1/school-payroll/salary-grades?${schoolQuery(schoolId)}`
    );
    return res.grades;
  },

  async listBatches(schoolId: string): Promise<readonly PayrollBatchRecord[]> {
    const res = await requestJson<{ batches: readonly PayrollBatchRecord[] }>(
      `/api/v1/school-payroll/batches?${schoolQuery(schoolId)}`
    );
    return res.batches;
  },

  async createBatch(
    schoolId: string,
    payload: { periodCode: string; title?: string; isSupplementary?: boolean }
  ): Promise<PayrollBatchRecord> {
    const res = await requestJson<{ batch: PayrollBatchRecord }>(
      `/api/v1/school-payroll/batches`,
      { method: 'POST', body: JSON.stringify({ schoolId, ...payload }) }
    );
    return res.batch;
  },

  async getBatchDetail(
    schoolId: string,
    batchId: string
  ): Promise<{
    batch: PayrollBatchRecord;
    lineItems: readonly PayrollLineItemRecord[];
    approvals: readonly PayrollApprovalRecord[];
    paymentInstructions: readonly PayrollPaymentInstructionRecord[];
    reconciliations: readonly PayrollPaymentReconciliationRecord[];
    f20Events: readonly PayrollF20AccountingEventRecord[];
  }> {
    return requestJson(
      `/api/v1/school-payroll/batches/${encodeURIComponent(batchId)}?${schoolQuery(schoolId)}`
    );
  },

  async calculateBatch(schoolId: string, batchId: string): Promise<{
    batch: PayrollBatchRecord;
    lineItems: readonly PayrollLineItemRecord[];
  }> {
    return requestJson(
      `/api/v1/school-payroll/batches/${encodeURIComponent(batchId)}/calculate`,
      { method: 'POST', body: JSON.stringify({ schoolId }) }
    );
  },

  async submitBatch(schoolId: string, batchId: string): Promise<PayrollBatchRecord> {
    const res = await requestJson<{ batch: PayrollBatchRecord }>(
      `/api/v1/school-payroll/batches/${encodeURIComponent(batchId)}/submit`,
      { method: 'POST', body: JSON.stringify({ schoolId }) }
    );
    return res.batch;
  },

  async rejectBatch(schoolId: string, batchId: string, reason: string): Promise<PayrollBatchRecord> {
    const res = await requestJson<{ batch: PayrollBatchRecord }>(
      `/api/v1/school-payroll/batches/${encodeURIComponent(batchId)}/reject`,
      { method: 'POST', body: JSON.stringify({ schoolId, reason }) }
    );
    return res.batch;
  },

  async finalizeBatch(schoolId: string, batchId: string): Promise<{
    batch: PayrollBatchRecord;
    payslipsIssued: number;
    f20Event: PayrollF20AccountingEventRecord | null;
  }> {
    return requestJson(
      `/api/v1/school-payroll/batches/${encodeURIComponent(batchId)}/finalize`,
      { method: 'POST', body: JSON.stringify({ schoolId }) }
    );
  },

  async authorizePayment(
    schoolId: string,
    batchId: string,
    selectedPspProvider: PayrollPspProviderCode
  ): Promise<PayrollBatchRecord> {
    const res = await requestJson<{ batch: PayrollBatchRecord }>(
      `/api/v1/school-payroll/batches/${encodeURIComponent(batchId)}/authorize-payment`,
      { method: 'POST', body: JSON.stringify({ schoolId, selectedPspProvider }) }
    );
    return res.batch;
  },

  async initiatePayment(schoolId: string, batchId: string): Promise<{
    batch: PayrollBatchRecord;
    instructions: readonly PayrollPaymentInstructionRecord[];
    idempotentReplay: boolean;
  }> {
    return requestJson(
      `/api/v1/school-payroll/batches/${encodeURIComponent(batchId)}/initiate-payment`,
      { method: 'POST', body: JSON.stringify({ schoolId }) }
    );
  },

  async verifyInstruction(schoolId: string, instructionId: string): Promise<{
    instruction: PayrollPaymentInstructionRecord;
    reconciliation: PayrollPaymentReconciliationRecord;
    batch: PayrollBatchRecord;
  }> {
    return requestJson(
      `/api/v1/school-payroll/payments/${encodeURIComponent(instructionId)}/verify`,
      { method: 'POST', body: JSON.stringify({ schoolId }) }
    );
  },

  async retryInstruction(schoolId: string, instructionId: string): Promise<{
    retryInstruction: PayrollPaymentInstructionRecord;
    batch: PayrollBatchRecord;
  }> {
    return requestJson(
      `/api/v1/school-payroll/payments/${encodeURIComponent(instructionId)}/retry`,
      { method: 'POST', body: JSON.stringify({ schoolId }) }
    );
  },

  async listF20Events(schoolId: string): Promise<readonly PayrollF20AccountingEventRecord[]> {
    const res = await requestJson<{ events: readonly PayrollF20AccountingEventRecord[] }>(
      `/api/v1/school-payroll/f20-events?${schoolQuery(schoolId)}`
    );
    return res.events;
  },

  async retryF20Events(schoolId: string): Promise<readonly PayrollF20AccountingEventRecord[]> {
    const res = await requestJson<{ events: readonly PayrollF20AccountingEventRecord[] }>(
      `/api/v1/school-payroll/f20-events/retry`,
      { method: 'POST', body: JSON.stringify({ schoolId }) }
    );
    return res.events;
  },

  async listAuditEvents(schoolId: string): Promise<readonly PayrollAuditEventRecord[]> {
    const res = await requestJson<{ events: readonly PayrollAuditEventRecord[] }>(
      `/api/v1/school-payroll/audit?${schoolQuery(schoolId)}`
    );
    return res.events;
  },

  async listTeacherSuiteMyPayslips(bearerToken: string | null): Promise<{
    ownerCsuid: string;
    affiliationsCount: number;
    payslips: readonly PayrollPayslipRecord[];
    salaryHistory: readonly PayrollSalaryHistoryRecord[];
    allowances: readonly PayrollAllowanceRecord[];
    notice?: string;
  }> {
    return requestJson(`/api/v1/teachers-suite/payroll/me/payslips`, {}, bearerToken);
  }
};
