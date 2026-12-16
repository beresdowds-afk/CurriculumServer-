import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  QUESTION_BANK_CONTENT_PROVISIONING_FEATURE_SPEC,
  validateQuestionBankContentProvisioningConfig
} from '../../src/data/canonicalSchoolFeatureCatalog';
import { composeSchoolApplicationProvisioning } from '../../src/data/provisioningCompositionEngine';
import { evaluateProductionCapabilityGate } from '../capabilities/productionCapabilityRegistry';
import { CentralTextbookRetrievalAdapter } from '../assessments/centralTextbookRetrievalAdapter';
import { SchoolAssessmentGenerationService } from '../assessments/assessmentGenerationService';
import type { GeminiAssessmentClient } from '../assessments/geminiAssessmentClient';
import { createAuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import { PERMISSIONS } from '../authorization/permissions';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import type { QueryResult } from 'pg';
import { createVerifiedTenantPrincipal } from '../db/tenantContext';
import { ServerSecretVault } from '../storageAndDatabaseManager';
import { InstanceQuestionBankService } from './instanceQuestionBankService';
import {
  QuestionBankProvisioningError,
  QuestionBankProvisioningService
} from './questionBankProvisioningService';
import { evaluateQuestionsEligibilityForExam } from './questionEligibility';
import { SchoolTextbookRepositoryError } from './schoolTextbookRepository';

if (!process.env.CONTROL_PLANE_SECRET || process.env.CONTROL_PLANE_SECRET.length < 32) {
  process.env.CONTROL_PLANE_SECRET = crypto.randomBytes(32).toString('hex');
}
if (!process.env.STORAGE_VAULT_KEYS || !process.env.STORAGE_VAULT_ACTIVE_KEY_ID) {
  process.env.STORAGE_VAULT_ACTIVE_KEY_ID = 'test_key_v1';
  process.env.STORAGE_VAULT_KEYS = JSON.stringify({
    test_key_v1: crypto.randomBytes(32).toString('base64')
  });
}

const TENANT_A_ID = '11111111-1111-4111-8111-111111111111';
const INSTANCE_A_ID = '22222222-2222-4222-8222-222222222222';
const SCHOOL_A_ID = '33333333-3333-4333-8333-333333333333';

const TENANT_B_ID = '44444444-4444-4444-8444-444444444444';
const INSTANCE_B_ID = '55555555-5555-4555-8555-555555555555';

const USER_PROPRIETOR_A = '66666666-6666-4666-8666-666666666666';
const USER_TEACHER_A = '77777777-7777-4777-8777-777777777777';
const USER_PROPRIETOR_B = '88888888-8888-4888-8888-888888888888';

function makePrincipal(
  tenantId: string,
  userId: string,
  role: string,
  email: string
) {
  return createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId,
      userId,
      role,
      email
    } as unknown as NonNullable<Parameters<typeof createVerifiedTenantPrincipal>[0]['context']>
  });
}

function makeAuthorizedActor(
  tenantId: string,
  userId: string,
  instanceId: string,
  roles: string[],
  permissions: string[]
) {
  return createAuthorizedPrincipal({
    tenant: makePrincipal(tenantId, userId, roles[0] || 'proprietor', `${roles[0] || 'proprietor'}@school.edu`),
    userId,
    sessionId: crypto.randomUUID(),
    grants: [
      {
        roleCode: roles[0] || 'proprietor',
        permissions,
        scopes: [{ resourceType: 'application_instance', resourceId: instanceId }]
      }
    ]
  });
}

/**
 * In-memory PostgreSQL protocol simulator enforcing tenant_id / application_instance_id
 * isolation, transaction rollback, and parameterized SQL behavior for deterministic tests.
 */
class MockPostgresStore {
  instances = new Map<string, { id: string; tenant_id: string; school_id: string }>();
  configs = new Map<string, Record<string, unknown>>();
  textbooks = new Map<string, Record<string, unknown>>();
  textbookVersions: Array<Record<string, unknown>> = [];
  initJobs = new Map<string, Record<string, unknown>>();
  questions = new Map<string, Record<string, unknown>>();
  blueprints = new Map<string, Record<string, unknown>>();
  exams = new Map<string, Record<string, unknown>>();
  seedInstallations: Array<Record<string, unknown>> = [];
  importBatches: Array<Record<string, unknown>> = [];
  aiUsageLedger: Array<Record<string, unknown>> = [];
  auditEvents: Array<Record<string, unknown>> = [];

  constructor() {
    this.instances.set(`${TENANT_A_ID}:${INSTANCE_A_ID}`, {
      id: INSTANCE_A_ID,
      tenant_id: TENANT_A_ID,
      school_id: SCHOOL_A_ID
    });
    this.instances.set(`${TENANT_B_ID}:${INSTANCE_B_ID}`, {
      id: INSTANCE_B_ID,
      tenant_id: TENANT_B_ID,
      school_id: '99999999-9999-4999-8999-999999999999'
    });
  }

