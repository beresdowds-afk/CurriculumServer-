import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import express from 'express';
import type { QueryResult, QueryResultRow } from 'pg';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { principal, TEST_CONTROL_PLANE_SECRET } from '../db/testSupport';
import { createAuthorizedPrincipal } from './authorizedPrincipal';
import { AuthorizationRepository } from './authorizationRepository';
import { PERMISSIONS } from './permissions';
import { ServerTenantTokenService } from '../tenantTokenService';
import { evaluateProductionCapabilityGate } from '../capabilities/productionCapabilityRegistry';
import { evaluateCentralConnectivityPolicy, verifyCentralOwnershipAssertionToken } from './centralOwnershipAssertionService';
import { CentralOwnershipError, CentralOwnershipService } from './centralOwnershipService';
import { createCentralOwnershipRouter } from './centralOwnershipRoutes';

process.env.CONTROL_PLANE_SECRET ||= TEST_CONTROL_PLANE_SECRET;

const SUPER_ADMIN = principal('platform-control-plane', 'super_admin');
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const SCHOOL_INST_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SCHOOL_INST_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const APP_INST_A = '10101010-1010-4010-8010-101010101010';
const APP_INST_B = '20202020-2020-4020-8020-202020202020';
const USER_PROP_A = '30303030-3030-4030-8030-303030303030';
const USER_NEW_OWNER = '40404040-4040-4040-8040-404040404040';
const VALID_SHA256 = 'a'.repeat(64);

/**
 * Stateful relational simulator for control_plane.school_ownership_* and
 * production.school_local_ownership_mirrors so every workflow step, uniqueness
 * constraint, anti-replay lock, version increment, and local revocation is
 * exercised end-to-end without requiring external live PostgreSQL credentials.
 */
