import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { HrManagementWorkspace, type HrWorkspaceTab } from './HrManagementWorkspace';
import { PublicRecruitmentPortal } from './PublicRecruitmentPortal';

const INSTANCE_ID = '22222222-2222-4222-8222-222222222222';
const TENANT_ID = '11111111-1111-4111-8111-111111111111';

const SAMPLE_INITIAL_DATA = {
  config: {
    id: 'cfg-1',
    tenantId: TENANT_ID,
    schoolId: 'school-1',
    applicationInstanceId: INSTANCE_ID,
    templateVersion: '1.0.0',
    schoolDisplayName: 'Horizon Academy Lagos',
    recruitmentPortalHeadline: 'Join our academic and support team',
    recruitmentPortalEnabled: true,
    messagingEnabled: true,
    emailSenderName: 'Horizon Academy HR',
    emailSenderAddress: 'hr@horizonacademy.edu.ng',
    brandPrimaryColor: '#0F172A',
    brandAccentColor: '#2563EB',
    workflowStages: ['application_received', 'shortlisted', 'onboarded'] as Array<'application_received' | 'shortlisted' | 'onboarded'>,
    requiredApplicantDocuments: ['cv_resume'] as Array<'cv_resume'>,
    applicantDataRetentionDays: 365,
    separatedEmployeeRetentionDays: 2555,
    maxDocumentSizeMb: 10,
    requireMalwareScanBeforeDownload: true,
    allowAiAdministrativeDrafting: false,
    prohibitAutomatedRejections: true,
    interviewCriteria: ['Pedagogy', 'Subject Mastery'],
    createdAt: '2026-11-30T00:00:00.000Z',
    updatedAt: '2026-11-30T00:00:00.000Z'
  },
  vacancies: [
    {
      id: 'vac-1',
      tenantId: TENANT_ID,
      schoolId: 'school-1',
      applicationInstanceId: INSTANCE_ID,
      vacancyCode: 'VAC-2026-001',
      title: 'Senior Mathematics Teacher',
      description: 'Teach SS1-SS3 Mathematics and Further Mathematics.',
      employmentCategory: 'academic' as const,
      employmentType: 'full_time' as const,
      qualificationsRequired: ['B.Ed Mathematics', 'TRCN'],
      minExperienceYears: 3,
      requiredDocuments: ['cv_resume'] as Array<'cv_resume'>,
      opensAt: '2026-11-01',
      closesAt: '2026-12-31',
      status: 'published' as const,
      createdBy: 'hr-admin-1',
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z'
    }
  ],
  applications: [
    {
      id: 'app-1',
      tenantId: TENANT_ID,
      schoolId: 'school-1',
      applicationInstanceId: INSTANCE_ID,
      vacancyId: 'vac-1',
      applicantId: 'cand-1',
      applicantFullName: 'Adaeze Okonkwo',
      applicantEmail: 'adaeze@example.org',
      referenceNumber: 'APP-2026-0001',
      stage: 'shortlisted' as const,
      qualificationsSummary: ['B.Ed Mathematics'],
      experienceYears: 5,
      communicationConsent: true,
      submittedAt: '2026-11-10T00:00:00.000Z',
      updatedAt: '2026-11-11T00:00:00.000Z'
    }
  ],
  employees: [
    {
      id: 'emp-1',
      tenantId: TENANT_ID,
      schoolId: 'school-1',
      applicationInstanceId: INSTANCE_ID,
      staffNumber: 'EMP-001',
      firstName: 'Chinedu',
      lastName: 'Eze',
      designation: 'Head of Sciences',
      employmentCategory: 'academic' as const,
      employmentType: 'full_time' as const,
      status: 'active' as const,
      createdAt: '2026-09-01T00:00:00.000Z',
      updatedAt: '2026-09-01T00:00:00.000Z'
    }
  ],
  reports: {
    generatedAt: '2026-11-30T00:00:00.000Z',
    schoolId: 'school-1',
    applicationInstanceId: INSTANCE_ID,
    headcount: { total: 12, active: 11, suspended: 0, departed: 1, academic: 8, nonAcademic: 4 },
    departmentDistribution: [{ departmentName: 'Sciences', count: 5 }],
    employmentCategories: [{ category: 'academic', employmentType: 'full_time', count: 8 }],
    recruitmentCampaigns: { total: 2, active: 1, closed: 1 },
    vacancies: { total: 3, published: 2, suspended: 0, closed: 1 },
    applicantPipeline: [{ stage: 'shortlisted' as const, count: 4 }],
    turnover: { separatedCount: 1, turnoverRatePercent: 8.33 },
    contractExpiry: { expiringWithin60Days: 1, expiredCount: 0 },
    probation: { inProbation: 2, confirmed: 9, extended: 0 },
    leave: { pending: 1, approved: 3, rejected: 0 },
    qualifications: { employeesWithQualifications: 10, totalVerifiedCertifications: 14 },
    performanceAppraisals: { total: 10, completed: 9, completionRatePercent: 90 },
    separations: [{ separationType: 'resignation', count: 1 }]
  },
  auditLogs: [
    {
      id: 'aud-1',
      tenantId: TENANT_ID,
      schoolId: 'school-1',
      applicationInstanceId: INSTANCE_ID,
      actorUserId: 'hr-admin-1',
      actorRole: 'hr_administrator',
      action: 'hr.vacancy.created',
      targetType: 'hr_vacancy',
      targetId: 'vac-1',
      details: { vacancyCode: 'VAC-2026-001' },
      createdAt: '2026-11-01T08:00:00.000Z'
    }
  ]
};

