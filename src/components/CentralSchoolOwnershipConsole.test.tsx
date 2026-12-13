import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CentralSchoolOwnershipConsole } from './CentralSchoolOwnershipConsole';
import { SchoolRegistrationWizard } from './SchoolRegistrationWizard';
import { DEFERRED_INDIVIDUAL_KYC_DISCLOSURE } from '../../packages/shared-types/src/institutionalVerification';

test('CentralSchoolOwnershipConsole renders Super Admin Central IAM ownership registry and institutional verification tabs with zero hardcoded secrets', () => {
  const html = renderToStaticMarkup(React.createElement(CentralSchoolOwnershipConsole));
  assert.match(html, /Authoritative School Ownership/i);
  assert.match(html, /Curriculum Server Central IAM Authority/i);
  assert.match(html, /Ownership Registry/i);
  assert.match(html, /Institutional Legal &amp; Edu Verification/i);
  assert.match(html, /Deferred Individual KYC &amp; Webhooks/i);
  assert.match(html, /Principal &amp; ICT Authority Chain/i);
  assert.match(html, /Formal Ownership Transfers/i);
  assert.match(html, /Immutable Version &amp; Audit Trail/i);
  assert.doesNotMatch(html, /AIza[0-9A-Za-z_-]{20,}/);
  assert.doesNotMatch(html, /CONTROL_PLANE_SECRET/);
  assert.doesNotMatch(html, /test_sk_|live_sk_|PREMBLY_API_KEY/);
});

test('SchoolRegistrationWizard renders multi-governance institutional verification, separate educational authorization, and exact 6-month deferred individual KYC disclosure with zero secrets', () => {
  const html = renderToStaticMarkup(
    React.createElement(SchoolRegistrationWizard, { isOpen: true, onClose: () => {} })
  );
  assert.match(html, /Institutional Governance &amp; Legal Verification/i);
  assert.match(html, /Educational Operating Authorization \(Separate from CAC\)/i);
  assert.match(html, /Board of Governors/i);
  assert.match(html, /Government Institution \(Non-CAC\)/i);
  assert.ok(html.includes(DEFERRED_INDIVIDUAL_KYC_DISCLOSURE));
  assert.doesNotMatch(html, /test_sk_|live_sk_|PREMBLY_API_KEY/);
});