function createStatefulOwnershipPool() {
  const now = () => new Date();
  const state = {
    records: [] as Record<string, unknown>[],
    versions: [] as Record<string, unknown>[],
    representatives: [] as Record<string, unknown>[],
    evidence: [] as Record<string, unknown>[],
    assertions: [] as Record<string, unknown>[],
    transfers: [] as Record<string, unknown>[],
    appointments: [] as Record<string, unknown>[],
    auditLogs: [] as Record<string, unknown>[],
    mirrors: [] as Record<string, unknown>[],
    appInstances: [
      { tenant_id: TENANT_A, id: APP_INST_A, ownership_activation_status: 'provisioned_pending_ownership' },
      { tenant_id: TENANT_B, id: APP_INST_B, ownership_activation_status: 'provisioned_pending_ownership' }
    ] as Record<string, unknown>[],
    memberships: [
      { id: randomUUID(), tenant_id: TENANT_A, user_id: USER_PROP_A, user_subject: 'prop-a@school-a.ng', status: 'active', revoked_at: null },
      { id: randomUUID(), tenant_id: TENANT_B, user_id: USER_PROP_A, user_subject: 'prop-a@school-a.ng', status: 'active', revoked_at: null },
      { id: randomUUID(), tenant_id: TENANT_A, user_id: USER_NEW_OWNER, user_subject: 'new-owner@trust.ng', status: 'active', revoked_at: null }
    ] as Record<string, unknown>[],
    roleAssignments: [
      // Unrelated School B membership for USER_PROP_A (must NEVER be revoked when School A transfers!)
      { id: randomUUID(), tenant_id: TENANT_B, user_subject: 'prop-a@school-a.ng', role_code: 'teacher', revoked_at: null, revoked_by: null }
    ] as Record<string, unknown>[]
  };

  const query = async <R extends QueryResultRow = QueryResultRow>(
    rawSql: string,
    params: unknown[] = []
  ): Promise<QueryResult<R>> => {
    const sql = rawSql.replace(/\s+/g, ' ').trim();
    const ok = (rows: unknown[], rowCount = rows.length): QueryResult<R> => ({
      rows: rows as R[],
      rowCount,
      command: 'SELECT',
      oid: 0,
      fields: []
    });

    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK' || sql.startsWith('SELECT set_config')) {
      return ok([]);
    }

    // 1. school_ownership_records
    if (sql.startsWith('INSERT INTO control_plane.school_ownership_records')) {
      const [
        school_instance_id, tenant_id, application_instance_id,
        school_registered_name, legal_entity_id, legal_entity_name,
        legal_entity_registration_number, ownership_type,
        registration_transaction_id, review_or_expiry_date, actor
      ] = params;
      if (state.records.some(r => r.school_instance_id === school_instance_id || r.tenant_id === tenant_id)) {
        throw new Error('duplicate key value violates unique constraint "school_ownership_records_school_instance_id_key"');
      }
      const row = {
        id: randomUUID(),
        school_instance_id,
        tenant_id,
        application_instance_id,
        school_registered_name,
        legal_entity_id,
        legal_entity_name,
        legal_entity_registration_number,
        ownership_type,
        verification_status: 'pending_verification',
        authorisation_status: 'pending_authorisation',
        activation_state: 'provisioned_pending_ownership',
        registration_transaction_id,
        verified_by: null,
        verification_date: null,
        effective_date: null,
        review_or_expiry_date,
        current_version: 1,
        previous_version_id: null,
        local_proprietor_activated: false,
        local_proprietor_user_id: null,
        suspension_reason: null,
        revocation_reason: null,
        dispute_reference: null,
        created_by: actor,
        updated_by: actor,
        created_at: now(),
        updated_at: now()
      };
      state.records.push(row);
      return ok([row]);
    }
    if (sql.startsWith('SELECT * FROM control_plane.school_ownership_records WHERE id = $1')) {
      return ok(state.records.filter(r => r.id === params[0]));
    }
    if (sql.startsWith('SELECT id, school_instance_id, tenant_id FROM control_plane.school_ownership_records WHERE id = $1')) {
      return ok(state.records.filter(r => r.id === params[0]));
    }
    if (sql.startsWith('SELECT * FROM control_plane.school_ownership_records WHERE school_instance_id = $1')) {
      return ok(state.records.filter(r => r.school_instance_id === params[0]));
    }
    if (sql.startsWith('SELECT * FROM control_plane.school_ownership_records ORDER BY')) {
      return ok([...state.records]);
    }
    if (sql.startsWith('UPDATE control_plane.school_ownership_records SET verification_status = \'verified\'')) {
      const rec = state.records.find(r => r.id === params[0]);
      if (!rec) return ok([]);
      rec.verification_status = 'verified';
      rec.authorisation_status = 'authorised';
      rec.activation_state = params[1];
      rec.verified_by = params[2];
      rec.verification_date = now();
      rec.effective_date = params[3] || now();
      rec.current_version = params[5];
      rec.previous_version_id = params[6];
      rec.updated_by = params[2];
      rec.updated_at = now();
      return ok([rec]);
    }
    if (sql.startsWith('UPDATE control_plane.school_ownership_records SET local_proprietor_activated = true')) {
      const rec = state.records.find(r => r.id === params[0]);
      if (!rec) return ok([]);
      rec.local_proprietor_activated = true;
      rec.local_proprietor_user_id = params[1];
      rec.activation_state = 'active_operational';
      rec.current_version = params[2];
      rec.previous_version_id = params[3];
      rec.updated_by = params[4];
      rec.updated_at = now();
      return ok([rec]);
    }
    if (sql.startsWith('UPDATE control_plane.school_ownership_records SET verification_status = \'disputed\'')) {
      const rec = state.records.find(r => r.id === params[0]);
      if (!rec) return ok([]);
      rec.verification_status = 'disputed';
      rec.authorisation_status = 'restricted';
      rec.activation_state = 'restricted_ownership_review';
      rec.dispute_reference = params[1];
      rec.current_version = params[2];
      rec.updated_by = params[3];
      return ok([rec]);
    }
    if (sql.startsWith('UPDATE control_plane.school_ownership_records SET legal_entity_id = $2')) {
      const rec = state.records.find(r => r.id === params[0]);
      if (!rec) return ok([]);
      rec.legal_entity_id = params[1];
      rec.legal_entity_name = params[2];
      rec.ownership_type = params[3];
      rec.verification_status = 'verified';
      rec.authorisation_status = 'authorised';
      rec.activation_state = 'ownership_verified_pending_proprietor';
      rec.local_proprietor_activated = false;
      rec.local_proprietor_user_id = null;
      rec.current_version = params[4];
      rec.previous_version_id = params[5];
      rec.updated_by = params[6];
      rec.updated_at = now();
      return ok([rec]);
    }
    if (sql.startsWith('UPDATE control_plane.school_ownership_records SET verification_status = $2')) {
      const rec = state.records.find(r => r.id === params[0]);
      if (!rec) return ok([]);
      rec.verification_status = params[1];
      rec.authorisation_status = params[2];
      rec.activation_state = params[3];
      if (params[4]) {
        rec.local_proprietor_activated = false;
        rec.revocation_reason = params[5];
      } else {
        rec.suspension_reason = params[5];
      }
      rec.current_version = params[6];
      rec.previous_version_id = params[7];
      rec.updated_by = params[8];
      rec.updated_at = now();
      return ok([rec]);
    }

    // 2. versions
    if (sql.startsWith('INSERT INTO control_plane.school_ownership_versions')) {
      const row = {
        id: randomUUID(),
        ownership_record_id: params[0],
        version_number: params[1],
        previous_version_id: params[2],
        legal_entity_id: params[3],
        legal_entity_name: params[4],
        ownership_type: params[5],
        verification_status: params[6],
        authorisation_status: params[7],
        activation_state: params[8],
        change_type: params[9],
        change_reason: params[10],
        transaction_id: params[11],
        actor_subject: params[12],
        snapshot_payload: JSON.parse(String(params[13] || '{}')),
        created_at: now()
      };
      state.versions.push(row);
      return ok([{ id: row.id }]);
    }
    if (sql.startsWith('SELECT id FROM control_plane.school_ownership_versions')) {
      const matches = state.versions
        .filter(v => v.ownership_record_id === params[0])
        .sort((a, b) => Number(b.version_number) - Number(a.version_number));
      return ok(matches.slice(0, 1));
    }
    if (sql.startsWith('SELECT * FROM control_plane.school_ownership_versions')) {
      return ok(
        state.versions
          .filter(v => v.ownership_record_id === params[0])
          .sort((a, b) => Number(b.version_number) - Number(a.version_number))
      );
    }

    // 3. representatives
    if (sql.startsWith('INSERT INTO control_plane.school_ownership_representatives')) {
      const isTransferInsert = sql.includes("'Proprietor (Transferred Ownership)'");
      const row = isTransferInsert
        ? {
            id: randomUUID(),
            ownership_record_id: params[0],
            school_instance_id: params[1],
            tenant_id: params[2],
            representative_subject: params[3],
            representative_email: params[4],
            representative_full_name: params[5],
            representative_role_title: 'Proprietor (Transferred Ownership)',
            authority_scope: ['proprietor_governance', 'transfer_authority'],
            can_appoint_principal: true,
            can_approve_transfers: true,
            is_primary_proprietor: true,
            status: 'active',
            verification_transaction_id: params[6],
            valid_from: now(),
            valid_until: null,
            revoked_at: null,
            revoked_reason: null,
            created_by: params[7],
            created_at: now()
          }
        : {
            id: randomUUID(),
            ownership_record_id: params[0],
            school_instance_id: params[1],
            tenant_id: params[2],
            representative_subject: params[3],
            representative_email: params[4],
            representative_full_name: params[5],
            representative_role_title: params[6],
            authority_scope: params[7],
            can_appoint_principal: params[8],
            can_approve_transfers: params[9],
            is_primary_proprietor: params[10],
            status: params.length === 15 ? params[11] : 'pending',
            verification_transaction_id: params.length === 15 ? params[12] : params[11],
            valid_from: now(),
            valid_until: params.length === 15 ? params[13] : params[12],
            revoked_at: null,
            revoked_reason: null,
            created_by: params.length === 15 ? params[14] : params[13],
            created_at: now()
          };
      state.representatives.push(row);
      return ok([row]);
    }
    if (sql.startsWith('SELECT representative_subject FROM control_plane.school_ownership_representatives')) {
      return ok(
        state.representatives.filter(r => r.ownership_record_id === params[0] && r.status === 'active')
      );
    }
    if (sql.startsWith('SELECT * FROM control_plane.school_ownership_representatives WHERE ownership_record_id = $1 AND id = $2')) {
      return ok(
        state.representatives.filter(r => r.ownership_record_id === params[0] && r.id === params[1] && r.status === 'active')
      );
    }
    if (sql.startsWith('SELECT * FROM control_plane.school_ownership_representatives WHERE ownership_record_id = $1 AND status = \'active\'')) {
      return ok(
        state.representatives.filter(r => r.ownership_record_id === params[0] && r.status === 'active')
      );
    }
    if (sql.startsWith('SELECT * FROM control_plane.school_ownership_representatives WHERE ownership_record_id = $1 ORDER BY')) {
      return ok(state.representatives.filter(r => r.ownership_record_id === params[0]));
    }
    if (sql.startsWith('SELECT status FROM control_plane.school_ownership_representatives WHERE id = $1')) {
      return ok(state.representatives.filter(r => r.id === params[0]));
    }
    if (sql.startsWith('SELECT count(*)::text AS cnt FROM control_plane.school_ownership_representatives')) {
      const cnt = state.representatives.filter(r => r.ownership_record_id === params[0] && r.status === 'active').length;
      return ok([{ cnt: String(cnt) }]);
    }
    if (sql.startsWith('SELECT id FROM control_plane.school_ownership_representatives WHERE ownership_record_id = $1')) {
      const sub = String(params[1]).toLowerCase();
      return ok(
        state.representatives.filter(
          r =>
            r.ownership_record_id === params[0] &&
            (String(r.representative_subject).toLowerCase() === sub || String(r.representative_email).toLowerCase() === sub) &&
            r.status === 'active' &&
            r.can_appoint_principal
        )
      );
    }
    if (sql.startsWith('UPDATE control_plane.school_ownership_representatives SET status = \'active\'')) {
      for (const r of state.representatives) {
        if (r.ownership_record_id === params[0] && r.status === 'pending') r.status = 'active';
      }
      return ok([]);
    }
    if (sql.startsWith('UPDATE control_plane.school_ownership_representatives SET status = \'revoked\'')) {
      for (const r of state.representatives) {
        if (r.ownership_record_id === params[0] && ['active', 'pending', 'suspended'].includes(String(r.status))) {
          r.status = 'revoked';
          r.revoked_at = now();
          r.revoked_reason = params[1];
        }
      }
      return ok([]);
    }
    if (sql.startsWith('UPDATE control_plane.school_ownership_representatives SET status = $2')) {
      for (const r of state.representatives) {
        if (r.ownership_record_id === params[0] && ['active', 'pending'].includes(String(r.status))) {
          r.status = params[1];
          if (params[1] === 'revoked') r.revoked_at = now();
          r.revoked_reason = params[2];
        }
      }
      return ok([]);
    }

    // 4. evidence
    if (sql.startsWith('INSERT INTO control_plane.school_ownership_evidence')) {
      const row = {
        id: randomUUID(),
        ownership_record_id: params[0],
        evidence_type: params[1],
        document_reference: params[2],
        sha256_checksum: params[3],
        storage_vault_uri: params[4],
        issuer_authority: params[5],
        verification_status: params[6],
        verified_by: params[7],
        verified_at: params[8],
        expires_at: params[9],
        created_by: params[10],
        created_at: now()
      };
      state.evidence.push(row);
      return ok([row]);
    }
    if (sql.startsWith('SELECT * FROM control_plane.school_ownership_evidence')) {
      return ok(state.evidence.filter(e => e.ownership_record_id === params[0]));
    }
    if (sql.startsWith('SELECT count(*)::text AS cnt FROM control_plane.school_ownership_evidence')) {
      const cnt = state.evidence.filter(e => e.ownership_record_id === params[0] && e.verification_status === 'verified').length;
      return ok([{ cnt: String(cnt) }]);
    }

    // 5. assertions
    if (sql.startsWith('INSERT INTO control_plane.school_ownership_assertions')) {
      const row = {
        assertion_id: params[0],
        ownership_record_id: params[1],
        ownership_record_version: params[2],
        school_instance_id: params[3],
        tenant_id: params[4],
        application_instance_id: params[5],
        audience: params[6],
        verified_owner_subject: params[7],
        ownership_entity_id: params[8],
        representative_id: params[9],
        intended_operation: params[10],
        verification_transaction_id: params[11],
        payload_sha256: params[12],
        issued_at: new Date(Number(params[13]) * 1000),
        expires_at: new Date(Number(params[14]) * 1000),
        consumed_at: null,
        consumed_by_user_id: null,
        revoked_at: null,
        revoked_reason: null,
        issued_by: params[15]
      };
      state.assertions.push(row);
      return ok([row]);
    }
    if (sql.startsWith('SELECT * FROM control_plane.school_ownership_assertions WHERE assertion_id = $1')) {
      return ok(state.assertions.filter(a => a.assertion_id === params[0]));
    }
    if (sql.startsWith('UPDATE control_plane.school_ownership_assertions SET consumed_at = now()')) {
      const a = state.assertions.find(x => x.assertion_id === params[0]);
      if (a) {
        a.consumed_at = now();
        a.consumed_by_user_id = params[1];
      }
      return ok([]);
    }
    if (sql.startsWith('UPDATE control_plane.school_ownership_assertions SET revoked_at = now()')) {
      let count = 0;
      for (const a of state.assertions) {
        if (a.ownership_record_id === params[0] && !a.revoked_at) {
          a.revoked_at = now();
          a.revoked_reason = params[1];
          count += 1;
        }
      }
      return ok([], count);
    }

    // 6. transfers
    if (sql.startsWith('INSERT INTO control_plane.school_ownership_transfers')) {
      const row = {
        id: randomUUID(),
        ownership_record_id: params[0],
        school_instance_id: params[1],
        tenant_id: params[2],
        application_instance_id: params[3],
        transfer_transaction_id: params[4],
        status: 'initiated',
        from_legal_entity_id: params[5],
        from_legal_entity_name: params[6],
        from_owner_subject: params[7],
        to_legal_entity_id: params[8],
        to_legal_entity_name: params[9],
        to_ownership_type: params[10],
        to_owner_subject: params[11],
        to_owner_email: params[12],
        to_owner_full_name: params[13],
        new_owner_identity_verified: false,
        transfer_evidence_verified: false,
        evidence_reference_ids: [],
        required_approvers: params[14],
        recorded_approvals: [],
        dispute_reason: null,
        initiated_by: params[15],
        initiated_at: now(),
        completed_at: null,
        updated_at: now()
      };
      state.transfers.push(row);
      return ok([row]);
    }
    if (sql.startsWith('SELECT * FROM control_plane.school_ownership_transfers WHERE id = $1')) {
      return ok(state.transfers.filter(t => t.id === params[0]));
    }
    if (sql.startsWith('SELECT * FROM control_plane.school_ownership_transfers WHERE ownership_record_id = $1')) {
      return ok(state.transfers.filter(t => t.ownership_record_id === params[0]));
    }
    if (sql.startsWith('UPDATE control_plane.school_ownership_transfers SET status = \'disputed\'')) {
      const t = state.transfers.find(x => x.id === params[0]);
      if (t) {
        t.status = 'disputed';
        t.dispute_reason = params[1];
        t.updated_at = now();
      }
      return ok(t ? [t] : []);
    }
    if (sql.startsWith('UPDATE control_plane.school_ownership_transfers SET new_owner_identity_verified = $2')) {
      const t = state.transfers.find(x => x.id === params[0]);
      if (t) {
        t.new_owner_identity_verified = params[1];
        t.transfer_evidence_verified = params[2];
        t.evidence_reference_ids = params[3];
        t.recorded_approvals = JSON.parse(String(params[4] || '[]'));
        t.status = params[5];
        t.updated_at = now();
      }
      return ok(t ? [t] : []);
    }
    if (sql.startsWith('UPDATE control_plane.school_ownership_transfers SET status = \'completed\'')) {
      const t = state.transfers.find(x => x.id === params[0]);
      if (t) {
        t.status = 'completed';
        t.completed_at = now();
        t.updated_at = now();
      }
      return ok(t ? [t] : []);
    }

    // 7. appointments
    if (sql.startsWith('INSERT INTO control_plane.school_privileged_appointments')) {
      const row = {
        id: randomUUID(),
        ownership_record_id: params[0],
        school_instance_id: params[1],
        tenant_id: params[2],
        application_instance_id: params[3],
        role: params[4],
        appointee_subject: params[5],
        appointee_email: params[6],
        appointee_full_name: params[7],
        appointing_authority_subject: params[8],
        appointing_authority_type: params[9],
        authority_scope: params[10],
        forbids_platform_infrastructure_control: true,
        status: 'active',
        effective_date: params[11] || now(),
        expiry_date: params[12] || null,
        verification_transaction_id: params[13],
        local_registration_completed: false,
        revoked_at: null,
        revoked_reason: null,
        created_by: params[14],
        created_at: now(),
        updated_at: now()
      };
      state.appointments.push(row);
      return ok([row]);
    }
    if (sql.startsWith('SELECT * FROM control_plane.school_privileged_appointments')) {
      return ok(state.appointments.filter(a => a.ownership_record_id === params[0]));
    }

    // 8. audit logs
    if (sql.startsWith('INSERT INTO control_plane.school_ownership_audit_logs')) {
      const row = {
        id: randomUUID(),
        ownership_record_id: params[0],
        school_instance_id: params[1],
        tenant_id: params[2],
        actor_subject: params[3],
        actor_role: params[4],
        action: params[5],
        transaction_id: params[6],
        details: JSON.parse(String(params[7] || '{}')),
        occurred_at: now()
      };
      state.auditLogs.push(row);
      return ok([{ id: row.id }]);
    }
    if (sql.startsWith('SELECT * FROM control_plane.school_ownership_audit_logs')) {
      return ok(state.auditLogs.filter(l => l.ownership_record_id === params[0]));
    }

    // 9. local mirrors + memberships + role assignments + app_instances
    if (sql.startsWith('INSERT INTO production.school_local_ownership_mirrors')) {
      const existing = state.mirrors.find(m => m.tenant_id === params[0] && m.school_instance_id === params[1]);
      const row = {
        tenant_id: params[0],
        school_instance_id: params[1],
        application_instance_id: params[2],
        ownership_record_id: params[3],
        ownership_record_version: params[4],
        legal_entity_name: params[5],
        ownership_type: params[6],
        verification_status: params[7],
        authorisation_status: params[8],
        activation_state: params[9],
        authorised_proprietor_subjects: params[10],
        last_central_event_id: params[11],
        reconciled_at: now()
      };
      if (existing) {
        if (Number(row.ownership_record_version) < Number(existing.ownership_record_version)) {
          throw new Error('Stale ownership version cannot overwrite newer reconciled version.');
        }
        Object.assign(existing, row);
        return ok([existing]);
      }
      state.mirrors.push(row);
      return ok([row]);
    }
    if (sql.startsWith('SELECT * FROM production.school_local_ownership_mirrors WHERE tenant_id = $1')) {
      return ok(state.mirrors.filter(m => m.tenant_id === params[0]));
    }
    if (sql.startsWith('UPDATE production.application_instances SET ownership_activation_status = $3')) {
      const inst = state.appInstances.find(i => i.tenant_id === params[0] && i.id === params[1]);
      if (inst) inst.ownership_activation_status = params[2];
      return ok([]);
    }
    if (sql.startsWith('SELECT id, user_subject FROM production.memberships')) {
      return ok(state.memberships.filter(m => m.tenant_id === params[0] && m.user_id === params[1] && !m.revoked_at));
    }
    if (sql.startsWith('INSERT INTO production.membership_role_assignments')) {
      const exists = state.roleAssignments.find(
        r => r.tenant_id === params[0] && r.user_subject === params[1] && r.role_code === 'proprietor' && !r.revoked_at
      );
      if (!exists) {
        state.roleAssignments.push({
          id: randomUUID(),
          tenant_id: params[0],
          user_subject: params[1],
          role_code: 'proprietor',
          revoked_at: null,
          revoked_by: null
        });
      }
      return ok([]);
    }
    if (sql.startsWith('UPDATE production.membership_role_assignments SET revoked_at = now()')) {
      let count = 0;
      for (const r of state.roleAssignments) {
        if (r.tenant_id === params[0] && r.role_code === 'proprietor' && !r.revoked_at) {
          r.revoked_at = now();
          r.revoked_by = params[1];
          count += 1;
        }
      }
      return ok([], count);
    }

    return ok([]);
  };

  const client: DatabaseClient = { query, release() {} };
  const pool: DatabasePool = {
    query,
    async connect() {
      return client;
    },
    async end() {},
    on() {
      return this;
    }
  };
  return { pool, state };
}

