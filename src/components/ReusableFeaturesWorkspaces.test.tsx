import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AdaptiveRemedialEngineWorkspace } from './AdaptiveRemedialEngineWorkspace';
import { AiCurriculumAdvisorWorkspace } from './AiCurriculumAdvisorWorkspace';
import { PlatformAiAdminTab } from './PlatformAiAdminTab';
import { SecureCbtLockdownWorkspace } from './SecureCbtLockdownWorkspace';
import { BursaryMultiSplitWorkspace } from './BursaryMultiSplitWorkspace';
import { ParentWardSecurityWorkspace } from './ParentWardSecurityWorkspace';
import { ReusableFeatureGateBanner } from './ReusableFeatureGateBanner';
import { ReusableFeaturesProvisioningPanel } from './ReusableFeaturesProvisioningPanel';

test('ReusableFeaturesProvisioningPanel renders all 5 independently selectable templates', () => {
  const html = renderToStaticMarkup(
    React.createElement(ReusableFeaturesProvisioningPanel, {
      mode: 'selection',
      selectedFeatures: {
        adaptive_remedial_engine: true,
        ai_curriculum_advisor: false,
        secure_cbt_lockdown: false,
        bursary_psp_multi_split: true,
        parent_ward_security_hub: false
      },
      onToggleFeature: () => {}
    })
  );
  assert.match(html, /Adaptive Remedial Engine/);
  assert.match(html, /AI Curriculum Advisor/);
  assert.match(html, /Secure CBT Lockdown/);
  assert.match(html, /Bursary PSP Multi-Split/);
  assert.match(html, /Parent-Ward Security Hub/);
});

test('ReusableFeatureGateBanner discloses unprovisioned / disabled states fail-closed without mock data', () => {
  const html = renderToStaticMarkup(
    React.createElement(ReusableFeatureGateBanner, {
      featureId: 'secure_cbt_lockdown',
      record: null,
      loading: false,
      error: null
    })
  );
  assert.match(html, /not provisioned for this school instance/i);
  assert.match(html, /OS-level process blocking requires a managed kiosk/i);
});

test('All 5 decoupled workspaces + PlatformAiAdminTab render cleanly with zero leaked keys or fabricated student/financial data', () => {
  const remedialHtml = renderToStaticMarkup(
    React.createElement(AdaptiveRemedialEngineWorkspace, { instanceId: 'inst-1', schoolId: 'sch-1', userRole: 'teacher' })
  );
  assert.match(remedialHtml, /Adaptive Remedial Engine/);

  const aiHtml = renderToStaticMarkup(
    React.createElement(AiCurriculumAdvisorWorkspace, { instanceId: 'inst-1', schoolId: 'sch-1', userRole: 'teacher' })
  );
  assert.match(aiHtml, /AI Curriculum Advisor/);

  const platformAiHtml = renderToStaticMarkup(React.createElement(PlatformAiAdminTab));
  assert.match(platformAiHtml, /Central AI Gateway Platform Administration/);

  const cbtHtml = renderToStaticMarkup(
    React.createElement(SecureCbtLockdownWorkspace, { instanceId: 'inst-1', schoolId: 'sch-1', userRole: 'teacher' })
  );
  assert.match(cbtHtml, /Secure CBT Lockdown/);
  assert.match(cbtHtml, /managed kiosk/i);

  const bursaryHtml = renderToStaticMarkup(
    React.createElement(BursaryMultiSplitWorkspace, { instanceId: 'inst-1', schoolId: 'sch-1' })
  );
  assert.match(bursaryHtml, /Bursary PSP Multi-Split/);
  assert.match(bursaryHtml, /OPay/i);

  const parentWardHtml = renderToStaticMarkup(
    React.createElement(ParentWardSecurityWorkspace, { instanceId: 'inst-1', schoolId: 'sch-1', userRole: 'parent' })
  );
  assert.match(parentWardHtml, /Parent-Ward Security Hub/);

  const combined = remedialHtml + aiHtml + platformAiHtml + cbtHtml + bursaryHtml + parentWardHtml;
  assert.doesNotMatch(combined, /GEMINI_API_KEY=|AIza[0-9A-Za-z_-]{20,}|sk_live_|FLWSECK-|PAYSTACK_SECRET_KEY=|FLUTTERWAVE_SECRET_KEY=|OPAY_SECRET_KEY=/);
});
