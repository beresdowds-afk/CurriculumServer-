import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QuestionBankProvisioningWorkspace } from './QuestionBankProvisioningWorkspace';

test('QuestionBankProvisioningWorkspace renders opt-in Mode A and Mode B controls with honest PostgreSQL disclosures', () => {
  const html = renderToStaticMarkup(
    React.createElement(QuestionBankProvisioningWorkspace, {
      instanceId: '22222222-2222-4222-8222-222222222222',
      schoolId: '33333333-3333-4333-8333-333333333333',
      schoolName: 'Apex Demonstration College',
      userRole: 'proprietor'
    })
  );

  assert.ok(html.includes('Question Bank &amp; Content Provisioning'));
  assert.ok(html.includes('A. Use our own textbooks and materials'));
  assert.ok(html.includes('B. Use Curriculum Server’s central AI textbook bank'));
  assert.ok(html.includes('Enable Question Bank &amp; Content Provisioning'));
  assert.ok(html.includes('Additional Managed Storage'));
  assert.ok(html.includes('School-Owned External Backup'));
  assert.ok(html.includes('PostgreSQL'));
});

test('QuestionBankProvisioningWorkspace discloses authenticated school instance requirement when unbound', () => {
  const html = renderToStaticMarkup(
    React.createElement(QuestionBankProvisioningWorkspace, {
      instanceId: '',
      schoolId: '',
      schoolName: 'Unbound Preview',
      userRole: 'proprietor'
    })
  );

  assert.ok(html.includes('Authenticated School Instance Context Required'));
  assert.ok(html.includes('Browser local storage is never used as an authoritative question bank store.'));
});