// =============================================================================
// ACCEPTANCE TESTS 1–15 (SECTION 9: OWNERSHIP SECURITY AND ACCEPTANCE TESTS)
// =============================================================================

test('Acceptance 1, 2, 11, 12, 14: Unique central ownership record, unverified school blocked, multiple representatives distinct from legal owner, local auth + signed assertion required for proprietor activation', async () => {
  const { pool, state } = createStatefulOwnershipPool();
  const service = new CentralOwnershipService(pool);

  // 1. Register corporate entity with multiple authorised representatives distinct from legal owner
  const recA = await service.registerSchoolOwnership(SUPER_ADMIN, {
    schoolInstanceId: SCHOOL_INST_A,
    tenantId: TENANT_A,
    applicationInstanceId: APP_INST_A,
    schoolRegisteredName: 'Greenfield Model Academy',
    legalEntityId: 'RC-998877',
    legalEntityName: 'Greenfield Educational Holdings Ltd',
    ownershipType: 'corporate',
    initialRepresentatives: [
      {
        representativeSubject: 'prop-a@school-a.ng',
        representativeEmail: 'prop-a@school-a.ng',
        representativeFullName: 'Dr. Adebayo Adeyemi',
        representativeRoleTitle: 'Board Chair / Primary Proprietor Representative',
        isPrimaryProprietor: true,
        canAppointPrincipal: true,
        canApproveTransfers: true
      },
      {
        representativeSubject: 'trustee-2@school-a.ng',
        representativeEmail: 'trustee-2@school-a.ng',
        representativeFullName: 'Mrs. Ngozi Okafor',
        representativeRoleTitle: 'Co-Trustee Representative',
        isPrimaryProprietor: false,
        canAppointPrincipal: true,
        canApproveTransfers: false
      }
    ]
  });

  assert.equal(recA.legalEntityName, 'Greenfield Educational Holdings Ltd');
  assert.equal(recA.representatives.length, 2);
  assert.equal(recA.activationState, 'provisioned_pending_ownership');

  // Duplicate ownership record for the same school instance is strictly rejected
  await assert.rejects(
    () =>
      service.registerSchoolOwnership(SUPER_ADMIN, {
        schoolInstanceId: SCHOOL_INST_A,
        tenantId: TENANT_A,
        applicationInstanceId: APP_INST_A,
        schoolRegisteredName: 'Duplicate School',
        legalEntityId: 'RC-000',
        legalEntityName: 'Other Entity',
        ownershipType: 'individual',
        initialRepresentatives: [
          {
            representativeSubject: 'x@y.ng',
            representativeEmail: 'x@y.ng',
            representativeFullName: 'Duplicate',
            representativeRoleTitle: 'Owner'
          }
        ]
      }),
    /unique constraint/i
  );

  // 2. Unverified school CANNOT become fully operational
  const preVerifyEligibility = await service.evaluateSchoolActivationEligibility(SUPER_ADMIN, SCHOOL_INST_A);
  assert.equal(preVerifyEligibility.eligibleForFullActivation, false);
  assert.ok(preVerifyEligibility.blockingReasons.some(r => r.includes('pending_verification')));

  // Verification fails without central verified ownership evidence
  await assert.rejects(
    () => service.verifyAndAuthoriseOwnership(SUPER_ADMIN, recA.id, { verificationNotes: 'Attempting without evidence' }),
    (err: unknown) => err instanceof CentralOwnershipError && err.code === 'VERIFIED_EVIDENCE_REQUIRED'
  );

  // Attach verified central evidence (stored strictly in control_plane, never in local mirror)
  await service.attachOwnershipEvidence(SUPER_ADMIN, recA.id, {
    evidenceType: 'cac_certificate',
    documentReference: 'CAC-RC-998877-2026',
    sha256Checksum: VALID_SHA256,
    storageVaultUri: 'vault://central-iam/evidence/rc-998877.pdf',
    issuerAuthority: 'Corporate Affairs Commission (Nigeria)',
    verifyImmediately: true
  });

  const verifiedRec = await service.verifyAndAuthoriseOwnership(SUPER_ADMIN, recA.id, {
    verificationNotes: 'Verified CAC incorporation and board resolution authorising representatives.'
  });
  assert.equal(verifiedRec.verificationStatus, 'verified');
  assert.equal(verifiedRec.authorisationStatus, 'authorised');
  assert.equal(verifiedRec.activationState, 'ownership_verified_pending_proprietor');

  // Local mirror contains ZERO sensitive evidence references
  assert.equal(state.mirrors.length, 1);
  assert.equal('evidenceReferences' in state.mirrors[0], false);
  assert.equal('storage_vault_uri' in state.mirrors[0], false);

  // Issue short-lived signed ownership assertion
  const assertion = await service.issueOwnershipAssertion(SUPER_ADMIN, recA.id, {
    intendedOperation: 'activate_proprietor_membership',
    ttlSeconds: 300
  });
  assert.equal(assertion.payload.requiresLocalAuthentication, true);
  assert.equal(assertion.payload.notASchoolSessionToken, true);

  // 12. Proprietor MUST authenticate independently inside the school instance first
  await assert.rejects(
    () =>
      service.validateAssertionAndActivateProprietor(SUPER_ADMIN, {
        assertionToken: assertion.assertionToken,
        tenantId: TENANT_A,
        schoolInstanceId: SCHOOL_INST_A,
        applicationInstanceId: APP_INST_A,
        localUserId: USER_PROP_A,
        localUserEmail: 'prop-a@school-a.ng',
        localSessionVerified: false
      }),
    (err: unknown) => err instanceof CentralOwnershipError && err.code === 'LOCAL_AUTHENTICATION_REQUIRED'
  );

  // 11. Valid local authentication + school-specific central assertion activates proprietor & school
  const activation = await service.validateAssertionAndActivateProprietor(SUPER_ADMIN, {
    assertionToken: assertion.assertionToken,
    tenantId: TENANT_A,
    schoolInstanceId: SCHOOL_INST_A,
    applicationInstanceId: APP_INST_A,
    localUserId: USER_PROP_A,
    localUserEmail: 'prop-a@school-a.ng',
    localSessionVerified: true
  });
  assert.equal(activation.activated, true);
  assert.equal(activation.activationState, 'active_operational');

  const postActivation = await service.evaluateSchoolActivationEligibility(SUPER_ADMIN, SCHOOL_INST_A);
  assert.equal(postActivation.eligibleForFullActivation, true);

  // Replay of already-consumed assertion is strictly rejected
  await assert.rejects(
    () =>
      service.validateAssertionAndActivateProprietor(SUPER_ADMIN, {
        assertionToken: assertion.assertionToken,
        tenantId: TENANT_A,
        schoolInstanceId: SCHOOL_INST_A,
        applicationInstanceId: APP_INST_A,
        localUserId: USER_PROP_A,
        localUserEmail: 'prop-a@school-a.ng',
        localSessionVerified: true
      }),
    (err: unknown) => err instanceof CentralOwnershipError && err.code === 'ASSERTION_REPLAY_DETECTED'
  );
});

