/**
 * CS-IAM Durable Governance Persistence Port & PostgreSQL 17 Repository (Migration 106)
 *
 * Persists CS-IAM's universal human identities, verified cross-domain links,
 * versioned RBAC/ABAC/ReBAC policies, PIAM institutional custodies, emergency-deny
 * revocations, revoked token JTIs, redacted audit events, and security alerts
 * inside `control_plane.csiam_*` tables under strict verified control-plane RLS.
 */

import type { DatabasePool } from '../db/postgres';
import {
  createVerifiedTenantPrincipal,
  withControlPlaneTransaction,
  type VerifiedTenantPrincipal
} from '../db/tenantContext';
import type {
  Csuid,
  IdentityDomainLink,
  IdentityPolicyRecord,
  IdentitySecurityAlert,
  InstitutionalCustodyRecord,
  UnifiedIdentityAuditEvent,
  UniversalHumanIdentity
} from '../../packages/shared-types/src/universalIdentity';

export interface CsIamEmergencyDenyRecord {
  csuid: Csuid;
  reason: string;
  appliedAt: string;
  appliedBy: string;
}

export interface CsIamStateSnapshot {
  identities: UniversalHumanIdentity[];
  domainLinks: IdentityDomainLink[];
  policies: IdentityPolicyRecord[];
  custodies: InstitutionalCustodyRecord[];
  emergencyDenies: CsIamEmergencyDenyRecord[];
  revokedTokenJtis: string[];
  auditEvents: UnifiedIdentityAuditEvent[];
  securityAlerts: IdentitySecurityAlert[];
}

export interface CsIamPersistencePort {
  readonly backendKind: 'postgres' | 'in_memory';
  loadSnapshot(): Promise<CsIamStateSnapshot>;
  saveSnapshot(snapshot: CsIamStateSnapshot): Promise<void>;
}

/**
 * Deterministic in-memory durable store used in unit/integration restart-survival tests.
 */
export class InMemoryCsIamRepository implements CsIamPersistencePort {
  public readonly backendKind = 'in_memory' as const;
  private snapshot: CsIamStateSnapshot = {
    identities: [],
    domainLinks: [],
    policies: [],
    custodies: [],
    emergencyDenies: [],
    revokedTokenJtis: [],
    auditEvents: [],
    securityAlerts: []
  };

  async loadSnapshot(): Promise<CsIamStateSnapshot> {
    return structuredClone(this.snapshot);
  }

  async saveSnapshot(snapshot: CsIamStateSnapshot): Promise<void> {
    this.snapshot = structuredClone(snapshot);
  }
}

function createCsIamControlPlanePrincipal(): VerifiedTenantPrincipal {
  const now = Math.floor(Date.now() / 1000);
  return createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId: 'platform-control-plane',
      appId: 'curriculum-scme-cs-iam',
      schoolName: 'Curriculum Server CS-IAM Control Plane',
      subscriptionTier: 'platform',
      status: 'ACTIVE',
      databaseName: '',
      storageNamespace: '',
      issuer: 'CurriculumServer-ControlPlane',
      audience: 'platform-control-plane',
      role: 'super_admin',
      email: 'csiam-control-plane@curriculum-server.internal',
      issuedAt: now,
      expiresAt: now + 300,
      tokenSignature: 'csiam-internal-control-plane',
      permissions: ['super_admin', 'control_plane']
    }
  });
}

/**
 * Production PostgreSQL 17 repository backed by Migration 106 (`control_plane.csiam_*`).
 * Uses parameterized SQL exclusively inside `withControlPlaneTransaction` so FORCE RLS
 * is always honored and zero SQL injection vectors exist.
 */
export class PostgresCsIamRepository implements CsIamPersistencePort {
  public readonly backendKind = 'postgres' as const;

  constructor(private readonly pool: DatabasePool) {}

