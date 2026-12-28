export type SchoolAdministrationCapability =
  | 'school_identity'
  | 'student_register'
  | 'class_groups'
  | 'staff_records'
  | 'administrative_organization'
  | 'accounts_and_memberships'
  | 'student_lifecycle';

export interface SchoolAdministrationConfiguration {
  studentGenderPolicy: 'optional' | 'required' | 'not_collected';
}

export interface SchoolAdministrationTemplateManifest {
  readonly templateId: 'school_administration_identity';
  readonly templateVersion: string;
  readonly displayName: string;
  readonly description: string;
  readonly status: 'draft';
  readonly provisionable: false;
  readonly capabilities: readonly SchoolAdministrationCapability[];
  readonly requiredPlatformCapabilities: readonly string[];
  readonly migrationDependencies: readonly string[];
  readonly deploymentArchitectures: ReadonlyArray<{
    readonly architecture: 'shared_database' | 'dedicated_database' | 'dedicated_infrastructure';
    readonly support: 'planned';
  }>;
  readonly featureDependencies: readonly string[];
  readonly optionalCapabilities: readonly string[];
  readonly apiContractVersion: 'unreleased';
  readonly configurationSchema: {
    readonly $schema: string;
    readonly type: 'object';
    readonly additionalProperties: false;
    readonly required: readonly ['studentGenderPolicy'];
    readonly properties: {
      readonly studentGenderPolicy: {
        readonly type: 'string';
        readonly enum: readonly SchoolAdministrationConfiguration['studentGenderPolicy'][];
      };
    };
  };
  readonly defaultConfiguration: Readonly<SchoolAdministrationConfiguration>;
  readonly upgradeCompatibility: {
    readonly compatibleFrom: readonly string[];
    readonly notes: string;
  };
  readonly provisioningRequirements: readonly string[];
}

/**
 * Draft contract only: no builder or provisioning path may treat this as an
 * implemented application until the listed requirements have been completed.
 */
export const SCHOOL_ADMINISTRATION_IDENTITY_TEMPLATE = {
  templateId: 'school_administration_identity',
  templateVersion: '0.1.0',
  displayName: 'School Administration & Identity',
  description: 'Reusable school administration, identity, and student lifecycle foundation.',
  status: 'draft',
  provisionable: false,
  capabilities: [
    'school_identity',
    'student_register',
    'class_groups',
    'staff_records',
    'administrative_organization',
    'accounts_and_memberships',
    'student_lifecycle'
  ],
  requiredPlatformCapabilities: [
    'postgresql',
    'verified_tenant_context',
    'separate_runtime_and_control_plane_identities',
    'tenant_isolation',
    'durable_audit'
  ],
  migrationDependencies: [
    '005_production_tenant_boundary.sql',
    '006_school_instance_provisioning.sql'
  ],
  deploymentArchitectures: [
    { architecture: 'shared_database', support: 'planned' },
    { architecture: 'dedicated_database', support: 'planned' },
    { architecture: 'dedicated_infrastructure', support: 'planned' }
  ],
  featureDependencies: [],
  optionalCapabilities: [],
  apiContractVersion: 'unreleased',
  configurationSchema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    required: ['studentGenderPolicy'],
    properties: {
      studentGenderPolicy: {
        type: 'string',
        enum: ['optional', 'required', 'not_collected']
      }
    }
  },
  defaultConfiguration: { studentGenderPolicy: 'optional' },
  upgradeCompatibility: {
    compatibleFrom: [],
    notes: 'Initial draft; no released version or upgrade path exists.'
  },
  provisioningRequirements: [
    'Complete and verify the administration domain migrations and repositories.',
    'Separate privileged control-plane and tenant runtime database identities.',
    'Verify transactional lifecycle and tenant isolation with disposable PostgreSQL.',
    'Publish an API contract and authorize provisioning explicitly.'
  ]
} as const satisfies SchoolAdministrationTemplateManifest;

export interface SchoolAdministrationProductionTemplateManifest {
  readonly templateId: 'school-standard';
  readonly legacyDraftTemplateId: 'school_administration_identity';
  readonly featureId: 'feat_school_administration_identity';
  readonly templateVersion: '1.0.0';
  readonly displayName: string;
  readonly description: string;
  readonly status: 'published';
  readonly provisionable: true;
  readonly capabilities: readonly SchoolAdministrationCapability[];
  readonly requiredPlatformCapabilities: readonly string[];
  readonly migrationDependencies: readonly string[];
  readonly deploymentArchitectures: ReadonlyArray<{
    readonly architecture: 'shared_database' | 'dedicated_database' | 'dedicated_infrastructure';
    readonly support: 'supported';
  }>;
  readonly featureDependencies: readonly string[];
  readonly optionalCapabilities: readonly string[];
  readonly apiContractVersion: '1.0.0';
  readonly configurationSchema: SchoolAdministrationTemplateManifest['configurationSchema'];
  readonly defaultConfiguration: Readonly<SchoolAdministrationConfiguration>;
  readonly upgradeCompatibility: {
    readonly compatibleFrom: readonly string[];
    readonly notes: string;
  };
}

/**
 * Validated production-provisionable School Administration & Identity template manifest.
 * Supersedes the legacy 0.1.0 draft contract once migrations 005-010, 034, and 107,
 * SIRAT school-local authentication, and RLS tenant isolation are verified.
 */
export const SCHOOL_ADMINISTRATION_PRODUCTION_TEMPLATE = {
  templateId: 'school-standard',
  legacyDraftTemplateId: 'school_administration_identity',
  featureId: 'feat_school_administration_identity',
  templateVersion: '1.0.0',
  displayName: 'School Administration & Identity',
  description:
    'Production school administration, school-local identity, 12-role RBAC governance, staff lifecycle, and student lifecycle foundation.',
  status: 'published',
  provisionable: true,
  capabilities: [
    'school_identity',
    'student_register',
    'class_groups',
    'staff_records',
    'administrative_organization',
    'accounts_and_memberships',
    'student_lifecycle'
  ],
  requiredPlatformCapabilities: [
    'postgresql',
    'verified_tenant_context',
    'separate_runtime_and_control_plane_identities',
    'tenant_isolation',
    'durable_audit',
    'sirat_school_local_authentication'
  ],
  migrationDependencies: [
    '005_production_tenant_boundary.sql',
    '006_school_instance_provisioning.sql',
    '007_school_provisioning_workflow.sql',
    '008_authorization_rbac_and_audit.sql',
    '009_school_administration_domain.sql',
    '010_school_application_templates.sql',
    '034_prompt1_school_admin_iam_provisioning.sql',
    '107_school_admin_and_hr_production_readiness.sql'
  ],
  deploymentArchitectures: [
    { architecture: 'shared_database', support: 'supported' },
    { architecture: 'dedicated_database', support: 'supported' },
    { architecture: 'dedicated_infrastructure', support: 'supported' }
  ],
  featureDependencies: [],
  optionalCapabilities: ['feat_hr_management', 'feat_central_storage_services'],
  apiContractVersion: '1.0.0',
  configurationSchema: SCHOOL_ADMINISTRATION_IDENTITY_TEMPLATE.configurationSchema,
  defaultConfiguration: { studentGenderPolicy: 'optional' },
  upgradeCompatibility: {
    compatibleFrom: ['1.0.0'],
    notes: 'Published v1.0.0 foundation; legacy 0.1.0 draft remains non-provisionable.'
  }
} as const satisfies SchoolAdministrationProductionTemplateManifest;