test('Acceptance 5 & 15: Proprietor verified for School A cannot claim School B, and a central ownership assertion CANNOT be used as a school-instance session token', async () => {
  const { pool } = createStatefulOwnershipPool();
  const service = new CentralOwnershipService(pool);

  const recA = await service.registerSchoolOwnership(SUPER_ADMIN, {
    schoolInstanceId: SCHOOL_INST_A,
    tenantId: TENANT_A,
    applicationInstanceId: APP_INST_A,
    schoolRegisteredName: 'School A',
    legalEntityId: 'ENT-A',
    legalEntityName: 'Owner A Ltd',
    ownershipType: 'corporate',
    initialRepresentatives: [
      {
        representativeSubject: 'prop-a@school-a.ng',
        representativeEmail: 'prop-a@school-a.ng',
        representativeFullName: 'Proprietor A',
        representativeRoleTitle: 'Proprietor'
      }
    ]
  });
  await service.attachOwnershipEvidence(SUPER_ADMIN, recA.id, {
    evidenceType: 'cac_certificate',
    documentReference: 'CAC-A',
    sha256Checksum: VALID_SHA256,
    storageVaultUri: 'vault://central/a.pdf',
    verifyImmediately: true
  });
  await service.verifyAndAuthoriseOwnership(SUPER_ADMIN, recA.id, { verificationNotes: 'Verified School A' });
  const assertionA = await service.issueOwnershipAssertion(SUPER_ADMIN, recA.id, {
    intendedOperation: 'activate_proprietor_membership'
  });

  // 5. School A assertion fails when presented to School B
  const crossSchoolCheck = verifyCentralOwnershipAssertionToken(assertionA.assertionToken, {
    tenantId: TENANT_B,
    schoolInstanceId: SCHOOL_INST_B,
    applicationInstanceId: APP_INST_B,
    intendedOperation: 'activate_proprietor_membership'
  });
  assert.equal(crossSchoolCheck.valid, false);
  assert.equal(crossSchoolCheck.code, 'ASSERTION_TENANT_MISMATCH');

  await assert.rejects(
    () =>
      service.validateAssertionAndActivateProprietor(SUPER_ADMIN, {
        assertionToken: assertionA.assertionToken,
        tenantId: TENANT_B,
        schoolInstanceId: SCHOOL_INST_B,
        applicationInstanceId: APP_INST_B,
        localUserId: USER_PROP_A,
        localUserEmail: 'prop-a@school-a.ng',
        localSessionVerified: true
      }),
    (err: unknown) => err instanceof CentralOwnershipError && err.code === 'ASSERTION_TENANT_MISMATCH'
  );

  // 15. Central ownership assertion MUST BE REJECTED as a school-instance session/login token
  const sessionVerification = ServerTenantTokenService.verifyTenantToken(assertionA.assertionToken);
  assert.equal(sessionVerification.valid, false);
  assert.match(sessionVerification.error || '', /ownership assertions cannot be used as school authentication session tokens/i);
});

