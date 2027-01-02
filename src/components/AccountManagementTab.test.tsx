import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AccountManagementTab } from './AccountManagementTab';
import { SchoolPaymentProvidersPanel } from './SchoolPaymentProvidersPanel';
import { StudentFinancePanel } from './StudentFinancePanel';
import { GuardianFinancePanel } from './GuardianFinancePanel';

test('F11 School Finance workspace renders unified modules with strict platform billing separation and no mock data', () => {
  const html = renderToStaticMarkup(<AccountManagementTab />);
  assert.doesNotMatch(html, /Access is unavailable until the school finance capability passes operational readiness checks/);
  assert.doesNotMatch(html, /Student invoices, balances, payments, receipts, reconciliation, payroll and financial reports are not yet available/);
  assert.match(html, /School Finance \(F11\)/);
  assert.match(html, /school_finance · school-finance-v1@2\.1\.0/);
  assert.match(html, /General Ledger &amp; Statements/);
  assert.match(html, /Expenses, Payroll &amp; Disbursements/);
  assert.match(html, /Management Oversight/);
  assert.match(html, /Settlement &amp; SCME Providers/);
  assert.match(html, /strictly separate from Curriculum Server subscription billing/);
  assert.match(html, /Online PSP checkout requires per-school SCME credentials and verified payment runtime provisioning/);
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

test('F11 StudentFinancePanel renders self-scoped student finance portal without mock student records', () => {
  const html = renderToStaticMarkup(
    <StudentFinancePanel schoolId="22222222-2222-4222-8222-222222222222" />
  );
  assert.match(html, /My School Fees &amp; Receipts \(F11\)/);
  assert.match(html, /Strictly scoped to your authenticated student identity/);
  assert.match(html, /separate from Curriculum Server platform billing/);
  assert.doesNotMatch(html, /Emeka Nnamdi|CF\/2024\/SS2\/012|REC-2026/);
});

test('F11 GuardianFinancePanel renders anti-IDOR verified ward finance portal without mock records', () => {
  const html = renderToStaticMarkup(
    <GuardianFinancePanel schoolId="22222222-2222-4222-8222-222222222222" />
  );
  assert.match(html, /Verified Ward Fees, Payments &amp; Receipts \(F11\)/);
  assert.match(html, /verified guardian-ward relationships/);
  assert.match(html, /can_view_finance/);
  assert.match(html, /separate from Curriculum Server platform billing/);
  assert.doesNotMatch(html, /Emeka Nnamdi|CF\/2024\/SS2\/012|REC-2026/);
});