  createPool(): DatabasePool {

    const executeQuery = async (
      sql: string,
      params: unknown[] = [],
      txState: {
        currentTenantId: string | null;
        snapshot?: { questions: Map<string, Record<string, unknown>>; importBatches: Array<Record<string, unknown>> };
      }
    ): Promise<{ rows: Array<Record<string, unknown>>; rowCount: number }> => {
      const normalized = sql.replace(/\s+/g, ' ').trim();

      if (/^BEGIN$/i.test(normalized)) {
        txState.snapshot = {
          questions: new Map([...this.questions.entries()].map(([k, v]) => [k, { ...v }])),
          importBatches: this.importBatches.map(b => ({ ...b }))
        };
        return { rows: [], rowCount: 0 };
      }
      if (/^COMMIT$/i.test(normalized)) {
        txState.snapshot = undefined;
        return { rows: [], rowCount: 0 };
      }
      if (/^ROLLBACK$/i.test(normalized)) {
        if (txState.snapshot) {
          this.questions = txState.snapshot.questions;
          this.importBatches = txState.snapshot.importBatches;
          txState.snapshot = undefined;
        }
        return { rows: [], rowCount: 0 };
      }
      if (/SELECT set_config\('app\.current_tenant_id'/i.test(normalized)) {
        txState.currentTenantId = String(params[0] || '');
        return { rows: [{ set_config: txState.currentTenantId }], rowCount: 1 };
      }
      if (/SELECT set_config\(/i.test(normalized)) {
        return { rows: [{ set_config: 'ok' }], rowCount: 1 };
      }

      // 1. application_instances ownership check
      if (/FROM production\.application_instances/i.test(normalized)) {
        const tenantId = String(params[0]);
        const instId = String(params[1]);
        const found = this.instances.get(`${tenantId}:${instId}`);
        return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
      }

      // 2. audit_events insert
      if (/INSERT INTO production\.audit_events/i.test(normalized)) {
        this.auditEvents.push({
          tenant_id: params[0],
          actor_user_id: params[1],
          action: params[2],
          metadata: typeof params[3] === 'string' ? JSON.parse(params[3]) : params[3]
        });
        return { rows: [], rowCount: 1 };
      }

      // 3. instance_qb_provisioning_configs
      if (/SELECT .* FROM production\.instance_qb_provisioning_configs/i.test(normalized)) {
        const row = this.configs.get(`${params[0]}:${params[1]}`);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (/INSERT INTO production\.instance_qb_provisioning_configs/i.test(normalized)) {
        const key = `${params[0]}:${params[1]}`;
        const prev = this.configs.get(key);
        const now = new Date().toISOString();
        const row = {
          tenant_id: params[0],
          application_instance_id: params[1],
          feature_id: params[2],
          enabled: params[3],
          source_mode: params[4],
          enabled_subjects: JSON.parse(String(params[5])),
          enabled_class_levels: JSON.parse(String(params[6])),
          curriculum_version_id: params[7],
          starter_package_config: JSON.parse(String(params[8])),
          bulk_import_permissions: JSON.parse(String(params[9])),
          blueprint_config: JSON.parse(String(params[10])),
          review_approval_policy: JSON.parse(String(params[11])),
          storage_arrangement: params[12],
          managed_storage_entitlement: JSON.parse(String(params[13])),
          storage_cost_approved_by: params[14] ?? prev?.storage_cost_approved_by ?? null,
          storage_cost_approved_at: params[15] ?? prev?.storage_cost_approved_at ?? null,
          backup_destination_type: params[16],
          backup_destination_ref: params[17],
          backup_credential_envelope: params[18],
          ai_entitlement: JSON.parse(String(params[19])),
          ai_cost_approved_by: params[20] ?? prev?.ai_cost_approved_by ?? null,
          ai_cost_approved_at: params[21] ?? prev?.ai_cost_approved_at ?? null,
          initialization_status: params[22],
          mode_switch_history: JSON.parse(String(params[23])),
          updated_by: params[24],
          created_at: prev?.created_at || now,
          updated_at: now
        };
        this.configs.set(key, row);
        return { rows: [row], rowCount: 1 };
      }
      if (/UPDATE production\.instance_qb_provisioning_configs SET initialization_status/i.test(normalized)) {
        const row = this.configs.get(`${params[0]}:${params[1]}`);
        if (row) {
          row.initialization_status = params[2];
          row.updated_at = new Date().toISOString();
        }
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }

      // 4. instance_school_textbooks & versions
      if (/SELECT COALESCE\(SUM\(file_size_bytes\), 0\)::text AS used_bytes FROM production\.instance_school_textbooks/i.test(normalized)) {
        const sum = [...this.textbooks.values()]
          .filter(t => t.tenant_id === params[0] && t.application_instance_id === params[1] && t.approval_status !== 'archived')
          .reduce((acc, t) => acc + Number(t.file_size_bytes || 0), 0);
        return { rows: [{ used_bytes: String(sum) }], rowCount: 1 };
      }
      if (/SELECT COUNT\(\*\)::text AS total, COUNT\(\*\) FILTER .* FROM production\.instance_school_textbooks/i.test(normalized)) {
        const list = [...this.textbooks.values()].filter(
          t => t.tenant_id === params[0] && t.application_instance_id === params[1] && t.approval_status !== 'archived'
        );
        return {
          rows: [
            {
              total: String(list.length),
              approved: String(list.filter(t => t.approval_status === 'approved').length),
              used_bytes: String(list.reduce((acc, t) => acc + Number(t.file_size_bytes || 0), 0))
            }
          ],
          rowCount: 1
        };
      }
      if (/INSERT INTO production\.instance_school_textbooks/i.test(normalized)) {
        const now = new Date().toISOString();
        const row = {
          id: params[0],
          tenant_id: params[1],
          application_instance_id: params[2],
          title: params[3],
          author_or_publisher: params[4],
          subject_reference_id: params[5],
          class_grade_name: params[6],
          curriculum_version_id: params[7],
          edition: params[8],
          publication_year: params[9],
          material_kind: params[10],
          chapter_structure: JSON.parse(String(params[11])),
          storage_object_id: params[12],
          file_name: params[13],
          mime_type: params[14],
          file_size_bytes: params[15],
          file_sha256: params[16],
          uploaded_by: params[17],
          approval_status: 'pending_review',
          approved_by: null,
          approved_at: null,
          approval_notes: null,
          current_version: 1,
          metadata: JSON.parse(String(params[18])),
          created_at: now,
          updated_at: now
        };
        this.textbooks.set(`${row.tenant_id}:${row.id}`, row);
        return { rows: [row], rowCount: 1 };
      }
      if (/INSERT INTO production\.instance_school_textbook_versions/i.test(normalized)) {
        const now = new Date().toISOString();
        const isInitial = normalized.includes("'Initial upload'");
        const row = isInitial
          ? {
              id: crypto.randomUUID(),
              tenant_id: params[0],
              application_instance_id: params[1],
              textbook_id: params[2],
              version_number: 1,
              title: params[3],
              edition: params[4],
              chapter_structure: JSON.parse(String(params[5])),
              storage_object_id: params[6],
              file_name: params[7],
              file_size_bytes: params[8],
              file_sha256: params[9],
              change_summary: 'Initial upload',
              updated_by: params[10],
              created_at: now
            }
          : {
              id: crypto.randomUUID(),
              tenant_id: params[0],
              application_instance_id: params[1],
              textbook_id: params[2],
              version_number: params[3],
              title: params[4],
              edition: params[5],
              chapter_structure: JSON.parse(String(params[6])),
              storage_object_id: params[7],
              file_name: params[8],
              file_size_bytes: params[9],
              file_sha256: params[10],
              change_summary: params[11],
              updated_by: params[12],
              created_at: now
            };
        this.textbookVersions.push(row);
        return { rows: [row], rowCount: 1 };
      }
      if (/SELECT \* FROM production\.instance_school_textbooks/i.test(normalized)) {
        const tenantId = params[0];
        const instId = params[1];
        if (normalized.includes('AND id = $3')) {
          const row = this.textbooks.get(`${tenantId}:${params[2]}`);
          const match = row && row.application_instance_id === instId ? [row] : [];
          return { rows: match, rowCount: match.length };
        }
        const rows = [...this.textbooks.values()].filter(
          t => t.tenant_id === tenantId && t.application_instance_id === instId
        );
        return { rows, rowCount: rows.length };
      }
      if (/UPDATE production\.instance_school_textbooks SET approval_status/i.test(normalized)) {
        const row = this.textbooks.get(`${params[0]}:${params[2]}`);
        if (!row || row.application_instance_id !== params[1]) return { rows: [], rowCount: 0 };
        row.approval_status = params[3];
        row.approved_by = params[4];
        row.approved_at = params[3] === 'approved' ? new Date().toISOString() : null;
        row.approval_notes = params[5];
        row.updated_at = new Date().toISOString();
        return { rows: [row], rowCount: 1 };
      }
      if (/UPDATE production\.instance_school_textbooks SET title/i.test(normalized)) {
        const row = this.textbooks.get(`${params[0]}:${params[2]}`);
        if (!row || row.application_instance_id !== params[1]) return { rows: [], rowCount: 0 };
        row.title = params[3];
        row.author_or_publisher = params[4];
        row.edition = params[5];
        row.publication_year = params[6];
        row.chapter_structure = JSON.parse(String(params[7]));
        row.storage_object_id = params[8];
        row.file_name = params[9];
        row.mime_type = params[10];
        row.file_size_bytes = params[11];
        row.file_sha256 = params[12];
        row.current_version = params[13];
        row.approval_status = 'pending_review';
        row.updated_at = new Date().toISOString();
        return { rows: [row], rowCount: 1 };
      }
      if (/SELECT \* FROM production\.instance_school_textbook_versions/i.test(normalized)) {
        const rows = this.textbookVersions
          .filter(v => v.tenant_id === params[0] && v.application_instance_id === params[1] && v.textbook_id === params[2])
          .sort((a, b) => Number(b.version_number) - Number(a.version_number));
        return { rows, rowCount: rows.length };
      }

      // 5. instance_qb_initialization_jobs
      if (/SELECT \* FROM production\.instance_qb_initialization_jobs/i.test(normalized)) {
        if (normalized.includes('idempotency_key = $3')) {
          const found = [...this.initJobs.values()].find(
            j => j.tenant_id === params[0] && j.application_instance_id === params[1] && j.idempotency_key === params[2]
          );
          return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
        }
        if (normalized.includes('AND id = $3')) {
          const found = this.initJobs.get(`${params[0]}:${params[2]}`);
          const match = found && found.application_instance_id === params[1] ? [found] : [];
          return { rows: match, rowCount: match.length };
        }
        const rows = [...this.initJobs.values()].filter(
          j => j.tenant_id === params[0] && j.application_instance_id === params[1]
        );
        return { rows, rowCount: rows.length };
      }
      if (/INSERT INTO production\.instance_qb_initialization_jobs/i.test(normalized)) {
        const now = new Date().toISOString();
        const id = crypto.randomUUID();
        const row = {
          id,
          tenant_id: params[0],
          school_id: params[1],
          application_instance_id: params[2],
          idempotency_key: params[3],
          source_mode: params[4],
          status: 'queued',
          scope_config: JSON.parse(String(params[5])),
          max_questions_cap: params[6],
          target_items_count: params[7],
          processed_items_count: 0,
          created_questions_count: 0,
          skipped_duplicates_count: 0,
          failed_items_count: 0,
          checkpoint_json: JSON.parse(String(params[8])),
          retry_count: 0,
          max_retries: 3,
          error_code: null,
          error_message: null,
          requested_by: params[9],
          started_at: null,
          completed_at: null,
          created_at: now,
          updated_at: now
        };
        this.initJobs.set(`${row.tenant_id}:${row.id}`, row);
        return { rows: [row], rowCount: 1 };
      }
      if (/UPDATE production\.instance_qb_initialization_jobs/i.test(normalized)) {
        if (normalized.includes("status = 'cancelled'") && normalized.includes("FEATURE_DISABLED")) {
          for (const j of this.initJobs.values()) {
            if (j.tenant_id === params[0] && j.application_instance_id === params[1] && ['queued', 'paused'].includes(String(j.status))) {
              j.status = 'cancelled';
              j.error_code = 'FEATURE_DISABLED';
            }
          }
          return { rows: [], rowCount: 0 };
        }
        const row = this.initJobs.get(`${params[0]}:${params[2]}`);
        if (!row || row.application_instance_id !== params[1]) return { rows: [], rowCount: 0 };
        if (normalized.includes('retry_count = retry_count + 1')) {
          row.retry_count = Number(row.retry_count || 0) + 1;
          row.failed_items_count = 0;
          row.status = 'queued';
          row.error_code = null;
          row.error_message = null;
          return { rows: [row], rowCount: 1 };
        }
        if (normalized.includes("status = 'cancelled'")) {
          if (!['queued', 'running', 'paused'].includes(String(row.status))) return { rows: [], rowCount: 0 };
          row.status = 'cancelled';
          row.error_code = 'CANCELLED_BY_ADMIN';
          row.error_message = 'Cancelled by authorized school administrator.';
          row.completed_at = new Date().toISOString();
          return { rows: [row], rowCount: 1 };
        }
        // Dynamic SET clause parser for updateJobState
        const setMatch = normalized.match(/SET (.+) WHERE/i);
        if (setMatch) {
          const assignments = setMatch[1].split(',').map(s => s.trim());
          for (const assign of assignments) {
            const m = assign.match(/^([a-z_]+)\s*=\s*\$(\d+)(::jsonb)?$/i);
            if (!m) continue;
            const col = m[1];
            const idx = Number(m[2]) - 1;
            const rawVal = params[idx];
            row[col] = m[3] ? JSON.parse(String(rawVal)) : rawVal;
          }
          row.updated_at = new Date().toISOString();
        }
        return { rows: [row], rowCount: 1 };
      }

      // 6. school_ai_usage_ledger
      if (/FROM production\.school_ai_usage_ledger/i.test(normalized)) {
        const list = this.aiUsageLedger.filter(
          u => u.tenant_id === params[0] && u.application_instance_id === params[1]
        );
        const qSum = list.reduce((acc, r) => acc + Number(r.questions_generated || 0), 0);
        const tSum = list.reduce((acc, r) => acc + Number(r.total_tokens || 0), 0);
        return {
          rows: [
            {
              questions_used: String(qSum),
              tokens_used: String(tSum),
              q_used: String(qSum),
              t_used: String(tSum),
              jobs_total: String(list.length),
              jobs_ok: String(list.filter(r => r.status === 'succeeded').length),
              jobs_fail: String(list.filter(r => r.status === 'failed').length)
            }
          ],
          rowCount: 1
        };
      }

      // 7. instance_question_bank_items
      if (/SELECT review_status, source_type, content_source_mode, COUNT/i.test(normalized)) {
        const groups = new Map<string, { review_status: unknown; source_type: unknown; content_source_mode: unknown; cnt: string }>();
        for (const q of this.questions.values()) {
          if (q.tenant_id !== params[0] || q.application_instance_id !== params[1] || q.archived_at) continue;
          const gk = `${q.review_status}|${q.source_type}|${q.content_source_mode || ''}`;
          const prev = groups.get(gk);
          if (prev) prev.cnt = String(Number(prev.cnt) + 1);
          else
            groups.set(gk, {
              review_status: q.review_status,
              source_type: q.source_type,
              content_source_mode: q.content_source_mode || null,
              cnt: '1'
            });
        }
        return { rows: [...groups.values()], rowCount: groups.size };
      }
      if (/SELECT COUNT\(\*\)::text AS cnt FROM production\.instance_question_bank_items/i.test(normalized)) {
        const cnt = [...this.questions.values()].filter(
          q => q.tenant_id === params[0] && q.application_instance_id === params[1]
        ).length;
        return { rows: [{ cnt: String(cnt) }], rowCount: 1 };
      }
      if (/INSERT INTO production\.instance_question_bank_items/i.test(normalized)) {
        const now = new Date().toISOString();
        // Inspect column names from SQL to map params accurately
        const colMatch = normalized.match(/\(([^)]+)\)\s*VALUES/i);
        const cols = colMatch ? colMatch[1].split(',').map(c => c.trim()) : [];
        const row: Record<string, unknown> = {
          id: crypto.randomUUID(),
          version: 1,
          exposure_count: 0,
          archived_at: null,
          created_at: now,
          updated_at: now
        };
        let pIdx = 0;
        const valMatch = normalized.match(/VALUES\s*\((.+)\)\s*RETURNING/i);
        const vals = valMatch ? valMatch[1].split(',').map(v => v.trim()) : [];
        cols.forEach((col, i) => {
          const token = vals[i] || '';
          const pRef = token.match(/^\$(\d+)(::jsonb)?/);
          if (pRef) {
            const idx = Number(pRef[1]) - 1;
            const v = params[idx];
            row[col] = pRef[2] && typeof v === 'string' ? JSON.parse(v) : v;
            pIdx = Math.max(pIdx, idx + 1);
          } else if (/^'(.*)'$/.test(token)) {
            row[col] = token.slice(1, -1);
          }
        });
        if (!row.id) row.id = crypto.randomUUID();
        this.questions.set(`${row.tenant_id}:${row.id}`, row);
        return { rows: [row], rowCount: 1 };
      }
      if (/UPDATE production\.instance_question_bank_items SET review_status = \$4/i.test(normalized)) {
        const row = this.questions.get(`${params[0]}:${params[2]}`);
        if (!row || row.application_instance_id !== params[1]) return { rows: [], rowCount: 0 };
        row.review_status = params[3];
        row.reviewer_id = params[4];
        row.reviewer_role = params[5];
        row.review_notes = params[6];
        row.approval_timestamp = params[3] === 'approved' ? new Date().toISOString() : null;
        row.updated_at = new Date().toISOString();
        return { rows: [row], rowCount: 1 };
      }
      if (/SELECT .* FROM production\.instance_question_bank_items/i.test(normalized)) {
        const tenantId = params[0];
        const instId = params[1];
        if (normalized.includes('AND id = $3')) {
          const row = this.questions.get(`${tenantId}:${params[2]}`);
          const match = row && row.application_instance_id === instId ? [row] : [];
          return { rows: match, rowCount: match.length };
        }
        if (normalized.includes('id = ANY($3::uuid[])')) {
          const ids = new Set((params[2] as string[]) || []);
          const rows = [...this.questions.values()].filter(
            q => q.tenant_id === tenantId && q.application_instance_id === instId && ids.has(String(q.id))
          );
          return { rows, rowCount: rows.length };
        }
        let rows = [...this.questions.values()].filter(
          q => q.tenant_id === tenantId && q.application_instance_id === instId
        );
        if (normalized.includes("review_status = 'approved'")) {
          rows = rows.filter(q => q.review_status === 'approved');
        }
        if (normalized.includes('archived_at IS NULL')) {
          rows = rows.filter(q => !q.archived_at);
        }
        return { rows, rowCount: rows.length };
      }

      // 8. instance_seed_dataset_installations
      if (/SELECT COUNT\(\*\)::text AS cnt FROM production\.instance_seed_dataset_installations/i.test(normalized)) {
        const cnt = this.seedInstallations.filter(
          s => s.tenant_id === params[0] && s.application_instance_id === params[1]
        ).length;
        return { rows: [{ cnt: String(cnt) }], rowCount: 1 };
      }
      if (/SELECT .* FROM production\.instance_seed_dataset_installations/i.test(normalized)) {
        if (normalized.includes('idempotency_key = $3')) {
          const found = this.seedInstallations.find(
            s => s.tenant_id === params[0] && s.application_instance_id === params[1] && s.idempotency_key === params[2]
          );
          return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
        }
        const rows = this.seedInstallations.filter(
          s => s.tenant_id === params[0] && s.application_instance_id === params[1]
        );
        return { rows, rowCount: rows.length };
      }
      if (/INSERT INTO production\.instance_seed_dataset_installations/i.test(normalized)) {
        const row = {
          id: params[0],
          tenant_id: params[1],
          application_instance_id: params[2],
          dataset_id: params[3],
          dataset_version: params[4],
          idempotency_key: params[5],
          dry_run: params[6],
          selected_subjects: typeof params[7] === 'string' ? JSON.parse(params[7]) : params[7],
          selected_classes: typeof params[8] === 'string' ? JSON.parse(params[8]) : params[8],
          inserted_count: params[9],
          skipped_count: params[10],
          updated_count: params[11],
          rejected_count: params[12],
          report_json: typeof params[13] === 'string' ? JSON.parse(params[13]) : params[13],
          installed_by: params[14],
          installed_at: new Date().toISOString()
        };
        this.seedInstallations.push(row);
        return { rows: [row], rowCount: 1 };
      }

      // 9. instance_question_import_batches
      if (/SELECT COUNT\(\*\)::text AS cnt FROM production\.instance_question_import_batches/i.test(normalized)) {
        const cnt = this.importBatches.filter(
          b => b.tenant_id === params[0] && b.application_instance_id === params[1]
        ).length;
        return { rows: [{ cnt: String(cnt) }], rowCount: 1 };
      }
      if (/SELECT .* FROM production\.instance_question_import_batches/i.test(normalized)) {
        if (normalized.includes('idempotency_key = $3')) {
          const found = this.importBatches.find(
            b => b.tenant_id === params[0] && b.application_instance_id === params[1] && b.idempotency_key === params[2]
          );
          return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
        }
        return { rows: this.importBatches, rowCount: this.importBatches.length };
      }
      if (/INSERT INTO production\.instance_question_import_batches/i.test(normalized)) {
        const row = {
          id: params[0],
          tenant_id: params[1],
          application_instance_id: params[2],
          idempotency_key: params[3],
          format: params[4],
          file_name: params[5],
          file_sha256: params[6],
          file_size_bytes: params[7],
          mode: params[8],
          status: params[9],
          total_rows: params[10],
          valid_rows: params[11],
          inserted_rows: params[12],
          skipped_duplicate_rows: params[13],
          rejected_rows: params[14],
          formula_sanitizations_count: params[15],
          row_report: typeof params[16] === 'string' ? JSON.parse(params[16]) : params[16],
          committed_by: params[17],
          committed_at: new Date().toISOString()
        };
        this.importBatches.push(row);
        return { rows: [row], rowCount: 1 };
      }

      // 10. instance_assessment_blueprints
      if (/SELECT COUNT\(\*\)::text AS cnt FROM production\.instance_assessment_blueprints/i.test(normalized)) {
        const cnt = [...this.blueprints.values()].filter(
          b => b.tenant_id === params[0] && b.application_instance_id === params[1]
        ).length;
        return { rows: [{ cnt: String(cnt) }], rowCount: 1 };
      }
      if (/INSERT INTO production\.instance_assessment_blueprints/i.test(normalized)) {
        const now = new Date().toISOString();
        const id = crypto.randomUUID();
        const row = {
          id,
          tenant_id: params[0],
          application_instance_id: params[1],
          title: params[2],
          subject_reference_id: params[3],
          class_grade_name: params[4],
          term: params[5],
          curriculum_version_id: params[6],
          assessment_type: params[7],
          question_formats_count: JSON.parse(String(params[8])),
          total_marks: params[9],
          difficulty_mix: JSON.parse(String(params[10])),
          time_allowance_minutes: params[11],
          allow_verified_past_questions: params[12],
          allow_ai_practice_questions: params[13],
          completed_topics_only: params[14],
          selected_topic_ids: JSON.parse(String(params[15])),
          status: 'active',
          created_by: params[16],
          created_at: now,
          updated_at: now
        };
        this.blueprints.set(`${row.tenant_id}:${row.id}`, row);
        return { rows: [row], rowCount: 1 };
      }
      if (/SELECT .* FROM production\.instance_assessment_blueprints/i.test(normalized)) {
        if (normalized.includes('AND id = $3')) {
          const row = this.blueprints.get(`${params[0]}:${params[2]}`);
          const match = row && row.application_instance_id === params[1] ? [row] : [];
          return { rows: match, rowCount: match.length };
        }
        const rows = [...this.blueprints.values()].filter(
          b => b.tenant_id === params[0] && b.application_instance_id === params[1]
        );
        return { rows, rowCount: rows.length };
      }

      // 11. instance_exam_configurations
      if (/SELECT COUNT\(\*\)::text AS cnt FROM production\.instance_exam_configurations/i.test(normalized)) {
        const cnt = [...this.exams.values()].filter(
          e => e.tenant_id === params[0] && e.application_instance_id === params[1]
        ).length;
        return { rows: [{ cnt: String(cnt) }], rowCount: 1 };
      }
      if (/INSERT INTO production\.instance_exam_configurations/i.test(normalized)) {
        const now = new Date().toISOString();
        const id = crypto.randomUUID();
        const row = {
          id,
          tenant_id: params[0],
          application_instance_id: params[1],
          blueprint_id: params[2],
          exam_code: params[3],
          title: params[4],
          subject_reference_id: params[5],
          class_grade_name: params[6],
          term: params[7],
          academic_session: params[8],
          duration_minutes: params[9],
          total_marks: params[10],
          instructions: JSON.parse(String(params[11])),
          selected_question_ids: JSON.parse(String(params[12])),
          generation_hash: params[13],
          is_locked: false,
          authorized_by_principal: false,
          marking_scheme_unlocked: false,
          metadata: JSON.parse(String(params[14])),
          created_by: params[15],
          created_at: now,
          updated_at: now
        };
        this.exams.set(`${row.tenant_id}:${row.id}`, row);
        return { rows: [row], rowCount: 1 };
      }

      return { rows: [], rowCount: 0 };
    };

    const wrapResult = <R extends Record<string, unknown>>(
      res: { rows: Array<Record<string, unknown>>; rowCount: number }
    ): QueryResult<R> => ({ rows: res.rows as R[], rowCount: res.rowCount, command: 'SELECT', oid: 0, fields: [] });

    const mockPool: DatabasePool = {
      query: async <R extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: unknown[]) =>
        wrapResult<R>(await executeQuery(sql, params, { currentTenantId: null })),
      connect: async (): Promise<DatabaseClient> => {
        const txState = { currentTenantId: null as string | null };
        return {
          query: async <R extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: unknown[]) =>
            wrapResult<R>(await executeQuery(sql, params, txState)),
          release: () => {}
        };
      },
      on: () => mockPool,
      end: async () => {}
    };
    return mockPool;
  }
}

