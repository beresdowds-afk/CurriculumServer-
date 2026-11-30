import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SchoolAuthPortal, type SchoolAuthPortalScreen } from './SchoolAuthPortal';
import type { PublicSchoolAuthPortalConfig } from '../../packages/shared-types/src/schoolInstanceAuthTemplate';

const BASE_CONFIG: PublicSchoolAuthPortalConfig = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  schoolId: '11111111-2222-4111-8111-111111111111',
  applicationInstanceId: '11111111-3333-4111-8111-111111111111',
  templateId: 'school_instance_authentication_template',
  templateVersion: '1.0.0',
  enabledMethods: ['email_password', 'google_sso', 'phone_otp', 'email_otp', 'whatsapp_otp'],
  registrationPolicy: 'approved_self_registration',
  loginPolicy: 'mfa_privileged',
  googleSsoEnabled: true,
  cmagOtpChannels: ['sms', 'whatsapp', 'email'],
  studentMinSelfLoginAge: 13,
  branding: {
    schoolName: 'St. Jude International Academy',
    primaryColor: '#1e3a8a',
    accentColor: '#0f766e',
    customDomain: 'portal.stjudeacademy.edu',
    supportEmail: 'ict@stjudeacademy.edu',
    supportPhone: '+2348011112222',
    termsUrl: 'https://stjudeacademy.edu/terms',
    privacyUrl: 'https://stjudeacademy.edu/privacy'
  },
  independentAuthNotice:
    'You are signing into St. Jude International Academy only. Signing into this school does not authenticate you into any other school instance.',
  centralIamBridgeNotice:
    'Curriculum Server Central IAM verifies privileged identity only and never bypasses this school instance sign-in.',
  provisioningVerified: true
};

test('SchoolAuthPortal renders school identity, isolation disclosures, branding and respects enabled methods & policies', () => {
  const fullHtml = renderToStaticMarkup(
    React.createElement(SchoolAuthPortal, { config: BASE_CONFIG, initialScreen: 'school_login' })
  );
  assert.match(fullHtml, /St\. Jude International Academy/);
  assert.match(fullHtml, /portal\.stjudeacademy\.edu/);
  assert.match(fullHtml, /does not authenticate you into any other school instance/);
  assert.match(fullHtml, /Central IAM verifies privileged identity only/);
  assert.match(fullHtml, /Email &amp; Password/);
  assert.match(fullHtml, /Google SSO/);
  assert.match(fullHtml, /Phone SMS OTP/);
  assert.match(fullHtml, /Email OTP/);
  assert.match(fullHtml, /WhatsApp OTP/);
  assert.match(fullHtml, /Register New Account/);
  assert.match(fullHtml, /Terms of Use/);
  assert.match(fullHtml, /Privacy Policy/);

  // Restricted school config hides WhatsApp OTP, Google SSO, and Self-Registration
  const restrictedConfig: PublicSchoolAuthPortalConfig = {
    ...BASE_CONFIG,
    enabledMethods: ['email_password', 'phone_otp'],
    googleSsoEnabled: false,
    registrationPolicy: 'invitation_only'
  };
  const restrictedHtml = renderToStaticMarkup(
    React.createElement(SchoolAuthPortal, { config: restrictedConfig, initialScreen: 'school_login' })
  );
  assert.doesNotMatch(restrictedHtml, /WhatsApp OTP/);
  assert.doesNotMatch(restrictedHtml, /Google SSO/);
  assert.doesNotMatch(restrictedHtml, /Register New Account/);
});

test('SchoolAuthPortal renders all 15 required SIRAT authentication screens cleanly without hardcoded secrets', () => {
  const screens: Array<{ screen: SchoolAuthPortalScreen; expectedHeading: RegExp }> = [
    { screen: 'school_login', expectedHeading: /Sign in to St\. Jude International Academy/ },
    { screen: 'google_sso_login', expectedHeading: /Google SSO Sign-In/ },
    { screen: 'email_password_login', expectedHeading: /Email &amp; Password Sign-In/ },
    { screen: 'phone_otp_login', expectedHeading: /Phone SMS OTP Sign-In/ },
    { screen: 'email_otp_login', expectedHeading: /Email OTP Sign-In/ },
    { screen: 'whatsapp_otp_login', expectedHeading: /WhatsApp OTP Sign-In/ },
    { screen: 'account_registration', expectedHeading: /Register for St\. Jude International Academy/ },
    { screen: 'invitation_acceptance', expectedHeading: /Accept School Invitation/ },
    { screen: 'account_activation', expectedHeading: /Activate School Account/ },
    { screen: 'password_recovery', expectedHeading: /Password Recovery/ },
    { screen: 'mfa_verification', expectedHeading: /Multi-Factor Verification/ },
    { screen: 'parent_guardian_access', expectedHeading: /Parent &amp; Guardian Access/ },
    { screen: 'student_access', expectedHeading: /Student Portal Access/ },
    { screen: 'staff_access', expectedHeading: /Staff, Teachers &amp; School Leadership/ },
    { screen: 'session_expired', expectedHeading: /School Session Expired/ },
    { screen: 'access_denied', expectedHeading: /Access Denied/ }
  ];

  for (const item of screens) {
    const html = renderToStaticMarkup(
      React.createElement(SchoolAuthPortal, { config: BASE_CONFIG, initialScreen: item.screen })
    );
    assert.match(html, item.expectedHeading, `Expected heading on screen ${item.screen}`);
    assert.doesNotMatch(html, /AdminRootPass|Auto-fill OTP|948215/, `No demo credentials on screen ${item.screen}`);
  }
});
