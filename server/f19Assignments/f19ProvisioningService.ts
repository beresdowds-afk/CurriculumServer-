/**
 * Control Plane Provisioning & Entitlement Controller for F19 — Assignment & Homework Management System.
 *
 * Non-Negotiable Architectural Rules Enforced:
 *  - F19 is exclusively a Curriculum Flow school-instance feature.
 *  - F19 MUST NEVER be activated, entitled, or exposed through Teacher's Suite PWA,
 *    F0 Teacher's Suite subscriptions, or any independent teacher-owned subscription.
 *  - Only properly provisioned school instances with active Control Plane entitlement can execute F19.
 */

import {
  F19_FEATURE_CODE,
  F19_FEATURE_ID,
  type F19SchoolProvisioningRecord
} from '../../packages/shared-types/src/f19Assignments';

export type F19ProvisioningErrorCode =
  | 'F19_TEACHERS_SUITE_PROHIBITED'
  | 'F19_NOT_PROVISIONED'
  | 'F19_ENTITLEMENT_INACTIVE'
  | 'F19_INVALID_INPUT'
  | 'F19_UNAUTHORIZED_PROVISIONER';

export class F19ProvisioningError extends Error {
  constructor(
    public readonly code: F19ProvisioningErrorCode,
    message: string,
    public readonly httpStatus = 403
  ) {
    super(message);
    this.name = 'F19ProvisioningError';
  }
}

const PROHIBITED_ORIGINS = new Set([
  'teachers_suite',
  'teachers_suite_pwa',
  'f0_teachers_suite',
  'f0_teachers_suite_subscription',
  'independent_teacher_subscription',
  'independent_personal'
]);

const ALLOWED_CONTROL_PLANE_ROLES = new Set([
  'platform_admin',
  'super_admin',
  'control_plane_provisioning_service'
]);

export class F19ControlPlaneProvisioningService {
  private readonly entitlementsByKey = new Map<string, F19SchoolProvisioningRecord>();

  private key(tenantId: string, applicationInstanceId: string): string {
    return `${tenantId.trim()}::${applicationInstanceId.trim()}`;
  }

  private assertNotTeachersSuite(sourceApplication?: string | null, subscriptionType?: string | null): void {
    const normalizedApp = String(sourceApplication || '').trim().toLowerCase();
    const normalizedSub = String(subscriptionType || '').trim().toLowerCase();
    if (
      PROHIBITED_ORIGINS.has(normalizedApp) ||
      PROHIBITED_ORIGINS.has(normalizedSub) ||
      normalizedApp.includes('teachers_suite') ||
      normalizedSub.includes('teachers_suite')
    ) {
      throw new F19ProvisioningError(
        'F19_TEACHERS_SUITE_PROHIBITED',
        'F19 (Assignment & Homework Management System) is exclusively a Curriculum Flow school-instance feature and cannot be activated through Teacher Suite or individual teacher subscriptions.',
        403
      );
    }
  }