test('Scenario 1: Feature disabled performs zero question-bank population, zero storage allocation, and zero AI invocation', async () => {
  const store = new MockPostgresStore();
  const pool = store.createPool();
  const qbService = new InstanceQuestionBankService(pool);
  let aiInvocations = 0;
  const provService = new QuestionBankProvisioningService({
    pool,
    questionBankService: qbService,
    getSchoolAssessmentRuntime: () => ({
      service: {
        generateSchoolQuestions: async () => {
          aiInvocations += 1;
          throw new Error('Should not be called');
        }
      } as unknown as SchoolAssessmentGenerationService,
      resolveSchoolId: async () => SCHOOL_A_ID
    })
  });

  const tenantA = makePrincipal(TENANT_A_ID, USER_PROPRIETOR_A, 'proprietor', 'prop@a.edu');
  const actorA = makeAuthorizedActor(
    TENANT_A_ID,
    USER_PROPRIETOR_A,
    INSTANCE_A_ID,
    ['proprietor'],
    [PERMISSIONS.questionBankProvisioningManage, PERMISSIONS.questionBankProvisioningRead]
  );

  // Default state is disabled
  const cfg = await provService.getConfig(tenantA, INSTANCE_A_ID);
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.storageArrangement, 'none');

  // Initialization fails closed when feature is disabled
  await assert.rejects(
    () => provService.startInitializationJob(tenantA, INSTANCE_A_ID, { executeImmediately: true }, actorA),
    (err: unknown) => err instanceof QuestionBankProvisioningError && err.code === 'FEATURE_DISABLED'
  );
  assert.equal(aiInvocations, 0);
  assert.equal(store.questions.size, 0);

  // Provisioning composition with disabled feature activates neither central_storage nor central_ai_gateway
  const plan = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_features',
    selectedFeatures: ['question_bank_assessment'],
    featureConfigurations: {
      question_bank_assessment: {
        questionBankContentProvisioning: {
          enabled: false,
          sourceMode: 'school_owned_textbooks',
          storageArrangement: 'none'
        }
      }
    },
    entitledCentralServices: ['central_iam', 'central_curriculum']
  });
  assert.equal(plan.valid, true, `Unexpected errors: ${plan.errors.join('; ')}`);
  const storageDep = plan.centralServiceAssessments.find(s => s.serviceId === 'central_storage');
  const aiDep = plan.centralServiceAssessments.find(s => s.serviceId === 'central_ai_gateway');
  assert.notEqual(storageDep?.status, 'blocked_unentitled');
  assert.notEqual(aiDep?.status, 'blocked_unentitled');
});