test('HrManagementWorkspace renders all 7 school-local HR tabs cleanly via SSR', () => {
  const tabs: HrWorkspaceTab[] = [
    'overview',
    'recruitment',
    'employees',
    'documents',
    'lifecycle',
    'assignments',
    'settings'
  ];

  for (const tab of tabs) {
    const html = renderToStaticMarkup(
      React.createElement(HrManagementWorkspace, {
        applicationInstanceId: INSTANCE_ID,
        schoolName: 'Horizon Academy Lagos',
        initialTab: tab,
        initialData: SAMPLE_INITIAL_DATA
      })
    );
    assert.ok(html.includes('Horizon Academy Lagos'), `Tab ${tab} should display school name`);
    assert.ok(html.includes('School-instance owned records'), `Tab ${tab} should disclose school ownership`);
    assert.ok(!/cmag|central_iam|Central IAM/i.test(html), `Tab ${tab} must never reference Central IAM or CMAG`);
  }

  const overviewHtml = renderToStaticMarkup(
    React.createElement(HrManagementWorkspace, {
      applicationInstanceId: INSTANCE_ID,
      schoolName: 'Horizon Academy Lagos',
      initialTab: 'overview',
      initialData: SAMPLE_INITIAL_DATA
    })
  );
  assert.ok(overviewHtml.includes('School HR Analytical Reports'));
  assert.ok(overviewHtml.includes('8.33%'));

  const recruitmentHtml = renderToStaticMarkup(
    React.createElement(HrManagementWorkspace, {
      applicationInstanceId: INSTANCE_ID,
      schoolName: 'Horizon Academy Lagos',
      initialTab: 'recruitment',
      initialData: SAMPLE_INITIAL_DATA
    })
  );
  assert.ok(recruitmentHtml.includes('Senior Mathematics Teacher'));
  assert.ok(recruitmentHtml.includes('Adaeze Okonkwo'));
  assert.ok(recruitmentHtml.includes('All stage decisions require human review'));
});

test('PublicRecruitmentPortal renders school-branded career listings isolated to the target school', () => {
  const html = renderToStaticMarkup(
    React.createElement(PublicRecruitmentPortal, {
      tenantId: TENANT_ID,
      applicationInstanceId: INSTANCE_ID,
      initialPortalData: {
        schoolDisplayName: 'Horizon Academy Lagos',
        headline: 'Build your teaching career at Horizon Academy',
        brandPrimaryColor: '#0F172A',
        brandAccentColor: '#2563EB',
        portalEnabled: true,
        vacancies: [
          {
            id: 'vac-1',
            vacancyCode: 'VAC-2026-001',
            title: 'Senior Mathematics Teacher',
            description: 'Teach SS1-SS3 Mathematics.',
            employmentCategory: 'academic',
            employmentType: 'full_time',
            qualificationsRequired: ['B.Ed Mathematics'],
            minExperienceYears: 3,
            requiredDocuments: ['cv_resume'],
            opensAt: '2026-11-01',
            closesAt: '2026-12-31'
          }
        ]
      }
    })
  );
  assert.ok(html.includes('Horizon Academy Lagos'));
  assert.ok(html.includes('Senior Mathematics Teacher'));
  assert.ok(html.includes('Apply Now'));
  assert.ok(html.includes('Track Application'));
  assert.ok(!/cmag|central_iam|Central IAM/i.test(html));
});

test('CF-HR UI source files contain zero Central IAM, CMAG, or hardcoded secret patterns', () => {
  const files = [
    path.resolve('src/components/HrManagementWorkspace.tsx'),
    path.resolve('src/components/PublicRecruitmentPortal.tsx')
  ];
  for (const file of files) {
    const src = readFileSync(file, 'utf8');
    assert.ok(!/cmag/i.test(src), `${file} must not reference CMAG`);
    assert.ok(!/central_iam|centralIam/i.test(src), `${file} must not reference Central IAM`);
    assert.ok(!/AIza[0-9A-Za-z_-]{35}|sk_live_|-----BEGIN PRIVATE KEY-----/.test(src), `${file} must not embed secrets`);
  }
});