  provisionForSchoolInstance(input: {
    tenantId: string;
    schoolId: string;
    applicationInstanceId: string;
    actorId: string;
    actorRole: string;
    sourceApplication?: string;
    subscriptionType?: string;
    vertexAiEnabled?: boolean;
    cmagWhatsappEnabled?: boolean;
    primaryParentNotificationsEnabled?: boolean;
    maxAttachmentBytes?: number;
  }): F19SchoolProvisioningRecord {
    this.assertNotTeachersSuite(input.sourceApplication, input.subscriptionType);

    if (!ALLOWED_CONTROL_PLANE_ROLES.has(String(input.actorRole || '').trim().toLowerCase())) {
      throw new F19ProvisioningError(
        'F19_UNAUTHORIZED_PROVISIONER',
        'Only authorized Curriculum Server Control Plane administrators may provision F19 for a school instance.',
        403
      );
    }

    const tenantId = String(input.tenantId || '').trim();
    const schoolId = String(input.schoolId || '').trim();
    const applicationInstanceId = String(input.applicationInstanceId || '').trim();
    if (!tenantId || !schoolId || !applicationInstanceId) {
      throw new F19ProvisioningError(
        'F19_INVALID_INPUT',
        'tenantId, schoolId, and applicationInstanceId are required to provision F19.',
        400
      );
    }

    const now = new Date().toISOString();
    const record: F19SchoolProvisioningRecord = {
      tenantId,
      schoolId,
      applicationInstanceId,
      featureCode: F19_FEATURE_CODE,
      featureId: F19_FEATURE_ID,
      deploymentScope: 'school_instance_only',
      teachersSuiteProhibited: true,
      status: 'active',
      vertexAiEnabled: input.vertexAiEnabled ?? true,
      cmagWhatsappEnabled: input.cmagWhatsappEnabled ?? true,
      primaryParentNotificationsEnabled: input.primaryParentNotificationsEnabled ?? true,
      maxAttachmentBytes: Math.min(50 * 1024 * 1024, Math.max(256 * 1024, input.maxAttachmentBytes ?? 10 * 1024 * 1024)),
      provisionedBy: input.actorId.trim() || 'control_plane',
      provisionedAt: now,
      updatedAt: now
    };

    this.entitlementsByKey.set(this.key(tenantId, applicationInstanceId), record);
    return { ...record };
  }

  suspendForSchoolInstance(
    tenantId: string,
    applicationInstanceId: string,
    actorRole: string
  ): F19SchoolProvisioningRecord {
    if (!ALLOWED_CONTROL_PLANE_ROLES.has(String(actorRole || '').trim().toLowerCase())) {
      throw new F19ProvisioningError('F19_UNAUTHORIZED_PROVISIONER', 'Control Plane authorization required.', 403);
    }
    const existing = this.entitlementsByKey.get(this.key(tenantId, applicationInstanceId));
    if (!existing) {
      throw new F19ProvisioningError('F19_NOT_PROVISIONED', 'F19 is not provisioned for this school instance.', 404);
    }
    existing.status = 'suspended';
    existing.updatedAt = new Date().toISOString();
    return { ...existing };
  }

  deactivateForSchoolInstance(
    tenantId: string,
    applicationInstanceId: string,
    actorRole: string
  ): F19SchoolProvisioningRecord {
    if (!ALLOWED_CONTROL_PLANE_ROLES.has(String(actorRole || '').trim().toLowerCase())) {
      throw new F19ProvisioningError('F19_UNAUTHORIZED_PROVISIONER', 'Control Plane authorization required.', 403);
    }
    const existing = this.entitlementsByKey.get(this.key(tenantId, applicationInstanceId));
    if (!existing) {
      throw new F19ProvisioningError('F19_NOT_PROVISIONED', 'F19 is not provisioned for this school instance.', 404);
    }
    existing.status = 'deactivated';
    existing.updatedAt = new Date().toISOString();
    return { ...existing };
  }

  getProvisioningRecord(tenantId: string, applicationInstanceId: string): F19SchoolProvisioningRecord | null {
    const rec = this.entitlementsByKey.get(this.key(tenantId, applicationInstanceId));
    return rec ? { ...rec } : null;
  }

  assertSchoolEntitled(input: {
    tenantId: string;
    schoolId: string;
    applicationInstanceId: string;
    sourceApplication?: string | null;
    subscriptionType?: string | null;
  }): F19SchoolProvisioningRecord {
    this.assertNotTeachersSuite(input.sourceApplication, input.subscriptionType);
    const rec = this.entitlementsByKey.get(this.key(input.tenantId, input.applicationInstanceId));
    if (!rec || rec.schoolId !== input.schoolId.trim()) {
      throw new F19ProvisioningError(
        'F19_NOT_PROVISIONED',
        'F19 (Assignment & Homework Management System) is not provisioned for this school instance.',
        403
      );
    }
    if (rec.status !== 'active') {
      throw new F19ProvisioningError(
        'F19_ENTITLEMENT_INACTIVE',
        `F19 entitlement for this school instance is currently '${rec.status}'.`,
        403
      );
    }
    return { ...rec };
  }
}