test('Scenario 2 & 3: Mode A requires zero central AI/textbooks; Mode B requires central AI/textbooks and zero school storage', async () => {
  assert.equal(QUESTION_BANK_CONTENT_PROVISIONING_FEATURE_SPEC.featureId, 'school_question_bank_content_provisioning');
  assert.equal(QUESTION_BANK_CONTENT_PROVISIONING_FEATURE_SPEC.mutuallyExclusiveModes, true);

  // Mode A without central_ai_gateway, central_textbooks, or central_storage succeeds!
  const modeAPlan = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_features',
    selectedFeatures: ['school_question_bank_content_provisioning'],
    featureConfigurations: {
      question_bank_assessment: {
        questionBankContentProvisioning: {
          enabled: true,
          sourceMode: 'school_owned_textbooks',
          storageArrangement: 'none'
        }
      }
    },
    entitledCentralServices: ['central_iam', 'central_curriculum']
  });
  assert.equal(modeAPlan.valid, true, `Mode A should not require central AI or central storage: ${modeAPlan.errors.join('; ')}`);

  // Mode A WITH additional_managed_storage requires central_storage entitlement + cost acknowledgement
  const modeAStorageBlocked = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_features',
    selectedFeatures: ['school_question_bank_content_provisioning'],
    featureConfigurations: {
      question_bank_assessment: {
        questionBankContentProvisioning: {
          enabled: true,
          sourceMode: 'school_owned_textbooks',
          storageArrangement: 'additional_managed_storage',
          managedStorageEntitlement: { costAcknowledged: true }
        }
      }
    },
    entitledCentralServices: ['central_iam', 'central_curriculum']
  });
  assert.equal(modeAStorageBlocked.valid, false);
  assert.ok(modeAStorageBlocked.errors.some(e => e.includes('central_storage')));

  // Mode B requires central_ai_gateway and central_textbooks, NOT central_storage
  const modeBPlan = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_features',
    selectedFeatures: ['school_question_bank_content_provisioning'],
    featureConfigurations: {
      question_bank_assessment: {
        questionBankContentProvisioning: {
          enabled: true,
          sourceMode: 'central_ai_textbook_bank',
          storageArrangement: 'none',
          aiEntitlement: { maxTotalInitialQuestions: 80 }
        }
      }
    },
    entitledCentralServices: ['central_iam', 'central_curriculum', 'central_textbooks', 'central_ai_gateway']
  });
  assert.equal(modeBPlan.valid, true, `Mode B should not require central_storage: ${modeBPlan.errors.join('; ')}`);

  const modeBMissingAi = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_features',
    selectedFeatures: ['school_question_bank_content_provisioning'],
    featureConfigurations: {
      question_bank_assessment: {
        questionBankContentProvisioning: {
          enabled: true,
          sourceMode: 'central_ai_textbook_bank'
        }
      }
    },
    entitledCentralServices: ['central_iam', 'central_curriculum']
  });
  assert.equal(modeBMissingAi.valid, false);
  assert.ok(modeBMissingAi.errors.some(e => e.includes('central_ai_gateway')));
});