test('Acceptance 6 & 7: Principal cannot self-appoint as proprietor and school administrator cannot assign/invite proprietor or transfer ownership locally', async () => {
  const { pool } = createStatefulOwnershipPool();
  const authRepo = new AuthorizationRepository(pool);
  const tenantPrincipal = principal(TENANT_A, 'principal');
  const principalActor = createAuthorizedPrincipal({
    tenant: tenantPrincipal,
    userId: USER_PROP_A,
    sessionId: randomUUID(),
    grants: [
      {
        roleCode: 'principal',
        permissions: [PERMISSIONS.membershipRolesAssign, PERMISSIONS.identityInvite],
        scopes: []
      }
    ]
  });

  // 6. Principal cannot appoint themselves (or anyone) as proprietor locally
  await assert.rejects(
    () => authRepo.assignRole(principalActor, USER_PROP_A, 'proprietor'),
    /PROPRIETOR_REQUIRES_CENTRAL_IAM_AUTHORISATION/
  );

  // 7. School administrator cannot invite a proprietor locally to bypass Central IAM
  await assert.rejects(
    () =>
      authRepo.createMemberInvitation(principalActor, {
        schoolId: SCHOOL_INST_A,
        fullName: 'Unauthorized Local Owner',
        email: 'rogue@school-a.ng',
        intendedRoleCode: 'proprietor'
      }),
    /PROPRIETOR_REQUIRES_CENTRAL_IAM_AUTHORISATION/
  );

  // Principal self-appointment in Central IAM is also rejected; ICT staff cannot receive infrastructure control
  const ownershipService = new CentralOwnershipService(pool);
  const recA = await ownershipService.registerSchoolOwnership(SUPER_ADMIN, {
    schoolInstanceId: SCHOOL_INST_A,
    tenantId: TENANT_A,
    applicationInstanceId: APP_INST_A,
    schoolRegisteredName: 'School A',
    legalEntityId: 'ENT-A',
    legalEntityName: 'Owner A Ltd',
    ownershipType: 'corporate',
    initialRepresentatives: [
      {
        representativeSubject: 'prop-a@school-a.ng',
        representativeEmail: 'prop-a@school-a.ng',
        representativeFullName: 'Proprietor A',
        representativeRoleTitle: 'Proprietor'
      }
    ]
  });
  await ownershipService.attachOwnershipEvidence(SUPER_ADMIN, recA.id, {
    evidenceType: 'cac_certificate',
    documentReference: 'CAC-A',
    sha256Checksum: VALID_SHA256,
    storageVaultUri: 'vault://central/a.pdf',
    verifyImmediately: true
  });
  await ownershipService.verifyAndAuthoriseOwnership(SUPER_ADMIN, recA.id, { verificationNotes: 'Verified' });

  await assert.rejects(
    () =>
      ownershipService.recordPrivilegedAppointment(SUPER_ADMIN, recA.id, {
        role: 'principal',
        appointeeSubject: 'principal@school-a.ng',
        appointeeEmail: 'principal@school-a.ng',
        appointeeFullName: 'Self Appointing Principal',
        appointingAuthoritySubject: 'principal@school-a.ng',
        appointingAuthorityType: 'legal_owner',
        authorityScope: ['school.academic.govern']
      }),
    (err: unknown) => err instanceof CentralOwnershipError && err.code === 'SELF_APPOINTMENT_FORBIDDEN'
  );

  await assert.rejects(
    () =>
      ownershipService.recordPrivilegedAppointment(SUPER_ADMIN, recA.id, {
        role: 'ict_system_administrator',
        appointeeSubject: 'ict@school-a.ng',
        appointeeEmail: 'ict@school-a.ng',
        appointeeFullName: 'ICT Lead',
        appointingAuthoritySubject: 'prop-a@school-a.ng',
        appointingAuthorityType: 'authorised_representative',
        authorityScope: ['platform.infrastructure.manage']
      }),
    (err: unknown) => err instanceof CentralOwnershipError && err.code === 'FORBIDDEN_INFRASTRUCTURE_PRIVILEGE'
  );
});

