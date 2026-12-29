import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AccountManagementTab } from './AccountManagementTab';
import { SchoolPaymentProvidersPanel } from './SchoolPaymentProvidersPanel';

test('school accounts disclose unavailable payment and accounting functionality without obsolete unavailable banner', () => {
  const html = renderToStaticMarkup(<AccountManagementTab />);
  assert.doesNotMatch(html, /Access is unavailable until the school finance capability passes operational readiness checks/);
  assert.match(html, /Student invoices, balances, payments, receipts, reconciliation, payroll and financial reports are not yet available/);
  assert.match(html, /separate from Curriculum Server subscription billing/);
  assert.doesNotMatch(html, /Pay now|Generate receipt|Reconcile deposit/);
  assert.doesNotMatch(html, /Emeka Nnamdi|CF\/2024\/SS2\/012|REC-2026/);
});

test('school payment provider credentials panel discloses SCME governance and separation from platform billing', () => {
  const html = renderToStaticMarkup(
    <SchoolPaymentProvidersPanel schoolId="22222222-2222-4222-8222-222222222222" />
  );
  assert.match(html, /School Payment-Provider Credentials \(SCME\)/);
  assert.match(html, /encrypted inside SCME and never returned in plaintext/i);
  assert.match(html, /Separate from Curriculum Server platform subscription billing/i);
});