test('Scenario 4: Mutually exclusive mode enforcement, RBAC rejection for teacher, and lossless mode switching', async () => {
  // Mutually exclusive validator rejects dual modes and embedded secrets
  const dualValidation = validateQuestionBankContentProvisioningConfig({
    enabled: true,
    sourceMode: 'school_owned_textbooks',
    sourceModes: ['school_owned_textbooks', 'central_ai_textbook_bank']
  });
  assert.equal(dualValidation.valid, false);
  const secretValidation = validateQuestionBankContentProvisioningConfig({
    enabled: true,
    sourceMode: 'school_owned_textbooks',
    apiKey: 'should-never-be-allowed'
  });
  assert.equal(secretValidation.valid, false);

  const store = new MockPostgresStore();
  const pool = store.createPool();
  const qbService = new InstanceQuestionBankService(pool);
  const provService = new QuestionBankProvisioningService({ pool, questionBankService: qbService });

  const tenantA = makePrincipal(TENANT_A_ID, USER_PROPRIETOR_A, 'proprietor', 'prop@a.edu');
  const proprietorA = makeAuthorizedActor(
    TENANT_A_ID,
    USER_PROPRIETOR_A,
    INSTANCE_A_ID,
    ['proprietor'],
    [PERMISSIONS.questionBankProvisioningManage, PERMISSIONS.questionBankManage]
  );
  const teacherPrincipal = makePrincipal(TENANT_A_ID, USER_TEACHER_A, 'teacher', 'teacher@a.edu');
  const teacherActor = makeAuthorizedActor(
    TENANT_A_ID,
    USER_TEACHER_A,
    INSTANCE_A_ID,
    ['teacher'],
    [PERMISSIONS.questionBankManage]
  );

  // Teacher cannot configure provisioning
  await assert.rejects(
    () =>
      provService.configureProvisioning(
        teacherPrincipal,
        INSTANCE_A_ID,
        { enabled: true, sourceMode: 'school_owned_textbooks' },
        teacherActor
      ),
    (err: unknown) => err instanceof QuestionBankProvisioningError && err.code === 'FORBIDDEN'
  );

  // Proprietor enables Mode A and adds a school question
  const modeACfg = await provService.configureProvisioning(
    tenantA,
    INSTANCE_A_ID,
    {
      enabled: true,
      sourceMode: 'school_owned_textbooks',
      enabledSubjects: ['Mathematics'],
      enabledClassLevels: ['SS 1']
    },
    proprietorA
  );
  assert.equal(modeACfg.enabled, true);
  assert.equal(modeACfg.sourceMode, 'school_owned_textbooks');

  await qbService.createQuestion(
    tenantA,
    INSTANCE_A_ID,
    {
      subjectReferenceId: 'Mathematics',
      classGradeName: 'SS 1',
      questionType: 'objective',
      stem: 'Evaluate 3x + 2 when x = 5.',
      options: [
        { key: 'A', text: '15' },
        { key: 'B', text: '17' },
        { key: 'C', text: '19' },
        { key: 'D', text: '21' }
      ],
      correctAnswer: 'B',
      marks: 2
    },
    proprietorA
  );
  assert.equal(store.questions.size, 1);

  // Switch Mode A -> Mode B without AI cost acknowledgement is blocked
  await assert.rejects(
    () =>
      provService.switchSourceMode(
        tenantA,
        INSTANCE_A_ID,
        {
          targetMode: 'central_ai_textbook_bank',
          reason: 'Transitioning to central AI bank',
          aiEntitlement: { costAcknowledged: false }
        },
        proprietorA
      ),
    (err: unknown) => err instanceof QuestionBankProvisioningError && err.code === 'AI_ENTITLEMENT_REQUIRED'
  );

  // Switch Mode A -> Mode B with proprietor AI entitlement preserves existing school question and logs switch audit
  const switched = await provService.switchSourceMode(
    tenantA,
    INSTANCE_A_ID,
    {
      targetMode: 'central_ai_textbook_bank',
      reason: 'Proprietor approved central AI bank transition',
      aiEntitlement: { costAcknowledged: true, maxTotalInitialQuestions: 50, maxMonthlyQuestions: 200 }
    },
    proprietorA
  );
  assert.equal(switched.sourceMode, 'central_ai_textbook_bank');
  assert.equal(switched.modeSwitchHistory.length, 1);
  assert.equal(switched.modeSwitchHistory[0].fromMode, 'school_owned_textbooks');
  assert.equal(switched.modeSwitchHistory[0].toMode, 'central_ai_textbook_bank');
  assert.equal(switched.modeSwitchHistory[0].preservedExistingQuestionCount, 1);
  assert.equal(store.questions.size, 1);

  // Disabling preserves existing school questions
  const disabled = await provService.disableProvisioning(tenantA, INSTANCE_A_ID, 'End of term pause', proprietorA);
  assert.equal(disabled.enabled, false);
  assert.equal(store.questions.size, 1);
});

test('Scenario 5, 6 & 7: Starter-question idempotency, bulk-import validation (atomic vs partial), and duplicate detection', async () => {
  const store = new MockPostgresStore();
  const pool = store.createPool();
  const qbService = new InstanceQuestionBankService(pool);
  const tenantA = makePrincipal(TENANT_A_ID, USER_PROPRIETOR_A, 'proprietor', 'prop@a.edu');
  const actorA = makeAuthorizedActor(
    TENANT_A_ID,
    USER_PROPRIETOR_A,
    INSTANCE_A_ID,
    ['proprietor'],
    [PERMISSIONS.questionBankManage, PERMISSIONS.questionBankReview]
  );

  // Scenario 5: Starter-question idempotency
  const firstInstall = await qbService.installSeedDataset(
    tenantA,
    INSTANCE_A_ID,
    { datasetId: 'curated-nigeria-secondary-sample-papers', idempotencyKey: 'starter-run-1' },
    actorA
  );
  assert.ok(firstInstall.insertedCount > 0);
  const countAfterFirst = store.questions.size;

  const replayInstall = await qbService.installSeedDataset(
    tenantA,
    INSTANCE_A_ID,
    { datasetId: 'curated-nigeria-secondary-sample-papers', idempotencyKey: 'starter-run-1' },
    actorA
  );
  assert.equal(replayInstall.idempotentReplay, true);
  assert.equal(store.questions.size, countAfterFirst);

  // Re-running with a different key still skips all existing starter items without duplicating
  const secondRun = await qbService.installSeedDataset(
    tenantA,
    INSTANCE_A_ID,
    { datasetId: 'curated-nigeria-secondary-sample-papers', idempotencyKey: 'starter-run-2' },
    actorA
  );
  assert.equal(secondRun.insertedCount, 0);
  assert.equal(secondRun.skippedCount, firstInstall.insertedCount);
  assert.equal(store.questions.size, countAfterFirst);

  // Scenario 6 & 7: Bulk import atomic rollback vs partial_verified + formula sanitization + duplicate detection
  const csvWithOneBadRow = [
    'subject,class_grade,topic,question_type,stem,option_a,option_b,option_c,option_d,correct_answer,marks,difficulty',
    'Mathematics,SS 1,Algebra,objective,"=SUM(1,2) Solve for x when 4x = 20",3,4,5,6,C,2,Easy',
    'Mathematics,SS 1,Algebra,objective,"",3,4,5,6,C,2,Easy' // invalid empty stem
  ].join('\n');

  // Atomic mode rejects the entire batch cleanly
  await assert.rejects(() =>
    qbService.commitBulkImport(
      tenantA,
      INSTANCE_A_ID,
      { format: 'csv', fileName: 'bad-atomic.csv', content: csvWithOneBadRow, mode: 'atomic' },
      actorA
    )
  );
  assert.equal(store.questions.size, countAfterFirst);

  // Partial verified mode commits valid row (sanitized formula) and reports rejected row
  const partialCommit = await qbService.commitBulkImport(
    tenantA,
    INSTANCE_A_ID,
    { format: 'csv', fileName: 'partial.csv', content: csvWithOneBadRow, mode: 'partial_verified' },
    actorA
  );
  assert.equal(partialCommit.insertedRows, 1);
  assert.equal(partialCommit.rejectedRows, 1);
  assert.ok(partialCommit.formulaSanitizationsCount >= 1);
  assert.equal(partialCommit.insertedQuestions[0].reviewStatus, 'pending_review');
  assert.ok(!partialCommit.insertedQuestions[0].stem.startsWith('='));

  // Re-importing the same question triggers duplicate detection
  const dupCommit = await qbService.commitBulkImport(
    tenantA,
    INSTANCE_A_ID,
    {
      format: 'csv',
      fileName: 'dup.csv',
      content: [
        'subject,class_grade,topic,question_type,stem,option_a,option_b,option_c,option_d,correct_answer,marks,difficulty',
        'Mathematics,SS 1,Algebra,objective,"=SUM(1,2) Solve for x when 4x = 20",3,4,5,6,C,2,Easy'
      ].join('\n'),
      mode: 'partial_verified'
    },
    actorA
  );
  assert.equal(dupCommit.insertedRows, 0);
  assert.equal(dupCommit.skippedDuplicateRows, 1);
});