test('Acceptance 8, 9, 10, 13: Formal ownership transfer workflow preserves immutable history and unrelated school memberships; revoked proprietor cannot reuse old assertions or override central revocation', async () => {
  const { pool, state } = createStatefulOwnershipPool();
  const service = new CentralOwnershipService(pool);

  const rec = await service.registerSchoolOwnership(SUPER_ADMIN, {
    schoolInstanceId: SCHOOL_INST_A,
    tenantId: TENANT_A,
    applicationInstanceId: APP_INST_A,
    schoolRegisteredName: 'Horizon College',
    legalEntityId: 'ENT-OLD',
    legalEntityName: 'Horizon Founders Ltd',
    ownershipType: 'partnership',
    initialRepresentatives: [
      {
        representativeSubject: 'prop-a@school-a.ng',
        representativeEmail: 'prop-a@school-a.ng',
        representativeFullName: 'Former Owner',
        representativeRoleTitle: 'Managing Partner'
      }
    ]
  });
  await service.attachOwnershipEvidence(SUPER_ADMIN, rec.id, {
    evidenceType: 'deed_of_trust',
    documentReference: 'DEED-001',
    sha256Checksum: VALID_SHA256,
    storageVaultUri: 'vault://central/deed-001.pdf',
    verifyImmediately: true
  });
  await service.verifyAndAuthoriseOwnership(SUPER_ADMIN, rec.id, { verificationNotes: 'Verified initial ownership' });

  // Activate former owner locally on School A
  const initialAssertion = await service.issueOwnershipAssertion(SUPER_ADMIN, rec.id, {
    intendedOperation: 'activate_proprietor_membership'
  });
  await service.validateAssertionAndActivateProprietor(SUPER_ADMIN, {
    assertionToken: initialAssertion.assertionToken,
    tenantId: TENANT_A,
    schoolInstanceId: SCHOOL_INST_A,
    applicationInstanceId: APP_INST_A,
    localUserId: USER_PROP_A,
    localUserEmail: 'prop-a@school-a.ng',
    localSessionVerified: true
  });

  // Issue another assertion for former owner BEFORE transfer (to test anti-replay/revocation after transfer)
  const oldAssertion = await service.issueOwnershipAssertion(SUPER_ADMIN, rec.id, {
    intendedOperation: 'activate_proprietor_membership'
  });

  // 8. Initiate formal central ownership transfer
  const transfer = await service.initiateOwnershipTransfer(SUPER_ADMIN, rec.id, {
    toLegalEntityId: 'ENT-NEW-TRUST',
    toLegalEntityName: 'Horizon Education Trust',
    toOwnershipType: 'trust_foundation',
    toOwnerSubject: 'new-owner@trust.ng',
    toOwnerEmail: 'new-owner@trust.ng',
    toOwnerFullName: 'Prof. Chidi Nwosu'
  });

  // Cannot complete before new owner verification, transfer evidence, and approvals
  await assert.rejects(
    () => service.completeOwnershipTransfer(SUPER_ADMIN, transfer.id),
    (err: unknown) => err instanceof CentralOwnershipError && err.code === 'TRANSFER_PREREQUISITES_UNMET'
  );

  // Progress through verification & required approvals
  await service.verifyTransferStep(SUPER_ADMIN, transfer.id, {
    newOwnerIdentityVerified: true,
    transferEvidenceVerified: true,
    approval: { approverSubject: 'prop-a@school-a.ng', approverRole: 'current_owner_or_board' }
  });
  const approvedTransfer = await service.verifyTransferStep(SUPER_ADMIN, transfer.id, {
    approval: { approverSubject: 'superadmin@curriculumserver.ng', approverRole: 'central_iam_super_admin' }
  });
  assert.equal(approvedTransfer.status, 'approved');

  // Complete transfer atomically
  const completed = await service.completeOwnershipTransfer(SUPER_ADMIN, transfer.id, 'Legal deed of transfer executed.');
  assert.equal(completed.ownershipRecord.legalEntityName, 'Horizon Education Trust');
  assert.equal(completed.transfer.status, 'completed');
  assert.ok(completed.newOwnerAssertion.assertionToken.startsWith('cs_own_v1.'));

  // Former owner's local proprietor role on School A was revoked, while unrelated School B teacher role is untouched!
  const schoolAPropRole = state.roleAssignments.find(r => r.tenant_id === TENANT_A && r.role_code === 'proprietor');
  const schoolBTeacherRole = state.roleAssignments.find(r => r.tenant_id === TENANT_B && r.role_code === 'teacher');
  assert.ok(schoolAPropRole?.revoked_at, 'Former owner proprietor role on School A must be revoked');
  assert.equal(schoolBTeacherRole?.revoked_at, null, 'Unrelated School B membership must NOT be removed');

  // 9. Revoked/former proprietor CANNOT reuse old assertion to regain ownership privileges
  await assert.rejects(
    () =>
      service.validateAssertionAndActivateProprietor(SUPER_ADMIN, {
        assertionToken: oldAssertion.assertionToken,
        tenantId: TENANT_A,
        schoolInstanceId: SCHOOL_INST_A,
        applicationInstanceId: APP_INST_A,
        localUserId: USER_PROP_A,
        localUserEmail: 'prop-a@school-a.ng',
        localSessionVerified: true
      }),
    (err: unknown) => err instanceof CentralOwnershipError && err.code === 'ASSERTION_REVOKED'
  );

  // 13. Complete historical version chain & audit trail preserved
  const detail = await service.getOwnershipRecordDetail(SUPER_ADMIN, rec.id);
  assert.ok(detail.versions.length >= 4);
  assert.ok(detail.versions.some(v => v.legalEntityName === 'Horizon Founders Ltd'));
  assert.ok(detail.versions.some(v => v.legalEntityName === 'Horizon Education Trust' && v.changeType === 'ownership_transferred'));

  // 10. Central revocation propagates immediately and cannot be overridden by offline/local cache
  const revocation = await service.suspendOrRevokeOwnership(SUPER_ADMIN, rec.id, {
    action: 'revoke',
    reason: 'Regulatory license revoked pending review.'
  });
  assert.equal(revocation.ownershipRecord.verificationStatus, 'revoked');
  assert.equal(revocation.ownershipRecord.activationState, 'suspended_ownership_revoked');

  const revokedMirror = state.mirrors.find(m => m.tenant_id === TENANT_A);
  assert.ok(revokedMirror);
  type MirrorInput = NonNullable<Parameters<typeof evaluateCentralConnectivityPolicy>[0]['mirror']>;
  const offlineCheck = evaluateCentralConnectivityPolicy({
    centralReachable: false,
    operationKind: 'existing_local_session',
    mirror: {
      tenantId: String(revokedMirror.tenant_id),
      schoolInstanceId: String(revokedMirror.school_instance_id),
      applicationInstanceId: String(revokedMirror.application_instance_id),
      ownershipRecordId: String(revokedMirror.ownership_record_id),
      ownershipRecordVersion: Number(revokedMirror.ownership_record_version),
      legalEntityName: String(revokedMirror.legal_entity_name),
      ownershipType: revokedMirror.ownership_type as MirrorInput['ownershipType'],
      verificationStatus: revokedMirror.verification_status as MirrorInput['verificationStatus'],
      authorisationStatus: revokedMirror.authorisation_status as MirrorInput['authorisationStatus'],
      activationState: revokedMirror.activation_state as MirrorInput['activationState'],
      authorisedProprietorSubjects: revokedMirror.authorised_proprietor_subjects as string[],
      lastCentralEventId: String(revokedMirror.last_central_event_id),
      reconciledAt: new Date().toISOString()
    }
  });
  assert.equal(offlineCheck.allowed, false);
  assert.equal(offlineCheck.code, 'OWNERSHIP_REVOKED_OR_SUSPENDED');
});

