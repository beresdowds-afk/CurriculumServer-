import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TextbookGovernanceControlPlane } from './TextbookGovernanceControlPlane';

test('TextbookGovernanceControlPlane renders Super Admin governance workspace with zero hardcoded secrets', () => {
  const html = renderToStaticMarkup(React.createElement(TextbookGovernanceControlPlane));
  assert.ok(html.includes('AI Textbook Generation Governance'));
  assert.ok(html.includes('Curriculum Policy Matrix'));
  assert.ok(html.includes('Policy Studio &amp; Versions'));
  assert.ok(html.includes('Prompt Preview &amp; Test Gen'));
  assert.ok(html.includes('QA, Illustrations &amp; Approval'));
  assert.ok(html.includes('Generation Jobs'));
  assert.ok(html.includes('Governance Audit Log'));
  assert.ok(!html.includes('GEMINI_API_KEY'));
  assert.ok(!/AIza[0-9A-Za-z_-]{20,}/.test(html));
});
