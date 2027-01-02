/**
 * School Provisioning Lifecycle Hook for F0-LDPCM (Section 5.4)
 *
 * Bridges the existing authoritative school-instance provisioning flow
 * (`SchoolProvisioningRequest` + `SchoolProvisioningConfirmation`) to
 * `SchoolInstanceLegalAdapter.generateSchoolProvisioningPackage(...)`.
 *
 * Guarantees:
 *  - Uses ONLY verified registration/provisioning fields (never fabricates missing fields).
 *  - Maps missing required legal fields (e.g. legalEntityName if not explicitly provided)
 *    to explicit pending-completion status rather than inventing data.
 *  - Never blocks infrastructure provisioning when optional legal information is missing.
 *  - Never falsely marks unreviewed templates as legally approved or certified.
 */

import type {
  SchoolProvisioningConfirmation,
  SchoolProvisioningRequest
} from '../../packages/shared-types/src/apiContracts';
import type {
  LegalDocumentRecord,
  SchoolLegalCustomizationInput,
  SchoolLegalPackageReadiness
} from '../../packages/shared-types/src/legalPrivacyConsent';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import type { LegalGovernanceActor, SchoolInstanceLegalAdapter } from './legalDomainAdapters';

export interface ProvisionedSchoolLegalMetadataExtension {
  readonly legalEntityName?: string | null;
  readonly cacRegistrationNumber?: string | null;
  readonly educationalAuthorisationDetails?: string | null;
  readonly governanceStructure?: string | null;
  readonly dpoOrPrivacyContactEmail?: string | null;
  readonly jurisdictionCode?: string | null;
}

export function buildSchoolLegalCustomizationFromProvisioning(
  request: SchoolProvisioningRequest & { legalProfile?: ProvisionedSchoolLegalMetadataExtension },
  confirmation: Pick<SchoolProvisioningConfirmation, 'tenantId' | 'schoolId' | 'instanceId'>
): SchoolLegalCustomizationInput {
  const legalExt = request.legalProfile;
  const school = request.school;
  const admin = request.administrator;

  return {
    tenantId: confirmation.tenantId,
    schoolId: confirmation.schoolId,
    applicationInstanceId: confirmation.instanceId,
    registeredSchoolName: school.name,
    tradingOrOperatingName: school.displayName || school.name,
    // Never fabricate legal entity name or CAC registration if absent in verified request
    legalEntityName: legalExt?.legalEntityName?.trim() || null,
    cacRegistrationNumber: legalExt?.cacRegistrationNumber?.trim() || null,
    educationalAuthorisationDetails: legalExt?.educationalAuthorisationDetails?.trim() || null,
    schoolAddress: [school.physicalAddress, school.city, school.stateProvince, school.country]
      .filter(Boolean)
      .join(', '),
    country: school.country,
    stateProvince: school.stateProvince,
    jurisdictionCode: legalExt?.jurisdictionCode?.trim() || null,
    schoolClassification: school.schoolType,
    governanceStructure: legalExt?.governanceStructure?.trim() || null,
    authorisedRepresentativeName: school.principalName?.trim() || admin.fullName?.trim() || null,
    authorisedRepresentativeRole: school.principalName?.trim() ? 'Principal' : 'School Administrator',
    officialContactEmail: school.officialContactEmail,
    officialTelephone: school.telephone,
    dpoOrPrivacyContactEmail: legalExt?.dpoOrPrivacyContactEmail?.trim() || school.officialContactEmail,
    configuredEducationalServices: request.selectedSuites ?? [],
    enabledFeatures: request.enabledFeatures ?? [],
    language: request.configuration?.language || 'en',
    includeOptionalConsentForms: true
  };
}

export async function provisionSchoolLegalPackageHook(
  schoolLegalAdapter: SchoolInstanceLegalAdapter,
  input: {
    request: SchoolProvisioningRequest & { legalProfile?: ProvisionedSchoolLegalMetadataExtension };
    confirmation: Pick<SchoolProvisioningConfirmation, 'tenantId' | 'schoolId' | 'instanceId'>;
    actor: LegalGovernanceActor;
    principal?: VerifiedTenantPrincipal;
  }
): Promise<{
  readiness: SchoolLegalPackageReadiness;
  documents: LegalDocumentRecord[];
}> {
  const customization = buildSchoolLegalCustomizationFromProvisioning(
    input.request,
    input.confirmation
  );
  return schoolLegalAdapter.generateSchoolProvisioningPackage(customization, input.actor, {
    principal: input.principal
  });
}
