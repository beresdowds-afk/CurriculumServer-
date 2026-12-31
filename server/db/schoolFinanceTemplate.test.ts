import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  SCHOOL_FINANCE_FEATURE_TEMPLATE as retiredTemplate,
  validateSchoolFinanceTemplateSettings
} from '../../src/data/schoolFinanceFeatureTemplate';
import {
  APPLICATION_FEATURE_TEMPLATE_REGISTRY,
  buildApplicationInstanceConfiguration,
  validateApplicationInstanceConfiguration
} from '../../src/data/applicationInstanceConfiguration';
import { validateProvisionableFeatures } from '../../src/data/applicationRegistryData';

const settings = {
  requestedProviders: ['opay', 'paystack', 'flutterwave'],
  requestedCapabilities: ['fee_collection', 'invoicing', 'accounting', 'payroll', 'reporting'],
  proprietorApprovalRequired: true
};

test('legacy F11 school finance draft template is permanently retired while canonical F20 template is registered and provisionable', () => {
  assert.equal(retiredTemplate.status, 'deprecated');
  assert.equal(retiredTemplate.provisionable, false);
  assert.equal(retiredTemplate.retired, true);
  assert.equal(retiredTemplate.retiredReplacedBy.code, 'F20');
  assert.equal(retiredTemplate.retiredReplacedBy.featureId, 'school_finance');
  assert.equal(retiredTemplate.retiredReplacedBy.templateId, 'school-finance-v1');
  assert.equal(retiredTemplate.retiredReplacedBy.templateVersion, '2.1.0');
  assert.deepEqual(retiredTemplate.settlementAccountApproval, {
    proposalRole: 'principal',
    approvalRole: 'proprietor',
    proprietorApprovalRequired: true,
    providerVerificationRequired: true
  });
  assert.deepEqual(validateSchoolFinanceTemplateSettings(settings), { valid: true, errors: [], settings });

  // Canonical F20 entry replaces legacy draft in APPLICATION_FEATURE_TEMPLATE_REGISTRY
  assert.ok(APPLICATION_FEATURE_TEMPLATE_REGISTRY.some(entry =>
    entry.featureId === 'school_finance' &&
    entry.templateId === 'school-finance-v1' &&
    entry.versions.includes('2.1.0') &&
    entry.status === 'published' &&
    entry.provisionable === true
  ));
});

test('template settings reject bypasses, unsupported providers and embedded bank credentials', () => {
  for (const invalid of [
    { ...settings, proprietorApprovalRequired: false },
    { ...settings, proprietorApprovalRequired: undefined },
    { ...settings, requestedProviders: ['paystack', 'paystack'] },
    { ...settings, requestedProviders: ['unknown'] },
    { ...settings, requestedCapabilities: ['subscription_billing'] },
    { ...settings, accountNumber: '1234567890' },
    { ...settings, credentials: { secret: 'example' } },
    { ...settings, requestedProviders: [null] }
  ]) {
    const result = validateSchoolFinanceTemplateSettings(invalid);
    assert.equal(result.valid, false);
    assert.equal(result.settings, undefined);
    assert.ok(!JSON.stringify(result.errors).includes('1234567890'));
  }
});

test('retired legacy feat_bursary_billing cannot enter new provisioning while canonical F20 requires explicit governance approval or opt-in', () => {
  // Retired legacy F11 feature ID is rejected from new provisioning
  const legacyValidation = validateProvisionableFeatures('app_curriculum_flow', [
    'feat_student_registration', retiredTemplate.featureId
  ]);
  assert.equal(legacyValidation.valid, false);
  assert.ok(legacyValidation.errors.some(e => /retired|consolidated into canonical F20/i.test(e)));

  // Canonical F20 without formal human production_approved fails strict default gate unless explicitly opted in
  const strictF20 = validateProvisionableFeatures('app_curriculum_flow', [
    'feat_school_administration_identity', 'feat_student_registration', 'school_finance'
  ]);
  assert.equal(strictF20.valid, false);
  const optInF20 = validateProvisionableFeatures(
    'app_curriculum_flow',
    ['feat_school_administration_identity', 'feat_student_registration', 'school_finance'],
    { allowProvisionablePendingApproval: true }
  );
  assert.equal(optInF20.valid, true);

  const baseline = buildApplicationInstanceConfiguration({
    applicationId: 'app_curriculum_flow',
    templateId: 'school-standard',
    templateVersion: '1',
    enabledCapabilities: ['feat_school_administration_identity'],
    deploymentArchitecture: 'shared_database'
  });
  const config = {
    ...baseline,
    featureConfigurations: {
      [retiredTemplate.featureId]: {
        templateId: retiredTemplate.templateId,
        templateVersion: retiredTemplate.templateVersion,
        settings
      }
    }
  };
  const result = validateApplicationInstanceConfiguration(config);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some(e => /retired|consolidated into canonical F20/i.test(e)));
});