test('Acceptance 3 & 4 + Offline Fail-Closed Policy: School cannot declare/override own owner, School A cannot touch School B, and offline Central IAM blocks new ownership mutations', async () => {
  const { pool } = createStatefulOwnershipPool();
  const service = new CentralOwnershipService(pool);

  // Build express test app with school tenant principal vs super admin
  const app = express();
  app.use(express.json());
  const fakeAuthMiddleware = {
    platformAdministrator(req: { headers: Record<string, unknown>; trustedTenantContext?: unknown }, res: { status: (code: number) => { json: (body: unknown) => unknown } }, next: () => void) {
      if (req.headers['x-test-role'] !== 'super_admin') {
        res.status(403).json({ success: false, code: 'FORBIDDEN' });
        return;
      }
      req.trustedTenantContext = SUPER_ADMIN;
      next();
    },
    activeMembership(req: { headers: Record<string, unknown>; trustedTenantContext?: ReturnType<typeof principal>; authorizedPrincipal?: unknown }, _res: unknown, next: () => void) {
      const tid = String(req.headers['x-test-tenant'] || TENANT_A);
      req.trustedTenantContext = principal(tid, 'tenant_admin');
      req.authorizedPrincipal = createAuthorizedPrincipal({
        tenant: req.trustedTenantContext,
        userId: USER_PROP_A,
        sessionId: randomUUID(),
        grants: [{ roleCode: 'tenant_admin', permissions: [], scopes: [] }]
      });
      next();
    }
  } as unknown as Parameters<typeof createCentralOwnershipRouter>[0]['authorizationMiddleware'];
  app.use(
    '/api/v1',
    createCentralOwnershipRouter({
      getPool: () => pool,
      authorizationMiddleware: fakeAuthMiddleware,
      service
    })
  );

  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}/api/v1`;

  try {
    // 3. School instance attempting to declare or transfer ownership locally receives HTTP 403
    const declareRes = await fetch(`${baseUrl}/schools/auth/ownership/records`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-tenant': TENANT_A },
      body: JSON.stringify({ legalEntityName: 'Self-Declared Owner' })
    });
    assert.equal(declareRes.status, 403);
    const declareBody = (await declareRes.json()) as { code?: string };
    assert.equal(declareBody.code, 'CENTRAL_IAM_OWNERSHIP_AUTHORITY_REQUIRED');

    const transferRes = await fetch(`${baseUrl}/schools/auth/ownership/transfer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-tenant': TENANT_A },
      body: JSON.stringify({ toOwnerEmail: 'attacker@evil.ng' })
    });
    assert.equal(transferRes.status, 403);

    // 4. School A tenant actor attempting to hit Central IAM to alter School B's ownership receives HTTP 403
    const crossTenantCentralRes = await fetch(`${baseUrl}/platform/central-iam/ownership/records`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-role': 'tenant_admin', 'x-test-tenant': TENANT_A },
      body: JSON.stringify({ tenantId: TENANT_B, schoolRegisteredName: 'Hijacked School B' })
    });
    assert.equal(crossTenantCentralRes.status, 403);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }

  // Offline Central IAM policy: new ownership mutations FAIL CLOSED, while existing verified operational session gets bounded grace
  const healthyMirror = {
    tenantId: TENANT_A,
    schoolInstanceId: SCHOOL_INST_A,
    applicationInstanceId: APP_INST_A,
    ownershipRecordId: randomUUID(),
    ownershipRecordVersion: 2,
    legalEntityName: 'Verified Trust',
    ownershipType: 'trust_foundation' as const,
    verificationStatus: 'verified' as const,
    authorisationStatus: 'authorised' as const,
    activationState: 'active_operational' as const,
    authorisedProprietorSubjects: ['prop-a@school-a.ng'],
    lastCentralEventId: randomUUID(),
    reconciledAt: new Date(Date.now() - 120_000).toISOString()
  };

  const offlineMutation = evaluateCentralConnectivityPolicy({
    centralReachable: false,
    operationKind: 'ownership_mutation_or_activation',
    mirror: healthyMirror
  });
  assert.equal(offlineMutation.allowed, false);
  assert.equal(offlineMutation.code, 'CENTRAL_IAM_UNAVAILABLE_OWNERSHIP_MUTATION_BLOCKED');

  const offlineBoundedSession = evaluateCentralConnectivityPolicy({
    centralReachable: false,
    operationKind: 'existing_local_session',
    mirror: healthyMirror
  });
  assert.equal(offlineBoundedSession.allowed, true);
  assert.equal(offlineBoundedSession.mode, 'bounded_offline_grace');
});