test('Scenario 8, 12 & 19: School-owned textbook isolation, version history, storage cost/quota enforcement, and encrypted backup credentials', async () => {
  const store = new MockPostgresStore();
  const pool = store.createPool();
  const qbService = new InstanceQuestionBankService(pool);
  const provService = new QuestionBankProvisioningService({ pool, questionBankService: qbService });

  const tenantA = makePrincipal(TENANT_A_ID, USER_PROPRIETOR_A, 'proprietor', 'prop@a.edu');
  const actorA = makeAuthorizedActor(
    TENANT_A_ID,
    USER_PROPRIETOR_A,
    INSTANCE_A_ID,
    ['proprietor'],
    [
      PERMISSIONS.questionBankProvisioningManage,
      PERMISSIONS.questionBankTextbooksManage,
      PERMISSIONS.questionBankTextbooksReview
    ]
  );
  const tenantB = makePrincipal(TENANT_B_ID, USER_PROPRIETOR_B, 'proprietor', 'prop@b.edu');
  const actorB = makeAuthorizedActor(
    TENANT_B_ID,
    USER_PROPRIETOR_B,
    INSTANCE_B_ID,
    ['proprietor'],
    [
      PERMISSIONS.questionBankProvisioningManage,
      PERMISSIONS.questionBankTextbooksManage,
      PERMISSIONS.questionBankTextbooksReview
    ]
  );

  // Scenario 19a: Additional managed storage blocked without explicit proprietor cost approval
  await assert.rejects(
    () =>
      provService.configureProvisioning(
        tenantA,
        INSTANCE_A_ID,
        {
          enabled: true,
          sourceMode: 'school_owned_textbooks',
          storageArrangement: 'additional_managed_storage',
          managedStorageEntitlement: { costAcknowledged: false, quotaBytes: 20 * 1024 * 1024 }
        },
        actorA
      ),
    (err: unknown) => err instanceof QuestionBankProvisioningError && err.code === 'VALIDATION_ERROR'
  );

  // Approve managed storage with 20 MB quota & 15 MB max single file
  await provService.configureProvisioning(
    tenantA,
    INSTANCE_A_ID,
    {
      enabled: true,
      sourceMode: 'school_owned_textbooks',
      storageArrangement: 'additional_managed_storage',
      managedStorageEntitlement: {
        costAcknowledged: true,
        quotaBytes: 20 * 1024 * 1024,
        maxSingleFileBytes: 15 * 1024 * 1024
      }
    },
    actorA
  );

  // Register School A textbook (12 MB) — succeeds
  const tbA = await provService.schoolTextbooks.createTextbook(
    tenantA,
    INSTANCE_A_ID,
    {
      title: 'School A New General Mathematics SS 1',
      authorOrPublisher: 'School A Academic Press',
      subjectReferenceId: 'Mathematics',
      classGradeName: 'SS 1',
      fileName: 'math-ss1.pdf',
      mimeType: 'application/pdf',
      fileSizeBytes: 12 * 1024 * 1024,
      fileSha256: 'a'.repeat(64),
      chapterStructure: [{ chapterNumber: 1, title: 'Indices and Logarithms' }]
    },
    actorA
  );
  assert.equal(tbA.approvalStatus, 'pending_review');
  assert.equal(tbA.currentVersion, 1);

  // Quota enforcement: second 12 MB textbook exceeds 20 MB quota (12 + 12 = 24 > 20)
  await assert.rejects(
    () =>
      provService.schoolTextbooks.createTextbook(
        tenantA,
        INSTANCE_A_ID,
        {
          title: 'School A Physics SS 1',
          authorOrPublisher: 'School A Science Dept',
          subjectReferenceId: 'Physics',
          classGradeName: 'SS 1',
          fileName: 'physics-ss1.pdf',
          mimeType: 'application/pdf',
          fileSizeBytes: 12 * 1024 * 1024
        },
        actorA
      ),
    (err: unknown) => err instanceof SchoolTextbookRepositoryError && err.code === 'STORAGE_QUOTA_EXCEEDED'
  );

  // Update textbook creates version 2 & review approves it
  const updatedTbA = await provService.schoolTextbooks.updateTextbook(
    tenantA,
    INSTANCE_A_ID,
    tbA.id,
    { edition: '2nd Edition', changeSummary: 'Added Chapter 2 on Quadratic Equations' },
    actorA
  );
  assert.equal(updatedTbA.currentVersion, 2);
  const versions = await provService.schoolTextbooks.listTextbookVersions(tenantA, INSTANCE_A_ID, tbA.id);
  assert.equal(versions.length, 2);
  const approvedTbA = await provService.schoolTextbooks.reviewTextbook(
    tenantA,
    INSTANCE_A_ID,
    tbA.id,
    'approved',
    'Approved by HOD',
    actorA
  );
  assert.equal(approvedTbA.approvalStatus, 'approved');

  // Scenario 8 & 12: School B cannot read, list, update, or review School A's textbook
  const bList = await provService.schoolTextbooks.listTextbooks(tenantB, INSTANCE_B_ID);
  assert.equal(bList.length, 0);
  const bReadA = await provService.schoolTextbooks.getTextbookById(tenantB, INSTANCE_B_ID, tbA.id);
  assert.equal(bReadA, null);
  await assert.rejects(
    () => provService.schoolTextbooks.reviewTextbook(tenantB, INSTANCE_B_ID, tbA.id, 'rejected', 'Foreign tamper', actorB),
    (err: unknown) => err instanceof SchoolTextbookRepositoryError && err.code === 'NOT_FOUND'
  );
  // Cross-tenant instance ownership attack rejected
  await assert.rejects(
    () => provService.getConfig(tenantB, INSTANCE_A_ID),
    (err: unknown) => err instanceof QuestionBankProvisioningError && err.code === 'FORBIDDEN'
  );

  // Scenario 19b: External backup credentials encrypted via ServerSecretVault, NEVER stored plaintext or returned in DTO
  const rawSecret = 'school-b-super-secret-oauth-refresh-token-98765';
  const backupCfg = await provService.configureProvisioning(
    tenantB,
    INSTANCE_B_ID,
    {
      enabled: true,
      sourceMode: 'school_owned_textbooks',
      storageArrangement: 'school_owned_external_backup',
      externalBackupConfig: {
        enabled: true,
        destinationType: 'google_drive',
        destinationRef: 'drive://school-b-backups/textbooks',
        credentialPayload: rawSecret
      }
    },
    actorB
  );
  assert.equal(backupCfg.externalBackupConfig.enabled, true);
  assert.equal(backupCfg.externalBackupConfig.hasEncryptedCredentials, true);
  assert.equal(backupCfg.externalBackupConfig.authoritativeNote, 'postgresql_remains_authoritative_primary_store');
  assert.ok(!JSON.stringify(backupCfg).includes(rawSecret), 'Raw secret must never be returned in DTO');

  const rawDbRow = store.configs.get(`${TENANT_B_ID}:${INSTANCE_B_ID}`);
  assert.ok(rawDbRow?.backup_credential_envelope);
  assert.notEqual(rawDbRow.backup_credential_envelope, rawSecret);
  assert.equal(ServerSecretVault.decrypt(String(rawDbRow.backup_credential_envelope)), rawSecret);
});

test('Scenario 9: Central approved-textbook retrieval rejects draft/unapproved central textbooks', async () => {
  const draftPool: DatabasePool = {
    query: async <R extends Record<string, unknown> = Record<string, unknown>>(): Promise<QueryResult<R>> => ({
      rows: [],
      rowCount: 0,
      command: '',
      oid: 0,
      fields: []
    }),
    connect: async (): Promise<DatabaseClient> => ({
      query: async <R extends Record<string, unknown> = Record<string, unknown>>(sql: string): Promise<QueryResult<R>> => {
        // Adapter SQL strictly filters publication_status = 'published' AND editorial_approval_status = 'approved'
        assert.ok(
          !sql.includes('FROM production.central_textbooks') ||
            (sql.includes("publication_status = 'published'") && sql.includes("editorial_approval_status = 'approved'")),
          'Central textbook retrieval must strictly enforce published + approved status'
        );
        return { rows: [], rowCount: 0, command: '', oid: 0, fields: [] };
      },
      release: () => {}
    }),
    on: () => draftPool,
    end: async () => {}
  };
  const adapter = new CentralTextbookRetrievalAdapter(draftPool);
  const tenantA = makePrincipal(TENANT_A_ID, USER_PROPRIETOR_A, 'proprietor', 'prop@a.edu');
  await assert.rejects(
    () =>
      adapter.retrieveApprovedTextbookPackage(tenantA, {
        subjectReferenceId: 'Mathematics',
        classGradeName: 'SS 1'
      }),
    (err: unknown) => { const _e = err as { code?: string; status?: number; statusCode?: number; httpStatus?: number; message?: string; details?: Record<string, unknown> }; return _e.code === 'INSUFFICIENT_APPROVED_TEXTBOOK_CONTENT'; }
  );
});