  async loadSnapshot(): Promise<CsIamStateSnapshot> {
    return withControlPlaneTransaction(this.pool, createCsIamControlPlanePrincipal(), async client => {
      const [
        identitiesRes,
        linksRes,
        policiesRes,
        custodiesRes,
        revocationsRes,
        auditsRes,
        alertsRes
      ] = await Promise.all([
        client.query<{
          csuid: string;
          subject_kind: 'human';
          status: UniversalHumanIdentity['status'];
          assurance_level: UniversalHumanIdentity['assuranceLevel'];
          revocation_epoch: number;
          personal_profile_json: UniversalHumanIdentity['personalProfile'];
          verified_emails_json: UniversalHumanIdentity['verifiedEmails'];
          suspended_at: Date | string | null;
          suspension_reason: string | null;
          deactivated_at: Date | string | null;
          created_at: Date | string;
          updated_at: Date | string;
        }>(
          `SELECT csuid, subject_kind, status, assurance_level, revocation_epoch,
                  personal_profile_json, verified_emails_json, suspended_at,
                  suspension_reason, deactivated_at, created_at, updated_at
             FROM control_plane.csiam_universal_identities`
        ),
        client.query<{
          link_id: string;
          csuid: string;
          domain_type: IdentityDomainLink['domainType'];
          domain_object_id: string;
          tenant_id: string | null;
          school_id: string | null;
          application_instance_id: string | null;
          role_code: string | null;
          status: IdentityDomainLink['status'];
          verification_proof_ref: string;
          linked_at: Date | string;
          revoked_at: Date | string | null;
          revocation_reason: string | null;
        }>(
          `SELECT link_id, csuid, domain_type, domain_object_id, tenant_id, school_id,
                  application_instance_id, role_code, status, verification_proof_ref,
                  linked_at, revoked_at, revocation_reason
             FROM control_plane.csiam_identity_domain_links`
        ),
        client.query<{
          policy_id: string;
          version: number;
          subject_csuid: string | null;
          domain_type: IdentityPolicyRecord['domainType'];
          tenant_id: string | null;
          school_id: string | null;
          resource_type: string;
          allowed_actions_json: string[];
          denied_actions_json: string[];
          required_assurance_level: IdentityPolicyRecord['requiredAssuranceLevel'];
          require_mfa: boolean;
          require_active_membership: boolean;
          require_active_entitlement: boolean;
          allow_delegated_authority: boolean;
          conditions_json: Record<string, string | number | boolean | null>;
          status: IdentityPolicyRecord['status'];
          expires_at: Date | string | null;
          created_by: string;
          created_at: Date | string;
        }>(
          `SELECT policy_id, version, subject_csuid, domain_type, tenant_id, school_id,
                  resource_type, allowed_actions_json, denied_actions_json,
                  required_assurance_level, require_mfa, require_active_membership,
                  require_active_entitlement, allow_delegated_authority, conditions_json,
                  status, expires_at, created_by, created_at
             FROM control_plane.csiam_identity_policies`
        ),
        client.query<{
          institution_id: string;
          legal_entity_name: string;
          current_custodian_csuid: string;
          custody_status: InstitutionalCustodyRecord['custodyStatus'];
          verified_evidence_ref: string;
          delegated_representatives_json: InstitutionalCustodyRecord['delegatedRepresentatives'];
          transfer_history_json: InstitutionalCustodyRecord['transferHistory'];
          updated_at: Date | string;
        }>(
          `SELECT institution_id, legal_entity_name, current_custodian_csuid, custody_status,
                  verified_evidence_ref, delegated_representatives_json,
                  transfer_history_json, updated_at
             FROM control_plane.csiam_institutional_custodies`
        ),
        client.query<{
          revocation_kind: 'emergency_deny_csuid' | 'revoked_token_jti';
          target_csuid: string | null;
          token_jti: string | null;
          reason: string;
          applied_by: string;
          applied_at: Date | string;
        }>(
          `SELECT revocation_kind, target_csuid, token_jti, reason, applied_by, applied_at
             FROM control_plane.csiam_revocation_registry`
        ),
        client.query<{
          event_id: string;
          occurred_at: Date | string;
          action: string;
          actor_subject_id: string | null;
          actor_kind: UnifiedIdentityAuditEvent['actorKind'];
          target_csuid: string | null;
          tenant_id: string | null;
          resource_type: string;
          resource_id: string;
          outcome: UnifiedIdentityAuditEvent['outcome'];
          reason_code: string;
          redacted_details: string;
          correlation_id: string | null;
        }>(
          `SELECT event_id, occurred_at, action, actor_subject_id, actor_kind, target_csuid,
                  tenant_id, resource_type, resource_id, outcome, reason_code,
                  redacted_details, correlation_id
             FROM control_plane.csiam_audit_events
            ORDER BY occurred_at ASC
            LIMIT 5000`
        ),
        client.query<{
          alert_id: string;
          triggered_at: Date | string;
          alert_type: IdentitySecurityAlert['alertType'];
          severity: IdentitySecurityAlert['severity'];
          actor_subject_id: string | null;
          target_tenant_id: string | null;
          target_resource_id: string | null;
          summary: string;
          occurrence_count: number;
          metadata_json: Record<string, string | number | boolean | null>;
        }>(
          `SELECT alert_id, triggered_at, alert_type, severity, actor_subject_id,
                  target_tenant_id, target_resource_id, summary, occurrence_count,
                  metadata_json
             FROM control_plane.csiam_security_alerts
            ORDER BY triggered_at ASC
            LIMIT 2000`
        )
      ]);

      const toIso = (val: Date | string): string => (val instanceof Date ? val.toISOString() : String(val));

      const emergencyDenies: CsIamEmergencyDenyRecord[] = [];
      const revokedTokenJtis: string[] = [];
      for (const row of revocationsRes.rows) {
        if (row.revocation_kind === 'emergency_deny_csuid' && row.target_csuid) {
          emergencyDenies.push({
            csuid: row.target_csuid as Csuid,
            reason: row.reason,
            appliedAt: toIso(row.applied_at),
            appliedBy: row.applied_by
          });
        } else if (row.revocation_kind === 'revoked_token_jti' && row.token_jti) {
          revokedTokenJtis.push(row.token_jti);
        }
      }

      return {
        identities: identitiesRes.rows.map(row => ({
          csuid: row.csuid as Csuid,
          subjectKind: 'human',
          status: row.status,
          assuranceLevel: row.assurance_level,
          personalProfile: row.personal_profile_json,
          verifiedEmails: Array.isArray(row.verified_emails_json) ? row.verified_emails_json : [],
          revocationEpoch: Number(row.revocation_epoch),
          createdAt: toIso(row.created_at),
          updatedAt: toIso(row.updated_at),
          suspendedAt: row.suspended_at ? toIso(row.suspended_at) : null,
          suspensionReason: row.suspension_reason,
          deactivatedAt: row.deactivated_at ? toIso(row.deactivated_at) : null
        })),
        domainLinks: linksRes.rows.map(row => ({
          linkId: row.link_id,
          csuid: row.csuid as Csuid,
          domainType: row.domain_type,
          tenantId: row.tenant_id,
          schoolId: row.school_id,
          applicationInstanceId: row.application_instance_id,
          domainObjectId: row.domain_object_id,
          roleCode: row.role_code,
          status: row.status,
          verificationProofRef: row.verification_proof_ref,
          linkedAt: toIso(row.linked_at),
          revokedAt: row.revoked_at ? toIso(row.revoked_at) : null,
          revocationReason: row.revocation_reason
        })),
        policies: policiesRes.rows.map(row => ({
          policyId: row.policy_id,
          version: Number(row.version),
          subjectCsuid: row.subject_csuid as Csuid | null,
          domainType: row.domain_type,
          tenantId: row.tenant_id,
          schoolId: row.school_id,
          resourceType: row.resource_type,
          allowedActions: Array.isArray(row.allowed_actions_json) ? row.allowed_actions_json : [],
          deniedActions: Array.isArray(row.denied_actions_json) ? row.denied_actions_json : [],
          requiredAssuranceLevel: row.required_assurance_level,
          requireMfa: Boolean(row.require_mfa),
          requireActiveMembership: Boolean(row.require_active_membership),
          requireActiveEntitlement: Boolean(row.require_active_entitlement),
          allowDelegatedAuthority: Boolean(row.allow_delegated_authority),
          conditions: row.conditions_json ?? {},
          status: row.status,
          expiresAt: row.expires_at ? toIso(row.expires_at) : null,
          createdBy: row.created_by,
          createdAt: toIso(row.created_at)
        })),
        custodies: custodiesRes.rows.map(row => ({
          institutionId: row.institution_id,
          legalEntityName: row.legal_entity_name,
          currentCustodianCsuid: row.current_custodian_csuid as Csuid,
          custodyStatus: row.custody_status,
          verifiedEvidenceRef: row.verified_evidence_ref,
          delegatedRepresentatives: Array.isArray(row.delegated_representatives_json)
            ? row.delegated_representatives_json
            : [],
          transferHistory: Array.isArray(row.transfer_history_json) ? row.transfer_history_json : [],
          updatedAt: toIso(row.updated_at)
        })),
        emergencyDenies,
        revokedTokenJtis,
        auditEvents: auditsRes.rows.map(row => ({
          eventId: row.event_id,
          timestamp: toIso(row.occurred_at),
          action: row.action,
          actorSubjectId: row.actor_subject_id,
          actorKind: row.actor_kind,
          targetCsuid: row.target_csuid as Csuid | null,
          tenantId: row.tenant_id,
          resourceType: row.resource_type,
          resourceId: row.resource_id,
          outcome: row.outcome,
          reasonCode: row.reason_code,
          redactedDetails: row.redacted_details,
          correlationId: row.correlation_id
        })),
        securityAlerts: alertsRes.rows.map(row => ({
          alertId: row.alert_id,
          alertType: row.alert_type,
          severity: row.severity,
          actorSubjectId: row.actor_subject_id,
          targetTenantId: row.target_tenant_id,
          targetResourceId: row.target_resource_id,
          summary: row.summary,
          occurrenceCount: Number(row.occurrence_count),
          triggeredAt: toIso(row.triggered_at),
          metadata: row.metadata_json ?? {}
        }))
      };
    });
  }