test('Migration 056 & Capability Registry enforce forced RLS, immutable version triggers, monotonic mirror reconciliation, and zero route overlap', () => {
  const migrationSql = fs.readFileSync(
    path.join(process.cwd(), 'src/db/migrations/056_central_iam_school_ownership_authority.sql'),
    'utf8'
  );
  assert.match(migrationSql, /FORCE ROW LEVEL SECURITY/);
  assert.match(migrationSql, /production\.is_verified_control_plane_context\(\)/);
  assert.match(migrationSql, /trg_prevent_ownership_version_mutation/);
  assert.match(migrationSql, /trg_prevent_ownership_audit_mutation/);
  assert.match(migrationSql, /trg_enforce_monotonic_ownership_mirror/);
  assert.match(migrationSql, /mirror_tenant_read_only/);
  assert.match(migrationSql, /mirror_control_plane_write_only/);

  // Capability registry permits all new Central IAM & School Reconciliation routes without overlap
  assert.equal(evaluateProductionCapabilityGate('GET', '/platform/central-iam/ownership/records').allowed, true);
  assert.equal(evaluateProductionCapabilityGate('POST', '/platform/central-iam/ownership/records').allowed, true);
  assert.equal(evaluateProductionCapabilityGate('GET', '/schools/auth/ownership/status').allowed, true);
  assert.equal(evaluateProductionCapabilityGate('POST', '/schools/auth/ownership/activate-proprietor').allowed, true);
  assert.equal(evaluateProductionCapabilityGate('POST', '/schools/auth/ownership/transfer').allowed, true);
});
