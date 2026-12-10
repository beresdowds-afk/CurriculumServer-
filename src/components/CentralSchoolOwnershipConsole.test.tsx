import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CentralSchoolOwnershipConsole } from './CentralSchoolOwnershipConsole';

test('CentralSchoolOwnershipConsole renders Super Admin Central IAM ownership registry cleanly with zero hardcoded secrets', () => {
  const html = renderToStaticMarkup(React.createElement(CentralSchoolOwnershipConsole));
  assert.match(html, /Authoritative School Ownership/i);
  assert.match(html, /Curriculum Server Central IAM Authority/i);
  assert.match(html, /Ownership Registry/i);
  assert.match(html, /Principal &amp; ICT Authority Chain/i);
  assert.match(html, /Formal Ownership Transfers/i);
  assert.match(html, /Immutable Version &amp; Audit Trail/i);
  assert.doesNotMatch(html, /AIza[0-9A-Za-z_-]{20,}/);
  assert.doesNotMatch(html, /CONTROL_PLANE_SECRET/);
});