  async saveSnapshot(snapshot: CsIamStateSnapshot): Promise<void> {
    await withControlPlaneTransaction(this.pool, createCsIamControlPlanePrincipal(), async client => {
      for (const identity of snapshot.identities) {
        await client.query(
          `INSERT INTO control_plane.csiam_universal_identities (
             csuid, subject_kind, status, assurance_level, revocation_epoch,
             personal_profile_json, verified_emails_json, suspended_at,
             suspension_reason, deactivated_at, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::timestamptz, $9, $10::timestamptz, $11::timestamptz, $12::timestamptz)
           ON CONFLICT (csuid) DO UPDATE SET
             status = EXCLUDED.status,
             assurance_level = EXCLUDED.assurance_level,
             revocation_epoch = EXCLUDED.revocation_epoch,
             personal_profile_json = EXCLUDED.personal_profile_json,
             verified_emails_json = EXCLUDED.verified_emails_json,
             suspended_at = EXCLUDED.suspended_at,
             suspension_reason = EXCLUDED.suspension_reason,
             deactivated_at = EXCLUDED.deactivated_at,
             updated_at = EXCLUDED.updated_at`,
          [
            identity.csuid,
            identity.subjectKind,
            identity.status,
            identity.assuranceLevel,
            identity.revocationEpoch,
            JSON.stringify(identity.personalProfile),
            JSON.stringify(identity.verifiedEmails),
            identity.suspendedAt,
            identity.suspensionReason,
            identity.deactivatedAt,
            identity.createdAt,
            identity.updatedAt
          ]
        );
      }

      for (const link of snapshot.domainLinks) {
        await client.query(
          `INSERT INTO control_plane.csiam_identity_domain_links (
             link_id, csuid, domain_type, domain_object_id, tenant_id, school_id,
             application_instance_id, role_code, status, verification_proof_ref,
             linked_at, revoked_at, revocation_reason
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::timestamptz, $12::timestamptz, $13)
           ON CONFLICT (link_id) DO UPDATE SET
             role_code = EXCLUDED.role_code,
             status = EXCLUDED.status,
             revoked_at = EXCLUDED.revoked_at,
             revocation_reason = EXCLUDED.revocation_reason`,
          [
            link.linkId,
            link.csuid,
            link.domainType,
            link.domainObjectId,
            link.tenantId,
            link.schoolId,
            link.applicationInstanceId,
            link.roleCode,
            link.status,
            link.verificationProofRef,
            link.linkedAt,
            link.revokedAt,
            link.revocationReason
          ]
        );
      }

      for (const policy of snapshot.policies) {
        await client.query(
          `INSERT INTO control_plane.csiam_identity_policies (
             policy_id, version, subject_csuid, domain_type, tenant_id, school_id,
             resource_type, allowed_actions_json, denied_actions_json,
             required_assurance_level, require_mfa, require_active_membership,
             require_active_entitlement, allow_delegated_authority, conditions_json,
             status, expires_at, created_by, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11, $12, $13, $14, $15::jsonb, $16, $17::timestamptz, $18, $19::timestamptz)
           ON CONFLICT (policy_id) DO UPDATE SET
             version = EXCLUDED.version,
             allowed_actions_json = EXCLUDED.allowed_actions_json,
             denied_actions_json = EXCLUDED.denied_actions_json,
             conditions_json = EXCLUDED.conditions_json,
             status = EXCLUDED.status,
             expires_at = EXCLUDED.expires_at`,
          [
            policy.policyId,
            policy.version,
            policy.subjectCsuid,
            policy.domainType,
            policy.tenantId,
            policy.schoolId,
            policy.resourceType,
            JSON.stringify(policy.allowedActions),
            JSON.stringify(policy.deniedActions),
            policy.requiredAssuranceLevel,
            policy.requireMfa,
            policy.requireActiveMembership,
            policy.requireActiveEntitlement,
            policy.allowDelegatedAuthority,
            JSON.stringify(policy.conditions),
            policy.status,
            policy.expiresAt,
            policy.createdBy,
            policy.createdAt
          ]
        );
      }

      for (const custody of snapshot.custodies) {
        await client.query(
          `INSERT INTO control_plane.csiam_institutional_custodies (
             institution_id, legal_entity_name, current_custodian_csuid, custody_status,
             verified_evidence_ref, delegated_representatives_json,
             transfer_history_json, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::timestamptz)
           ON CONFLICT (institution_id) DO UPDATE SET
             legal_entity_name = EXCLUDED.legal_entity_name,
             current_custodian_csuid = EXCLUDED.current_custodian_csuid,
             custody_status = EXCLUDED.custody_status,
             verified_evidence_ref = EXCLUDED.verified_evidence_ref,
             delegated_representatives_json = EXCLUDED.delegated_representatives_json,
             transfer_history_json = EXCLUDED.transfer_history_json,
             updated_at = EXCLUDED.updated_at`,
          [
            custody.institutionId,
            custody.legalEntityName,
            custody.currentCustodianCsuid,
            custody.custodyStatus,
            custody.verifiedEvidenceRef,
            JSON.stringify(custody.delegatedRepresentatives),
            JSON.stringify(custody.transferHistory),
            custody.updatedAt
          ]
        );
      }

      // Sync active emergency-deny entries (clear removed denies and upsert current ones)
      const activeDenyKeys = snapshot.emergencyDenies.map(d => `deny:${d.csuid}`);
      if (activeDenyKeys.length === 0) {
        await client.query(
          `DELETE FROM control_plane.csiam_revocation_registry
            WHERE revocation_kind = 'emergency_deny_csuid'`
        );
      } else {
        await client.query(
          `DELETE FROM control_plane.csiam_revocation_registry
            WHERE revocation_kind = 'emergency_deny_csuid'
              AND NOT (revocation_key = ANY($1::text[]))`,
          [activeDenyKeys]
        );
      }

      for (const deny of snapshot.emergencyDenies) {
        await client.query(
          `INSERT INTO control_plane.csiam_revocation_registry (
             revocation_key, revocation_kind, target_csuid, token_jti, reason, applied_by, applied_at
           ) VALUES ($1, 'emergency_deny_csuid', $2, NULL, $3, $4, $5::timestamptz)
           ON CONFLICT (revocation_key) DO UPDATE SET
             reason = EXCLUDED.reason,
             applied_by = EXCLUDED.applied_by,
             applied_at = EXCLUDED.applied_at`,
          [`deny:${deny.csuid}`, deny.csuid, deny.reason, deny.appliedBy, deny.appliedAt]
        );
      }

      for (const jti of snapshot.revokedTokenJtis) {
        await client.query(
          `INSERT INTO control_plane.csiam_revocation_registry (
             revocation_key, revocation_kind, target_csuid, token_jti, reason, applied_by, applied_at
           ) VALUES ($1, 'revoked_token_jti', NULL, $2, 'token_revoked', 'csiam_system', NOW())
           ON CONFLICT (revocation_key) DO NOTHING`,
          [`jti:${jti}`, jti]
        );
      }

      for (const evt of snapshot.auditEvents) {
        await client.query(
          `INSERT INTO control_plane.csiam_audit_events (
             event_id, occurred_at, action, actor_subject_id, actor_kind, target_csuid,
             tenant_id, resource_type, resource_id, outcome, reason_code,
             redacted_details, correlation_id
           ) VALUES ($1, $2::timestamptz, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
           ON CONFLICT (event_id) DO NOTHING`,
          [
            evt.eventId,
            evt.timestamp,
            evt.action,
            evt.actorSubjectId,
            evt.actorKind,
            evt.targetCsuid,
            evt.tenantId,
            evt.resourceType,
            evt.resourceId,
            evt.outcome,
            evt.reasonCode,
            evt.redactedDetails,
            evt.correlationId
          ]
        );
      }

      for (const alert of snapshot.securityAlerts) {
        await client.query(
          `INSERT INTO control_plane.csiam_security_alerts (
             alert_id, triggered_at, alert_type, severity, actor_subject_id,
             target_tenant_id, target_resource_id, summary, occurrence_count, metadata_json
           ) VALUES ($1, $2::timestamptz, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
           ON CONFLICT (alert_id) DO UPDATE SET
             occurrence_count = EXCLUDED.occurrence_count,
             summary = EXCLUDED.summary,
             metadata_json = EXCLUDED.metadata_json`,
          [
            alert.alertId,
            alert.triggeredAt,
            alert.alertType,
            alert.severity,
            alert.actorSubjectId,
            alert.targetTenantId,
            alert.targetResourceId,
            alert.summary,
            alert.occurrenceCount,
            JSON.stringify(alert.metadata)
          ]
        );
      }
    });
  }
}