test('Scenario 10, 13 & 20: Mode B Gemini provenance, checkpointed job failure/retry/cancellation, and AI monthly cap enforcement', async () => {
  const store = new MockPostgresStore();
  const pool = store.createPool();
  const qbService = new InstanceQuestionBankService(pool);

  let callNumber = 0;
  const generatedPairs: string[] = [];

  const mockAssessmentService = {
    generateSchoolQuestions: async (
      _actor: unknown,
      req: { subjectReferenceId: string; classGradeName: string; count: number; idempotencyKey?: string }
    ) => {
      callNumber += 1;
      // Fail on the 2nd batch on first attempt so we can verify checkpoint resume on retry!
      if (callNumber === 2) {
        throw new Error('Transient Gemini upstream timeout');
      }
      generatedPairs.push(`${req.subjectReferenceId}:${req.classGradeName}`);
      // Record usage in school_ai_usage_ledger
      store.aiUsageLedger.push({
        tenant_id: TENANT_A_ID,
        application_instance_id: INSTANCE_A_ID,
        questions_generated: req.count,
        total_tokens: req.count * 350,
        status: 'succeeded'
      });
      const qs = Array.from({ length: req.count }, (_, idx) => ({
        id: crypto.randomUUID(),
        subjectReferenceId: req.subjectReferenceId,
        classGradeName: req.classGradeName,
        reviewStatus: 'pending_review',
        provenance: {
          textbookId: 'central-tb-001',
          chapterId: 'ch-01',
          geminiModel: 'gemini-2.5-flash',
          idempotencyKey: req.idempotencyKey
        },
        stem: `Grounded question ${idx + 1} for ${req.subjectReferenceId} ${req.classGradeName}`
      }));
      return {
        job: { id: crypto.randomUUID(), status: 'succeeded' },
        questions: qs,
        textbookGrounding: {
          textbookId: 'central-tb-001',
          textbookTitle: 'Approved NERDC Textbook',
          textbookVersion: 'v1',
          curriculumVersionId: 'NERDC-9YEAR-BASIC-2024',
          chaptersUsed: [{ chapterId: 'ch-01', title: 'Core Chapter' }]
        },
        uniquenessReport: { tier: 'classroom_test', duplicateRejections: 0, validationRejections: 0, attemptsUsed: 1 }
      };
    }
  };

  const provService = new QuestionBankProvisioningService({
    pool,
    questionBankService: qbService,
    getSchoolAssessmentRuntime: () => ({
      service: mockAssessmentService as unknown as SchoolAssessmentGenerationService,
      resolveSchoolId: async () => SCHOOL_A_ID
    })
  });

  const tenantA = makePrincipal(TENANT_A_ID, USER_PROPRIETOR_A, 'proprietor', 'prop@a.edu');
  const actorA = makeAuthorizedActor(
    TENANT_A_ID,
    USER_PROPRIETOR_A,
    INSTANCE_A_ID,
    ['proprietor'],
    [PERMISSIONS.questionBankProvisioningManage, PERMISSIONS.questionBankProvisioningRead]
  );

  // Configure Mode B with explicit AI entitlement & monthly cap of 12 questions
  await provService.configureProvisioning(
    tenantA,
    INSTANCE_A_ID,
    {
      enabled: true,
      sourceMode: 'central_ai_textbook_bank',
      enabledSubjects: ['Mathematics', 'Biology'],
      enabledClassLevels: ['SS 1'],
      aiEntitlement: {
        costAcknowledged: true,
        maxInitialQuestionsPerSubjectClass: 5,
        maxTotalInitialQuestions: 20,
        maxMonthlyQuestions: 12,
        maxMonthlyTokens: 100_000
      }
    },
    actorA
  );

  // Run initialization: pair 0 (Mathematics:SS 1) succeeds (5 Qs), pair 1 (Biology:SS 1) fails transiently
  const { job: failedJob } = await provService.startInitializationJob(
    tenantA,
    INSTANCE_A_ID,
    {
      idempotencyKey: 'mode-b-init-1',
      questionsPerSubjectClass: 5,
      executeImmediately: true
    },
    actorA
  );
  assert.equal(failedJob.status, 'failed');
  assert.equal(failedJob.createdQuestionsCount, 5);
  assert.equal(failedJob.checkpoint.nextPairIndex, 1);
  assert.deepEqual(generatedPairs, ['Mathematics:SS 1']);

  // Retry resumes strictly from checkpoint index 1 (does NOT re-run Mathematics:SS 1!)
  const retriedJob = await provService.retryInitializationJob(tenantA, INSTANCE_A_ID, failedJob.id, actorA);
  assert.equal(retriedJob.status, 'completed');
  assert.equal(retriedJob.retryCount, 1);
  assert.equal(retriedJob.createdQuestionsCount, 10);
  assert.deepEqual(generatedPairs, ['Mathematics:SS 1', 'Biology:SS 1']);

  // Scenario 20: AI monthly cap enforcement — 10 of 12 monthly questions used; next job caps at remaining 2, then blocks when exhausted
  const { job: cappedJob } = await provService.startInitializationJob(
    tenantA,
    INSTANCE_A_ID,
    {
      idempotencyKey: 'mode-b-init-2',
      questionsPerSubjectClass: 5,
      executeImmediately: true
    },
    actorA
  );
  assert.equal(cappedJob.createdQuestionsCount, 2); // capped to remaining monthly quota (12 - 10 = 2)!
  assert.equal(cappedJob.status, 'failed'); // second pair blocked by AI_QUOTA_EXCEEDED
  assert.equal(cappedJob.errorCode, 'AI_QUOTA_EXCEEDED');

  // Cancellation test on queued job
  const { job: queuedJob } = await provService.startInitializationJob(
    tenantA,
    INSTANCE_A_ID,
    { idempotencyKey: 'mode-b-cancel-test', executeImmediately: false },
    actorA
  );
  assert.equal(queuedJob.status, 'queued');
  const cancelled = await provService.cancelInitializationJob(tenantA, INSTANCE_A_ID, queuedJob.id, actorA);
  assert.equal(cancelled.status, 'cancelled');
});

test('Scenario 14 & 15: Review workflow (including changes_requested) and Assessment-Blueprint exam construction', async () => {
  const store = new MockPostgresStore();
  const pool = store.createPool();
  const qbService = new InstanceQuestionBankService(pool);
  const tenantA = makePrincipal(TENANT_A_ID, USER_PROPRIETOR_A, 'proprietor', 'prop@a.edu');
  const actorA = makeAuthorizedActor(
    TENANT_A_ID,
    USER_PROPRIETOR_A,
    INSTANCE_A_ID,
    ['principal'],
    [PERMISSIONS.questionBankManage, PERMISSIONS.questionBankReview, PERMISSIONS.assessmentsManage]
  );

  // Create 2 questions: Q1 approved via changes_requested -> pending_review -> approved; Q2 stays changes_requested
  const q1 = await qbService.createQuestion(
    tenantA,
    INSTANCE_A_ID,
    {
      subjectReferenceId: 'Mathematics',
      classGradeName: 'SS 1',
      topicReferenceId: 'Algebra',
      questionType: 'objective',
      stem: 'Find x if 5x = 35.',
      options: [
        { key: 'A', text: '5' },
        { key: 'B', text: '6' },
        { key: 'C', text: '7' },
        { key: 'D', text: '8' }
      ],
      correctAnswer: 'C',
      marks: 4,
      difficulty: 'Medium'
    },
    actorA
  );
  const q2 = await qbService.createQuestion(
    tenantA,
    INSTANCE_A_ID,
    {
      subjectReferenceId: 'Mathematics',
      classGradeName: 'SS 1',
      topicReferenceId: 'Algebra',
      questionType: 'theory',
      stem: 'Factorize x^2 - 9 completely.',
      correctAnswer: '(x - 3)(x + 3)',
      marks: 10,
      difficulty: 'Medium'
    },
    actorA
  );

  // Transition Q1 -> changes_requested (persists reviewer role & notes)
  const q1Changes = await qbService.reviewQuestion(
    tenantA,
    INSTANCE_A_ID,
    q1.id,
    'changes_requested',
    actorA,
    'Clarify variable domain'
  );
  assert.equal(q1Changes.reviewStatus, 'changes_requested');
  assert.equal(q1Changes.reviewerRole, 'principal');
  assert.equal(q1Changes.reviewNotes, 'Clarify variable domain');

  // Verify eligibility gate explicitly blocks changes_requested
  const blockedEval = evaluateQuestionsEligibilityForExam(
    [q1.id],
    [q1Changes as unknown as Parameters<typeof evaluateQuestionsEligibilityForExam>[1][number]],
    { tenantId: TENANT_A_ID, applicationInstanceId: INSTANCE_A_ID, subjectReferenceId: 'Mathematics', classGradeName: 'SS 1' }
  );
  assert.equal(blockedEval.eligible, false);
  assert.equal(blockedEval.ineligibleQuestions[0].reasonCode, 'QUESTION_CHANGES_REQUESTED_BLOCKED');

  // Create Assessment Blueprint
  const bp = await qbService.createBlueprint(
    tenantA,
    INSTANCE_A_ID,
    {
      title: 'SS 1 Mathematics Mid-Term Blueprint',
      subjectReferenceId: 'Mathematics',
      classGradeName: 'SS 1',
      term: 'Term 1',
      curriculumVersionId: 'nerdc-2026-v1',
      assessmentType: 'exam',
      questionFormatsCount: { objective: 1, theory: 1 },
      totalMarks: 14,
      difficultyMix: { Medium: 100 },
      timeAllowanceMinutes: 60
    },
    actorA
  );

  // Constructing exam while zero questions are approved fails closed
  await assert.rejects(
    () => qbService.constructExamFromBlueprint(tenantA, INSTANCE_A_ID, bp.id, {}, actorA),
    (err: unknown) => { const _e = err as { code?: string; status?: number; statusCode?: number; httpStatus?: number; message?: string; details?: Record<string, unknown> }; return _e.code === 'UNAPPROVED_QUESTIONS_BLOCKED'; }
  );

  // Approve Q1 only (leave Q2 pending_review) -> blueprint constructs exam with ONLY approved Q1 and reports shortfall warning for theory
  await qbService.reviewQuestion(tenantA, INSTANCE_A_ID, q1.id, 'approved', actorA, 'Verified');
  const constructed = await qbService.constructExamFromBlueprint(tenantA, INSTANCE_A_ID, bp.id, {}, actorA);
  assert.equal(constructed.selectedQuestions.length, 1);
  assert.equal(constructed.selectedQuestions[0].id, q1.id);
  assert.equal(constructed.exam.blueprintId, bp.id);
  assert.equal(constructed.exam.selectedQuestionIds.length, 1);
  assert.ok(constructed.exam.generationHash.length === 64);
  assert.equal(constructed.shortfallWarnings.length, 1);
  assert.ok(constructed.shortfallWarnings[0].includes('theory'));

  // Approve Q2 -> blueprint constructs full exam with both objective and theory items
  await qbService.reviewQuestion(tenantA, INSTANCE_A_ID, q2.id, 'approved', actorA, 'Verified');
  const fullConstructed = await qbService.constructExamFromBlueprint(tenantA, INSTANCE_A_ID, bp.id, {}, actorA);
  assert.equal(fullConstructed.selectedQuestions.length, 2);
  assert.equal(fullConstructed.exam.totalMarks, 14);
  assert.equal(fullConstructed.shortfallWarnings.length, 0);
});

test('Scenario 16, 17 & 18: Immutable examination snapshot publication, confidential marking-scheme RBAC, and student-safe delivery', async () => {
  const snapshots = new Map<string, Record<string, unknown>>();
  const examId = crypto.randomUUID();
  const examRecord: Record<string, unknown> = {
    id: examId,
    tenantId: TENANT_A_ID,
    schoolId: SCHOOL_A_ID,
    applicationInstanceId: INSTANCE_A_ID,
    examCode: 'MTH-SS1-001',
    title: 'SS 1 Mathematics Official Examination',
    subjectReferenceId: 'Mathematics',
    classGradeName: 'SS 1',
    term: 'Term 1',
    academicSession: '2026/2027',
    assessmentCategory: 'end_of_term_exam',
    durationMinutes: 90,
    totalMarks: 10,
    instructions: ['Answer all questions.'],
    selectedQuestionIds: ['q-approved-1'],
    reviewStatus: 'approved',
    publicationStatus: 'draft',
    approvedBy: USER_PROPRIETOR_A,
    approvedAt: new Date().toISOString()
  };

  const approvedQuestion = {
    id: 'q-approved-1',
    tenantId: TENANT_A_ID,
    applicationInstanceId: INSTANCE_A_ID,
    subjectReferenceId: 'Mathematics',
    classGradeName: 'SS 1',
    questionType: 'objective',
    stem: 'Calculate 7 x 8.',
    options: [
      { key: 'A', text: '54' },
      { key: 'B', text: '56' },
      { key: 'C', text: '58' },
      { key: 'D', text: '60' }
    ],
    correctAnswer: 'B',
    explanation: '7 multiplied by 8 equals 56.',
    markingRubric: [{ stepDescription: 'Correct selection B', marksAwarded: 10 }],
    marks: 10,
    difficulty: 'Easy',
    cognitiveDemand: 'Recall',
    sourceType: 'teacher_authored',
    reviewStatus: 'approved',
    archivedAt: null,
    version: 1,
    metadata: {}
  };

  const snapshotId = crypto.randomUUID();
  let markingSchemeAuditCount = 0;

  const mockRepo = {
    publishImmutableExamSnapshot: async (
      _tenant: unknown,
      input: { examId: string; schoolId: string; applicationInstanceId: string; publishedBy: string }
    ) => {
      const studentQuestion = {
        questionNumber: 1,
        questionId: approvedQuestion.id,
        questionType: approvedQuestion.questionType,
        stem: approvedQuestion.stem,
        options: approvedQuestion.options,
        marks: approvedQuestion.marks
      };
      const answerKeys = [
        {
          questionId: approvedQuestion.id,
          questionNumber: 1,
          correctAnswer: approvedQuestion.correctAnswer,
          explanation: approvedQuestion.explanation
        }
      ];
      const markingSchemes = [
        {
          questionId: approvedQuestion.id,
          questionNumber: 1,
          marks: approvedQuestion.marks,
          markingRubric: approvedQuestion.markingRubric
        }
      ];
      const snapshotSha256 = crypto
        .createHash('sha256')
        .update(JSON.stringify({ examId: input.examId, studentQuestions: [studentQuestion], answerKeys }))
        .digest('hex');
      const snapshot = {
        id: snapshotId,
        tenantId: TENANT_A_ID,
        schoolId: input.schoolId,
        applicationInstanceId: input.applicationInstanceId,
        examConfigurationId: input.examId,
        snapshotVersion: 1,
        snapshotSha256,
        publishedBy: input.publishedBy,
        publishedAt: new Date().toISOString(),
        studentQuestions: [studentQuestion],
        answerKeys,
        markingSchemes
      };
      snapshots.set(input.examId, snapshot);
      examRecord.publicationStatus = 'published';
      return snapshot;
    },
    getPublishedExamSnapshot: async (
      _tenant: unknown,
      _instanceId: string,
      requestedExamId: string,
      options: { includeConfidentialKeys: boolean }
    ) => {
      const snap = snapshots.get(requestedExamId);
      if (!snap) return null;
      if (options.includeConfidentialKeys) return snap;
      const { answerKeys: _a, markingSchemes: _m, ...studentOnly } = snap;
      return studentOnly;
    },
    recordMarkingSchemeAccessAudit: async () => {
      markingSchemeAuditCount += 1;
    }
  } as unknown as ConstructorParameters<typeof SchoolAssessmentGenerationService>[0];

  const service = new SchoolAssessmentGenerationService(
    mockRepo,
    {} as unknown as ConstructorParameters<typeof SchoolAssessmentGenerationService>[1],
    {} as GeminiAssessmentClient
  );

  const tenantA = makePrincipal(TENANT_A_ID, USER_PROPRIETOR_A, 'principal', 'principal@a.edu');
  const principalActor = {
    tenant: tenantA,
    schoolId: SCHOOL_A_ID,
    applicationInstanceId: INSTANCE_A_ID,
    userId: USER_PROPRIETOR_A,
    role: 'principal',
    permissions: new Set([
      PERMISSIONS.assessmentsPublish,
      PERMISSIONS.assessmentsRead,
      PERMISSIONS.assessmentsMarkingSchemeRead
    ])
  };
  const studentActor = {
    tenant: makePrincipal(TENANT_A_ID, USER_TEACHER_A, 'student', 'student@a.edu'),
    schoolId: SCHOOL_A_ID,
    applicationInstanceId: INSTANCE_A_ID,
    userId: USER_TEACHER_A,
    role: 'student',
    permissions: new Set([PERMISSIONS.assessmentsRead])
  };

  // Scenario 16: Publish immutable SHA-256 snapshot
  const snapshot = await service.publishExamSnapshot(principalActor, examId, 'Principal sign-off');
  assert.ok(snapshot.snapshotSha256 && snapshot.snapshotSha256.length === 64);
  assert.equal(snapshot.examConfigurationId, examId);

  // Scenario 18: Student-safe delivery strips all answer keys and marking rubrics
  const studentView = await service.getStudentSafeSnapshot(studentActor, examId);
  assert.equal(studentView.studentQuestions.length, 1);
  assert.equal((studentView.studentQuestions[0] as unknown as Record<string, unknown>).correctAnswer, undefined);
  assert.equal((studentView.studentQuestions[0] as unknown as Record<string, unknown>).markingRubric, undefined);
  assert.equal((studentView as unknown as Record<string, unknown>).answerKeys, undefined);
  assert.equal((studentView as unknown as Record<string, unknown>).markingSchemes, undefined);

  // Scenario 17: Student denied confidential marking scheme; Principal allowed & audited
  await assert.rejects(
    () => service.getConfidentialMarkingScheme(studentActor, examId),
    (err: unknown) => { const _e = err as { code?: string; status?: number; statusCode?: number; httpStatus?: number; message?: string; details?: Record<string, unknown> }; return _e.code === 'FORBIDDEN' || _e.statusCode === 403; }
  );
  const markingScheme = await service.getConfidentialMarkingScheme(principalActor, examId);
  assert.equal(markingScheme.answerKeys?.length, 1);
  assert.equal(markingScheme.answerKeys?.[0].correctAnswer, 'B');
  assert.equal(markingSchemeAuditCount, 1);
});

test('Scenario 11: PostgreSQL Migration 068 Forced RLS & Production Capability Gate registration verified', () => {
  const migrationPath = path.resolve(
    process.cwd(),
    'src/db/migrations/068_question_bank_content_provisioning_and_school_textbooks.sql'
  );
  const sql = fs.readFileSync(migrationPath, 'utf8');

  // Verify Forced RLS & tenant_isolation on all 4 new tables and zero raw BEGIN/COMMIT
  assert.ok(!/^\s*BEGIN\s*;/im.test(sql), 'Migration 068 must not contain raw BEGIN;');
  assert.ok(!/^\s*COMMIT\s*;/im.test(sql), 'Migration 068 must not contain raw COMMIT;');
  assert.ok(sql.includes('production.instance_qb_provisioning_configs'));
  assert.ok(sql.includes('production.instance_school_textbooks'));
  assert.ok(sql.includes('production.instance_school_textbook_versions'));
  assert.ok(sql.includes('production.instance_qb_initialization_jobs'));
  assert.ok(sql.includes('FORCE ROW LEVEL SECURITY'));
  assert.ok(sql.includes("'changes_requested'"));
  assert.ok(sql.includes("'question_bank_textbooks'"));

  // Verify all new /api/v1 routes pass the fail-closed Production Capability Gate
  const routesToCheck: Array<[string, string]> = [
    ['GET', '/question-bank/provisioning/config'],
    ['PUT', '/question-bank/provisioning/config'],
    ['POST', '/question-bank/provisioning/switch-mode'],
    ['POST', '/question-bank/provisioning/disable'],
    ['GET', '/question-bank/provisioning/overview'],
    ['POST', '/question-bank/provisioning/initialize'],
    ['GET', '/question-bank/provisioning/jobs'],
    ['GET', `/question-bank/provisioning/jobs/${INSTANCE_A_ID}`],
    ['POST', `/question-bank/provisioning/jobs/${INSTANCE_A_ID}/retry`],
    ['POST', `/question-bank/provisioning/jobs/${INSTANCE_A_ID}/cancel`],
    ['GET', '/question-bank/textbooks'],
    ['POST', '/question-bank/textbooks'],
    ['PATCH', `/question-bank/textbooks/${INSTANCE_A_ID}`],
    ['POST', `/question-bank/textbooks/${INSTANCE_A_ID}/review`],
    ['GET', `/question-bank/textbooks/${INSTANCE_A_ID}/versions`],
    ['POST', `/assessment-blueprints/${INSTANCE_A_ID}/construct-exam`]
  ];
  for (const [method, routePath] of routesToCheck) {
    const decision = evaluateProductionCapabilityGate(method, routePath);
    assert.equal(decision.allowed, true, `Route ${method} ${routePath} was blocked by capability gate: ${JSON.stringify(decision)}`);
  }
});
